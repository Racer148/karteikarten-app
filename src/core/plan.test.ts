import { describe, expect, it } from "vitest";
import { parseNote } from "./parser";
import { dailyNew, extraCards, orderCards, planDay, startDay } from "./plan";
import { cardId } from "./session";
import { parseSettings, type SrSettings } from "./settings";
import { buildSubjects, type Overviews, type Subject } from "./subjects";

const DAY = "2026-12-22";
const s = (over: Partial<SrSettings> = {}): SrSettings => ({ ...parseSettings("{}").settings, ...over });
const range = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

type Cards = Record<string, { due?: string[]; fresh?: string[]; later?: string[] }>;
/** Subjects with one chapter each. */
function subjects(cards: Cards, exams: Record<string, string> = {}): Subject[] {
  const text = (front: string, sr = "") => `${front}::Antwort${sr}`;
  const notes = Object.entries(cards).map(([name, c]) =>
    parseNote(
      `Fächer/${name}/K.md`,
      [
        `#flashcards/${name}`,
        ...(c.fresh ?? []).map((f) => text(f)),
        ...(c.due ?? []).map((f) => text(f, "\n<!--SR:!2026-12-20,3,250-->")),
        ...(c.later ?? []).map((f) => text(f, "\n<!--SR:!2027-01-20,3,250-->")),
      ].join("\n\n"),
      s(),
    ),
  );
  const overviews: Overviews = {};
  for (const [name, exam] of Object.entries(exams)) {
    overviews[`Fächer/${name}/_Übersicht.md`] = { exam, short: null, title: null };
  }
  return buildSubjects(notes, overviews);
}
const id = (subject: string, front: string) => cardId(`Fächer/${subject}/K.md`, `${front}::Antwort`, 0);
const fronts = (ids: string[]) => ids.map((x) => x.split("\0")[1]!.split("::")[0]);

describe("dailyNew", () => {
  it.each([
    [297, "2027-02-05", 8],
    [287, "2027-02-16", 6],
    [0, "2027-02-05", 0],
    // The last seven days: until the exam itself.
    [14, "2026-12-29", 2],
    [5, "2026-12-23", 5],
    [14, "2026-12-30", 14],
    // On the day, past, none.
    [14, DAY, 0],
    [14, "2026-07-23", 0],
    [14, null, 0],
  ])("%i neue, Prüfung %s → %i am Tag", (fresh, exam, expected) => {
    expect(dailyNew(fresh, DAY, exam)).toBe(expected);
  });
});

describe("planDay", () => {
  it("Beispiel aus dem Design: 22 fällige + 14 neue = 36, frühere Prüfung zuerst", () => {
    const list = subjects(
      { Anton: { due: ["a"], fresh: range(287, "A") }, Berta: { due: range(21, "b"), fresh: range(297, "B") } },
      { Anton: "2027-02-16", Berta: "2027-02-05" },
    );
    const plans = planDay(list, DAY, null);
    expect(plans.map((p) => [p.subject.name, p.examIn, p.due.length, p.fresh.length])).toEqual([
      ["Berta", 45, 21, 8],
      ["Anton", 56, 1, 6],
    ]);
    const ids = orderCards(plans, s(), Math.random);
    expect(ids).toHaveLength(36);
    expect(fronts(ids).slice(-14)).toEqual([...range(8, "B"), ...range(6, "A")]);
    expect(new Set(fronts(ids).slice(0, 21))).toEqual(new Set(range(21, "b")));
  });

  it("ohne Termin oder nach der Prüfung nur fällige Karten; diese Fächer stehen hinten, nach Namen", () => {
    const cards = { due: ["x"], fresh: ["y"] };
    const plans = planDay(
      subjects({ Dora: cards, Cäsar: cards, Anton: cards, Emil: cards }, { Cäsar: "2026-12-01", Emil: "2027-01-10" }),
      DAY,
      null,
    );
    expect(plans.map((p) => [p.subject.name, p.fresh.length])).toEqual([["Emil", 1], ["Anton", 0], ["Cäsar", 0], ["Dora", 0]]);
    expect(plans.every((p) => p.due.length === 1)).toBe(true);
  });

  it("die Tagesmenge bleibt über den Tag gleich und zählt, was gelernt ist, egal wo", () => {
    const exam = { Anton: "2027-01-08" }; // 17 days, 10 without the last week
    const start = startDay(subjects({ Anton: { fresh: range(20, "A") } }, exam), DAY, true, null);
    const after = subjects({ Anton: { fresh: range(20, "A").slice(1), later: ["A1"] } }, exam);
    expect(planDay(after, DAY, start)[0]).toMatchObject({ amount: 2 });
    expect(fronts(planDay(after, DAY, start)[0]!.fresh.map((r) => r.id))).toEqual(["A2"]);
    const done = subjects({ Anton: { fresh: range(20, "A").slice(3), later: ["A1", "A2", "A3"] } }, exam);
    expect(planDay(done, DAY, start)[0]!.fresh).toEqual([]);
    // The next day starts over with 17 cards for 9 days.
    expect(planDay(done, "2026-12-23", start)[0]!.fresh).toHaveLength(2);
  });

  it("neu dazugekommene Karten zählen ab morgen, gelöschte gelten nicht als gelernt", () => {
    const exam = { Anton: "2027-01-08" };
    const start = startDay(subjects({ Anton: { fresh: range(20, "A") } }, exam), DAY, true, null);
    const added = planDay(subjects({ Anton: { fresh: ["Neu", ...range(20, "A")] } }, exam), DAY, start)[0]!;
    expect(fronts(added.fresh.map((r) => r.id))).toEqual(["A1", "A2"]);
    expect(added.more).toHaveLength(19);
    const deleted = planDay(subjects({ Anton: { fresh: range(20, "A").slice(1) } }, exam), DAY, start)[0]!;
    expect(deleted.fresh).toHaveLength(2);
  });
});

describe("startDay", () => {
  it("nach dem ersten Abgleich zählt mit, was hier schon bewertet wurde, aber nicht, was der Mac früher gelernt hat", () => {
    // Offline in the morning: all three still look new on this phone.
    const offline = { ...startDay(subjects({ Anton: { fresh: ["A1", "A2", "A3"] } }), DAY, false, null) };
    offline.rated = [id("Anton", "A1")];
    // After the sync: A1 rated here, A2 learned on the Mac yesterday.
    const list = subjects({ Anton: { fresh: ["A3"], later: ["A1", "A2"] } });
    expect(startDay(list, DAY, true, offline)).toEqual({
      day: DAY,
      synced: true,
      fresh: { Anton: [id("Anton", "A3"), id("Anton", "A1")] },
      rated: [],
    });
  });

  it("eine heute bewertete fällige Karte war nicht neu; die Liste von gestern zählt nicht", () => {
    const before = subjects({ Anton: { fresh: ["A1"], due: ["D1"] } });
    const offline = { ...startDay(before, DAY, false, null), rated: [id("Anton", "D1")] };
    const list = subjects({ Anton: { fresh: ["A1"], later: ["D1"] } });
    expect(startDay(list, DAY, true, offline).fresh).toEqual({ Anton: [id("Anton", "A1")] });
    const learned = subjects({ Anton: { later: ["A1", "D1"] } });
    expect(startDay(learned, "2026-12-23", true, { ...offline, rated: [id("Anton", "A1")] }).fresh).toEqual({});
  });
});

describe("Reihenfolge und Zusatzrunde", () => {
  it("fällige nur bei zufälliger Kartenreihenfolge gemischt, neue nie", () => {
    const plans = planDay(subjects({ Anton: { due: ["d1", "d2", "d3"], fresh: ["n1", "n2"] } }, { Anton: "2026-12-23" }), DAY, null);
    expect(fronts(orderCards(plans, s(), () => 0))).toEqual(["d2", "d3", "d1", "n1", "n2"]);
    expect(fronts(orderCards(plans, s({ flashcardCardOrder: "DueFirstSequential" }), () => 0))).toEqual(["d1", "d2", "d3", "n1", "n2"]);
  });

  it("gemischt: fällige und neue aller Fächer durcheinander, keine fehlt", () => {
    const plans = planDay(
      subjects({ Anton: { due: ["a"], fresh: ["A1", "A2"] }, Berta: { due: ["b"] } }, { Anton: "2026-12-23" }),
      DAY,
      null,
    );
    expect(fronts(orderCards(plans, s(), () => 0))).toEqual(["a", "b", "A1", "A2"]);
    const mixed = fronts(orderCards(plans, s(), () => 0, true));
    expect(mixed).not.toEqual(["a", "b", "A1", "A2"]);
    expect([...mixed].sort()).toEqual(["A1", "A2", "a", "b"]);
  });

  it("weitere neue Karten: noch eine Tagesmenge, ohne Tagesmenge zehn", () => {
    const exam = { Anton: "2027-01-08" };
    const start = startDay(subjects({ Anton: { fresh: range(20, "A") } }, exam), DAY, true, null);
    const done = subjects({ Anton: { fresh: range(20, "A").slice(2), later: ["A1", "A2"] } }, exam);
    expect(fronts(extraCards(planDay(done, DAY, start)))).toEqual(["A3", "A4"]);
    expect(extraCards(planDay(subjects({ Berta: { fresh: range(15, "B") } }), DAY, null))).toHaveLength(10);
    expect(extraCards(planDay(subjects({ Berta: { later: ["B1"] } }), DAY, null))).toEqual([]);
  });
});
