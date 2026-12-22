/**
 * Reads the Spaced Repetition plugin's data.json (v1.15.4) into the settings
 * the app needs. Port of `DEFAULT_SETTINGS`, `upgradeSettings` and
 * `DataManager.loadData` from the plugin's main.js.
 *
 * Ported from obsidian-spaced-repetition (MIT, https://github.com/st3v3nmw/obsidian-spaced-repetition);
 * licence and copyright in THIRD_PARTY_NOTICES.md.
 */

export type SrSettings = {
  flashcardTags: string[];
  flashcardTagsToIgnore: string[];
  convertFoldersToDecks: boolean;
  singleLineCardSeparator: string;
  singleLineReversedCardSeparator: string;
  multilineCardSeparator: string;
  multilineReversedCardSeparator: string;
  multilineCardEndMarker: string;
  clozePatterns: string[];
  convertHighlightsToClozes: boolean;
  convertBoldTextToClozes: boolean;
  convertCurlyBracketsToClozes: boolean;
  flashcardCardOrder: string;
  flashcardDeckOrder: string;
  burySiblingCards: boolean;
  algorithm: string;
  baseEase: number;
  lapsesIntervalChange: number;
  easyBonus: number;
  loadBalance: boolean;
  maximumInterval: number;
  startOfDay: string;
  dataStore: string;
  cardCommentOnSameLine: boolean;
  useCalloutsForSchedulingComments: boolean;
  showContextInCards: boolean;
  showIntervalInReviewButtons: boolean;
  flashcardAgainText: string;
  flashcardHardText: string;
  flashcardGoodText: string;
  flashcardEasyText: string;
};

/** The plugin's DEFAULT_SETTINGS, restricted to the fields of SrSettings. Button texts use the English locale. */
export const DEFAULT_SETTINGS: SrSettings = {
  flashcardTags: ["#flashcards"],
  flashcardTagsToIgnore: [],
  convertFoldersToDecks: false,
  burySiblingCards: false,
  flashcardCardOrder: "DueFirstRandom",
  flashcardDeckOrder: "PrevDeckComplete_Sequential",
  convertHighlightsToClozes: true,
  convertBoldTextToClozes: false,
  convertCurlyBracketsToClozes: false,
  clozePatterns: ["==[123;;]answer[;;hint]=="],
  singleLineCardSeparator: "::",
  singleLineReversedCardSeparator: ":::",
  multilineCardSeparator: "?",
  multilineReversedCardSeparator: "??",
  multilineCardEndMarker: "",
  showContextInCards: true,
  showIntervalInReviewButtons: true,
  flashcardAgainText: "Again",
  flashcardEasyText: "Easy",
  flashcardGoodText: "Good",
  flashcardHardText: "Hard",
  useCalloutsForSchedulingComments: false,
  algorithm: "SM-2-OSR",
  baseEase: 250,
  lapsesIntervalChange: 0.5,
  easyBonus: 1.3,
  loadBalance: true,
  maximumInterval: 36525,
  startOfDay: "00:00:00",
  dataStore: "NOTES",
  cardCommentOnSameLine: false,
};

type Stored = Record<string, unknown>;

const isObject = (value: unknown): value is Stored =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isMissing = (value: unknown) => value === null || value === undefined;

/** The parts of the plugin's upgradeSettings that touch SrSettings fields. */
function upgradeSettings(settings: Stored): void {
  if (
    !isMissing(settings.randomizeCardOrder) &&
    isMissing(settings.flashcardCardOrder) &&
    isMissing(settings.flashcardDeckOrder)
  ) {
    settings.flashcardCardOrder = settings.randomizeCardOrder ? "DueFirstRandom" : "DueFirstSequential";
    settings.flashcardDeckOrder = "PrevDeckComplete_Sequential";
    settings.randomizeCardOrder = undefined;
  }
  if (isMissing(settings.clozePatterns)) {
    const patterns: string[] = [];
    if (settings.convertHighlightsToClozes) patterns.push("==[123;;]answer[;;hint]==");
    if (settings.convertBoldTextToClozes) patterns.push("**[123;;]answer[;;hint]**");
    if (settings.convertCurlyBracketsToClozes) patterns.push("{{[123;;]answer[;;hint]}}");
    settings.clozePatterns = patterns;
  }
}

/** Defaults overlaid with the stored values, reduced to SrSettings. Arrays are copied so callers never share them. */
function pickSettings(stored: Stored): SrSettings {
  const merged: Stored = { ...DEFAULT_SETTINGS, ...stored };
  return Object.fromEntries(
    Object.keys(DEFAULT_SETTINGS).map((key) => {
      const value = merged[key];
      return [key, Array.isArray(value) ? [...value] : value];
    }),
  ) as SrSettings;
}

export function parseSettings(dataJson: string): { settings: SrSettings; problems: string[] } {
  let data: unknown;
  try {
    data = JSON.parse(dataJson);
  } catch {
    return {
      settings: pickSettings({}),
      problems: ["Die Einstellungen des Plugins (data.json) sind kein gültiges JSON. Die App nutzt die Vorgaben des Plugins."],
    };
  }

  // Like the plugin: migrate stored settings first, then fill gaps with the defaults.
  const rawSettings = isObject(data) ? data.settings : undefined;
  const stored: Stored = isObject(rawSettings) ? { ...rawSettings } : {};
  if (isObject(rawSettings)) upgradeSettings(stored);
  const settings = pickSettings(stored);

  const problems: string[] = [];
  if (settings.algorithm !== "SM-2-OSR") {
    problems.push(
      `Dein Plugin nutzt ${settings.algorithm}. Die App unterstützt nur SM-2-OSR und schreibt keinen Lernstand.`,
    );
  }
  if (settings.dataStore !== "NOTES") {
    problems.push(
      `Dein Plugin speichert den Lernstand in ${settings.dataStore}. Die App unterstützt nur den Lernstand in den Notizen und schreibt keinen Lernstand.`,
    );
  }
  return { settings, problems };
}
