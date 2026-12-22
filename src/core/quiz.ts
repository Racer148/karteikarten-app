/**
 * Recognises the vault's quiz cards by their text, so that the app can show the options as
 * buttons in a new order each time. Display only: the card's text stays as it is.
 *
 * - choice: "A) …" lines at the end of the front, the back starts with "**C** …" (one such
 *   line per right option),
 * - truth: front ends with "(wahr/falsch)", the back starts with "**wahr**" or "**falsch**",
 * - order: options as above, the back starts with "**B → C → A**",
 * - free: any other card whose back ends with a quotation and its source.
 *
 * Whatever does not fit exactly is null and shown like any other card.
 */

import type { Card } from "./parser";

export type Option = { text: string; right: boolean };
export type Quiz =
  | { kind: "choice"; question: string; options: Option[]; rest: string }
  | { kind: "truth"; question: string; options: Option[]; rest: string }
  /** `options` in the right order. */
  | { kind: "order"; question: string; options: string[]; rest: string }
  | { kind: "free"; question: string; answer: string; rest: string };

const OPTION = /^([A-Z])\)\s+(.+)$/;
const ANSWER = /^\*\*([A-Z])\*\*\s+(.+)$/;
const SEQUENCE = /^\*\*([A-Z](?:\s*→\s*[A-Z])+)\*\*$/;
const TRUTH = /^\(wahr\/falsch\)$/i;
/** „Quotation“ [[note|name]], S. 4 (for picture cards: "Beschriftung … · [[…]], S. 4") */
const SOURCED = /^(?:„|Beschriftung ).*(?<!!)\[\[[^\]]+\]\],?\s*S\.\s*\d/;
const NOTE_BEFORE_PAGE = /(?<!!)\[\[[^\]]+\]\],?\s*(?=S\.\s*\d)/g;

const lines = (text: string) => text.trim().split("\n").map((l) => l.trim());
const same = (a: string, b: string) => a.replace(/\s+/g, " ") === b.replace(/\s+/g, " ");
/** Quotation and source: of the source only the page, which stays on one line with its "S.". */
const shortSource = (rest: string[]) =>
  rest.join("\n").replace(NOTE_BEFORE_PAGE, "").replace(/\bS\.\s+(?=\d)/g, "S.\u00a0").trim();

/** Front lines before the options, and the options; null unless they are A, B, C, … at the end. */
function splitOptions(front: string[]): { question: string; options: string[] } | null {
  let start = front.length;
  while (start > 0 && OPTION.test(front[start - 1]!)) start--;
  const options = front.slice(start).map((l) => OPTION.exec(l)!);
  if (options.length < 2 || !options.every((m, i) => m[1] === String.fromCharCode(65 + i))) return null;
  const question = front.slice(0, start).join("\n").trim();
  return question === "" ? null : { question, options: options.map((m) => m[2]!) };
}

export function parseQuiz(card: Card): Quiz | null {
  if (card.isCloze) return null;
  const front = lines(card.front);
  const back = lines(card.back);

  if (TRUTH.test(front.at(-1)!)) {
    const answer = /^\*\*(wahr|falsch)\*\*$/i.exec(back[0]!)?.[1]?.toLowerCase();
    const question = front.slice(0, -1).join("\n").trim();
    if (!answer || question === "") return null;
    const options = [
      { text: "Wahr", right: answer === "wahr" },
      { text: "Falsch", right: answer === "falsch" },
    ];
    return { kind: "truth", question, options, rest: shortSource(back.slice(1)) };
  }

  const split = splitOptions(front);
  if (split) {
    const { question, options } = split;
    const indexOf = (letter: string) => letter.charCodeAt(0) - 65;

    const sequence = SEQUENCE.exec(back[0]!);
    if (sequence) {
      const order = sequence[1]!.split("→").map((l) => indexOf(l.trim()));
      if (order.length !== options.length || new Set(order).size !== order.length) return null;
      if (order.some((i) => i >= options.length)) return null;
      const texts = order.map((i) => options[i]!);
      // The line that spells the order out repeats what the list shows.
      const rest = back.slice(same(back[1] ?? "", texts.join(" → ")) ? 2 : 1);
      return { kind: "order", question, options: texts, rest: shortSource(rest) };
    }

    const right = new Set<number>();
    let n = 0;
    for (let m = ANSWER.exec(back[0]!); m; m = ANSWER.exec(back[++n] ?? "")) {
      const i = indexOf(m[1]!);
      if (options[i] === undefined || !same(options[i], m[2]!) || right.has(i)) return null;
      right.add(i);
    }
    if (right.size === 0) return null;
    return {
      kind: "choice",
      question,
      options: options.map((text, i) => ({ text, right: right.has(i) })),
      rest: shortSource(back.slice(n)),
    };
  }

  const quote = back.findLastIndex((l) => SOURCED.test(l));
  if (quote < 1) return null;
  return {
    kind: "free",
    question: card.front.trim(),
    answer: back.slice(0, quote).join("\n"),
    rest: shortSource(back.slice(quote)),
  };
}
