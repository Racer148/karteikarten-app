import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseNote } from "./parser";
import { parseQuiz, type Quiz } from "./quiz";
import { parseSettings } from "./settings";

const s = parseSettings("{}").settings;
const SOURCE = "„Zitat“ [[Fächer/X/Abschriften/01|01]], S. 4";
const quiz = (front: string, back: string): Quiz | null => {
  const cards = parseNote("Q.md", `#flashcards/q\n\n${front}\n?\n${back}\n`, s).questions.flatMap((q) => q.cards);
  expect(cards).toHaveLength(1);
  return parseQuiz(cards[0]!);
};
const OPTIONS = "Was ist rot?\nzweite Zeile\nA) Gras\nB) Tomate\nC) Himmel";

describe("Auswahl", () => {
  it("eine richtige Möglichkeit; von der Quelle bleibt die Seite", () => {
    expect(quiz(OPTIONS, `**B** Tomate\n${SOURCE} · Bild`)).toEqual({
      kind: "choice",
      question: "Was ist rot?\nzweite Zeile",
      options: [{ text: "Gras", right: false }, { text: "Tomate", right: true }, { text: "Himmel", right: false }],
      rest: "„Zitat“ S.\u00a04 · Bild",
    });
  });

  it("mehrere richtige", () => {
    const q = quiz(OPTIONS, `**A** Gras\n**C** Himmel\n${SOURCE}`);
    expect(q?.kind === "choice" && q.options.map((o) => o.right)).toEqual([true, false, true]);
    expect(q?.rest).toBe("„Zitat“ S.\u00a04");
  });

  it.each([
    ["Antworttext weicht ab", OPTIONS, "**B** Paprika"],
    ["Buchstabe gibt es nicht", OPTIONS, "**D** Tomate"],
    ["keine Lösung", OPTIONS, "Tomate"],
    ["Buchstaben mit Lücke", "Was?\nA) Gras\nC) Himmel", "**A** Gras"],
    ["nur eine Möglichkeit", "Was?\nA) Gras", "**A** Gras"],
    ["Text nach den Möglichkeiten", `${OPTIONS}\nTipp: Gemüse`, "**B** Tomate"],
    ["keine Frage", "A) Gras\nB) Tomate", "**A** Gras"],
  ])("%s → normale Karte", (_name, front, back) => {
    expect(quiz(front, back)).toBeNull();
  });
});

describe("Wahr/falsch und Reihenfolge", () => {
  it("wahr/falsch", () => {
    expect(quiz("Wasser ist nass.\n(wahr/falsch)", `**falsch**\n${SOURCE}`)).toEqual({
      kind: "truth",
      question: "Wasser ist nass.",
      options: [{ text: "Wahr", right: false }, { text: "Falsch", right: true }],
      rest: "„Zitat“ S.\u00a04",
    });
    expect(quiz("Wasser ist nass.\n(wahr/falsch)", "vielleicht")).toBeNull();
  });

  it("Reihenfolge: Möglichkeiten in der richtigen Folge, die wiederholende Zeile entfällt", () => {
    expect(quiz(OPTIONS, `**C → A → B**\nHimmel → Gras → Tomate\n${SOURCE}`)).toEqual({
      kind: "order",
      question: "Was ist rot?\nzweite Zeile",
      options: ["Himmel", "Gras", "Tomate"],
      rest: "„Zitat“ S.\u00a04",
    });
    expect(quiz(OPTIONS, "**C → A → B**\nanders")?.rest).toBe("anders");
    expect(quiz(OPTIONS, "**C → A**")).toBeNull();
    expect(quiz(OPTIONS, "**C → A → A**")).toBeNull();
  });
});

describe("Freie Antwort", () => {
  it("trennt Antwort und Zitat; Bilder bleiben", () => {
    expect(quiz("Was zeigt ![[a.png]]?", `Ein Haus\n![[b.png]]\n${SOURCE}`)).toEqual({
      kind: "free",
      question: "Was zeigt ![[a.png]]?",
      answer: "Ein Haus\n![[b.png]]",
      rest: "„Zitat“ S.\u00a04",
    });
  });

  it("gewöhnliche Karten und Lückentexte sind keine Quizkarten", () => {
    expect(quiz("Frage?", "Antwort\n> [!abstract]- Details\n> „Zitat“ aus [[Notiz]]")).toBeNull();
    const cloze = parseNote("L.md", "#flashcards/l\n\nDie Stadt ist ==Bonn==.\n", s).questions[0]!.cards[0]!;
    expect(parseQuiz(cloze)).toBeNull();
  });
});

// The author's own quiz notes, if they are at hand (never part of the repo).
const dir = process.env.QUIZ_DIR ?? "";
describe.skipIf(!dir || !existsSync(dir))("alle Quizkarten des Vaults", () => {
  it("werden so erkannt, wie ihr Typ im Kommentar sagt", () => {
    const kinds: Record<string, string> = { mc: "choice", wf: "truth", reihe: "order", frei: "free" };
    let n = 0;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
      const text = readFileSync(`${dir}/${file}`, "utf8");
      const meta = [...text.matchAll(/<!--quiz id: (\w+) \| typ: (\w+)(?: \| loesung: (\w+))?/g)];
      const cards = parseNote(file, text, s).questions.flatMap((q) => q.cards);
      expect(cards).toHaveLength(meta.length);
      cards.forEach((card, i) => {
        const [, id, typ, solution] = meta[i]!;
        const q = parseQuiz(card);
        expect([id, q?.kind]).toEqual([id, kinds[typ!]]);
        if (q?.kind === "choice") {
          expect([id, q.options.flatMap((o, j) => (o.right ? [String.fromCharCode(65 + j)] : [])).join("")]).toEqual([id, solution]);
        }
        expect(q!.rest).not.toMatch(/(?<!!)\[\[/);
        n++;
      });
    }
    expect(n).toBeGreaterThan(0);
  });
});
