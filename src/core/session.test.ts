import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Clock } from "./clock";
import { parseNote, type ParsedNote } from "./parser";
import { buttonLabels, DueHistogram, nextSchedule, Response as Rating } from "./scheduler";
import { applyQueueLocally, buildDeckTree, cardRefs, Session, type DeckNode } from "./session";
import { parseSettings, type SrSettings } from "./settings";
import { applyReviews, reviewQuestionText, type PendingReview } from "./writer";

const TODAY = "2026-12-17";
const settings = (over: Partial<SrSettings> = {}): SrSettings => ({ ...parseSettings("{}").settings, ...over });

/** A clock that can be moved forward, like the system clock over midnight. */
class TestClock implements Clock {
  private time: Date;
  constructor(local: string) {
    this.time = new Date(local); // no "Z": local time
  }
  now(): Date {
    return new Date(this.time);
  }
  advance(ms: number): void {
    this.time = new Date(this.time.getTime() + ms);
  }
}
const at10 = () => new TestClock(`${TODAY}T10:00:00`);

// Schedules relative to TODAY.
const OVERDUE = "!2026-12-10,3,250";
const DUE_TODAY = "!2026-12-17,3,250";
const LATER = "!2026-12-20,3,250";

/** A basic card "front::back", with its SR comment on the next line if scheduled. */
const card = (front: string, schedule?: string) =>
  `${front}::Antwort ${front}` + (schedule ? `\n<!--SR:${schedule}-->` : "");
/** Note text with one deck tag line (e.g. "a/x" → deck "flashcards/a/x"). */
const noteText = (deck: string, ...cards: string[]) => `#flashcards/${deck}\n\n${cards.join("\n\n")}\n`;
const note = (path: string, deck: string, ...cards: string[]): ParsedNote =>
  parseNote(path, noteText(deck, ...cards), settings());

/** A session over a deck and its subdecks (null: everything), due cards first, in file order. */
function open(notes: ParsedNote[], deck: string | null, s: SrSettings, clock: Clock): Session {
  const refs = cardRefs(notes).filter(
    ({ question }) => deck === null || question.deckPaths.some((p) => p === deck || p.startsWith(`${deck}/`)),
  );
  const ordered = [...refs.filter((r) => r.card.schedule !== null), ...refs.filter((r) => r.card.schedule === null)];
  return new Session(notes, ordered.map((r) => r.id), s, clock);
}

const fronts = (session: Session) => {
  const out: string[] = [];
  for (let ref = session.current(); ref !== null; ref = session.current()) {
    out.push(ref.card.front);
    session.answer(Rating.Good);
  }
  return out;
};

const flatten = (nodes: DeckNode[]): Array<{ path: string; total: number; due: number; new: number }> =>
  nodes.flatMap((n) => [{ path: n.path, total: n.total, due: n.due, new: n.new }, ...flatten(n.children)]);

describe("buildDeckTree", () => {
  it("zählt je Stapel einmal, auch wenn zwei Stapelpfade einer Frage denselben Vorfahren haben", () => {
    const both = parseNote(
      "Beide.md",
      "---\ntags: [flashcards/a/x, flashcards/a]\n---\n\n" + card("Beide", OVERDUE) + "\n",
      settings(),
    );
    expect(both.questions[0]!.deckPaths).toEqual(["flashcards/a/x", "flashcards/a"]);
    const notes = [
      note("B.md", "b", card("B1"), card("B2", LATER)),
      note("A.md", "a", card("A1", DUE_TODAY), card("A2")),
      both,
    ];
    expect(flatten(buildDeckTree(notes, TODAY))).toEqual([
      { path: "flashcards", total: 5, due: 2, new: 2 },
      { path: "flashcards/a", total: 3, due: 2, new: 1 },
      { path: "flashcards/a/x", total: 1, due: 1, new: 0 },
      { path: "flashcards/b", total: 2, due: 0, new: 1 },
    ]);
  });

  it("Name, Pfad und Kinder; Unterstapel nach Namen sortiert", () => {
    const tree = buildDeckTree([note("1.md", "z", card("Z")), note("2.md", "m/k", card("K"))], TODAY);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.name).toBe("flashcards");
    expect(tree[0]!.children.map((c) => [c.name, c.path])).toEqual([
      ["m", "flashcards/m"],
      ["z", "flashcards/z"],
    ]);
    expect(tree[0]!.children[0]!.children.map((c) => c.path)).toEqual(["flashcards/m/k"]);
  });

  it("fällig ist, was bis einschließlich heute fällig ist", () => {
    const notes = [note("A.md", "a", card("A1", DUE_TODAY), card("A2", "!2026-12-18,3,250"))];
    expect(flatten(buildDeckTree(notes, TODAY))[0]).toMatchObject({ due: 1 });
    expect(flatten(buildDeckTree(notes, "2026-12-18"))[0]).toMatchObject({ due: 2 });
  });
});

type Reference = {
  today: string;
  files: Array<{ path: string }>;
  deckTree: Array<{ path: string; total: number; due: number; new: number }>;
};
const privateDir = new URL("../../fixtures/private/", import.meta.url);
const referenceFile = new URL("reference.json", privateDir);
const dataJsonFile = new URL("vault/.obsidian/plugins/obsidian-spaced-repetition/data.json", privateDir);

describe.skipIf(!existsSync(referenceFile) || !existsSync(dataJsonFile))("buildDeckTree gegen die Referenz des Plugins", () => {
  it("total, fällig und neu je Stapel wie im Plugin", () => {
    const reference: Reference = JSON.parse(readFileSync(referenceFile, "utf8"));
    const s = parseSettings(readFileSync(dataJsonFile, "utf8")).settings;
    const notes = reference.files.map((file) =>
      parseNote(file.path, readFileSync(new URL(`vault/${encodeURI(file.path)}`, privateDir), "utf8"), s),
    );
    expect(flatten(buildDeckTree(notes, reference.today))).toEqual(reference.deckTree);
  });
});

describe("Session: Auswahl und Reihenfolge", () => {
  const notes = [
    note("A.md", "a", card("N1"), card("D1", OVERDUE), card("N2"), card("D2", DUE_TODAY), card("L1", LATER)),
    note("B.md", "b", card("B1")),
  ];
  const id = (front: string) => cardRefs(notes).find((r) => r.card.front === front)!.id;

  it("zeigt genau die genannten Karten in der genannten Reihenfolge", () => {
    expect(fronts(new Session(notes, ["B1", "D2", "N1"].map(id), settings(), at10()))).toEqual(["B1", "D2", "N1"]);
  });

  it("lässt nicht fällige, doppelte und nicht mehr vorhandene Karten weg", () => {
    const session = new Session(notes, [id("L1"), id("D1"), id("D1"), "gibt es nicht"], settings(), at10());
    expect(session.progress()).toEqual({ done: 0, total: 1 });
    expect(fronts(session)).toEqual(["D1"]);
  });

  it("die Kennung einer Karte bleibt gleich, wenn sie einen Lernstand bekommt; doppelte Fragen haben eigene", () => {
    const ids = (text: string) => cardRefs([parseNote("A.md", text, settings())]).map((r) => r.id);
    expect(ids(noteText("a", card("X")))).toEqual(ids(noteText("a", card("X", OVERDUE))));
    expect(new Set(ids(noteText("a", card("X"), card("X")))).size).toBe(2);
  });
});

describe("Session: Bewertungen", () => {
  it("answer liefert ein PendingReview mit dem Kommentar vor der Bewertung", () => {
    const clock = at10();
    const notes = [note("Ordner/A.md", "a", card("D1", OVERDUE), card("N1"))];
    const s = settings();
    const session = open(notes, null, s, clock);
    const ref = session.current()!;
    expect(ref.path).toBe("Ordner/A.md");
    expect(ref.card.front).toBe("D1");
    const expected = nextSchedule(
      { due: "2026-12-10", interval: 3, ease: 250 },
      Rating.Good,
      TODAY,
      s,
      DueHistogram.fromSchedules([{ due: "2026-12-10", interval: 3, ease: 250 }], TODAY),
    );

    const r = session.answer(Rating.Good);
    expect(r).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
      path: "Ordner/A.md",
      questionText: "D1::Antwort D1",
      cardIndex: 0,
      seenComment: "<!--SR:!2026-12-10,3,250-->",
      newSchedule: expected,
      reviewedAt: clock.now().toISOString(),
    });
    // 3 × 2.5 = 7.5, rounded to 8 by load balancing; no other card near day 8.
    expect(r.newSchedule).toEqual({ due: "2026-12-25", interval: 8, ease: 250 });

    clock.advance(1000);
    const r2 = session.answer(Rating.Easy);
    expect(r2.id).not.toBe(r.id);
    expect(r2.seenComment).toBeNull();
    expect(r2.questionText).toBe(reviewQuestionText("N1::Antwort N1"));
    expect(r2.reviewedAt).toBe(clock.now().toISOString());
    expect(session.current()).toBeNull();
  });

  it("die Sitzung verändert die übergebenen Notizen nicht", () => {
    const notes = [note("A.md", "a", card("D1", OVERDUE))];
    const before = JSON.stringify(notes);
    open(notes, null, settings(), at10()).answer(Rating.Good);
    expect(JSON.stringify(notes)).toBe(before);
  });

  it("eine zweite Bewertung derselben Frage sieht den neuen Kommentar", () => {
    const text = noteText("a", "Die ==Sonne== ist ein ==Stern==.");
    const s = settings();
    const session = open([parseNote("A.md", text, s)], null, s, at10());
    const r1 = session.answer(Rating.Good);
    expect(r1.cardIndex).toBe(0);
    expect(r1.seenComment).toBeNull();
    const ref = session.current()!;
    expect(ref.card.index).toBe(1);
    expect(ref.question.srComment).toBe("<!--SR:!2026-12-20,3,250!2000-01-01,1,250-->");
    expect(ref.question.cards[0]!.schedule).toEqual(r1.newSchedule);
    const r2 = session.answer(Rating.Hard);
    expect(r2.cardIndex).toBe(1);
    expect(r2.seenComment).toBe("<!--SR:!2026-12-20,3,250!2000-01-01,1,250-->");

    // The writer accepts both, in order.
    const result = applyReviews(text, [r1, r2], s);
    expect(result.applied).toEqual([r1.id, r2.id]);
    expect(result.text).toContain("<!--SR:!2026-12-20,3,250!2026-12-18,1,230-->");
  });

  it("nach Again kommt die Karte am Ende der Sitzung wieder, mit dem Kommentar nach Again", () => {
    const text = noteText("a", card("D1", OVERDUE), card("D2", OVERDUE), card("N1"));
    const s = settings();
    const clock = at10();
    const session = open([parseNote("A.md", text, s)], null, s, clock);
    expect(session.progress()).toEqual({ done: 0, total: 3 });

    const r1 = session.answer(Rating.Again);
    expect(r1.newSchedule).toEqual({ due: TODAY, interval: 0, ease: 230 });
    expect(r1.seenComment).toBe("<!--SR:!2026-12-10,3,250-->");
    expect(session.progress()).toEqual({ done: 0, total: 3 });
    const reviews = [r1];
    const order: string[] = [];
    for (let ref = session.current(); ref !== null && ref.card.front !== "D1"; ref = session.current()) {
      order.push(ref.card.front);
      clock.advance(1000);
      reviews.push(session.answer(Rating.Good));
    }
    expect(order).toEqual(["D2", "N1"]);
    expect(session.current()!.card.front).toBe("D1");
    expect(session.progress()).toEqual({ done: 2, total: 3 });

    clock.advance(1000);
    const again = session.answer(Rating.Good);
    expect(again.seenComment).toBe("<!--SR:!2026-12-17,0,230-->");
    expect(again.newSchedule).toEqual({ due: "2026-12-19", interval: 2, ease: 230 });
    expect(session.current()).toBeNull();
    expect(session.progress()).toEqual({ done: 3, total: 3 });

    const result = applyReviews(text, [...reviews, again], s);
    expect(result.dropped).toEqual([]);
    expect(result.text).toContain("D1::Antwort D1\n<!--SR:!2026-12-19,2,230-->");
  });

  it("zweimal Again: die Karte kommt erneut ans Ende", () => {
    const notes = [note("A.md", "a", card("D1", OVERDUE), card("D2", OVERDUE))];
    const session = open(notes, null, settings(), at10());
    session.answer(Rating.Again); // D1
    expect(session.current()!.card.front).toBe("D2");
    session.answer(Rating.Again); // D2
    expect(session.current()!.card.front).toBe("D1");
    session.answer(Rating.Again); // D1 again
    expect(session.current()!.card.front).toBe("D2");
    session.answer(Rating.Good);
    expect(session.current()!.card.front).toBe("D1");
    session.answer(Rating.Good);
    expect(session.current()).toBeNull();
  });

  it("progress zählt eine Karte erst, wenn sie die Sitzung verlässt", () => {
    const notes = [note("A.md", "a", card("N1"), card("D1", OVERDUE), card("N2"), card("L1", LATER))];
    const session = open(notes, null, settings(), at10());
    expect(session.progress()).toEqual({ done: 0, total: 3 });
    session.answer(Rating.Good);
    expect(session.progress()).toEqual({ done: 1, total: 3 });
    session.answer(Rating.Again); // N1 becomes a scheduled card that is due again today
    expect(session.progress()).toEqual({ done: 1, total: 3 });
  });

  it("ohne Karte: current ist null, labels und answer werfen", () => {
    const session = open([], null, settings(), at10());
    expect(session.current()).toBeNull();
    expect(() => session.labels()).toThrow();
    expect(() => session.answer(Rating.Good)).toThrow();
  });
});

describe("Session: letzte Karte zurückholen", () => {
  const text = noteText("a", card("D1", OVERDUE), "Die ==Sonne== ist ein ==Stern==.", card("N1"));
  const s = settings();
  const start = (clock: Clock = at10()) => open([parseNote("A.md", text, s)], null, s, clock);

  it.each([Rating.Good, Rating.Again])("stellt nach Bewertung %s alles wieder her und plant dann gleich", (r) => {
    const session = start();
    const fresh = start();
    expect(session.lastStep()).toBeNull();
    const review = session.answer(r);
    expect(session.lastStep()).toEqual({ reviewId: review.id });
    session.undo();
    expect(session.lastStep()).toBeNull();
    expect(session.current()).toEqual(fresh.current());
    expect(session.progress()).toEqual(fresh.progress());
    expect(session.labels()).toEqual(fresh.labels());
    // From here on both sessions behave the same: order, comments and load balancing.
    for (let i = 0; i < 4; i++) {
      const a = session.answer(Rating.Good);
      const b = fresh.answer(Rating.Good);
      expect({ ...a, id: "", reviewedAt: "" }).toEqual({ ...b, id: "", reviewedAt: "" });
    }
    expect(session.current()).toBeNull();
  });

  it("geht nur einen Schritt weit", () => {
    const session = start();
    session.answer(Rating.Good);
    session.answer(Rating.Good);
    session.undo();
    expect(session.progress()).toEqual({ done: 1, total: 4 });
    expect(() => session.undo()).toThrow();
  });

  it("holt auch die letzte Karte der Sitzung und verdeckte Geschwister zurück", () => {
    const bury = settings({ burySiblingCards: true });
    const session = open([parseNote("A.md", noteText("a", "Die ==Sonne== ist ein ==Stern==."), bury)], null, bury, at10());
    session.answer(Rating.Good);
    expect(session.current()).toBeNull();
    session.undo();
    expect(session.progress()).toEqual({ done: 0, total: 2 });
    expect(session.current()!.card.index).toBe(0);
  });

  it("bewerten, zurückholen, neu bewerten ergibt genau einen Kommentar mit der zweiten Bewertung", () => {
    const session = start();
    session.answer(Rating.Easy);
    session.undo();
    const second = session.answer(Rating.Hard);
    const result = applyReviews(text, [second], s);
    expect(result.dropped).toEqual([]);
    expect(result.text.match(/<!--SR:/g)).toHaveLength(1);
    expect(result.text).toContain(`<!--SR:!${second.newSchedule.due},${second.newSchedule.interval},${second.newSchedule.ease}-->`);
  });
});

describe("Session: Üben", () => {
  const notes = [note("K.md", "a", card("Fällig", OVERDUE), card("Später", LATER), card("Neu"))];
  const all = cardRefs(notes).map((r) => r.id);
  const practice = () => new Session(notes, all, settings(), at10(), true);

  it("nimmt auch nicht fällige Karten auf und kennzeichnet nur sie", () => {
    const session = practice();
    expect(session.progress().total).toBe(3);
    expect(session.practised).toBe(1);
    expect(cardRefs(notes).map((r) => session.isEarly(r))).toEqual([false, true, false]);
  });

  it("practise lässt Lernstand und Kommentar stehen; nicht gewusst kommt am Ende wieder", () => {
    const session = practice();
    session.answer(Rating.Good);
    const before = structuredClone(session.current()!);
    session.practise(false);
    expect(session.progress().done).toBe(1);
    expect(session.current()!.card.front).toBe("Neu");
    session.answer(Rating.Good);
    expect(session.current()!).toEqual(before);
    session.practise(true);
    expect(session.current()).toBeNull();
  });

  it("eine geübte Karte lässt sich zurückholen", () => {
    const session = practice();
    session.answer(Rating.Good);
    session.practise(true);
    expect(session.lastStep()).toEqual({ reviewId: null });
    session.undo();
    expect(session.current()!.card.front).toBe("Später");
    expect(session.progress().done).toBe(1);
    expect(session.lastStep()).toBeNull();
  });
});

describe("Session: Geschwisterkarten", () => {
  const text = noteText("a", "Die ==Sonne== ist ein ==Stern==.", card("N1"));

  it("ohne burySiblingCards kommen beide Lückentextkarten", () => {
    const s = settings({ burySiblingCards: false });
    const session = open([parseNote("A.md", text, s)], null, s, at10());
    expect(fronts(session)).toHaveLength(3);
  });

  it("mit burySiblingCards fällt die Geschwisterkarte nach der Bewertung weg", () => {
    const s = settings({ burySiblingCards: true });
    const session = open([parseNote("A.md", text, s)], null, s, at10());
    expect(session.progress()).toEqual({ done: 0, total: 3 });
    session.answer(Rating.Good);
    expect(session.progress()).toEqual({ done: 2, total: 3 });
    expect(session.current()!.card.front).toBe("N1");
  });

  it("mit burySiblingCards und Again: Geschwister fallen weg, die Karte selbst kommt wieder", () => {
    const s = settings({ burySiblingCards: true });
    const session = open([parseNote("A.md", text, s)], null, s, at10());
    session.answer(Rating.Again);
    expect(session.progress()).toEqual({ done: 1, total: 3 });
    expect(session.current()!.card.front).toBe("N1");
    session.answer(Rating.Good);
    expect(session.current()!.card.index).toBe(0);
    expect(session.current()!.card.front).toContain("Stern");
  });
});

describe("Session: Lastausgleich mit allen Karten", () => {
  /** Scheduled cards in deck "voll", due on the given dates. */
  const busy = (counts: Record<string, number>) =>
    note(
      "Voll.md",
      "voll",
      ...Object.entries(counts).flatMap(([due, n]) =>
        Array.from({ length: n }, (_, i) => card(`V ${due} ${i}`, `!${due},20,250`)),
      ),
    );
  const overdue = "!2026-12-13,10,250"; // Good → 25 days without load balancing

  it("das Histogramm enthält auch Karten anderer Stapel", () => {
    const notes = [busy({ "2027-01-10": 2, "2027-01-11": 5, "2027-01-12": 3 }), note("B.md", "b", card("X", overdue))];
    const s = settings();
    const session = open(notes, "flashcards/b", s, at10());
    expect(session.labels()).toEqual({
      [Rating.Easy]: expect.any(String),
      [Rating.Good]: "24 Tage",
      [Rating.Hard]: "5 Tage",
      [Rating.Again]: "1 Minute",
    });
    expect(session.answer(Rating.Good).newSchedule).toEqual({ due: "2027-01-10", interval: 24, ease: 250 });

    // Without the other deck there is nothing to balance against.
    const alone = open([notes[1]!], "flashcards/b", s, at10());
    expect(alone.answer(Rating.Good).newSchedule.interval).toBe(25);
  });

  it("labels entsprechen buttonLabels mit dem Histogramm aller Karten", () => {
    const notes = [busy({ "2027-01-10": 2, "2027-01-11": 5 }), note("B.md", "b", card("X", overdue))];
    const s = settings();
    const session = open(notes, "flashcards/b", s, at10());
    const all = notes.flatMap((n) => n.questions.flatMap((q) => q.cards.map((c) => c.schedule)));
    expect(session.labels()).toEqual(
      buttonLabels({ due: "2026-12-13", interval: 10, ease: 250 }, TODAY, s, DueHistogram.fromSchedules(all, TODAY)),
    );
  });

  it("nach einer Bewertung zählt das Histogramm die neue Fälligkeit mit", () => {
    const notes = [
      busy({ "2027-01-10": 2, "2027-01-11": 2, "2027-01-12": 3 }),
      note("B.md", "b", card("X", overdue), card("Y", overdue)),
    ];
    const session = open(notes, "flashcards/b", settings(), at10());
    // Day 24 is not less used than 25, so X stays at 25; then 25 is fuller and Y moves to 24.
    expect(session.answer(Rating.Good).newSchedule.interval).toBe(25);
    expect(session.answer(Rating.Good).newSchedule.interval).toBe(24);
  });
});

describe("Session: Tageswechsel (Review Focus 5)", () => {
  it("dayChanged wird über Mitternacht wahr", () => {
    const clock = new TestClock(`${TODAY}T23:59:30`);
    const session = open([], null, settings(), clock);
    expect(session.dayChanged()).toBe(false);
    clock.advance(20_000);
    expect(session.dayChanged()).toBe(false);
    clock.advance(20_000);
    expect(session.dayChanged()).toBe(true);
  });

  it("mit startOfDay zählt die eigene Tagesgrenze, nicht Mitternacht", () => {
    const s = settings({ startOfDay: "04:30:15" });
    const clock = new TestClock(`${TODAY}T23:59:00`);
    const session = open([], null, s, clock);
    clock.advance(2 * 60_000); // 00:01 next day: still the same plugin day
    expect(session.dayChanged()).toBe(false);
    clock.advance(4.5 * 3600_000); // 04:31
    expect(session.dayChanged()).toBe(true);
  });

  it("nach Mitternacht rechnet answer mit dem neuen Tag", () => {
    const clock = new TestClock(`${TODAY}T23:59:00`);
    const session = open([note("A.md", "a", card("N1"))], null, settings(), clock);
    clock.advance(2 * 60_000);
    expect(session.dayChanged()).toBe(true);
    expect(session.answer(Rating.Good).newSchedule).toEqual({ due: "2026-12-21", interval: 3, ease: 250 });
  });
});

describe("applyQueueLocally", () => {
  const s = settings();
  const textA = noteText("a", card("D1", OVERDUE), "Die ==Sonne== ist ein ==Stern==.\n<!--SR:" + OVERDUE + OVERDUE + "-->");
  const textB = noteText("b", card("B1", OVERDUE));
  const files = [
    { path: "A.md", text: textA },
    { path: "B.md", text: textB },
  ];

  it("ohne Warteschlange: dieselben Notizen wie parseNote", () => {
    expect(applyQueueLocally(files, [], s)).toEqual(files.map((f) => parseNote(f.path, f.text, s)));
  });

  it("eine bewertete Karte aus der Warteschlange ist danach nicht mehr fällig", () => {
    const first = open(applyQueueLocally(files, [], s), "flashcards/a", s, at10());
    expect(first.progress()).toEqual({ done: 0, total: 3 });
    expect(first.current()!.card.front).toBe("D1");
    const queue: PendingReview[] = [first.answer(Rating.Good)];

    const notes = applyQueueLocally(files, queue, s);
    expect(flatten(buildDeckTree(notes, TODAY))).toEqual([
      { path: "flashcards", total: 4, due: 3, new: 0 },
      { path: "flashcards/a", total: 3, due: 2, new: 0 },
      { path: "flashcards/b", total: 1, due: 1, new: 0 },
    ]);
    const restarted = open(notes, "flashcards/a", s, at10());
    expect(restarted.progress()).toEqual({ done: 0, total: 2 });
    expect(restarted.current()!.card.front).not.toBe("D1");
  });

  it("nach einem Neustart sieht die nächste Bewertung derselben Frage den Kommentar im überlagerten Text", () => {
    const first = open(applyQueueLocally(files, [], s), "flashcards/a", s, at10());
    first.answer(Rating.Good); // D1
    const r1 = first.answer(Rating.Good); // cloze card 0
    expect(r1.cardIndex).toBe(0);
    const queue = [r1];

    const notes = applyQueueLocally(files, queue, s);
    const overlaid = applyReviews(textA, queue, s).text;
    // Good gives 8 days, but D1 already took day 8, so load balancing picks day 7.
    const comment = "<!--SR:!2026-12-24,7,250" + OVERDUE + "-->";
    expect(overlaid).toContain(comment);

    const restarted = open(notes, "flashcards/a", s, at10());
    expect(restarted.current()!.card.front).toBe("D1"); // D1 is not in the queue, so still due
    restarted.answer(Rating.Good);
    expect(restarted.current()!.card.index).toBe(1);
    const r2 = restarted.answer(Rating.Good);
    expect(r2.seenComment).toBe(comment);
    expect(applyReviews(textA, [r1, r2], s).applied).toEqual([r1.id, r2.id]);
  });

  it("verworfene Bewertungen werden ignoriert; Dateien ohne Bewertung bleiben unverändert", () => {
    const stale: PendingReview = {
      id: "x",
      path: "B.md",
      questionText: "B1::Antwort B1",
      cardIndex: 0,
      seenComment: "<!--SR:!2026-01-01,1,250-->",
      newSchedule: { due: "2027-01-01", interval: 15, ease: 250 },
      reviewedAt: "2026-12-17T09:00:00.000Z",
    };
    const other: PendingReview = { ...stale, id: "y", path: "Fehlt.md" };
    expect(applyQueueLocally(files, [stale, other], s)).toEqual(files.map((f) => parseNote(f.path, f.text, s)));
  });
});
