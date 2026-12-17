import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseNote } from "./parser";
import { parseSettings, type SrSettings } from "./settings";
import { applyReviews, commentAfterReview, reviewQuestionText, type PendingReview } from "./writer";

const defaults = (over: Partial<SrSettings> = {}): SrSettings => ({ ...parseSettings("{}").settings, ...over });
const PATH = "Ordner/Notiz.md";

let nextId = 0;
const review = (over: Partial<PendingReview> & Pick<PendingReview, "questionText">): PendingReview => ({
  id: `r${++nextId}`,
  path: PATH,
  cardIndex: 0,
  seenComment: null,
  newSchedule: { due: "2026-12-20", interval: 3, ease: 250 },
  reviewedAt: `2026-12-17T10:00:${String(nextId % 60).padStart(2, "0")}.000Z`,
  ...over,
});

const bytes = (text: string) => Buffer.from(text, "utf8");
const expectSameBytes = (actual: string, expected: string) => expect(bytes(actual).equals(bytes(expected))).toBe(true);

/** Three multi-line cards with callouts; card 2 has hard-break spaces, also on its last line. */
const threeCardLines = [
  "---",
  "tags: [flashcards]",
  "---",
  "",
  "Welche Farbe hat der Himmel auf Zyx?",
  "?",
  "Grün",
  "> [!note]- Mehr dazu",
  "> Wegen der Algen in der Luft.",
  "",
  "Wie viele Monde hat Zyx?",
  "?",
  "Drei  ",
  "> [!tip]- Merkhilfe",
  "> Einer pro Jahreszeit, außer im Winter.  ",
  "",
  "Wie heißt die Hauptstadt von Zyx?",
  "?",
  "Quorr",
  "",
];
const card2Text = "Wie viele Monde hat Zyx?\n?\nDrei\n> [!tip]- Merkhilfe\n> Einer pro Jahreszeit, außer im Winter.";
const card2LastLine = 14;

/** `lines` with `line` inserted after index `after`, joined with `eol`. */
const withLineAfter = (lines: string[], after: number, line: string, eol = "\n") =>
  [...lines.slice(0, after + 1), line, ...lines.slice(after + 1)].join(eol);

describe("applyReviews: neue SR-Kommentare", () => {
  it("fügt bei Karte 2 genau eine Zeile nach ihrer letzten Zeile ein, alle anderen Bytes bleiben", () => {
    const original = threeCardLines.join("\n");
    const r = review({ questionText: card2Text });
    const result = applyReviews(original, [r], defaults());
    expect(result.applied).toEqual([r.id]);
    expect(result.dropped).toEqual([]);
    expectSameBytes(result.text, withLineAfter(threeCardLines, card2LastLine, "<!--SR:!2026-12-20,3,250-->"));
  });

  it("CRLF: die neue Zeile endet auf \\r\\n, alle anderen Bytes bleiben", () => {
    const original = threeCardLines.join("\r\n");
    const result = applyReviews(original, [review({ questionText: card2Text })], defaults());
    expectSameBytes(result.text, withLineAfter(threeCardLines, card2LastLine, "<!--SR:!2026-12-20,3,250-->", "\r\n"));
  });

  it("BOM bleibt erhalten", () => {
    const original = "\uFEFF" + threeCardLines.join("\n");
    const result = applyReviews(original, [review({ questionText: card2Text })], defaults());
    expectSameBytes(
      result.text,
      "\uFEFF" + withLineAfter(threeCardLines, card2LastLine, "<!--SR:!2026-12-20,3,250-->"),
    );
  });

  it("letzte Karte ohne Zeilenende am Dateiende: Kommentar kommt dahinter, ohne Zeilenende", () => {
    const lines = ["#flashcards", "", "Frage A", "?", "Antwort A"];
    const result = applyReviews(lines.join("\n"), [review({ questionText: "Frage A\n?\nAntwort A" })], defaults());
    expectSameBytes(result.text, lines.join("\n") + "\n<!--SR:!2026-12-20,3,250-->");
  });

  it("Leerzeilen am Dateiende bleiben", () => {
    const text = "#flashcards\n\nFrage A::Antwort A\n\n\n";
    const result = applyReviews(text, [review({ questionText: "Frage A::Antwort A" })], defaults());
    expectSameBytes(result.text, "#flashcards\n\nFrage A::Antwort A\n<!--SR:!2026-12-20,3,250-->\n\n\n");
  });

  it("Lückentext mit 2 Geschwistern: nur Index 1 bewertet", () => {
    const text = "#flashcards\n\nDie ==Hauptstadt== von ==Zyx==\n\nDanach::Text\n";
    const result = applyReviews(text, [review({ questionText: "Die ==Hauptstadt== von ==Zyx==", cardIndex: 1 })], defaults());
    expectSameBytes(
      result.text,
      "#flashcards\n\nDie ==Hauptstadt== von ==Zyx==\n<!--SR:!2000-01-01,1,250!2026-12-20,3,250-->\n\nDanach::Text\n",
    );
  });

  it("Geschwister ohne Lernstand bekommen baseEase aus den Einstellungen", () => {
    const text = "#flashcards\n\nOben:::Unten\n";
    const result = applyReviews(text, [review({ questionText: "Oben:::Unten" })], defaults({ baseEase: 230 }));
    expect(result.text).toBe("#flashcards\n\nOben:::Unten\n<!--SR:!2026-12-20,3,250!2000-01-01,1,230-->\n");
  });

  it("cardCommentOnSameLine: Kommentar auf derselben Zeile, Leerzeichen am Zeilenende bleiben dahinter", () => {
    const text = "#flashcards\n\nFrage\n?\nAntwort  \n";
    const result = applyReviews(text, [review({ questionText: "Frage\n?\nAntwort" })], defaults({ cardCommentOnSameLine: true }));
    expectSameBytes(result.text, "#flashcards\n\nFrage\n?\nAntwort <!--SR:!2026-12-20,3,250-->  \n");
  });

  it("cardCommentOnSameLine, aber Karte endet mit Code-Block: eigene Zeile", () => {
    const text = "#flashcards\n\nCode?\n?\n```\nx = 1\n```\n";
    const result = applyReviews(text, [review({ questionText: "Code?\n?\n```\nx = 1\n```" })], defaults({ cardCommentOnSameLine: true }));
    expectSameBytes(result.text, "#flashcards\n\nCode?\n?\n```\nx = 1\n```\n<!--SR:!2026-12-20,3,250-->\n");
  });

  it("Block-ID bleibt stehen; Kommentar auf eigener Zeile dahinter", () => {
    const text = "#flashcards\n\nFrage::Antwort ^abc-1\n";
    const result = applyReviews(text, [review({ questionText: "Frage::Antwort ^abc-1" })], defaults());
    expectSameBytes(result.text, "#flashcards\n\nFrage::Antwort ^abc-1\n<!--SR:!2026-12-20,3,250-->\n");
  });

  it("Block-ID mit cardCommentOnSameLine: Kommentar vor der Block-ID", () => {
    const text = "#flashcards\n\nFrage::Antwort ^abc-1\n";
    const result = applyReviews(text, [review({ questionText: "Frage::Antwort ^abc-1" })], defaults({ cardCommentOnSameLine: true }));
    expectSameBytes(result.text, "#flashcards\n\nFrage::Antwort <!--SR:!2026-12-20,3,250--> ^abc-1\n");
  });

  it("useCalloutsForSchedulingComments: Kommentar im card-metadata-Callout", () => {
    const text = "#flashcards\n\nFrage::Antwort\n\nNoch::Eine\n";
    const s = defaults({ useCalloutsForSchedulingComments: true });
    const result = applyReviews(text, [review({ questionText: "Frage::Antwort" })], s);
    expectSameBytes(
      result.text,
      "#flashcards\n\nFrage::Antwort\n> [!sr|card-metadata] \n>  <!--SR:!2026-12-20,3,250-->\n\nNoch::Eine\n",
    );
    const q = parseNote(PATH, result.text, s).questions[0]!;
    expect(q.cards[0]!.schedule).toEqual({ due: "2026-12-20", interval: 3, ease: 250 });
  });

  it("Lernstand ohne <!--SR: (!Datum,n,n im Text): Geschwister behalten ihn", () => {
    const text = "#flashcards\n\nOben:::Unten !2026-11-01,4,270\n";
    const questionText = "Oben:::Unten !2026-11-01,4,270";
    const before = parseNote(PATH, text, defaults()).questions[0]!;
    expect(before.srComment).toBeNull();
    const result = applyReviews(text, [review({ questionText, cardIndex: 1 })], defaults());
    expectSameBytes(result.text, text.replace(/\n$/, "\n<!--SR:!2026-11-01,4,270!2026-12-20,3,250-->\n"));
  });
});

describe("applyReviews: vorhandene SR-Kommentare", () => {
  const commented = withLineAfter(threeCardLines, card2LastLine, "<!--SR:!2026-12-10,1,230-->");

  it("ersetzt den Kommentar an seiner Stelle, statt ihn zu verdoppeln", () => {
    const result = applyReviews(commented, [review({ questionText: card2Text, seenComment: "<!--SR:!2026-12-10,1,230-->" })], defaults());
    expect(result.dropped).toEqual([]);
    expectSameBytes(result.text, withLineAfter(threeCardLines, card2LastLine, "<!--SR:!2026-12-20,3,250-->"));
    expect(result.text.match(/<!--SR:/g)).toHaveLength(1);
  });

  it("CRLF mit vorhandenem Kommentar: nur der Kommentar ändert sich", () => {
    const crlf = withLineAfter(threeCardLines, card2LastLine, "<!--SR:!2026-12-10,1,230-->", "\r\n");
    const result = applyReviews(crlf, [review({ questionText: card2Text, seenComment: "<!--SR:!2026-12-10,1,230-->" })], defaults());
    expectSameBytes(result.text, withLineAfter(threeCardLines, card2LastLine, "<!--SR:!2026-12-20,3,250-->", "\r\n"));
  });

  it("Kommentar auf derselben Zeile bleibt dort", () => {
    const text = "#flashcards\n\nFrage::Antwort <!--SR:!2026-12-01,2,250-->\n";
    const result = applyReviews(
      text,
      [review({ questionText: "Frage::Antwort", seenComment: "<!--SR:!2026-12-01,2,250-->" })],
      defaults(),
    );
    expectSameBytes(result.text, "#flashcards\n\nFrage::Antwort <!--SR:!2026-12-20,3,250-->\n");
  });

  it("ersetzt nur das Segment der bewerteten Karte, andere Segmente bleiben wörtlich", () => {
    const comment = "<!--SR:!2026-12-01,4,270!31-02-2026,5,260!2000-01-01,1,230-->";
    const text = `#flashcards\n\nA ==eins== B ==zwei== C ==drei==\n${comment}\n`;
    const result = applyReviews(
      text,
      [review({ questionText: "A ==eins== B ==zwei== C ==drei==", cardIndex: 0, seenComment: comment })],
      defaults(),
    );
    expectSameBytes(
      result.text,
      "#flashcards\n\nA ==eins== B ==zwei== C ==drei==\n<!--SR:!2026-12-20,3,250!31-02-2026,5,260!2000-01-01,1,230-->\n",
    );
  });

  it("zwei Bewertungen derselben Karte hintereinander (Again, dann Good): Stand nach Good", () => {
    const text = "#flashcards\n\nFrage::Antwort\n<!--SR:!2026-12-17,10,250-->\n";
    const again = review({
      questionText: "Frage::Antwort",
      seenComment: "<!--SR:!2026-12-17,10,250-->",
      newSchedule: { due: "2026-12-18", interval: 1, ease: 230 },
      reviewedAt: "2026-12-17T10:00:00.000Z",
    });
    const good = review({
      questionText: "Frage::Antwort",
      seenComment: "<!--SR:!2026-12-18,1,230-->",
      newSchedule: { due: "2026-12-20", interval: 3, ease: 230 },
      reviewedAt: "2026-12-17T10:05:00.000Z",
    });
    // Reihenfolge = reviewedAt, nicht die Reihenfolge im Array.
    const result = applyReviews(text, [good, again], defaults());
    expect(result.applied).toEqual([again.id, good.id]);
    expect(result.dropped).toEqual([]);
    expectSameBytes(result.text, "#flashcards\n\nFrage::Antwort\n<!--SR:!2026-12-20,3,230-->\n");
  });
});

describe("applyReviews: verworfene Bewertungen", () => {
  it("seenComment passt nicht → changed-elsewhere, Text unverändert", () => {
    const text = "#flashcards\n\nFrage::Antwort\n<!--SR:!2026-12-24,7,250-->\n";
    const r = review({ questionText: "Frage::Antwort", seenComment: "<!--SR:!2026-12-17,3,250-->" });
    const result = applyReviews(text, [r], defaults());
    expect(result).toEqual({ text, applied: [], dropped: [{ id: r.id, reason: "changed-elsewhere" }] });
  });

  it("seenComment gesetzt, aber Kommentar inzwischen gelöscht → changed-elsewhere", () => {
    const text = "#flashcards\n\nFrage::Antwort\n";
    const r = review({ questionText: "Frage::Antwort", seenComment: "<!--SR:!2026-12-17,3,250-->" });
    expect(applyReviews(text, [r], defaults()).dropped).toEqual([{ id: r.id, reason: "changed-elsewhere" }]);
  });

  it("Fragetext nicht mehr vorhanden → card-not-found", () => {
    const text = "#flashcards\n\nFrage::Neue Antwort\n";
    const r = review({ questionText: "Frage::Antwort" });
    expect(applyReviews(text, [r], defaults())).toEqual({
      text,
      applied: [],
      dropped: [{ id: r.id, reason: "card-not-found" }],
    });
  });

  it("Kartenindex außerhalb → card-not-found", () => {
    const text = "#flashcards\n\nFrage::Antwort\n";
    const r = review({ questionText: "Frage::Antwort", cardIndex: 1 });
    expect(applyReviews(text, [r], defaults()).dropped).toEqual([{ id: r.id, reason: "card-not-found" }]);
  });

  it("dieselbe Frage zweimal in der Datei → card-not-found statt raten", () => {
    const text = "#flashcards\n\nFrage::Antwort\n\nFrage::Antwort\n";
    const r = review({ questionText: "Frage::Antwort" });
    expect(applyReviews(text, [r], defaults())).toEqual({
      text,
      applied: [],
      dropped: [{ id: r.id, reason: "card-not-found" }],
    });
  });

  it("verworfene Bewertung hält die übrigen nicht auf", () => {
    const text = "#flashcards\n\nEins::1\n\nZwei::2\n";
    const bad = review({ questionText: "Drei::3" });
    const good = review({ questionText: "Zwei::2" });
    const result = applyReviews(text, [bad, good], defaults());
    expect(result.applied).toEqual([good.id]);
    expect(result.dropped).toEqual([{ id: bad.id, reason: "card-not-found" }]);
    expectSameBytes(result.text, "#flashcards\n\nEins::1\n\nZwei::2\n<!--SR:!2026-12-20,3,250-->\n");
  });
});

describe("reviewQuestionText", () => {
  it("entfernt den SR-Kommentar und den Zeilenumbruch davor", () => {
    expect(reviewQuestionText("Frage\n?\nAntwort\n<!--SR:!2026-12-20,3,250-->")).toBe("Frage\n?\nAntwort");
    expect(reviewQuestionText("Frage::Antwort <!--SR:!2026-12-20,3,250-->")).toBe("Frage::Antwort");
    expect(reviewQuestionText("Frage::Antwort")).toBe("Frage::Antwort");
  });
});

// Referenz: echte Notizen (nicht eingecheckt). Jede Datei der Referenz, eine Bewertung auf die erste Karte.
type Reference = { files: Array<{ path: string }> };
const privateDir = new URL("../../fixtures/private/", import.meta.url);
const referenceFile = new URL("reference.json", privateDir);
const dataJsonFile = new URL("vault/.obsidian/plugins/obsidian-spaced-repetition/data.json", privateDir);

describe.skipIf(!existsSync(referenceFile) || !existsSync(dataJsonFile))("applyReviews auf echten Notizen", () => {
  const reference: Reference = existsSync(referenceFile) ? JSON.parse(readFileSync(referenceFile, "utf8")) : { files: [] };
  const settings = existsSync(dataJsonFile) ? parseSettings(readFileSync(dataJsonFile, "utf8")).settings : defaults();
  const readVaultFile = (path: string) => readFileSync(new URL(`vault/${encodeURI(path)}`, privateDir), "utf8");
  const files = reference.files.filter((f) => parseNote(f.path, readVaultFile(f.path), settings).questions.length > 0);

  it("es gibt Dateien mit Karten", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files.map((f) => [f.path]))("%s", (path) => {
    const text = readVaultFile(path);
    const before = parseNote(path, text, settings).questions;
    const first = before[0]!;
    const newSchedule = { due: "2031-05-06", interval: 77, ease: 271 };
    const r = review({ path, questionText: reviewQuestionText(first.originalText), seenComment: first.srComment, newSchedule });
    const result = applyReviews(text, [r], settings);
    expect(result.dropped).toEqual([]);
    expect(result.applied).toEqual([r.id]);

    const after = parseNote(path, result.text, settings).questions;
    // Dieselben Karten (Vorder- und Rückseite, Stapel) …
    const shape = (qs: typeof before) =>
      qs.map((q) => ({ deckPaths: q.deckPaths, cards: q.cards.map((c) => ({ front: c.front, back: c.back })) }));
    expect(shape(after)).toEqual(shape(before));
    // … und nur die bewertete Karte hat den neuen Lernstand.
    expect(after[0]!.cards[0]!.schedule).toEqual(newSchedule);
    expect(after.slice(1).map((q) => q.cards)).toEqual(before.slice(1).map((q) => q.cards));
    expect(after[0]!.cards.slice(1)).toEqual(before[0]!.cards.slice(1));

    // Bytes außerhalb des SR-Kommentars bleiben gleich: Entfernt man die SR-Kommentar-Zeile(n), ist alles wie vorher.
    const strip = (t: string) => t.replace(/\r?\n<!--SR:[^\n]*-->(?=\r?\n|$)/g, "").replace(/ ?<!--SR:[^\n]*?-->/g, "");
    expectSameBytes(strip(result.text), strip(text));
  });
});

describe("commentAfterReview", () => {
  it("liefert genau den geschriebenen Kommentar, als seenComment einer zweiten Bewertung derselben Frage", () => {
    const s = defaults();
    const text = "#flashcards\n\nDie ==Sonne== ist ==heiß==\n<!--SR:!2026-12-24,7,250!2026-12-30,9,270-->\n";
    const question = parseNote(PATH, text, s).questions[0]!;
    const questionText = reviewQuestionText(question.originalText);
    const first = review({
      questionText,
      cardIndex: 0,
      seenComment: question.srComment,
      newSchedule: { due: "2027-01-10", interval: 17, ease: 250 },
      reviewedAt: "2026-12-17T10:00:00.000Z",
    });
    const second = review({
      questionText,
      cardIndex: 1,
      seenComment: commentAfterReview(question, 0, first.newSchedule, s),
      newSchedule: { due: "2027-01-20", interval: 27, ease: 270 },
      reviewedAt: "2026-12-17T10:01:00.000Z",
    });
    const result = applyReviews(text, [first, second], s);
    expect(result.dropped).toEqual([]);
    expect(result.applied).toEqual([first.id, second.id]);
    expectSameBytes(result.text, "#flashcards\n\nDie ==Sonne== ist ==heiß==\n<!--SR:!2027-01-10,17,250!2027-01-20,27,270-->\n");
  });
});

describe("applyReviews: Vorbedingung", () => {
  it("Bewertungen aus verschiedenen Dateien → Fehler statt falscher Datei", () => {
    const text = "#flashcards\n\nFrage::Antwort\n";
    const a = review({ questionText: "Frage::Antwort" });
    const b = review({ questionText: "Frage::Antwort", path: "Anderer/Ordner.md" });
    expect(() => applyReviews(text, [a, b], defaults())).toThrow();
  });
});
