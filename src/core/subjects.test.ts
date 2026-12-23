import { describe, expect, it } from "vitest";
import { parseNote } from "./parser";
import { parseSettings } from "./settings";
import { buildSubjects, groupChapters, isOverviewPath, parseSubjectInfo, type SubjectInfo } from "./subjects";

const s = parseSettings("{}").settings;
const note = (path: string, tag: string, ...fronts: string[]) =>
  parseNote(path, `#flashcards/${tag}\n\n${fronts.map((f) => `${f}::Antwort`).join("\n\n")}\n`, s);
const info = (over: Partial<SubjectInfo> = {}): SubjectInfo => ({ exam: null, short: null, title: null, ...over });

describe("parseSubjectInfo", () => {
  it("liest Termin, Kurzname und Fach aus den Properties", () => {
    const text = '---\nfach: "Physik: Grundlagen"\nkurzname: Physik # kurz\nprüfungstermin: 2027-02-05\nbereich: X\n---\n\nkurzname: nicht das\n';
    expect(parseSubjectInfo(text)).toEqual({ exam: "2027-02-05", short: "Physik", title: "Physik: Grundlagen" });
  });

  it("erkennt den Schlüssel auch mit zerlegtem ü und Windows-Zeilenenden", () => {
    expect(parseSubjectInfo("---\nprüfungstermin: 2027-02-05\n---\n".normalize("NFD").replace(/\n/g, "\r\n")).exam).toBe("2027-02-05");
  });

  it.each(["", "2027-02-30", "05.02.2027", "offen"])("Termin „%s“ zählt nicht", (value) => {
    expect(parseSubjectInfo(`---\nprüfungstermin: ${value}\nfach: A\n---\n`)).toEqual(info({ title: "A" }));
  });

  it("ohne Properties ist alles leer", () => {
    expect(parseSubjectInfo("# Physik\n\nfach: A\n")).toEqual(info());
  });
});

it("isOverviewPath: nur die Übersicht eines Fachs, auch mit zerlegten Umlauten", () => {
  expect(isOverviewPath("Fächer/Physik/_Übersicht.md")).toBe(true);
  expect(isOverviewPath("Fächer/Physik/_Übersicht.md".normalize("NFD"))).toBe(true);
  expect(isOverviewPath("Archiv/Chemie/_Übersicht.md")).toBe(true);
  expect(isOverviewPath("Bewerbungen/X/_Übersicht.md")).toBe(false);
  expect(isOverviewPath("Fächer/Physik/Karten/_Übersicht.md")).toBe(false);
});

describe("buildSubjects", () => {
  it("fasst Lern- und Quizkarten eines Fachs zusammen und nimmt Namen und Termin aus der Übersicht", () => {
    const subjects = buildSubjects(
      [
        note("_System/Quiz/Technische Physik/Quiz 02_Kraft_WS26-27_notes.md", "technische-physik/02-kraft-ws26-27-notes", "Q"),
        note("Fächer/Technische Physik/Karteikarten/02 Kraft.md", "physik/02-kraft", "A", "B"),
      ],
      { "Fächer/Technische Physik/_Übersicht.md": info({ exam: "2027-02-05", short: "Physik", title: "Technische Physik I" }) },
    );
    expect(subjects).toHaveLength(1);
    expect(subjects[0]).toMatchObject({ key: "Technische Physik", name: "Physik", title: "Technische Physik I", exam: "2027-02-05", archived: false });
    expect(subjects[0]!.chapters.map((c) => [c.name, c.cards.length])).toEqual([["Kraft", 2], ["Quiz: Kraft", 1]]);
  });

  it("zerlegte Umlaute im Pfad ergeben dasselbe Fach", () => {
    const subjects = buildSubjects(
      [note("Fächer/Übertragung/A.md".normalize("NFD"), "ue/01", "A"), note("Fächer/Übertragung/B.md", "ue/02", "B")],
      { ["Fächer/Übertragung/_Übersicht.md".normalize("NFD")]: info({ exam: "2027-02-05" }) },
    );
    expect(subjects.map((x) => [x.name, x.exam])).toEqual([["Übertragung", "2027-02-05"]]);
  });

  it("Archiv: Ordner Archiv oder nur dort eine Übersicht; ein Fach an beiden Orten ist aktiv", () => {
    const subjects = buildSubjects(
      [
        note("Archiv/Alt/K.md", "alt", "A"),
        note("_System/Quiz/Nur Quiz/Quiz 01.md", "nq/01", "A"),
        note("Archiv/Beides/K.md", "b1", "A"),
        note("Fächer/Beides/K.md", "b2", "A"),
      ],
      { "Archiv/Nur Quiz/_Übersicht.md": info() },
    );
    expect(subjects.map((x) => [x.name, x.archived])).toEqual([["Alt", true], ["Beides", false], ["Nur Quiz", true]]);
  });

  it("Karten außerhalb der Fachordner: nach dem ersten Tag unter flashcards", () => {
    const subjects = buildSubjects([note("Notizen/X.md", "alte-sprachen/01", "A"), note("Y.md", "alte-sprachen/02", "B")], {});
    expect(subjects).toHaveLength(1);
    expect(subjects[0]).toMatchObject({ name: "Alte sprachen", exam: null, archived: false });
  });

  it("Kapitel: nach der Nummer im Tag, dann Lernkarten vor Quiz", () => {
    const names = buildSubjects(
      [
        note("Fächer/F/K/10 Kapitel 9 · Zehn (Bilder).md", "f/10-kapitel-9", "A"),
        note("Fächer/F/K/02 Kapitel 1 · Zwei.md", "f/02-kapitel-1", "A"),
        note("_System/Quiz/F/Quiz 03_Drei_WS2627_notes.md", "ff/03-drei-ws2627-notes", "A"),
        note("_System/Quiz/F/Quiz 02_Zwei_WS26-27_notes.md", "ff/02-zwei-ws26-27-notes", "A"),
        note("Fächer/F/K/Ohne Nummer.md", "f/ohne", "A"),
      ],
      {},
    )[0]!.chapters.map((c) => c.name);
    expect(names).toEqual(["Zwei", "Quiz: Zwei", "Quiz: Drei", "Zehn", "Ohne Nummer"]);
  });

  it("ein Stapel aus mehreren Dateien heißt wie ihr Ordner; jede Karte zählt einmal im tiefsten Stapel", () => {
    const text = (f: string) => `---\ntags: [flashcards, flashcards/g/01]\n---\n\n${f}::Antwort\n`;
    const [subject] = buildSubjects(
      ["Q01_Eins", "Q02_Zwei"].map((n) => parseNote(`Archiv/G/01_Q01_Q10_Grundlagen_Thermo/${n}.md`, text(n), s)),
      {},
    );
    expect(subject!.chapters.map((c) => [c.name, c.cards.length])).toEqual([["Grundlagen Thermo", 2]]);
  });
});

describe("groupChapters", () => {
  const groups = (...notes: ReturnType<typeof note>[]) =>
    groupChapters(buildSubjects(notes, {})[0]!.chapters).map((g) => [g.chapter.number, g.chapter.name, g.quiz?.name ?? null]);

  it("ordnet das Quiz dem Kapitel mit derselben Nummer zu; ohne Kapitel steht es allein", () => {
    expect(
      groups(
        note("Fächer/F/K/02 Zwei.md", "f/02-zwei", "A"),
        note("Fächer/F/K/Übungen.md", "f/uebungen", "A"),
        note("_System/Quiz/F/Quiz 02_Zwei_notes.md", "ff/02-zwei-notes", "A"),
        note("_System/Quiz/F/Quiz 03_Drei_notes.md", "ff/03-drei-notes", "A"),
      ),
    ).toEqual([[2, "Zwei", "Quiz: Zwei"], [3, "Quiz: Drei", null], [null, "Übungen", null]]);
  });

  it("bei zwei Kapiteln oder zwei Quiz mit derselben Nummer geht nichts verloren", () => {
    const study = (n: string) => note(`Fächer/F/K/02 ${n}.md`, `f/02-${n}`, "A");
    const quiz = (n: string) => note(`_System/Quiz/F/Quiz 02_${n}_notes.md`, `ff/02-${n}`, "A");
    expect(groups(study("A"), study("B"), quiz("A"))).toHaveLength(3);
    expect(groups(study("A"), quiz("A"), quiz("B"))).toHaveLength(3);
  });

  it("nennt der Dateiname das Kapitel, gilt dessen Nummer statt der Reihenfolge", () => {
    expect(
      groups(note("Fächer/F/K/01 Prolog.md", "f/01-prolog", "A"), note("Fächer/F/K/02 Kapitel 1 · Zwei.md", "f/02-kapitel-1", "A")),
    ).toEqual([[null, "Prolog", null], [1, "Zwei", null]]);
  });
});
