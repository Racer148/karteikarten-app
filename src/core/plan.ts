/**
 * The study plan: how many new cards a subject needs today, and which cards come in which
 * order. Only selection and order; intervals are the scheduler's job.
 */

import { daysBetween } from "./clock";
import type { CardRef } from "./session";
import type { SrSettings } from "./settings";
import type { Subject } from "./subjects";

/** The last days before the exam are for reviewing, not for new cards. */
export const REVIEW_DAYS = 7;
/** Size of an extra round if no subject has a daily amount. */
const EXTRA_WITHOUT_PLAN = 10;

/** New cards per day so that `fresh` cards are learned a week before the exam. */
export function dailyNew(fresh: number, day: string, exam: string | null): number {
  if (exam === null) return 0;
  const left = daysBetween(day, exam);
  if (left <= 0) return 0;
  return Math.ceil(fresh / (left > REVIEW_DAYS ? left - REVIEW_DAYS : left));
}

/**
 * Which cards were new when the day began, kept on the device. A card counts as learned
 * today if it is in this list and has a schedule now, wherever it was rated.
 */
export type DayStart = {
  day: string;
  /** Made after a successful sync; before that it only reflects what the device knew. */
  synced: boolean;
  /** Subject key → ids of its new cards. */
  fresh: Record<string, string[]>;
  /** Cards rated on this device before the first sync of the day. */
  rated: string[];
};

const allCards = (subject: Subject) => subject.chapters.flatMap((c) => c.cards);
export const isNew = (ref: CardRef) => ref.card.schedule === null;
export const isDue = (ref: CardRef, day: string) => ref.card.schedule !== null && ref.card.schedule.due <= day;

export type Counts = { due: number; fresh: number; total: number };

export function countCards(cards: CardRef[], day: string): Counts {
  return { due: cards.filter((ref) => isDue(ref, day)).length, fresh: cards.filter(isNew).length, total: cards.length };
}

/**
 * The list for `day`: every card that is new now. After the first sync also those of the
 * provisional list `prev` that were rated here meanwhile; what was learned elsewhere on
 * earlier days does not count as learned today.
 */
export function startDay(subjects: Subject[], day: string, synced: boolean, prev: DayStart | null): DayStart {
  const before = prev?.day === day ? prev : null;
  const rated = new Set(before?.rated ?? []);
  const fresh: DayStart["fresh"] = {};
  for (const subject of subjects) {
    const provisional = new Set(before?.fresh[subject.key] ?? []);
    const ids = allCards(subject)
      .filter((ref) => isNew(ref) || (rated.has(ref.id) && provisional.has(ref.id)))
      .map((ref) => ref.id);
    if (ids.length > 0) fresh[subject.key] = ids;
  }
  return { day, synced, fresh, rated: synced ? [] : [...rated] };
}

export type SubjectPlan = {
  subject: Subject;
  /** Days until the exam; null without a date, negative after it. */
  examIn: number | null;
  /** New cards per day. */
  amount: number;
  /** All due cards, in file order. */
  due: CardRef[];
  /** The new cards still to learn today. */
  fresh: CardRef[];
  /** Further new cards, for an extra round. */
  more: CardRef[];
};

/** Today's plan for each subject: earliest exam first, subjects without a coming exam last. */
export function planDay(subjects: Subject[], day: string, start: DayStart | null): SubjectPlan[] {
  const today = start?.day === day ? start : startDay(subjects, day, false, null);
  const plans = subjects.map((subject): SubjectPlan => {
    const cards = allCards(subject);
    const morning = new Set(today.fresh[subject.key] ?? []);
    const known = cards.filter((ref) => morning.has(ref.id));
    const learned = known.filter((ref) => !isNew(ref)).length;
    const amount = dailyNew(known.length, day, subject.exam);
    const open = Math.max(0, amount - learned);
    // Cards added during the day are not in the list: they count from tomorrow.
    const fresh = known.filter(isNew).slice(0, open);
    const chosen = new Set(fresh);
    return {
      subject,
      examIn: subject.exam === null ? null : daysBetween(day, subject.exam),
      amount,
      due: cards.filter((ref) => isDue(ref, day)),
      fresh,
      more: cards.filter((ref) => isNew(ref) && !chosen.has(ref)),
    };
  });
  const rank = (p: SubjectPlan) => (p.examIn !== null && p.examIn >= 0 ? p.examIn : Infinity);
  // `subjects` is sorted by name, and sort is stable.
  return plans.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
}

export function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(rng() * (i + 1)));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * All due cards subject by subject (mixed within the subject if the plugin's card order is a
 * random one), then the new cards subject by subject in file order, as they build on each other.
 * With `mix` all of them in one random order.
 */
export function orderCards(
  plans: Array<Pick<SubjectPlan, "due" | "fresh">>,
  s: SrSettings,
  rng: () => number,
  mix = false,
): string[] {
  if (mix) return shuffled(plans.flatMap((p) => [...p.due, ...p.fresh]), rng).map((ref) => ref.id);
  const random = /Random/.test(s.flashcardCardOrder);
  return [
    ...plans.flatMap((p) => (random ? shuffled(p.due, rng) : p.due)),
    ...plans.flatMap((p) => p.fresh),
  ].map((ref) => ref.id);
}

/** Another daily amount of new cards; a fixed number if no subject has one. */
export function extraCards(plans: SubjectPlan[]): string[] {
  const planned = plans.filter((p) => p.amount > 0 && p.more.length > 0);
  const refs =
    planned.length > 0
      ? planned.flatMap((p) => p.more.slice(0, p.amount))
      : plans.flatMap((p) => p.more).slice(0, EXTRA_WITHOUT_PLAN);
  return refs.map((ref) => ref.id);
}
