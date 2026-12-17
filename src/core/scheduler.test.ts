import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { today, type Clock } from "./clock";
import type { Schedule } from "./parser";
import { buttonLabels, DueHistogram, formatSchedule, nextSchedule, Response, spokenButtonLabels } from "./scheduler";
import { parseSettings, type SrSettings } from "./settings";

// Scheduling settings as in the plugin's data.json (they equal the plugin defaults).
function settingsWith(overrides: Partial<SrSettings> = {}): SrSettings {
  const stored = {
    algorithm: "SM-2-OSR",
    baseEase: 250,
    lapsesIntervalChange: 0.5,
    easyBonus: 1.3,
    loadBalance: true,
    maximumInterval: 36525,
    startOfDay: "00:00:00",
    ...overrides,
  };
  return parseSettings(JSON.stringify({ settings: stored })).settings;
}

const TODAY = "2026-12-17";
const empty = () => DueHistogram.fromSchedules([], TODAY);
const overdue: Schedule = { due: "2026-12-13", interval: 10, ease: 250 }; // 4 days overdue
const early: Schedule = { due: "2026-12-20", interval: 10, ease: 250 }; // due in 3 days

function next(prev: Schedule | null, r: Response, s = settingsWith(), h = empty(), day = TODAY): string {
  return formatSchedule(nextSchedule(prev, r, day, s, h));
}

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

describe("nextSchedule (Werte aus main.js)", () => {
  it("neue Karte", () => {
    expect(next(null, Response.Good)).toBe("!2026-12-20,3,250");
    expect(next(null, Response.Easy)).toBe("!2026-12-21,4,270");
    expect(next(null, Response.Hard)).toBe("!2026-12-18,1,230");
    expect(next(null, Response.Again)).toBe("!2026-12-17,0,230");
  });

  // Plugin: CommentParser.parseSM2Schedule passes the delay as due − today, and
  // osrSchedule clamps it at 0. Overdue cards get no bonus, early reviews do.
  it("4 Tage überfällige Karte: keine Verspätung angerechnet", () => {
    expect(next(overdue, Response.Good)).toBe("!2027-01-11,25,250");
    expect(next(overdue, Response.Hard)).toBe("!2026-12-22,5,230");
    expect(next(overdue, Response.Easy)).toBe("!2027-01-21,35,270");
    expect(next(overdue, Response.Again)).toBe("!2026-12-17,0,230");
  });

  it("früh wiederholte Karte: die Tage bis zur Fälligkeit zählen als Verspätung", () => {
    expect(next(early, Response.Good)).toBe("!2027-01-15,29,250");
    expect(next(early, Response.Hard)).toBe("!2026-12-22,5,230");
    expect(next(early, Response.Easy)).toBe("!2027-02-01,46,270");
  });

  it("Lastausgleich wählt den am wenigsten belegten Tag im Fuzz-Bereich", () => {
    const h = DueHistogram.fromSchedules(
      [
        ...Array.from({ length: 2 }, () => ({ due: "2027-01-10", interval: 24, ease: 250 })),
        ...Array.from({ length: 5 }, () => ({ due: "2027-01-11", interval: 25, ease: 250 })),
        ...Array.from({ length: 3 }, () => ({ due: "2027-01-12", interval: 26, ease: 250 })),
      ],
      TODAY,
    );
    // Good gives 25 (fuzz 1); day 24 is less used than 25 and 26.
    expect(next(overdue, Response.Good, settingsWith(), h)).toBe("!2027-01-10,24,250");
  });

  it("ohne Lastausgleich bleibt das Intervall ungerundet, das Datum rundet wie moment.add", () => {
    expect(next(null, Response.Good, settingsWith({ loadBalance: false }))).toBe("!2026-12-20,2.5,250");
  });

  it("nach Again, Ease-Untergrenze, Höchstintervall", () => {
    expect(next({ due: "2026-12-17", interval: 0, ease: 230 }, Response.Good)).toBe("!2026-12-19,2,230");
    expect(next({ due: "2026-12-13", interval: 10, ease: 130 }, Response.Hard)).toBe("!2026-12-22,5,130");
    expect(next(overdue, Response.Easy, settingsWith({ maximumInterval: 20 }))).toBe("!2027-01-06,20,270");
  });

  it("verändert das Histogramm nicht", () => {
    const h = empty();
    nextSchedule(null, Response.Good, TODAY, settingsWith(), h);
    expect(h.leastUsed(30, 1)).toBe(30);
    h.increment(30);
    expect(h.leastUsed(30, 1)).toBe(29);
  });
});

describe("Sommerzeit (Europe/Berlin)", () => {
  let savedTz: string | undefined;
  beforeAll(() => {
    savedTz = process.env.TZ;
    process.env.TZ = "Europe/Berlin";
  });
  afterAll(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it("früh wiederholt über die Zeitumstellung im Frühjahr zählt einen Tag weniger, wie im Plugin", () => {
    // 12 Kalendertage bis zur Fälligkeit, aber nur 12 d - 1 h: floor gibt 11.
    expect(next({ due: "2026-04-01", interval: 10, ease: 250 }, Response.Good, settingsWith(), empty(), "2026-03-20")).toBe(
      "!2026-04-28,39,250",
    );
    // Herbst: 12 d + 1 h gibt 12.
    expect(next({ due: "2026-11-01", interval: 10, ease: 250 }, Response.Good, settingsWith(), empty(), "2026-10-20")).toBe(
      "!2026-11-29,40,250",
    );
  });
});

describe("today", () => {
  it("rechnet über Mitternacht neu", () => {
    const clock = new TestClock("2026-12-17T23:59:30");
    const s = settingsWith();
    expect(today(clock, s)).toBe("2026-12-17");
    clock.advance(60_000);
    expect(today(clock, s)).toBe("2026-12-18");
  });

  it("startOfDay gilt nur, wenn Stunde, Minute und Sekunde alle ungleich 0 sind (wie im Plugin)", () => {
    const clock = new TestClock("2026-12-18T02:00:00");
    expect(today(clock, settingsWith({ startOfDay: "04:30:30" }))).toBe("2026-12-17");
    expect(today(clock, settingsWith({ startOfDay: "04:00:00" }))).toBe("2026-12-18");
    expect(today(clock, settingsWith({ startOfDay: "04:30:00" }))).toBe("2026-12-18");
    expect(today(new TestClock("2026-12-18T05:00:00"), settingsWith({ startOfDay: "04:30:30" }))).toBe("2026-12-18");
    expect(today(clock, settingsWith({ startOfDay: "kaputt" }))).toBe("2026-12-18");
  });
});

describe("DueHistogram", () => {
  it("zählt Karten mit Lernstand nach Tagen ab heute, neue Karten nicht", () => {
    const h = DueHistogram.fromSchedules(
      [
        null,
        { due: "2026-12-17", interval: 1, ease: 250 },
        { due: "2026-12-10", interval: 1, ease: 250 },
        { due: "2027-01-16", interval: 30, ease: 250 },
        { due: "2027-01-16", interval: 30, ease: 250 },
      ],
      TODAY,
    );
    expect(h.get(0)).toBe(1);
    expect(h.get(-7)).toBe(1);
    expect(h.get(30)).toBe(2);
    expect(h.get(1)).toBeUndefined();
  });

  it("decrement geht nicht unter 0, increment legt Einträge an", () => {
    const h = empty();
    h.decrement(5);
    expect(h.get(5)).toBeUndefined();
    h.increment(5);
    h.decrement(5);
    h.decrement(5);
    expect(h.get(5)).toBe(0);
  });

  it("leastUsed wie findLeastUsedIntervalOverRange", () => {
    const h = empty();
    expect(h.leastUsed(30, 1)).toBe(30); // kein Eintrag: Intervall bleibt
    for (const [days, n] of [[30, 5], [29, 2], [31, 3]] as const) for (let i = 0; i < n; i++) h.increment(days);
    expect(h.leastUsed(30, 1)).toBe(29);
    expect(h.leastUsed(30, 2)).toBe(28); // erster freier Tag gewinnt
  });
});

describe("buttonLabels (textInterval, isMobile, deutsch)", () => {
  it("neue Karte", () => {
    expect(buttonLabels(null, TODAY, settingsWith(), empty())).toEqual({
      [Response.Again]: "1m",
      [Response.Hard]: "1t",
      [Response.Good]: "3t",
      [Response.Easy]: "4t",
    });
  });

  it("Monate und Jahre", () => {
    expect(buttonLabels(overdue, TODAY, settingsWith(), empty())).toEqual({
      [Response.Again]: "1m",
      [Response.Hard]: "5t",
      [Response.Good]: "25t",
      [Response.Easy]: "1.1m",
    });
    expect(buttonLabels(early, TODAY, settingsWith(), empty())).toEqual({
      [Response.Again]: "1m",
      [Response.Hard]: "5t",
      [Response.Good]: "1m",
      [Response.Easy]: "1.5m",
    });
    expect(buttonLabels({ due: TODAY, interval: 300, ease: 250 }, TODAY, settingsWith(), empty())[Response.Good]).toBe("2.1j");
  });
});

describe("spokenButtonLabels (App: Intervalle in Worten)", () => {
  it("unterscheidet Minute und Monat, Einzahl und Mehrzahl", () => {
    expect(spokenButtonLabels(null, TODAY, settingsWith(), empty())).toEqual({
      [Response.Again]: "1 Minute",
      [Response.Hard]: "1 Tag",
      [Response.Good]: "3 Tage",
      [Response.Easy]: "4 Tage",
    });
    expect(spokenButtonLabels(early, TODAY, settingsWith(), empty())).toEqual({
      [Response.Again]: "1 Minute",
      [Response.Hard]: "5 Tage",
      [Response.Good]: "1 Monat",
      [Response.Easy]: "1,5 Monate",
    });
    expect(spokenButtonLabels({ due: TODAY, interval: 300, ease: 250 }, TODAY, settingsWith(), empty())[Response.Good]).toBe(
      "2,1 Jahre",
    );
  });
});

describe("formatSchedule", () => {
  it("schreibt wie formatScheduleAsSRHtmlComment", () => {
    expect(formatSchedule({ due: "2026-12-20", interval: 2.5, ease: 250 })).toBe("!2026-12-20,2.5,250");
  });
});
