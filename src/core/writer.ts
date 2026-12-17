/**
 * Writes review results back into a note, changing nothing but SR comments.
 *
 * Port of the plugin's (v1.15.4) `Question.formatForNote`, `MultiLineTextFinder.findAndReplace`
 * and `NoteDataStoreAlgorithmOsr.questionFormatScheduleAsHtmlComment` from main.js, with one
 * deliberate difference: the plugin rebuilds the whole question text (trimming trailing
 * spaces, joining lines with "\n", moving comments and block IDs). Here the question is
 * located in the original bytes and only the SR comment is replaced or inserted. Every other
 * byte stays as it was: line endings, BOM, trailing spaces, block IDs, blank lines at the end.
 * Wherever the plugin's output does not touch other bytes, the result is the same as the
 * plugin's.
 *
 * Ported from obsidian-spaced-repetition (MIT, https://github.com/st3v3nmw/obsidian-spaced-repetition);
 * licence and copyright in THIRD_PARTY_NOTICES.md.
 */

import { parseNote, type Question, type Schedule } from "./parser";
import { formatSchedule } from "./scheduler";
import type { SrSettings } from "./settings";

export type PendingReview = {
  id: string;
  path: string;
  /** The question's `originalText` without its SR comment, see `reviewQuestionText`. */
  questionText: string;
  cardIndex: number;
  /** The question's SR comment when the card was rated (`Question.srComment`), or null. */
  seenComment: string | null;
  newSchedule: Schedule;
  /** ISO timestamp; reviews are applied in this order. */
  reviewedAt: string;
};

export type DropReason = "changed-elsewhere" | "card-not-found";

export type ApplyResult = {
  text: string;
  applied: string[];
  dropped: Array<{ id: string; reason: DropReason }>;
};

// main.js "src/data/constants.ts"
const SR_COMMENT_AND_WHITESPACE_FINDER = /\s?<!--SR:!.+?-->/g;
const SR_METADATA_CALLOUT = "> [!sr|card-metadata]";
const OBSIDIAN_BLOCK_ID_ENDOFLINE_REGEX = / (\^[a-zA-Z0-9-]+)$/;
const DUMMY_DUE_DATE_FOR_NEW_CARD = "2000-01-01";
const INITIAL_INTERVAL = 1;
/** The SR comment as the parser finds it (`Question.srComment`). */
const SR_COMMENT = /<!--SR:.+?-->/;
const BOM = "\uFEFF";

/**
 * The text that identifies a question in a PendingReview: `originalText` without the SR
 * comment and the one whitespace character before it (the plugin's
 * SR_COMMENT_AND_WHITESPACE_FINDER). It stays the same when the writer adds or replaces the
 * comment, so several reviews of one question can be queued.
 */
export function reviewQuestionText(originalText: string): string {
  return originalText.replace(SR_COMMENT_AND_WHITESPACE_FINDER, "");
}

/**
 * Applies the reviews to one note, in the order of `reviewedAt`. All reviews must have the
 * same `path` (one call per file); anything else throws. A review is applied only
 * if its question is found exactly once (same `reviewQuestionText`, card index in range) and
 * the question's current SR comment equals `seenComment`; otherwise it is dropped and the
 * text stays as it was. A later review of the same question sees the comment written by an
 * earlier one.
 */
export function applyReviews(fileText: string, reviews: PendingReview[], s: SrSettings): ApplyResult {
  if (reviews.some((review) => review.path !== reviews[0]!.path)) {
    throw new Error("applyReviews: alle Wiederholungen müssen zur selben Datei gehören");
  }
  const bom = fileText.startsWith(BOM) ? BOM : "";
  let body = fileText.slice(bom.length);
  const applied: string[] = [];
  const dropped: ApplyResult["dropped"] = [];

  const ordered = [...reviews].sort((a, b) => (a.reviewedAt < b.reviewedAt ? -1 : a.reviewedAt > b.reviewedAt ? 1 : 0));
  for (const review of ordered) {
    const result = applyReview(body, review, s);
    if (typeof result === "string") {
      body = result;
      applied.push(review.id);
    } else {
      dropped.push({ id: review.id, reason: result.reason });
    }
  }
  return { text: bom + body, applied, dropped };
}

function applyReview(body: string, review: PendingReview, s: SrSettings): string | { reason: DropReason } {
  const notFound = { reason: "card-not-found" as const };
  const before = parseNote(review.path, body, s).questions;
  const matches = before.flatMap((q, i) => (reviewQuestionText(q.originalText) === review.questionText ? [i] : []));
  // The same question twice in a note: the review cannot say which one it was, so don't guess.
  if (matches.length !== 1) return notFound;
  const index = matches[0]!;
  const question = before[index]!;
  if (question.srComment !== review.seenComment) return { reason: "changed-elsewhere" };
  if (!Number.isInteger(review.cardIndex) || review.cardIndex < 0 || review.cardIndex >= question.cards.length) {
    return notFound;
  }

  const comment = commentAfterReview(question, review.cardIndex, review.newSchedule, s);
  const edit = writeComment(body, question, comment, s);
  if (edit === null) return notFound;

  // Safety net: the new text must parse to the same questions, with only this card's schedule changed.
  const after = parseNote(review.path, edit.text, s).questions;
  if (!isExpectedResult(before, after, index, review, comment, edit.addedCallout)) return notFound;
  return edit.text;
}

/**
 * questionFormatScheduleAsHtmlComment for one rated card: the rated card gets its new
 * schedule; every other card keeps its segment of the current comment verbatim (even if the
 * parser could not read its date), else its schedule read from the text, else the plugin's
 * placeholder for new cards.
 *
 * This is exactly the comment `applyReviews` writes. Use it as the `seenComment` of a second
 * review of the same question that is queued before the first one is uploaded.
 */
export function commentAfterReview(question: Question, cardIndex: number, newSchedule: Schedule, s: SrSettings): string {
  const inner = question.srComment?.match(/<!--SR:(.+?)-->/)?.[1];
  // Same segmentation as the parser (NotesDataStore.createSchedule).
  const segments = inner
    ? inner
        .split("!")
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0)
        .map((segment) => "!" + segment)
    : [];
  const parts = question.cards.map((card, i) => {
    if (i === cardIndex) return formatSchedule(newSchedule);
    const existing = segments[i];
    if (existing !== undefined) return existing;
    if (card.schedule) return formatSchedule(card.schedule);
    return `!${DUMMY_DUE_DATE_FOR_NEW_CARD},${INITIAL_INTERVAL},${s.baseEase}`;
  });
  return `<!--SR:${parts.join("")}-->`;
}

type Line = { content: string; eol: string };

/** Lines with their own endings; joining content + eol gives the text back byte for byte. */
function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  // Splits on \r\n, \r and \n. The parser does not split on a lone \r; such a file then
  // fails to locate the question and the review is dropped, never written wrongly.
  const re = /\r\n|\r|\n/g;
  let start = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    lines.push({ content: text.slice(start, m.index), eol: m[0] });
    start = m.index + m[0].length;
  }
  lines.push({ content: text.slice(start), eol: "" });
  return lines;
}

const joinLines = (lines: Line[]) => lines.map((line) => line.content + line.eol).join("");

/**
 * The line where the question starts. Like MultiLineTextFinder.find, lines are compared
 * without trailing whitespace (originalText has none on multi-line cards, the file may),
 * but leading whitespace must match too. The search starts at the parser's firstLine, which
 * is at or before the question's real first line.
 */
function locateQuestion(lines: Line[], questionLines: string[], firstLine: number): number {
  for (let start = Math.max(0, firstLine); start + questionLines.length <= lines.length; start++) {
    if (questionLines.every((line, j) => lines[start + j]!.content.trimEnd() === line.trimEnd())) return start;
  }
  return -1;
}

/** The note with the question's SR comment replaced or inserted, or null if the question can't be located. */
function writeComment(
  body: string,
  question: Question,
  comment: string,
  s: SrSettings,
): { text: string; addedCallout: boolean } | null {
  const lines = splitLines(body);
  const questionLines = question.originalText.split("\n");
  const start = locateQuestion(lines, questionLines, question.firstLine);
  if (start < 0) return null;
  const end = start + questionLines.length - 1;

  if (question.srComment !== null) {
    // Replace the comment where it is, whatever line it is on.
    for (let i = start; i <= end; i++) {
      const line = lines[i]!;
      const m = SR_COMMENT.exec(line.content);
      if (!m) continue;
      if (m[0] !== question.srComment) return null;
      line.content = line.content.slice(0, m.index) + comment + line.content.slice(m.index + m[0].length);
      return { text: joinLines(lines), addedCallout: false };
    }
    return null;
  }

  // formatForNote for a question without a comment.
  const last = lines[end]!;
  const eol = last.eol || lines.find((line) => line.eol)?.eol || "\n";
  const trimmedQuestion = question.originalText.trimEnd();
  const blockId = OBSIDIAN_BLOCK_ID_ENDOFLINE_REGEX.exec(trimmedQuestion);
  const actualQuestion = blockId ? trimmedQuestion.slice(0, blockId.index).trimEnd() : trimmedQuestion;
  const sameLine = s.cardCommentOnSameLine && !actualQuestion.endsWith("```"); // isCardCommentsOnSameLine
  const hasCallout = question.originalText.includes(SR_METADATA_CALLOUT);

  if (s.useCalloutsForSchedulingComments && !hasCallout) {
    // Plugin: `\n> [!sr|card-metadata] \n> ` + " " + comment. It also moves a block ID
    // behind the comment; here the block ID stays where it is.
    last.content += `${eol}${SR_METADATA_CALLOUT} ${eol}>  ${comment}`;
    return { text: joinLines(lines), addedCallout: true };
  }
  if (sameLine || hasCallout) {
    // Same line: before the block ID if there is one, else before trailing whitespace
    // (which stays at the end of the line, e.g. a Markdown hard break).
    const trimmedLength = last.content.trimEnd().length;
    let at = trimmedLength;
    if (blockId) {
      const m = OBSIDIAN_BLOCK_ID_ENDOFLINE_REGEX.exec(last.content.slice(0, trimmedLength));
      if (!m) return null;
      at = m.index;
    }
    last.content = last.content.slice(0, at) + " " + comment + last.content.slice(at);
    return { text: joinLines(lines), addedCallout: false };
  }
  // Own line after the question (after a block ID too), with the line ending the file uses.
  last.content += eol + comment;
  return { text: joinLines(lines), addedCallout: false };
}

/** How the parser reads a number written into the comment (parseInt). */
const asParsed = (n: number) => parseInt(String(n));

function isExpectedResult(
  before: Question[],
  after: Question[],
  index: number,
  review: PendingReview,
  comment: string,
  addedCallout: boolean,
): boolean {
  if (after.length !== before.length) return false;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (let i = 0; i < before.length; i++) {
    if (i === index) continue;
    if (after[i]!.originalText !== before[i]!.originalText || !same(after[i]!.cards, before[i]!.cards)) return false;
  }
  const was = before[index]!;
  const now = after[index]!;
  if (now.srComment !== comment || now.cards.length !== was.cards.length) return false;
  // With an added card-metadata callout the callout lines become part of the question text.
  if (!addedCallout && reviewQuestionText(now.originalText) !== review.questionText) return false;
  return now.cards.every((card, i) => {
    if (i !== review.cardIndex) return same(card.schedule, was.cards[i]!.schedule);
    const want = review.newSchedule;
    const got = card.schedule;
    return got !== null && got.due === want.due && got.interval === asParsed(want.interval) && got.ease === asParsed(want.ease);
  });
}
