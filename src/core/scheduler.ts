/**
 * The SM-2-OSR scheduler of the Spaced Repetition plugin (v1.15.4) for flashcards.
 * Port of `osrSchedule`, `SRAlgorithmOsr.cardGetNewSchedule`/`cardCalcUpdatedSchedule`,
 * `CommentParser.parseSM2Schedule` (delay before review), `RepItemScheduleInfoOsr` (SR comment
 * format), `DueDateHistogram`
 * and `textInterval`/`formatScheduleInterval` from the plugin's main.js.
 *
 * Floating point operations keep the plugin's order so results are identical.
 *
 * Ported from obsidian-spaced-repetition (MIT, https://github.com/st3v3nmw/obsidian-spaced-repetition);
 * licence and copyright in THIRD_PARTY_NOTICES.md.
 */

import { addDays, daysBetween, localMidnight, TICKS_PER_DAY } from "./clock";
import type { Schedule } from "./parser";
import type { SrSettings } from "./settings";

/** The plugin's ReviewResponse values. */
export enum Response {
  Easy = 0,
  Good = 1,
  Hard = 2,
  Again = 3,
}

/** RepItemScheduleInfoOsr.initialInterval */
const INITIAL_INTERVAL = 1;

/**
 * Number of scheduled flashcards per day, keyed by days from today (0 = due today,
 * negative = overdue). Port of DueDateHistogram/CardDueDateHistogram.
 */
export class DueHistogram {
  private readonly dueDates = new Map<number, number>();

  private constructor() {}

  /**
   * Like CardDueDateHistogram.calculateFromDeckTree: every card that has a schedule
   * counts (due or not); new cards (null) do not. Pass the schedules of all cards in
   * all decks, not only the deck under review.
   *
   * The plugin keys by Math.ceil((due - now) / day). For any time of day this equals the
   * calendar days from today, except within an hour around a DST change and when a custom
   * startOfDay moves "today" back a day; here the key is always the calendar difference.
   */
  static fromSchedules(all: (Schedule | null)[], today: string): DueHistogram {
    const histogram = new DueHistogram();
    for (const schedule of all) {
      if (schedule !== null) histogram.increment(daysBetween(today, schedule.due));
    }
    return histogram;
  }

  get(days: number): number | undefined {
    return this.dueDates.get(days);
  }

  increment(days: number): void {
    this.dueDates.set(days, (this.dueDates.get(days) ?? 0) + 1);
  }

  /** Never goes below 0 (and does not create an entry for an unknown day). */
  decrement(days: number): void {
    const value = this.dueDates.get(days) ?? 0;
    if (value > 0) this.dueDates.set(days, value - 1);
  }

  /** findLeastUsedIntervalOverRange */
  leastUsed(interval: number, fuzz: number): number {
    if (!this.dueDates.has(interval)) return interval;
    let result = interval;
    outer: for (let i = 1; i <= fuzz; i++) {
      for (const candidate of [interval - i, interval + i]) {
        if (!this.dueDates.has(candidate)) {
          result = candidate;
          break outer;
        }
        if (this.dueDates.get(candidate)! < this.dueDates.get(result)!) result = candidate;
      }
    }
    return result;
  }
}

/** osrSchedule (main.js "src/scheduling/algorithms/osr/note-scheduling.ts"). */
function osrSchedule(
  response: Response,
  originalInterval: number,
  ease: number,
  delayedBeforeReview: number,
  s: SrSettings,
  histogram: DueHistogram,
): { interval: number; ease: number } {
  const delayedBeforeReviewDays = Math.max(0, Math.floor(delayedBeforeReview / TICKS_PER_DAY));
  let interval = Math.max(1, originalInterval);
  if (response === Response.Easy) {
    ease += 20;
    interval = ((interval + delayedBeforeReviewDays) * ease) / 100;
    interval *= s.easyBonus;
  } else if (response === Response.Good) {
    interval = ((interval + delayedBeforeReviewDays / 2) * ease) / 100;
  } else if (response === Response.Hard) {
    ease = Math.max(130, ease - 20);
    interval = Math.max(1, (interval + delayedBeforeReviewDays / 4) * s.lapsesIntervalChange);
  } else {
    ease = Math.max(130, ease - 20);
    interval = 0;
  }
  // The plugin always passes the flashcard histogram, so only loadBalance decides.
  if (s.loadBalance) {
    interval = Math.round(interval);
    if (interval > 7) {
      let fuzz: number;
      if (interval <= 21) fuzz = 1;
      else if (interval <= 180) fuzz = Math.min(3, Math.floor(interval * 0.05));
      else fuzz = Math.min(7, Math.floor(interval * 0.025));
      interval = histogram.leastUsed(interval, fuzz);
    }
  }
  interval = Math.min(interval, s.maximumInterval);
  interval = Math.round(interval * 10) / 10;
  return { interval, ease };
}

/** moment's absRound: how add(n, "d") rounds a fractional number of days. */
function momentDays(days: number): number {
  return days < 0 ? -Math.round(-days) : Math.round(days);
}

/**
 * The delay the plugin gives a card read from a note (CommentParser.parseSM2Schedule,
 * main.js:36037): due − today in ms, between local midnights like its moments, so a DST
 * change shifts it by an hour. Plugin: the sign is due − today, not today − due, so after
 * osrSchedule's max(0, …) overdue cards get no bonus and cards reviewed early do.
 *
 * The plugin computes it once when the note is loaded; the app computes it at review
 * time on purpose, so a session left open over midnight uses the new day.
 */
function delayBeforeReview(due: string, today: string): number {
  return localMidnight(due).getTime() - localMidnight(today).getTime();
}

/**
 * The card's schedule after answering `r` on `today` (cardGetNewSchedule for new cards,
 * cardCalcUpdatedSchedule otherwise). Does not touch the histogram: after a review the
 * session decrements the old due day and increments the new interval, as the plugin does.
 */
export function nextSchedule(
  prev: Schedule | null,
  r: Response,
  today: string,
  s: SrSettings,
  h: DueHistogram,
): Schedule {
  // New cards: the app does not use note reviews, so the note ease is always baseEase.
  const { interval, ease } =
    prev === null
      ? osrSchedule(r, INITIAL_INTERVAL, s.baseEase, 0, s, h)
      : osrSchedule(r, prev.interval, prev.ease, delayBeforeReview(prev.due, today), s, h);
  return { due: addDays(today, momentDays(interval)), interval, ease };
}

/**
 * textInterval(interval, isMobile = true) with the German strings of the plugin's locale
 * (de.ts). Its "Neu" branch for a missing interval is left out: every button has a schedule.
 */
function textInterval(interval: number): string {
  const m = Math.round(interval / 3.04375) / 10;
  const y = Math.round(interval / 36.525) / 10;
  if (m < 1) return `${interval}t`;
  if (y < 1) return `${m}m`;
  return `${y}j`;
}

/**
 * formatScheduleInterval(schedule, isMobile = true). Intervals below one day show the
 * minutes until due. Only "Again" gives one (interval 0, maximumInterval is at least 1):
 * it is due at the start of today, which has passed, so the plugin shows "1m" (1 minute).
 */
function formatScheduleInterval(schedule: Schedule): string {
  if (schedule.interval >= 1) return textInterval(schedule.interval);
  return "1m";
}

/**
 * App: the same interval in words for screen readers ("3 Tage", "1,5 Monate", "1 Minute"),
 * since "1m" alone can mean a minute or a month.
 */
function spokenScheduleInterval(schedule: Schedule): string {
  const unit = (n: number, one: string, many: string) => `${String(n).replace(".", ",")} ${n === 1 ? one : many}`;
  if (schedule.interval < 1) return "1 Minute";
  const interval = schedule.interval;
  const m = Math.round(interval / 3.04375) / 10;
  const y = Math.round(interval / 36.525) / 10;
  if (m < 1) return unit(interval, "Tag", "Tage");
  if (y < 1) return unit(m, "Monat", "Monate");
  return unit(y, "Jahr", "Jahre");
}

function perResponse(
  prev: Schedule | null,
  today: string,
  s: SrSettings,
  h: DueHistogram,
  format: (schedule: Schedule) => string,
): Record<Response, string> {
  const label = (r: Response) => format(nextSchedule(prev, r, today, s, h));
  return {
    [Response.Easy]: label(Response.Easy),
    [Response.Good]: label(Response.Good),
    [Response.Hard]: label(Response.Hard),
    [Response.Again]: label(Response.Again),
  };
}

/** The interval shown under each rating button, as in the plugin on mobile. */
export function buttonLabels(
  prev: Schedule | null,
  today: string,
  s: SrSettings,
  h: DueHistogram,
): Record<Response, string> {
  return perResponse(prev, today, s, h, formatScheduleInterval);
}

/** `buttonLabels` in words, for the buttons' accessible names. */
export function spokenButtonLabels(
  prev: Schedule | null,
  today: string,
  s: SrSettings,
  h: DueHistogram,
): Record<Response, string> {
  return perResponse(prev, today, s, h, spokenScheduleInterval);
}

/** One schedule as in the SR comment (formatScheduleAsSRHtmlComment): "!YYYY-MM-DD,interval,ease". */
export function formatSchedule(sch: Schedule): string {
  return `!${sch.due},${sch.interval},${sch.ease}`;
}
