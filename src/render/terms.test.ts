// @vitest-environment jsdom
import { expect, it } from "vitest";
import { renderMarkdown } from "./markdown";
import { colourCloze, colourTerms } from "./terms";

function terms(md: string, colour: (root: Element) => void = colourTerms) {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(md, "A.md").html;
  colour(root);
  return [...root.querySelectorAll("strong, .cloze")].map((el) => [el.textContent, el.className.replace("begriff-", "")]);
}

it("färbt fette Begriffe der Reihe nach, nach vier von vorn, denselben Begriff gleich", () => {
  expect(terms("**a** **b** **a** **c**\n\n- **d**\n- **e**")).toEqual([
    ["a", "1"], ["b", "2"], ["a", "1"], ["c", "3"], ["d", "4"], ["e", "1"],
  ]);
});

it("Beschriftungen und lange Stellen bleiben neutral und verbrauchen keine Farbe", () => {
  const long = "x ".repeat(41).trim();
  expect(terms(`**Thema:** **a**\n\n**b**: Text\n\n**${long}** **c**`)).toEqual([
    ["Thema:", ""], ["a", "1"], ["b", "2"], [long, ""], ["c", "3"],
  ]);
});

it("in den Details behält nur derselbe Begriff seine Farbe", () => {
  expect(terms("> [!abstract]- Details\n> **b** **a** **neu**\n\n**a** und **b**")).toEqual([
    ["b", "2"], ["a", "1"], ["neu", ""], ["a", "1"], ["b", "2"],
  ]);
});

it("Lückentext: nur die aufgedeckte Lücke", () => {
  const cloze = "**Die** Stadt <span style='color:#2196f3'>Bonn</span> <span style='color:var(--code-comment)'>[...]</span>";
  expect(terms(cloze, colourCloze)).toEqual([["Die", ""], ["Bonn", "cloze 1"], ["[...]", "cloze cloze-hidden"]]);
});
