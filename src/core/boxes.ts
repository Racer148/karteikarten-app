/**
 * Card boxes: how well a card is known, read off the interval the scheduler gave it. Nothing
 * is stored; a card moves when its interval changes, on the iPhone or in Obsidian.
 */

import { shuffled } from "./plan";
import type { CardRef } from "./session";
import type { Subject } from "./subjects";

/**
 * `upTo` is the longest interval in days. The bounds follow the scheduler: a new card rated
 * "Gut" every time starts in box 2 and moves up one box per review.
 */
export const BOXES = [
  { id: "schlecht", name: "Schlecht", number: 1, upTo: 1 },
  { id: "wackelig", name: "Wackelig", number: 2, upTo: 3 },
  { id: "mittel", name: "Mittel", number: 3, upTo: 9 },
  { id: "gut", name: "Gut", number: 4, upTo: 20 },
  { id: "sicher", name: "Sicher", number: 5, upTo: Infinity },
  { id: "neu", name: "Neu", number: null, upTo: null },
] as const;

export type BoxId = (typeof BOXES)[number]["id"];

export function boxOf({ card }: CardRef): BoxId {
  const { schedule } = card;
  if (schedule === null) return "neu";
  return BOXES.find((b) => b.upTo !== null && schedule.interval <= b.upTo)!.id;
}

/** The subject's cards by box, in chapter order. */
export function sortIntoBoxes(subject: Subject): Record<BoxId, CardRef[]> {
  const boxes: Record<BoxId, CardRef[]> = { schlecht: [], wackelig: [], mittel: [], gut: [], sicher: [], neu: [] };
  for (const chapter of subject.chapters) for (const ref of chapter.cards) boxes[boxOf(ref)].push(ref);
  return boxes;
}

/** The cards of the chosen boxes: worst box first and new cards last, or all mixed. */
export function boxCards(subject: Subject, chosen: BoxId[], mix: boolean, rng: () => number): string[] {
  const boxes = sortIntoBoxes(subject);
  const ids = BOXES.filter((b) => chosen.includes(b.id)).flatMap((b) => boxes[b.id].map((ref) => ref.id));
  return mix ? shuffled(ids, rng) : ids;
}
