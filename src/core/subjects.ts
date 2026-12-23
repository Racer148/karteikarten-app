/**
 * Subjects and chapters: how the app groups the vault's cards for the home screen.
 *
 * The subject of a card is the folder below `Fächer/`, `Archiv/` or `_System/Quiz/`; study
 * and quiz cards of the same folder name belong together. Cards elsewhere are grouped by the
 * first tag below the flashcard tag. A chapter is one deck (the deepest one of the question).
 * Exam date and short name come from the properties of the subject's `_Übersicht.md`.
 */

import type { ParsedNote } from "./parser";
import { cardRefs, type CardRef } from "./session";
import { frontmatterLineCount, stripBom } from "./tags";

/** Properties of a subject's `_Übersicht.md`. */
export type SubjectInfo = {
  /** `prüfungstermin` as YYYY-MM-DD, or null if it is missing or no date. */
  exam: string | null;
  /** `kurzname` */
  short: string | null;
  /** `fach` */
  title: string | null;
};
/** Vault path of an overview → its properties. */
export type Overviews = Record<string, SubjectInfo>;

export type Chapter = {
  key: string;
  name: string;
  /** Lecture or chapter number, for the list; null if the chapter has none. */
  number: number | null;
  /** Only cards from `_System/Quiz/`. */
  quiz: boolean;
  cards: CardRef[];
};
export type Subject = {
  key: string;
  /** For lists. */
  name: string;
  /** The full name, for the subject's own screen. */
  title: string;
  exam: string | null;
  archived: boolean;
  chapters: Chapter[];
};

const OVERVIEW = /^(Fächer|Archiv)\/([^/]+)\/_Übersicht\.md$/;
const SUBJECT_FOLDER = /^(Fächer|Archiv|_System\/Quiz)\/([^/]+)\//;

/** Whether the path is a subject's overview. macOS may store "ä" decomposed, hence NFC. */
export const isOverviewPath = (path: string) => OVERVIEW.test(path.normalize("NFC"));

function validDate(value: string | undefined): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
  if (!match) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value!) ? value! : null;
}

/** Reads the three plain `key: value` properties the app needs; no general YAML. */
export function parseSubjectInfo(text: string): SubjectInfo {
  const lines = stripBom(text).normalize("NFC").split(/\r\n|\r|\n/);
  const props = new Map<string, string>();
  for (const line of lines.slice(0, frontmatterLineCount(lines))) {
    const match = /^([^\s:#][^:]*):\s+(.*)$/.exec(line);
    if (!match) continue;
    const raw = match[2]!.trim();
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(raw);
    props.set(match[1]!.trim(), (quoted ? quoted[2]! : raw.replace(/(^|\s+)#.*$/, "")).trim());
  }
  return {
    exam: validDate(props.get("prüfungstermin")),
    short: props.get("kurzname") || null,
    title: props.get("fach") || null,
  };
}

// --- Names ---

/** Leading number, "Q01_Q10_", "Kapitel 3 ·", term ("WS26-27") and "(…)" say nothing in a list. */
function cleanName(name: string): string {
  const cleaned = name
    .replace(/_/g, " ")
    .replace(/^\d+[a-z]?[\s.-]+/, "")
    .replace(/^(Q\d+\s+)+/, "")
    .replace(/^Kapitel\s+\d+\s*[·:–-]\s*/i, "")
    .replace(/\s+notes$/i, "")
    .replace(/\s+(WS|SS|WiSe|SoSe)\s?\d{2,4}([-/]?\d{2})?$/i, "")
    .replace(/\s*\([^)]*\)$/, "")
    .trim();
  return cleaned || name.trim();
}

function prettyTag(segment: string): string {
  const text = cleanName(segment.replace(/-/g, " "));
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "");
const parentName = (path: string) => path.split("/").at(-2) ?? "";
const isQuiz = (path: string) => path.startsWith("_System/Quiz/");

function chapterName(deckPath: string, paths: Set<string>): string {
  const all = [...paths];
  const first = all[0]!;
  if (all.length === 1) {
    const quiz = /^Quiz[\s_]+(.+)$/.exec(baseName(first));
    return quiz ? `Quiz: ${cleanName(quiz[1]!)}` : cleanName(baseName(first));
  }
  const folder = parentName(first);
  if (folder !== "" && all.every((p) => parentName(p) === folder)) return cleanName(folder);
  return prettyTag(deckPath.split("/").at(-1)!);
}

// --- Grouping ---

/** The question's deepest deck; the first one if several are equally deep. */
function deckOf(paths: string[]): string {
  return paths.reduce((best, p) => (p.split("/").length > best.split("/").length ? p : best), paths[0] ?? "");
}

type Draft = { key: string; folder: string | null; fallback: string; areas: Set<string>; decks: Map<string, CardRef[]> };

const collator = new Intl.Collator("de", { numeric: true });

function chaptersOf(decks: Map<string, CardRef[]>): Chapter[] {
  const sorted = [...decks]
    .map(([key, cards]) => {
      const paths = new Set(cards.map((c) => c.path.normalize("NFC")));
      const number = /^\d+/.exec(key.split("/").at(-1)!);
      const named = paths.size === 1 ? /(?:^|[\s_])Kapitel[\s_]+(\d+)/i.exec(baseName([...paths][0]!)) : null;
      return {
        name: chapterName(key, paths),
        key,
        cards,
        number: number ? Number(number[0]) : Infinity,
        named: named ? Number(named[1]) : null,
        quiz: [...paths].every(isQuiz),
      };
    })
    .sort(
      (a, b) =>
        (a.number === b.number ? 0 : a.number - b.number) ||
        Number(a.quiz) - Number(b.quiz) ||
        collator.compare(a.name, b.name),
    );
  // "10 Kapitel 9 · …" is chapter 9: where files name their chapter, the file number is only the order.
  const useNamed = sorted.some((c) => c.named !== null);
  return sorted.map(({ key, name, number, named, quiz, cards }) => ({
    key,
    name,
    number: useNamed ? named : Number.isFinite(number) ? number : null,
    quiz,
    cards,
  }));
}

/** A row of the chapter list: the study cards, and below them the quiz on the same chapter. */
export type ChapterGroup = { chapter: Chapter; quiz: Chapter | null };

/** Puts a quiz below the study chapter with its number; without a clear match it stands alone. */
export function groupChapters(chapters: Chapter[]): ChapterGroup[] {
  const only = (quiz: boolean, number: number | null) => {
    const found = number === null ? [] : chapters.filter((c) => c.quiz === quiz && c.number === number);
    return found.length === 1 ? found[0]! : null;
  };
  const partner = (c: Chapter) => (only(c.quiz, c.number) === c ? only(!c.quiz, c.number) : null);
  return chapters
    .filter((c) => !c.quiz || partner(c) === null)
    .map((c) => ({ chapter: c, quiz: c.quiz ? null : partner(c) }));
}

/** All subjects with cards, by name; chapters by lecture number, study cards before the quiz. */
export function buildSubjects(notes: ParsedNote[], overviews: Overviews): Subject[] {
  const infos = new Map<string, { area: string; info: SubjectInfo }>();
  for (const [path, info] of Object.entries(overviews)) {
    const match = OVERVIEW.exec(path.normalize("NFC"));
    // A subject in both places is an active one.
    if (match && (match[1] === "Fächer" || !infos.has(match[2]!))) infos.set(match[2]!, { area: match[1]!, info });
  }

  const drafts = new Map<string, Draft>();
  for (const ref of cardRefs(notes)) {
    const deck = deckOf(ref.question.deckPaths);
    const match = SUBJECT_FOLDER.exec(ref.path.normalize("NFC"));
    const tag = deck.split("/");
    const group = tag[1] ?? tag[0]!;
    const key = match ? match[2]! : `#${group}`;
    let draft = drafts.get(key);
    if (!draft) {
      draft = { key, folder: match ? match[2]! : null, fallback: prettyTag(group) || "Ohne Stapel", areas: new Set(), decks: new Map() };
      drafts.set(key, draft);
    }
    if (match) draft.areas.add(match[1]!);
    const cards = draft.decks.get(deck);
    if (cards) cards.push(ref);
    else draft.decks.set(deck, [ref]);
  }

  return [...drafts.values()]
    .map((draft): Subject => {
      const found = draft.folder === null ? undefined : infos.get(draft.folder);
      const folderName = draft.folder ?? draft.fallback;
      const inArchive = draft.areas.has("Archiv") || found?.area === "Archiv";
      return {
        key: draft.key,
        name: found?.info.short ?? folderName,
        title: found?.info.title ?? folderName,
        exam: found?.info.exam ?? null,
        archived: inArchive && !draft.areas.has("Fächer") && found?.area !== "Fächer",
        chapters: chaptersOf(draft.decks),
      };
    })
    .sort((a, b) => collator.compare(a.name, b.name));
}
