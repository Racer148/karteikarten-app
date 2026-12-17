import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSettings } from "./settings";

const realDataJson = new URL(
  "../../fixtures/private/vault/.obsidian/plugins/obsidian-spaced-repetition/data.json",
  import.meta.url,
);

describe.skipIf(!existsSync(realDataJson))("parseSettings mit der echten data.json", () => {
  it("liest die Einstellungen ohne Probleme", () => {
    const { settings, problems } = parseSettings(readFileSync(realDataJson, "utf8"));
    expect(settings.algorithm).toBe("SM-2-OSR");
    expect(settings.baseEase).toBe(250);
    expect(settings.loadBalance).toBe(true);
    expect(settings.multilineCardSeparator).toBe("?");
    expect(problems).toEqual([]);
  });
});

const PLUGIN_DEFAULTS = {
  flashcardTags: ["#flashcards"],
  flashcardTagsToIgnore: [],
  convertFoldersToDecks: false,
  singleLineCardSeparator: "::",
  singleLineReversedCardSeparator: ":::",
  multilineCardSeparator: "?",
  multilineReversedCardSeparator: "??",
  multilineCardEndMarker: "",
  clozePatterns: ["==[123;;]answer[;;hint]=="],
  convertHighlightsToClozes: true,
  convertBoldTextToClozes: false,
  convertCurlyBracketsToClozes: false,
  flashcardCardOrder: "DueFirstRandom",
  flashcardDeckOrder: "PrevDeckComplete_Sequential",
  burySiblingCards: false,
  algorithm: "SM-2-OSR",
  baseEase: 250,
  lapsesIntervalChange: 0.5,
  easyBonus: 1.3,
  loadBalance: true,
  maximumInterval: 36525,
  startOfDay: "00:00:00",
  dataStore: "NOTES",
  cardCommentOnSameLine: false,
  useCalloutsForSchedulingComments: false,
  showContextInCards: true,
  showIntervalInReviewButtons: true,
  flashcardAgainText: "Again",
  flashcardHardText: "Hard",
  flashcardGoodText: "Good",
  flashcardEasyText: "Easy",
};

const withSettings = (settings: Record<string, unknown>) => JSON.stringify({ settings });

describe("parseSettings mit synthetischen Daten", () => {
  it("liest showContextInCards", () => {
    expect(parseSettings(withSettings({ showContextInCards: false })).settings.showContextInCards).toBe(false);
  });

  it("liefert ohne gespeicherte Einstellungen genau die Plugin-Vorgaben", () => {
    const { settings, problems } = parseSettings(JSON.stringify({ buryDate: "2026-01-01" }));
    expect(settings).toEqual(PLUGIN_DEFAULTS);
    expect(problems).toEqual([]);
  });

  it("füllt fehlende Felder mit den Plugin-Vorgaben und behält gesetzte", () => {
    const { settings } = parseSettings(
      withSettings({ baseEase: 230, flashcardTags: ["#karten"], convertHighlightsToClozes: true }),
    );
    expect(settings.baseEase).toBe(230);
    expect(settings.flashcardTags).toEqual(["#karten"]);
    expect(settings.singleLineCardSeparator).toBe("::");
    expect(settings.maximumInterval).toBe(36525);
    expect(settings.flashcardGoodText).toBe("Good");
  });

  it("baut fehlende clozePatterns wie die Plugin-Migration aus den convert*-Schaltern", () => {
    const highlightsOnly = parseSettings(withSettings({ convertHighlightsToClozes: true }));
    expect(highlightsOnly.settings.clozePatterns).toEqual(["==[123;;]answer[;;hint]=="]);

    const all = parseSettings(
      withSettings({
        convertHighlightsToClozes: true,
        convertBoldTextToClozes: true,
        convertCurlyBracketsToClozes: true,
      }),
    );
    expect(all.settings.clozePatterns).toEqual([
      "==[123;;]answer[;;hint]==",
      "**[123;;]answer[;;hint]**",
      "{{[123;;]answer[;;hint]}}",
    ]);

    const none = parseSettings(withSettings({ convertHighlightsToClozes: false }));
    expect(none.settings.clozePatterns).toEqual([]);
  });

  it("übernimmt gespeicherte clozePatterns unverändert", () => {
    const { settings } = parseSettings(
      withSettings({ clozePatterns: ["{{[123;;]answer}}"], convertBoldTextToClozes: true }),
    );
    expect(settings.clozePatterns).toEqual(["{{[123;;]answer}}"]);
  });

  it("migriert randomizeCardOrder zu flashcardCardOrder", () => {
    const random = parseSettings(withSettings({ randomizeCardOrder: true }));
    expect(random.settings.flashcardCardOrder).toBe("DueFirstRandom");
    expect(random.settings.flashcardDeckOrder).toBe("PrevDeckComplete_Sequential");

    const sequential = parseSettings(withSettings({ randomizeCardOrder: false }));
    expect(sequential.settings.flashcardCardOrder).toBe("DueFirstSequential");
    expect(sequential.settings.flashcardDeckOrder).toBe("PrevDeckComplete_Sequential");
  });

  it("lässt randomizeCardOrder liegen, wenn schon eine Reihenfolge gesetzt ist", () => {
    const { settings } = parseSettings(
      withSettings({ randomizeCardOrder: false, flashcardCardOrder: "EveryCardRandomDeckAndCard" }),
    );
    expect(settings.flashcardCardOrder).toBe("EveryCardRandomDeckAndCard");
  });

  it("meldet einen anderen Algorithmus als genau ein Problem", () => {
    const { settings, problems } = parseSettings(withSettings({ algorithm: "FSRS" }));
    expect(settings.algorithm).toBe("FSRS");
    expect(problems).toEqual([
      "Dein Plugin nutzt FSRS. Die App unterstützt nur SM-2-OSR und schreibt keinen Lernstand.",
    ]);
  });

  it("meldet einen anderen Speicherort als genau ein Problem", () => {
    const { problems } = parseSettings(withSettings({ dataStore: "FILE" }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("FILE");
  });

  it("gibt Listen als Kopien heraus, Änderungen wirken nicht auf den nächsten Aufruf", () => {
    const first = parseSettings("{}").settings;
    first.flashcardTags.push("#fremd");
    first.flashcardTagsToIgnore.push("#fremd");
    first.clozePatterns.length = 0;
    parseSettings("{ kein json").settings.flashcardTags.push("#fremd");

    expect(parseSettings("{}").settings).toEqual(PLUGIN_DEFAULTS);
    expect(parseSettings("{ kein json").settings).toEqual(PLUGIN_DEFAULTS);
  });

  it("meldet ungültiges JSON und liefert die Plugin-Vorgaben", () => {
    const { settings, problems } = parseSettings("{ kein json");
    expect(settings).toEqual(PLUGIN_DEFAULTS);
    expect(problems).toHaveLength(1);
  });
});
