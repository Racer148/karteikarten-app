import { describe, expect, it } from "vitest";
import { boxCards, boxOf, sortIntoBoxes } from "./boxes";
import { parseNote, type Schedule } from "./parser";
import { DueHistogram, nextSchedule, Response as Rating } from "./scheduler";
import type { CardRef } from "./session";
import { parseSettings } from "./settings";
import { buildSubjects } from "./subjects";

const DAY = "2026-12-30";
const s = parseSettings("{}").settings;
const withInterval = (schedule: Schedule | null) => ({ card: { schedule } }) as CardRef;

/** One card per interval; null is a new one. */
function cardsWith(...intervals: Array<number | null>) {
  const cards = intervals.map((n, i) => `F${i}::Antwort` + (n === null ? "" : `\n<!--SR:!2027-01-20,${n},250-->`));
  return buildSubjects([parseNote("Fächer/Anton/K.md", `#flashcards/anton\n\n${cards.join("\n\n")}\n`, s)], {})[0]!.chapters.flatMap((c) => c.cards);
}
const fronts = (ids: string[]) => ids.map((x) => x.split("\0")[1]!.split("::")[0]);

describe("boxOf", () => {
  it.each([
    [0, "schlecht"],
    [1, "schlecht"],
    [2, "wackelig"],
    [3, "wackelig"],
    [4, "mittel"],
    [9, "mittel"],
    [10, "gut"],
    [20, "gut"],
    [21, "sicher"],
    [400, "sicher"],
  ])("Abstand %i Tage → %s", (interval, box) => {
    expect(boxOf(withInterval({ due: DAY, interval, ease: 250 }))).toBe(box);
  });

  it("mit „Gut“ rückt eine neue Karte je Wiederholung einen Kasten weiter, „Nochmal“ setzt sie zurück", () => {
    const empty = DueHistogram.fromSchedules([], DAY);
    let schedule: Schedule | null = null;
    const seen = [boxOf(withInterval(schedule))];
    for (let i = 0; i < 4; i++) {
      // Reviewed on the due day.
      schedule = nextSchedule(schedule, Rating.Good, schedule?.due ?? DAY, s, empty);
      seen.push(boxOf(withInterval(schedule)));
    }
    expect(seen).toEqual(["neu", "wackelig", "mittel", "gut", "sicher"]);
    expect(boxOf(withInterval(nextSchedule(schedule, Rating.Again, schedule!.due, s, empty)))).toBe("schlecht");
  });
});

describe("boxCards", () => {
  const anton = cardsWith(null, 30, 1, 2, 0, 15, 5);

  it("jede Karte liegt in genau einem Kasten", () => {
    const boxes = sortIntoBoxes(anton);
    expect(Object.values(boxes).map((b) => b.length)).toEqual([2, 1, 1, 1, 1, 1]);
  });

  it("nur die gewählten Kästen, der schlechteste zuerst, neue zuletzt", () => {
    expect(fronts(boxCards(anton, ["neu", "gut", "schlecht"], false, () => 0))).toEqual(["F2", "F4", "F5", "F0"]);
  });

  it("gemischt: dieselben Karten in anderer Reihenfolge", () => {
    const mixed = fronts(boxCards(anton, ["neu", "gut", "schlecht"], true, () => 0));
    expect(mixed).not.toEqual(["F2", "F4", "F5", "F0"]);
    expect([...mixed].sort()).toEqual(["F0", "F2", "F4", "F5"]);
  });
});
