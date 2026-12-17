/**
 * Finds questions, cards, decks and schedules in a note exactly like the
 * Spaced Repetition plugin (v1.15.4). Port of `parse()`, `NoteQuestionParser`,
 * `QuestionText`, `CardFrontBackUtil`, `TopicPath`/`TopicPathList` and the
 * NOTES data store's schedule reading from the plugin's main.js.
 *
 * Quirks of the plugin are kept on purpose (see the comments marked "Plugin:").
 *
 * Ported from obsidian-spaced-repetition (MIT, https://github.com/st3v3nmw/obsidian-spaced-repetition);
 * licence and copyright in THIRD_PARTY_NOTICES.md.
 */

import { ClozeCrafter } from "clozecraft";
import type { SrSettings } from "./settings";
import { frontmatterLineCount, inlineTags, noteTags, pluginFrontmatterTags, stripBom, type TagWithLine } from "./tags";

export type Schedule = { due: string; interval: number; ease: number }; // due YYYY-MM-DD
export type Card = {
  index: number;
  front: string;
  back: string;
  schedule: Schedule | null;
  /** The question is a cloze (the plugin's CardType.Cloze): the review shows only the back. */
  isCloze: boolean;
};
export type Question = {
  /** The question's text as the plugin keeps it (`QuestionText.original`), SR comment included. */
  originalText: string;
  /** Deck paths without "#", e.g. "flashcards/subject/01" (the plugin's `topicPathList`). */
  deckPaths: string[];
  cards: Card[];
  /** The SR comment the schedules come from, e.g. "<!--SR:!2026-12-20,3,250-->", or null. */
  srComment: string | null;
  /**
   * The plugin's `firstLineNum` (0-based line in the note). Usually the line where
   * `originalText` starts, but it can lie before it: parse() does not move it past a
   * skipped `<!--` comment line, nor past a single-line card directly followed by the
   * question (no blank line). Use it for ordering and deck lookup, not to locate the text.
   */
  firstLine: number;
  /**
   * The headings above the question, outermost first (the plugin's `questionContext` from
   * NoteFile.getQuestionContext), footnote references removed. Shown above the card as
   * "<note name> > <heading> > …" when `showContextInCards` is on.
   */
  context: string[];
};
export type ParsedNote = { path: string; questions: Question[] };

// --- Constants (main.js "src/data/constants.ts") ---

const SM2_SCHEDULE_INFO_EXTRACTOR = /<!--SR:!(.+?),(\d+),(\d+),*(\d+)*-->/gm;
const MULTI_SCHEDULING_EXTRACTOR = /!([\d-]+),(\d+),(\d+)/gm;
const OBSIDIAN_TAG_AT_STARTOFLINE_REGEX = /^#[^\s#]+/gi;
const OBSIDIAN_BLOCK_ID_ENDOFLINE_REGEX = / (\^[a-zA-Z0-9-]+)$/;
const SR_METADATA_CALLOUT = "> [!sr|card-metadata]";
const DUMMY_DUE_DATE_FOR_NEW_CARD = "2000-01-01";
const FSRS_COMMENT_PREFIX = "FSRS";
const FRONTMATTER_TAG_LINE = -1;

const enum CardType {
  SingleLineBasic = 0,
  SingleLineReversed = 1,
  MultiLineBasic = 2,
  MultiLineReversed = 3,
  Cloze = 4,
}

// --- Strings (main.js "src/utils/strings.ts") ---

function splitTextIntoLineArray(text: string): string[] {
  return text.replaceAll(/\r\n|\r/g, "\n").split("\n");
}

function stringTrimStart(str: string): [string, string] {
  if (!str) return ["", ""];
  const trimmed = str.trimStart();
  return [str.substring(0, str.length - trimmed.length), trimmed];
}

/** Plugin's splitNoteIntoFrontmatterAndContent, with the frontmatter rule shared with tags.ts. */
function splitNoteIntoFrontmatterAndContent(str: string): [string, string] {
  const lines = splitTextIntoLineArray(str);
  const lineIndex = frontmatterLineCount(lines);
  const frontmatter = lines.slice(0, lineIndex).join("\n");
  const emptyLines: string[] = Array.from({ length: lineIndex }, () => "");
  const content = emptyLines.concat(lines.slice(lineIndex)).join("\n");
  return [frontmatter, content];
}

function findLineIndexOfSearchStringIgnoringWs(lines: string[], searchString: string): number {
  return lines.findIndex((line) => line.trim() === searchString);
}

// --- parse() (main.js "src/parser.ts") ---

type ParsedQuestionInfo = { cardType: CardType; text: string; firstLineNum: number; lastLineNum: number };

function markerInsideCodeBlock(text: string, marker: string, markerIndex: number): boolean {
  let backTicksBefore = 0;
  let backTicksAfter = 0;
  for (let i = markerIndex - 1; i >= 0; i--) if (text[i] === "`") backTicksBefore++;
  for (let i = markerIndex + marker.length; i < text.length; i++) if (text[i] === "`") backTicksAfter++;
  return backTicksBefore % 2 === 1 && backTicksAfter % 2 === 1;
}

function hasInlineMarker(text: string, marker: string): boolean {
  if (marker.length === 0) return false;
  const markerIdx = text.indexOf(marker);
  if (markerIdx === -1) return false;
  return !markerInsideCodeBlock(text, marker, markerIdx);
}

function parse(text: string, s: SrSettings): ParsedQuestionInfo[] {
  const inlineSeparators = [
    { separator: s.singleLineCardSeparator, type: CardType.SingleLineBasic },
    { separator: s.singleLineReversedCardSeparator, type: CardType.SingleLineReversed },
  ];
  inlineSeparators.sort((a, b) => b.separator.length - a.separator.length);

  const cards: ParsedQuestionInfo[] = [];
  let cardText = "";
  let cardType: CardType | null = null;
  let firstLineNo = 0;
  let lastLineNo: number;
  const clozecrafter = new ClozeCrafter(s.clozePatterns);
  const lines = text.replaceAll("\r\n", "\n").split("\n");

  for (let i = 0; i < lines.length; i++) {
    const currentLine = lines[i]!;
    const currentTrimmed = currentLine.trim();

    // Plugin: the loop tests `currentLine`, which never changes. A comment closed on
    // its first line skips that line and the next one; an unclosed one skips the rest.
    if (currentLine.startsWith("<!--") && !currentLine.startsWith("<!--SR:")) {
      while (i + 1 < lines.length && !currentLine.includes("-->")) i++;
      i++;
      continue;
    }

    const isEmptyLine = currentTrimmed.length === 0;
    const hasMultilineCardEndMarker = !!s.multilineCardEndMarker && currentTrimmed === s.multilineCardEndMarker;
    if ((isEmptyLine && !s.multilineCardEndMarker) || (isEmptyLine && cardType === null) || hasMultilineCardEndMarker) {
      // Plugin: `if (cardType)`; SingleLineBasic (0) never reaches this point.
      if (cardType) {
        lastLineNo = i - 1;
        cards.push({ cardType, text: cardText.trimEnd(), firstLineNum: firstLineNo, lastLineNum: lastLineNo });
        cardType = null;
      }
      cardText = "";
      firstLineNo = i + 1;
      continue;
    }

    if (cardText.length > 0) cardText += "\n";
    cardText += currentLine.trimEnd();

    for (const { separator, type } of inlineSeparators) {
      if (hasInlineMarker(currentLine, separator)) {
        cardType = type;
        break;
      }
    }

    if (cardType === CardType.SingleLineBasic || cardType === CardType.SingleLineReversed) {
      cardText = currentLine;
      firstLineNo = i;
      if (i + 1 < lines.length && lines[i + 1]!.startsWith("<!--SR:")) {
        cardText += "\n" + lines[i + 1]!;
        i++;
      } else if (i + 1 < lines.length && lines[i + 1]!.startsWith(SR_METADATA_CALLOUT)) {
        for (let j = i + 1; j < lines.length; j++) {
          cardText += "\n" + lines[j]!;
          i++;
          if (lines[j]!.includes("<!--SR:")) break;
        }
      }
      lastLineNo = i;
      cards.push({ cardType, text: cardText, firstLineNum: firstLineNo, lastLineNum: lastLineNo });
      cardType = null;
      cardText = "";
    } else if (currentTrimmed === s.multilineCardSeparator) {
      if (cardText.length > 1) cardType = CardType.MultiLineBasic;
    } else if (currentTrimmed === s.multilineReversedCardSeparator) {
      if (cardText.length > 1) cardType = CardType.MultiLineReversed;
    } else if (currentLine.startsWith("```") || currentLine.startsWith("~~~")) {
      const codeBlockClose = /`+|~+/.exec(currentLine)![0];
      while (i + 1 < lines.length && !lines[i + 1]!.startsWith(codeBlockClose)) {
        i++;
        cardText += "\n" + lines[i]!;
      }
      cardText += "\n" + codeBlockClose;
      i++;
    } else if (cardType === null && clozecrafter.isClozeNote(currentLine)) {
      cardType = CardType.Cloze;
    }
  }

  if (cardType && cardText) {
    lastLineNo = lines.length - 1;
    cards.push({ cardType, text: cardText.trimEnd(), firstLineNum: firstLineNo, lastLineNum: lastLineNo });
  }
  return cards;
}

// --- TopicPath / TopicPathList (main.js "src/data/data-structures/deck/topic-path.ts") ---

/** A deck path such as ["flashcards", "subject"]. A TopicPathList is a TopicPath[]. */
type TopicPath = string[];

function isValidTag(tag: string): boolean {
  return tag.length > 1 && tag[0] === "#";
}

function topicPathFromTag(tag: string): TopicPath {
  return tag.replace("#", "").split("/").filter((str) => str);
}

function isSameOrAncestorOf(ancestor: TopicPath, path: TopicPath): boolean {
  if (ancestor.length === 0) return path.length === 0;
  if (ancestor.length > path.length) return false;
  return ancestor.every((part, i) => part === path[i]);
}

function topicPathOfFile(path: string, tags: string[], s: SrSettings): TopicPath {
  if (s.convertFoldersToDecks) return path.split("/").slice(0, -1);
  const tagPaths = tags.filter(isValidTag).map(topicPathFromTag);
  for (const tagToReview of s.flashcardTags.filter(isValidTag).map(topicPathFromTag)) {
    for (const tag of tagPaths) {
      if (isSameOrAncestorOf(tagToReview, tag)) return tag;
    }
  }
  return [];
}

function topicPathFromCardText(cardText: string): TopicPath | null {
  const path = cardText.trimStart().match(OBSIDIAN_TAG_AT_STARTOFLINE_REGEX)?.slice(-1)[0];
  return path && path.length > 0 ? topicPathFromTag(path) : null;
}

// --- SettingsUtil (main.js "src/settings.ts") ---

function isTagInList(tagList: string[], tag: string): boolean {
  return tagList.some((fromList) => tag === fromList || tag.startsWith(fromList + "/"));
}

// --- QuestionText (main.js "src/data/data-structures/card/questions/question.ts") ---

type QuestionText = { original: string; topicPath: TopicPath | null; actualQuestion: string };

function removeScheduleInfo(questionText: string): string {
  return questionText.replace(/<!--SR:.+-->/gm, "");
}

function createQuestionText(original: string, s: SrSettings): QuestionText {
  const originalWithoutSR = removeScheduleInfo(original);
  let actualQuestion = originalWithoutSR.trimEnd();
  let topicPath: TopicPath | null = null;
  const cardTopicPath = topicPathFromCardText(originalWithoutSR);
  if (cardTopicPath && cardTopicPath.length > 0) {
    // Plugin: here actualQuestion keeps trailing whitespace.
    const [, cardText2] = stringTrimStart(originalWithoutSR);
    const cardText3 = cardText2.replaceAll(OBSIDIAN_TAG_AT_STARTOFLINE_REGEX, "");
    [, actualQuestion] = stringTrimStart(cardText3);
    if (!s.convertFoldersToDecks) topicPath = cardTopicPath;
  }
  return { original, topicPath, actualQuestion: extractObsidianBlockId(actualQuestion) };
}

function extractObsidianBlockId(text: string): string {
  const match = text.match(OBSIDIAN_BLOCK_ID_ENDOFLINE_REGEX);
  if (!match) return text;
  const blockId = match[0].trim();
  return text.substring(0, text.length - blockId.length).trimEnd();
}

// --- CardFrontBackUtil (main.js "src/data/data-structures/card/questions/question-type.ts") ---

type FrontBack = { front: string; back: string };

const clozeFormatter = {
  asking: (_answer: string, hint?: string) => `<span style='color:#2196f3'>${!hint ? "[...]" : `[${hint}]`}</span>`,
  showingAnswer: (answer: string, _hint?: string) => `<span style='color:#2196f3'>${answer}</span>`,
  hiding: (_answer: string, hint?: string) =>
    `<span style='color:var(--code-comment)'>${!hint ? "[...]" : `[${hint}]`}</span>`,
};

function splitLinesAt(questionText: string, separator: string): [string, string] {
  const lines = questionText.split("\n");
  const idx = findLineIndexOfSearchStringIgnoringWs(lines, separator);
  return [lines.slice(0, idx).join("\n"), lines.slice(idx + 1).join("\n")];
}

function expandCards(cardType: CardType, questionText: string, s: SrSettings): FrontBack[] {
  switch (cardType) {
    case CardType.SingleLineBasic: {
      const idx = questionText.indexOf(s.singleLineCardSeparator);
      return [
        { front: questionText.substring(0, idx), back: questionText.substring(idx + s.singleLineCardSeparator.length) },
      ];
    }
    case CardType.SingleLineReversed: {
      const idx = questionText.indexOf(s.singleLineReversedCardSeparator);
      const side1 = questionText.substring(0, idx);
      const side2 = questionText.substring(idx + s.singleLineReversedCardSeparator.length);
      return [
        { front: side1, back: side2 },
        { front: side2, back: side1 },
      ];
    }
    case CardType.MultiLineBasic: {
      const [side1, side2] = splitLinesAt(questionText, s.multilineCardSeparator);
      return [{ front: side1, back: side2 }];
    }
    case CardType.MultiLineReversed: {
      const [side1, side2] = splitLinesAt(questionText, s.multilineReversedCardSeparator);
      return [
        { front: side1, back: side2 },
        { front: side2, back: side1 },
      ];
    }
    case CardType.Cloze: {
      // Plugin: convertClozePatternsToInputs would render <input> fields; the app never does.
      const clozeNote = new ClozeCrafter(s.clozePatterns).createClozeNote(questionText);
      if (clozeNote === null) return [];
      const result: FrontBack[] = [];
      for (let i = 0; i < clozeNote.numCards; i++) {
        result.push({ front: clozeNote.getCardFront(i, clozeFormatter), back: clozeNote.getCardBack(i, clozeFormatter) });
      }
      return result;
    }
  }
}

// --- Question context (main.js NoteFile.getQuestionContext) ---

type Heading = { line: number; level: number; heading: string };

/** ATX heading: 1–6 "#", then a space, tab or the line end (CommonMark, as Obsidian). */
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/**
 * The note's headings like Obsidian's metadata cache (`headings`): ATX headings outside the
 * frontmatter and outside fenced code, with the heading text trimmed and an optional closing
 * "#" sequence removed. Line numbers count from the first line of the note.
 * App: setext headings and headings inside blockquotes/callouts are not counted.
 */
function noteHeadings(text: string): Heading[] {
  const lines = splitTextIntoLineArray(text);
  const result: Heading[] = [];
  let fence: string | null = null;
  for (let i = frontmatterLineCount(lines); i < lines.length; i++) {
    const line = lines[i]!;
    const marker = FENCE_OPEN.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    const match = ATX_HEADING.exec(line);
    if (!match) continue;
    const heading = (match[2] ?? "").replace(/(^|[ \t])#+$/, "").trim();
    result.push({ line: i, level: match[1]!.length, heading });
  }
  return result;
}

/** getQuestionContext(cardLine): the open headings at the question's first line. */
function questionContext(headings: Heading[], cardLine: number): string[] {
  const stack: Heading[] = [];
  for (const heading of headings) {
    if (heading.line > cardLine) break;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= heading.level) stack.pop();
    stack.push(heading);
  }
  return stack.map((h) => h.heading.replace(/\[\^\d+\]/gm, "").trim());
}

// --- Schedules (main.js NotesDataStore.createSchedule, CommentParser) ---

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function isoDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  const pad = (n: number, width: number) => String(n).padStart(width, "0");
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

/**
 * A due date in one of the plugin's ALLOWED_DATE_FORMATS ("YYYY-MM-DD", "DD-MM-YYYY",
 * "ddd MMM DD YYYY") as YYYY-MM-DD, or null if it cannot be read.
 */
export function parseDueDate(str: string): string | null {
  const text = str.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (m) return isoDate(+m[1]!, +m[2]!, +m[3]!);
  m = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(text);
  if (m) return isoDate(+m[3]!, +m[2]!, +m[1]!);
  m = /^(?:[A-Za-z]{3}\s+)?([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})$/.exec(text);
  if (m) {
    const month = MONTHS.indexOf(m[1]!.toLowerCase());
    if (month >= 0) return isoDate(+m[3]!, month + 1, +m[2]!);
  }
  return null;
}

/**
 * CommentParser.parseSM2Schedule. The plugin returns null only for the dummy date of
 * new cards; an unreadable date (the plugin keeps an invalid moment) also gives null here.
 */
function parseSM2Schedule(dueDateStr: string | undefined, interval: number, ease: number): Schedule | null {
  const due = parseDueDate(dueDateStr ?? "");
  if (due === null || due === DUMMY_DUE_DATE_FOR_NEW_CARD) return null;
  return { due, interval, ease };
}

function parseScheduleSegment(segment: string): Schedule | null {
  // FSRS schedules are not supported by the app (it only handles SM-2-OSR).
  if (segment.startsWith(FSRS_COMMENT_PREFIX + ",")) return null;
  const [dueDateStr, intervalStr, easeStr] = segment.split(",");
  return parseSM2Schedule(dueDateStr, parseInt(intervalStr ?? ""), parseInt(easeStr ?? ""));
}

function createSchedule(originalQuestionText: string): Array<Schedule | null> {
  const schedulingComment = originalQuestionText.match(/<!--SR:(.+?)-->/m)?.[1];
  if (schedulingComment) {
    return schedulingComment
      .split("!")
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0)
      .map(parseScheduleSegment);
  }
  const multi = [...originalQuestionText.matchAll(MULTI_SCHEDULING_EXTRACTOR)];
  if (multi.length > 0) {
    return multi
      .map((m) => parseSM2Schedule(m[1], parseInt(m[2]!), parseInt(m[3]!)))
      .filter((info) => info !== null);
  }
  return [...originalQuestionText.matchAll(SM2_SCHEDULE_INFO_EXTRACTOR)]
    .map((m) => parseSM2Schedule(m[1], parseInt(m[2]!), parseInt(m[3]!)))
    .filter((info) => info !== null);
}

// --- NoteQuestionParser (main.js "src/note/note-question-parser.ts") ---

type ParsedQuestion = { info: ParsedQuestionInfo; text: QuestionText; cards: Card[] };
type TopicPathList = { list: TopicPath[]; lineNum: number };

function isNoteLevelTag(tag: TagWithLine, questions: ParsedQuestion[]): boolean {
  return !questions.some((q) => tag.line >= q.info.firstLineNum && tag.line <= q.info.lastLineNum);
}

function topicPathListOf(tags: TagWithLine[], lineNum: number): TopicPathList {
  return { list: tags.map((t) => topicPathFromTag(t.tag)), lineNum };
}

export function parseNote(path: string, noteText: string, s: SrSettings): ParsedNote {
  // A leading BOM is dropped for everything (tags, frontmatter, question text), as Obsidian does.
  const text = stripBom(noteText);
  // OsrAppCore.processFile: the note's deck from the tag cache, then the ignore list.
  const tags = noteTags(text);
  const folderTopicPath = topicPathOfFile(path, tags, s);
  if (folderTopicPath.length === 0 || tags.some((tag) => isTagInList(s.flashcardTagsToIgnore, tag))) {
    return { path, questions: [] };
  }

  const [frontmatterText, contentText] = splitNoteIntoFrontmatterAndContent(text);

  const questions: ParsedQuestion[] = parse(contentText, s).map((info) => {
    const questionText = createQuestionText(info.text, s);
    const frontBacks = expandCards(info.cardType, questionText.actualQuestion, s);
    const schedules = createSchedule(questionText.original).slice(0, frontBacks.length);
    const isCloze = info.cardType === CardType.Cloze;
    const cards = frontBacks.map(({ front, back }, index) => ({
      index,
      front,
      back,
      schedule: schedules[index] ?? null,
      isCloze,
    }));
    return { info, text: questionText, cards };
  });

  // analyseTagCacheList: all flashcard tags (cache.tags plus frontmatter tags), by line.
  const tagCompleteList: TagWithLine[] = [
    ...inlineTags(text),
    ...pluginFrontmatterTags(text).map((tag) => ({ tag, line: FRONTMATTER_TAG_LINE })),
  ];
  const flashcardTagList = tagCompleteList
    .filter((t) => isTagInList(s.flashcardTags, t.tag))
    .sort((a, b) => a.line - b.line);
  const frontmatterLineCount = frontmatterText ? splitTextIntoLineArray(frontmatterText).length : 0;

  let frontmatterTopicPathList: TopicPathList | null = null;
  const noteLevelFrontmatterTags = flashcardTagList.filter(
    (t) => t.line === FRONTMATTER_TAG_LINE && isNoteLevelTag(t, questions),
  );
  if (noteLevelFrontmatterTags.length > 0 && frontmatterText) {
    const inFrontmatter = noteLevelFrontmatterTags.filter((t) => t.line < frontmatterLineCount);
    if (inFrontmatter.length > 0) frontmatterTopicPathList = topicPathListOf(inFrontmatter, FRONTMATTER_TAG_LINE);
  }

  // Note-level content tags, grouped by line.
  const contentTopicPathInfo: TopicPathList[] = [];
  let group: TagWithLine[] = [];
  for (const tag of flashcardTagList.filter((t) => t.line >= frontmatterLineCount && isNoteLevelTag(t, questions))) {
    if (group.length > 0 && group[0]!.line !== tag.line) {
      contentTopicPathInfo.push(topicPathListOf(group, group[0]!.line));
      group = [];
    }
    group.push(tag);
  }
  if (group.length > 0) contentTopicPathInfo.push(topicPathListOf(group, group[0]!.line));

  const headings = noteHeadings(text);
  const result: Question[] = [];
  for (const q of questions) {
    // determineQuestionTopicPathList
    let topicPathList: TopicPathList | null;
    if (s.convertFoldersToDecks) {
      topicPathList = { list: [folderTopicPath], lineNum: 0 };
    } else if (q.text.topicPath) {
      topicPathList = { list: [q.text.topicPath], lineNum: q.info.firstLineNum };
    } else {
      topicPathList = frontmatterTopicPathList;
      for (let i = contentTopicPathInfo.length - 1; i >= 0; i--) {
        const candidate = contentTopicPathInfo[i]!;
        if (candidate.lineNum < q.info.firstLineNum) {
          topicPathList = candidate;
          break;
        }
      }
      if (!topicPathList && flashcardTagList.length > 0) {
        topicPathList = topicPathListOf([flashcardTagList[0]!], flashcardTagList[0]!.line);
      }
    }
    // NoteFileLoader keeps only questions with a topic path list.
    if (!topicPathList) continue;

    result.push({
      originalText: q.text.original,
      deckPaths: topicPathList.list.map((topicPath) => topicPath.join("/")),
      cards: q.cards,
      srComment: q.text.original.match(/<!--SR:.+?-->/)?.[0] ?? null,
      firstLine: q.info.firstLineNum,
      context: questionContext(headings, q.info.firstLineNum),
    });
  }
  return { path, questions: result };
}
