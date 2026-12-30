/** Numbers and dates in the words the screens use. */

import type { Clock } from "../core/clock";
import { REVIEW_DAYS } from "../core/plan";
import type { SrSettings } from "../core/settings";

export const cardsText = (n: number) => (n === 1 ? "1 Karte" : `${n} Karten`);

function inDays(days: number): string {
  if (days === 0) return "heute";
  if (days === 1) return "morgen";
  return `in ${days} Tagen`;
}

/** Below a subject's name: "Prüfung in 45 Tagen". */
export function examText(examIn: number | null): string {
  if (examIn === null) return "Kein Prüfungstermin";
  return examIn < 0 ? "Prüfung vorbei" : `Prüfung ${inDays(examIn)}`;
}

const dayAndMonth = (date: string) =>
  new Date(`${date}T12:00:00`).toLocaleDateString("de-DE", { day: "numeric", month: "long" });

/** Above the buttons of a card that is not due yet. */
export const practiceText = (due: string) => `Nur Übung, der Termin am ${dayAndMonth(due)} bleibt.`;

/** On the subject's screen: "Prüfung am 5. Februar, in 45 Tagen". */
export function examDateText(exam: string | null, examIn: number | null): string {
  if (exam === null || examIn === null) return examText(null);
  const date = dayAndMonth(exam);
  return examIn < 0 ? `Prüfung war am ${date}` : `Prüfung am ${date}, ${inDays(examIn)}`;
}

/** Where today's number of new cards comes from (dailyNew in core/plan.ts). */
export function newCardsText(examIn: number | null): string {
  const goal = examIn !== null && examIn > REVIEW_DAYS ? "eine Woche vor der Prüfung" : "bis zur Prüfung";
  return `Bei diesem Tempo hast du alle ${goal} durch.`;
}

export function formatTime(iso: string, clock: Clock): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  const sameDay = d.toDateString() === clock.now().toDateString();
  return sameDay ? `heute um ${time}` : `am ${d.toLocaleDateString("de-DE", { day: "numeric", month: "numeric" })} um ${time}`;
}

/** The plugin's button texts; its English defaults in German, the user's own texts as they are. */
export function ratingText(key: "Again" | "Hard" | "Good" | "Easy", s: SrSettings): string {
  const german = { Again: "Nochmal", Hard: "Schwer", Good: "Gut", Easy: "Einfach" };
  const text = s[`flashcard${key}Text`];
  return text === key ? german[key] : text;
}
