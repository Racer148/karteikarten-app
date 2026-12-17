/**
 * "Today" and calendar dates like the Spaced Repetition plugin (v1.15.4).
 * Port of `LiveDateProvider.today` and the day boundary set up in `OsrCore`'s
 * constructor (main.js). Dates are local calendar dates as "YYYY-MM-DD".
 *
 * Ported from obsidian-spaced-repetition (MIT, https://github.com/st3v3nmw/obsidian-spaced-repetition);
 * licence and copyright in THIRD_PARTY_NOTICES.md.
 */

import type { SrSettings } from "./settings";

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** Milliseconds per day, the plugin's TICKS_PER_DAY. */
export const TICKS_PER_DAY = 24 * 3600 * 1000;

const pad = (n: number, width: number) => String(n).padStart(width, "0");

/** A Date's local calendar date as YYYY-MM-DD. */
export function formatLocalDate(date: Date): string {
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1, 2)}-${pad(date.getDate(), 2)}`;
}

function parts(date: string): [number, number, number] {
  const [y, m, d] = date.split("-").map(Number);
  return [y!, m!, d!];
}

/** Local midnight of a YYYY-MM-DD date (what moment(str, format) gives the plugin). */
export function localMidnight(date: string): Date {
  const [y, m, d] = parts(date);
  const result = new Date(y, m - 1, d);
  result.setFullYear(y); // years 0-99
  return result;
}

/** date + days calendar days, like moment's add(days, "d") with whole days. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = parts(date);
  const result = new Date(Date.UTC(y, m - 1, d + days));
  return `${pad(result.getUTCFullYear(), 4)}-${pad(result.getUTCMonth() + 1, 2)}-${pad(result.getUTCDate(), 2)}`;
}

/** Calendar days from `from` to `to` (negative if `to` lies before `from`). */
export function daysBetween(from: string, to: string): number {
  const [fy, fm, fd] = parts(from);
  const [ty, tm, td] = parts(to);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / TICKS_PER_DAY);
}

/**
 * The plugin's day boundary: OsrCore splits startOfDay at ":" and parseInt()s the three
 * parts without further checks; any other number of parts leaves no boundary.
 */
function dayBoundary(startOfDay: string): { hour: number; minute: number; second: number } | null {
  const elements = startOfDay.split(":");
  if (elements.length !== 3) return null;
  return { hour: parseInt(elements[0]!), minute: parseInt(elements[1]!), second: parseInt(elements[2]!) };
}

/** Today's date as the plugin sees it (LiveDateProvider.today), as YYYY-MM-DD. */
export function today(clock: Clock, s: SrSettings): string {
  const now = clock.now();
  const result = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const boundary = dayBoundary(s.startOfDay);
  // Plugin: the boundary only counts if hour, minute AND second are all non-zero,
  // so e.g. "04:00:00" behaves like midnight. NaN passes this check.
  if (boundary && boundary.hour !== 0 && boundary.minute !== 0 && boundary.second !== 0) {
    const custom = new Date(now);
    // moment's setters ignore NaN and roll over out-of-range values like Date's.
    if (!Number.isNaN(boundary.hour)) custom.setHours(boundary.hour);
    if (!Number.isNaN(boundary.minute)) custom.setMinutes(boundary.minute);
    if (!Number.isNaN(boundary.second)) custom.setSeconds(boundary.second);
    custom.setMilliseconds(0);
    if (now.getTime() < custom.getTime()) result.setDate(result.getDate() - 1);
  }
  return formatLocalDate(result);
}
