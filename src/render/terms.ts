/**
 * Colours for key terms in an answer: each bold term of the short answer gets one of four
 * marker colours, in order, so it has the same colour at every review. The classes
 * `begriff-1` … `begriff-4` are styled in card.css. Runs on the rendered answer.
 */

const COLOURS = 4;
/** Longer bold passages are emphasis, not a term. */
const MAX_LENGTH = 80;

const textOf = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();

/** "**Topic:**" labels what follows. */
const isLabel = (el: Element) => textOf(el).endsWith(":");

/** A revealed cloze is the answer itself: blue. Other bold text of a cloze stays neutral. */
export function colourCloze(root: Element): void {
  for (const el of root.querySelectorAll(".cloze:not(.cloze-hidden)")) el.classList.add("begriff-1");
}

export function colourTerms(root: Element): void {
  const bold = [...root.querySelectorAll("strong, b")].filter((el) => !el.parentElement?.closest("strong, b"));
  const inDetails = (el: Element) => el.closest(".callout, blockquote") !== null;
  const colours = new Map<string, string>();
  for (const el of bold) {
    const term = textOf(el);
    if (inDetails(el) || term === "" || term.length > MAX_LENGTH || isLabel(el)) continue;
    let colour = colours.get(term);
    if (!colour) {
      colour = `begriff-${(colours.size % COLOURS) + 1}`;
      colours.set(term, colour);
    }
    el.classList.add(colour);
  }
  // The same term in the details keeps its colour; other bold text there stays neutral.
  for (const el of bold) {
    const colour = inDetails(el) ? colours.get(textOf(el)) : undefined;
    if (colour) el.classList.add(colour);
  }
}
