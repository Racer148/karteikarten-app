import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseNote } from "./parser";
import { parseSettings, type SrSettings } from "./settings";
import { noteTags } from "./tags";

const defaults = (): SrSettings => parseSettings("{}").settings;

/** A note with the deck tag in the frontmatter, followed by `body`. */
const note = (body: string) => `---\ntags: [flashcards]\n---\n\n${body}\n`;

const parse = (text: string, settings: SrSettings = defaults()) => parseNote("Ordner/Notiz.md", text, settings);

describe("parseNote: Kartenarten", () => {
  it("einzeilig Frage::Antwort ergibt 1 Karte", () => {
    const { questions } = parse(note("Hauptstadt von Atlantis::Poseidonia"));
    expect(questions).toHaveLength(1);
    expect(questions[0]!.cards).toEqual([
      { index: 0, front: "Hauptstadt von Atlantis", back: "Poseidonia", schedule: null, isCloze: false },
    ]);
    expect(questions[0]!.originalText).toBe("Hauptstadt von Atlantis::Poseidonia");
    expect(questions[0]!.deckPaths).toEqual(["flashcards"]);
    expect(questions[0]!.firstLine).toBe(4);
    expect(questions[0]!.srComment).toBeNull();
  });

  it("A:::B ergibt 2 Karten, vorwärts und rückwärts", () => {
    const { questions } = parse(note("Hund:::Wauwau"));
    expect(questions).toHaveLength(1);
    expect(questions[0]!.cards.map((c) => [c.index, c.front, c.back])).toEqual([
      [0, "Hund", "Wauwau"],
      [1, "Wauwau", "Hund"],
    ]);
  });

  it("mehrzeilig mit ? über drei Antwortzeilen und einklappbarem Callout ergibt 1 Karte", () => {
    const body = [
      "Welche Farben hat der Regenbogen von Zyx?",
      "?",
      "- Rot",
      "- Grün",
      "- Blau",
      "> [!note]- Mehr dazu",
      "> Nur in Zyx gibt es genau drei.",
    ].join("\n");
    const { questions } = parse(note(body));
    expect(questions).toHaveLength(1);
    const [card] = questions[0]!.cards;
    expect(questions[0]!.cards).toHaveLength(1);
    expect(card!.front).toBe("Welche Farben hat der Regenbogen von Zyx?");
    expect(card!.back).toBe("- Rot\n- Grün\n- Blau\n> [!note]- Mehr dazu\n> Nur in Zyx gibt es genau drei.");
    expect(questions[0]!.originalText).toBe(body);
  });

  it("mehrzeilig nimmt Leerzeichen am Zeilenende nicht in den Text (wie das Plugin)", () => {
    const { questions } = parse(note("Frage  \n?\nZeile eins  \nZeile zwei"));
    expect(questions[0]!.originalText).toBe("Frage\n?\nZeile eins\nZeile zwei");
  });

  it("?? ergibt 2 Karten", () => {
    const { questions } = parse(note("Oben\n??\nUnten"));
    expect(questions[0]!.cards.map((c) => [c.front, c.back])).toEqual([
      ["Oben", "Unten"],
      ["Unten", "Oben"],
    ]);
  });

  it("Lückentext mit ==…== ergibt eine Karte pro Lücke, index 0 und 1", () => {
    const { questions } = parse(note("Die ==Hauptstadt== von ==Frankreich=="));
    expect(questions).toHaveLength(1);
    const cards = questions[0]!.cards;
    expect(cards.map((c) => c.index)).toEqual([0, 1]);
    // clozecraft shows the other gaps of a simple cloze note as plain text.
    const ask = "<span style='color:#2196f3'>[...]</span>";
    const show = (a: string) => `<span style='color:#2196f3'>${a}</span>`;
    expect(cards[0]!.front).toBe(`Die ${ask} von Frankreich`);
    expect(cards[0]!.back).toBe(`Die ${show("Hauptstadt")} von Frankreich`);
    expect(cards[1]!.front).toBe(`Die Hauptstadt von ${ask}`);
    expect(cards[1]!.back).toBe(`Die Hauptstadt von ${show("Frankreich")}`);
  });

  it("ohne Lückenmuster ist ==…== kein Lückentext", () => {
    const settings = { ...defaults(), clozePatterns: [] };
    expect(parse(note("Die ==Hauptstadt== von ==Frankreich=="), settings).questions).toEqual([]);
  });
});

describe("parseNote: Lernstand", () => {
  it("liest den SR-Kommentar; 2000-01-01 bedeutet neue Karte", () => {
    const comment = "<!--SR:!2026-12-20,3,250!2000-01-01,1,250-->";
    const { questions } = parse(note(`Hund:::Wauwau\n${comment}`));
    const q = questions[0]!;
    expect(q.cards[0]!.schedule).toEqual({ due: "2026-12-20", interval: 3, ease: 250 });
    expect(q.cards[1]!.schedule).toBeNull();
    expect(q.srComment).toBe(comment);
    expect(q.originalText).toBe(`Hund:::Wauwau\n${comment}`);
    expect(q.cards[0]!.front).toBe("Hund");
  });

  it("liest den SR-Kommentar mehrzeiliger Karten und am Zeilenende", () => {
    const { questions } = parse(note("Frage\n?\nAntwort <!--SR:!2026-01-02,10,270-->"));
    expect(questions[0]!.cards).toEqual([
      { index: 0, front: "Frage", back: "Antwort", schedule: { due: "2026-01-02", interval: 10, ease: 270 }, isCloze: false },
    ]);
  });

  it("überzählige Einträge im SR-Kommentar werden ignoriert", () => {
    const { questions } = parse(note("A::B\n<!--SR:!2026-01-02,10,270!2026-03-04,5,230-->"));
    expect(questions[0]!.cards).toHaveLength(1);
    expect(questions[0]!.cards[0]!.schedule).toEqual({ due: "2026-01-02", interval: 10, ease: 270 });
  });

  it("akzeptiert die übrigen Datumsformate des Plugins", () => {
    const { questions } = parse(note("A:::B\n<!--SR:!20-12-2026,3,250!Sun Dec 20 2026,4,260-->"));
    expect(questions[0]!.cards.map((c) => c.schedule)).toEqual([
      { due: "2026-12-20", interval: 3, ease: 250 },
      { due: "2026-12-20", interval: 4, ease: 260 },
    ]);
  });

  it("trennt Block-ID ab, aber nicht aus originalText", () => {
    const { questions } = parse(note("Frage::Antwort ^abc-1"));
    expect(questions[0]!.cards[0]!.back).toBe("Antwort");
    expect(questions[0]!.originalText).toBe("Frage::Antwort ^abc-1");
  });
});

describe("parseNote: Stapel", () => {
  it("Frontmatter-Tag plus Zeile #flashcards/fach/01 ergibt den Stapel aus der Zeile", () => {
    const text = "---\ntags: [flashcards]\n---\n\n#flashcards/fach/01\n\nFrage::Antwort\n";
    const { questions } = parse(text);
    expect(questions.map((q) => q.deckPaths)).toEqual([["flashcards/fach/01"]]);
  });

  it("Fragen vor der Tag-Zeile bleiben im Frontmatter-Stapel", () => {
    const text = "---\ntags: [flashcards]\n---\n\nEins::1\n\n#flashcards/fach/01\n\nZwei::2\n";
    const { questions } = parse(text);
    expect(questions.map((q) => q.deckPaths)).toEqual([["flashcards"], ["flashcards/fach/01"]]);
  });

  it("mehrere Frontmatter-Tags ergeben mehrere Stapel", () => {
    const text = "---\ntags:\n  - flashcards\n  - flashcards/fach/02\n---\n\nFrage::Antwort\n";
    expect(parse(text).questions[0]!.deckPaths).toEqual(["flashcards", "flashcards/fach/02"]);
  });

  it("Tag am Anfang der Frage bestimmt ihren Stapel und gehört nicht zur Karte", () => {
    const text = "---\ntags: [flashcards]\n---\n\n#flashcards/extra Frage::Antwort\n";
    const q = parse(text).questions[0]!;
    expect(q.deckPaths).toEqual(["flashcards/extra"]);
    expect(q.cards[0]!.front).toBe("Frage");
    expect(q.originalText).toBe("#flashcards/extra Frage::Antwort");
  });

  it("nur Inline-Tag ohne Frontmatter genügt", () => {
    const { questions } = parse("#flashcards/fach\n\nFrage::Antwort\n");
    expect(questions.map((q) => q.deckPaths)).toEqual([["flashcards/fach"]]);
  });

  it("eine Datei ohne passenden Tag ergibt 0 Fragen", () => {
    expect(parse("---\ntags: [notiz]\n---\n\nFrage::Antwort\n").questions).toEqual([]);
    expect(parse("#flashcard\n\nFrage::Antwort\n").questions).toEqual([]);
  });

  it("ein Tag nur in der Frage selbst genügt für ihren Stapel", () => {
    const { questions } = parse("Frage::Antwort #flashcards\n");
    expect(questions.map((q) => q.deckPaths)).toEqual([["flashcards"]]);
  });

  it("BOM am Dateianfang ändert weder Stapel noch Text", () => {
    const text = "---\ntags: [flashcards, flashcards/fach/02]\n---\n\nFrage::Antwort\n";
    const withBom = parse("\uFEFF" + text);
    expect(withBom).toEqual(parse(text));
    expect(withBom.questions[0]!.deckPaths).toEqual(["flashcards", "flashcards/fach/02"]);
    expect(withBom.questions[0]!.originalText).toBe("Frage::Antwort");
  });

  it("Frontmatter braucht Zäune aus genau ---, für Tags und Parser gleich", () => {
    const text = "--- \ntags: [flashcards]\n---\n\nFrage::Antwort\n";
    expect(noteTags(text)).toEqual([]);
    expect(parse(text).questions).toEqual([]);
  });

  it("flashcardTagsToIgnore schließt die Notiz aus", () => {
    const settings = { ...defaults(), flashcardTagsToIgnore: ["#privat"] };
    expect(parse(note("#privat\n\nFrage::Antwort"), settings).questions).toEqual([]);
  });

  it("convertFoldersToDecks nimmt den Ordnerpfad als Stapel", () => {
    const settings = { ...defaults(), convertFoldersToDecks: true };
    const { questions } = parseNote("Fach/Kapitel/Notiz.md", "Frage::Antwort\n", settings);
    expect(questions[0]!.deckPaths).toEqual(["Fach/Kapitel"]);
  });
});

describe("parseNote: wie parse() im Plugin", () => {
  it("überspringt <!-- … --> (kein SR) samt der folgenden Zeile", () => {
    const text = note("<!-- Kommentar -->\nVersteckt::Nein\n\nFrage::Antwort");
    expect(parse(text).questions.map((q) => q.originalText)).toEqual(["Frage::Antwort"]);
  });

  it("ein mehrzeiliger HTML-Kommentar überspringt den Rest der Datei", () => {
    const text = note("Vorher::1\n\n<!-- Kommentar\nüber zwei Zeilen -->\n\nNachher::2");
    expect(parse(text).questions.map((q) => q.originalText)).toEqual(["Vorher::1"]);
  });

  it("firstLine bleibt auf der Zeile eines übersprungenen <!-- -->-Kommentars stehen", () => {
    // Zeilen: 0-2 Frontmatter, 3 leer, 4 Kommentar, 5 übersprungen, 6 Fragebeginn.
    const { questions } = parse(note("<!-- c -->\nÜbersprungen\nFrage\n?\nAntwort"));
    expect(questions.map((q) => [q.originalText, q.firstLine])).toEqual([["Frage\n?\nAntwort", 4]]);
  });

  it("firstLine einer Frage direkt nach einer einzeiligen Karte ist deren Zeile", () => {
    const { questions } = parse(note("A::B\nFrage\n?\nAntwort"));
    expect(questions.map((q) => [q.originalText, q.firstLine])).toEqual([
      ["A::B", 4],
      ["Frage\n?\nAntwort", 4],
    ]);
  });

  it(":: im Inline-Code ist kein Trenner", () => {
    expect(parse(note("Der Operator `a::b` ist hier kein Trenner")).questions).toEqual([]);
  });

  it("Codeblock gehört zur mehrzeiligen Karte", () => {
    const body = "Was gibt das aus?\n```\nprint('a')\n\nprint('b')\n```\n?\nab";
    const { questions } = parse(note(body));
    expect(questions).toHaveLength(1);
    expect(questions[0]!.cards[0]!.back).toBe("ab");
    expect(questions[0]!.cards[0]!.front).toBe("Was gibt das aus?\n```\nprint('a')\n\nprint('b')\n```");
  });
});

describe("noteTags", () => {
  it("liest Frontmatter-Tags als Liste, Flow-Liste und Text", () => {
    expect(noteTags("---\ntags:\n  - a\n  - '#b/c'\n---\n")).toEqual(["#a", "#b/c"]);
    expect(noteTags("---\ntags: [a, b]\n---\n")).toEqual(["#a", "#b"]);
    expect(noteTags("---\ntags: a\n---\n")).toEqual(["#a"]);
  });

  it("liest Inline-Tags, aber nicht in Code, Links oder Überschriften-Rauten", () => {
    const text = [
      "# Überschrift #eins",
      "Text #zwei/drei und#nicht und `#code` und [[Datei#anker]]",
      "```",
      "#imcode",
      "```",
      "#123 ist keine Zahl-Tag, \\#escaped auch nicht",
      "- #vier.",
    ].join("\n");
    expect(noteTags(text)).toEqual(["#eins", "#zwei/drei", "#vier"]);
  });

  it("Frontmatter-Tags stehen vor den Inline-Tags", () => {
    expect(noteTags("---\ntags: [x]\n---\n#y\n")).toEqual(["#x", "#y"]);
  });
});

// Referenz aus dem laufenden Obsidian (Task 1), nicht eingecheckt.
type Reference = {
  files: Array<{
    path: string;
    questions: Array<{
      deckPaths: string[];
      originalText: string;
      cards: Array<{ front: string; back: string; schedule: string | null }>;
    }>;
  }>;
};

const privateDir = new URL("../../fixtures/private/", import.meta.url);
const referenceFile = new URL("reference.json", privateDir);
const dataJsonFile = new URL("vault/.obsidian/plugins/obsidian-spaced-repetition/data.json", privateDir);

describe.skipIf(!existsSync(referenceFile) || !existsSync(dataJsonFile))("parseNote gegen die Referenz des Plugins", () => {
  const reference: Reference = existsSync(referenceFile) ? JSON.parse(readFileSync(referenceFile, "utf8")) : { files: [] };
  const settings = existsSync(dataJsonFile) ? parseSettings(readFileSync(dataJsonFile, "utf8")).settings : defaults();
  const readVaultFile = (path: string) => readFileSync(new URL(`vault/${encodeURI(path)}`, privateDir), "utf8");

  const parsed = reference.files.map((file) => {
    const { questions } = parseNote(file.path, readVaultFile(file.path), settings);
    return {
      path: file.path,
      questions: questions.map((q) => ({
        deckPaths: q.deckPaths,
        originalText: q.originalText,
        cards: q.cards.map((c) => ({
          front: c.front,
          back: c.back,
          schedule: c.schedule ? `!${c.schedule.due},${c.schedule.interval},${c.schedule.ease}` : null,
        })),
      })),
    };
  });

  it.each(reference.files.map((file, i) => [file.path, i] as const))("%s", (_path, i) => {
    expect(parsed[i]).toEqual(reference.files[i]);
  });

  it("Kartenzahl je Fach wie im Plugin (319 und 84)", () => {
    const group = (path: string) => path.split("/").slice(0, 2).join("/");
    const sums = (files: Reference["files"]) => {
      const out = new Map<string, number>();
      for (const f of files) {
        const n = f.questions.reduce((sum, q) => sum + q.cards.length, 0);
        out.set(group(f.path), (out.get(group(f.path)) ?? 0) + n);
      }
      return out;
    };
    const ours = sums(parsed);
    expect(ours).toEqual(sums(reference.files));
    expect([...ours.values()].sort((a, b) => a - b)).toEqual([84, 319]);
  });
});

describe("parseNote: Kartenart", () => {
  it("isCloze nur bei Lückentext-Karten", () => {
    const { questions } = parse(note("A::B\n\nC:::D\n\nE\n?\nF\n\nDie ==Hauptstadt== ist ==Paris=="));
    expect(questions.map((q) => q.cards.map((c) => c.isCloze))).toEqual([[false], [false, false], [false], [true, true]]);
  });
});

describe("parseNote: Kontext (Überschriften über der Frage, wie getQuestionContext)", () => {
  const ctx = (body: string) => parse(note(body)).questions.map((q) => q.context);

  it("liefert den Überschriftenpfad über jeder Frage", () => {
    const body = [
      "# Kapitel 1",
      "A::1",
      "## Abschnitt 1.1",
      "B::2",
      "### Teil a",
      "C::3",
      "## Abschnitt 1.2",
      "D::4",
      "# Kapitel 2",
      "E::5",
    ].join("\n\n");
    expect(ctx(body)).toEqual([
      ["Kapitel 1"],
      ["Kapitel 1", "Abschnitt 1.1"],
      ["Kapitel 1", "Abschnitt 1.1", "Teil a"],
      ["Kapitel 1", "Abschnitt 1.2"],
      ["Kapitel 2"],
    ]);
  });

  it("ohne Überschrift davor ist der Kontext leer", () => {
    expect(ctx("A::1\n\n# Später\n\nB::2")).toEqual([[], ["Später"]]);
  });

  it("ein tieferer Sprung und ein höheres Level danach", () => {
    expect(ctx("## Zwei\n\n#### Vier\n\nA::1\n\n### Drei\n\nB::2")).toEqual([
      ["Zwei", "Vier"],
      ["Zwei", "Drei"],
    ]);
  });

  it("Fußnoten entfernt, Text getrimmt, schließende # entfernt", () => {
    expect(ctx("#   Titel[^1] mit Fußnote[^12]  ##\n\nA::1")).toEqual([["Titel mit Fußnote"]]);
  });

  it("keine Überschriften in Codeblöcken, im Frontmatter oder ohne Leerzeichen nach #", () => {
    const text = "---\ntags: [flashcards]\n# kein: Kontext\n---\n\n```\n# Code\n```\n\n#tag\n\n####### sieben\n\nA::1\n";
    expect(parse(text).questions.map((q) => q.context)).toEqual([[]]);
  });

  it("zählt Zeilen inklusive Frontmatter (firstLineNum)", () => {
    const text = "---\ntags: [flashcards]\n---\n# Oben\n\nA::1\n";
    expect(parse(text).questions.map((q) => q.context)).toEqual([["Oben"]]);
  });
});
