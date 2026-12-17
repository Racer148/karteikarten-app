/**
 * Review sessions and the deck tree, like the Spaced Repetition plugin (v1.15.4).
 * Port of `Deck` (deck tree, distinct counts), `DeckTreeFilter.filterForRemainingRepItems`,
 * `SingleDeckIterator`/`DeckTreeIterator`, `FlashcardReviewSequencer` (review mode) and
 * `CardDueDateHistogram.calculateFromDeckTree` from the plugin's main.js.
 *
 * Deviations from the plugin are marked "App:".
 *
 * Ported from obsidian-spaced-repetition (MIT, https://github.com/st3v3nmw/obsidian-spaced-repetition);
 * licence and copyright in THIRD_PARTY_NOTICES.md.
 */

import { daysBetween, today, type Clock } from "./clock";
import { parseNote, type Card, type ParsedNote, type Question, type Schedule } from "./parser";
import { buttonLabels, DueHistogram, nextSchedule, Response as Rating, spokenButtonLabels } from "./scheduler";
import type { SrSettings } from "./settings";
import { applyReviews, commentAfterReview, reviewQuestionText, type PendingReview } from "./writer";

export type CardRef = { path: string; question: Question; card: Card };
export type DeckNode = { name: string; path: string; due: number; new: number; total: number; children: DeckNode[] };

// --- Deck tree (main.js "src/data/data-structures/deck/deck.ts") ---

/** A deck with its own new and scheduled cards (the plugin's newRepItems/dueRepItems). */
class Deck {
  readonly newItems: CardRef[] = [];
  readonly dueItems: CardRef[] = [];
  readonly subdecks: Deck[] = [];
  constructor(readonly name: string) {}

  /** Deck.getOrCreateDeck; the empty path is this deck. */
  getOrCreate(segments: string[]): Deck {
    let deck: Deck = this;
    for (const name of segments) {
      let sub = deck.subdecks.find((d) => d.name === name);
      if (!sub) {
        sub = new Deck(name);
        deck.subdecks.push(sub);
      }
      deck = sub;
    }
    return deck;
  }

  /** Deck.getDeck: null if there is no such deck. */
  find(segments: string[]): Deck | null {
    let deck: Deck | undefined = this;
    for (const name of segments) {
      deck = deck.subdecks.find((d) => d.name === name);
      if (!deck) return null;
    }
    return deck;
  }

  /** Deck.toDeckArray: this deck, then its subdecks depth-first. */
  toArray(): Deck[] {
    return [this, ...this.subdecks.flatMap((d) => d.toArray())];
  }

  /** Every card in this deck and its subdecks, each once (getDistinctRepItemCount's Set). */
  distinctItems(): Set<CardRef> {
    const set = new Set<CardRef>();
    for (const deck of this.toArray()) for (const item of [...deck.newItems, ...deck.dueItems]) set.add(item);
    return set;
  }

  get ownCount(): number {
    return this.newItems.length + this.dueItems.length;
  }

  /** Deck.sortSubdecksList: by name, recursively. */
  sort(): void {
    this.subdecks.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const deck of this.subdecks) deck.sort();
  }
}

const segmentsOf = (deckPath: string) => (deckPath === "" ? [] : deckPath.split("/"));

/**
 * Deck.appendRepItem: a card goes into each of its question's decks (a question without
 * decks into the root), into the new list if it has no schedule, else the scheduled list.
 */
function append(root: Deck, item: CardRef): void {
  const paths = item.question.deckPaths.length > 0 ? item.question.deckPaths : [""];
  for (const path of paths) {
    const deck = root.getOrCreate(segmentsOf(path));
    (item.card.schedule === null ? deck.newItems : deck.dueItems).push(item);
  }
}

/**
 * Deck.deleteCardFromAllDecks. App: a question without decks sits in the root deck; the
 * plugin would not find it there (its topic path list is empty) and never remove it.
 */
function removeFromAllDecks(root: Deck, item: CardRef): void {
  const paths = item.question.deckPaths.length > 0 ? item.question.deckPaths : [""];
  for (const path of paths) {
    const deck = root.find(segmentsOf(path));
    if (!deck) continue;
    for (const list of [deck.newItems, deck.dueItems]) {
      const i = list.indexOf(item);
      if (i !== -1) list.splice(i, 1);
    }
  }
}

function cardRefs(notes: ParsedNote[]): CardRef[] {
  return notes.flatMap((note) =>
    note.questions.flatMap((question) => question.cards.map((card) => ({ path: note.path, question, card }))),
  );
}

/**
 * RepItemScheduleInfo.isDue: the due date (local midnight) is not after now. App: compared
 * with today's date, which includes a custom startOfDay; the plugin compares with the
 * current time, so with a custom start of day a card due on the calendar date counts as due
 * a few hours earlier there.
 */
const isDue = (schedule: Schedule, day: string) => schedule.due <= day;

/** OsrCore.finalizeLoad: all cards in a sorted deck tree (the reviewable deck tree). */
function deckTreeOf(items: CardRef[], filter: (item: CardRef) => boolean = () => true): Deck {
  const root = new Deck("root");
  for (const item of items) if (filter(item)) append(root, item);
  root.sort();
  return root;
}

/**
 * The deck tree with the counts the plugin shows in its deck list (getDeckStats): `total`
 * counts all cards, `due` and `new` the cards still to review today (the remaining deck tree).
 * A card in several decks counts once in every deck and once in a common ancestor.
 *
 * App: the plugin also leaves out questions on its postponement list (siblings buried in an
 * earlier session); the app does not know that list.
 */
export function buildDeckTree(notes: ParsedNote[], today: string): DeckNode[] {
  const toNode = (deck: Deck, prefix: string): DeckNode => {
    const path = prefix ? `${prefix}/${deck.name}` : deck.name;
    const items = [...deck.distinctItems()];
    return {
      name: deck.name,
      path,
      total: items.length,
      due: items.filter((i) => i.card.schedule !== null && isDue(i.card.schedule, today)).length,
      new: items.filter((i) => i.card.schedule === null).length,
      children: deck.subdecks.map((d) => toNode(d, path)),
    };
  };
  return deckTreeOf(cardRefs(notes)).subdecks.map((d) => toNode(d, ""));
}

// --- Iteration (main.js "src/data/data-structures/deck/deck-tree-iterator.ts") ---

type ListType = "new" | "due";
/** Random number source, expected in [0, 1) like Math.random. */
type Rng = () => number;

/**
 * The plugin's RepItemOrder and DeckOrder. Like createDeckTreeIterator, an unknown setting
 * falls back to DueFirstSequential and PrevDeckComplete_Sequential. All values the plugin
 * offers are implemented; only DueFirstRandom and PrevDeckComplete_Sequential (the settings
 * in use) are checked against the plugin's behaviour.
 */
const CARD_ORDERS = [
  "NewFirstSequential",
  "NewFirstRandom",
  "DueFirstSequential",
  "DueFirstRandom",
  "EveryCardRandomDeckAndCard",
] as const;
type CardOrder = (typeof CARD_ORDERS)[number];
type DeckOrder = "PrevDeckComplete_Sequential" | "PrevDeckComplete_Random";

const cardOrderOf = (value: string): CardOrder =>
  (CARD_ORDERS as readonly string[]).includes(value) ? (value as CardOrder) : "DueFirstSequential";
const deckOrderOf = (value: string): DeckOrder =>
  value === "PrevDeckComplete_Random" ? value : "PrevDeckComplete_Sequential";

/** RandomNumberProvider.getInteger with an injectable source. */
/** Like the plugin's randomInteger; the result is clamped so an rng returning 1 cannot overshoot. */
const randomInteger = (rng: Rng, lower: number, upper: number) =>
  Math.min(upper, Math.floor(rng() * (upper - lower + 1)) + lower);

/** WeightedRandomNumber.getRandomValues: [key, index within its weight]. Keys are ascending integers. */
function weightedRandom(rng: Rng, weights: Array<[number, number]>): [number, number] {
  const total = weights.reduce((sum, [, count]) => sum + count, 0);
  const v = randomInteger(rng, 0, total - 1);
  let x = 0;
  for (const [key, count] of weights) {
    if (v < x + count) return [key, v - x];
    x += count;
  }
  throw new Error("weightedRandom: ungültige Gewichte");
}

/** DeckTreeIterator with its SingleDeckIterator, without deleting the current card (the session does that). */
class DeckTreeIterator {
  private deckArray: Deck[] = [];
  private deckIdx: number | null = null;
  private listType: ListType | null = null;
  private cardIdx: number | null = null;
  private readonly preferred: ListType | null;

  constructor(
    private readonly cardOrder: CardOrder,
    private readonly deckOrder: DeckOrder,
    private readonly rng: Rng,
  ) {
    this.preferred = cardOrder.startsWith("Due") ? "due" : cardOrder.startsWith("New") ? "new" : null;
  }

  /** setIteratorTopicPath: the deck and its subdecks that have cards now. */
  setDeck(deck: Deck): void {
    this.deckArray = deck.toArray().filter((d) => d.ownCount > 0);
    this.deckIdx = null;
    this.cardIdx = null;
  }

  get current(): CardRef | null {
    if (this.deckIdx === null || this.cardIdx === null || this.listType === null) return null;
    const deck = this.deckArray[this.deckIdx];
    return (this.listType === "new" ? deck?.newItems : deck?.dueItems)?.[this.cardIdx] ?? null;
  }

  /** SingleDeckIterator.setNoCurrentCard, after the current card was removed from its lists. */
  clearCurrent(): void {
    this.cardIdx = null;
  }

  /** DeckTreeIterator.nextRepItem. */
  next(): boolean {
    let result = false;
    if (this.cardOrder === "EveryCardRandomDeckAndCard") {
      result = this.nextEveryCardRandom();
    } else {
      if (this.deckIdx === null) this.chooseNextDeck(true);
      while (this.deckIdx! < this.deckArray.length) {
        if (this.nextCard()) {
          result = true;
          break;
        }
        this.chooseNextDeck(false);
      }
    }
    if (!result) this.deckIdx = null;
    return result;
  }

  private get deck(): Deck {
    return this.deckArray[this.deckIdx!]!;
  }

  private setDeckIdx(idx: number): void {
    this.deckIdx = idx;
    this.listType = null; // SingleDeckIterator.setDeck
    this.cardIdx = null;
  }

  /** DeckTreeIterator.chooseNextDeck */
  private chooseNextDeck(firstTime: boolean): void {
    if (this.deckOrder === "PrevDeckComplete_Sequential") {
      this.deckIdx = firstTime ? 0 : this.deckIdx! + 1;
    } else {
      const weights: Array<[number, number]> = [];
      this.deckArray.forEach((d, i) => {
        if (d.ownCount > 0) weights.push([i, 1]);
      });
      this.deckIdx = weights.length > 0 ? weightedRandom(this.rng, weights)[0] : this.deckArray.length;
    }
    if (this.deckIdx < this.deckArray.length) this.setDeckIdx(this.deckIdx);
  }

  /** SingleDeckIterator.nextCard: the preferred list first, then the other one. */
  private nextCard(): boolean {
    if (this.listType === null) this.listType = this.preferred;
    if (!this.nextCardWithinCurrentList()) {
      if (this.listType === this.preferred) {
        this.listType = this.listType === "new" ? "due" : "new";
        this.cardIdx = null;
        if (!this.nextCardWithinCurrentList()) {
          this.listType = null;
          this.cardIdx = null;
        }
      } else {
        this.cardIdx = null;
      }
    }
    return this.cardIdx !== null;
  }

  /** SingleDeckIterator.nextCardWithinCurrentList */
  private nextCardWithinCurrentList(): boolean {
    const list = this.listType === "new" ? this.deck.newItems : this.deck.dueItems;
    if (list.length === 0) return false;
    this.cardIdx = this.cardOrder.endsWith("Random") ? randomInteger(this.rng, 0, list.length - 1) : 0;
    return true;
  }

  /** DeckTreeIterator.nextCardEveryCardRandomDeck with SingleDeckIterator.setNewOrDueCardIdx */
  private nextEveryCardRandom(): boolean {
    const weights: Array<[number, number]> = [];
    this.deckArray.forEach((d, i) => {
      if (d.ownCount > 0) weights.push([i, d.ownCount]);
    });
    if (weights.length === 0) return false;
    const [deckIdx, cardIndex] = weightedRandom(this.rng, weights);
    this.setDeckIdx(deckIdx);
    const newCount = this.deck.newItems.length;
    this.listType = cardIndex < newCount ? "new" : "due";
    this.cardIdx = cardIndex < newCount ? cardIndex : cardIndex - newCount;
    return true;
  }
}

// --- Session (main.js "src/scheduling/flashcard-review-sequencer.ts", review mode) ---

/**
 * One review session over the deck `deckPath` (with its subdecks) or all decks (null).
 * Works on its own copy of `notes`; each answer updates that copy so that a later answer to
 * the same question sees the SR comment the writer will produce.
 */
export class Session {
  private readonly s: SrSettings;
  private readonly clock: Clock;
  private readonly all: CardRef[];
  /** The remaining deck tree: new and due cards, minus answered ones. */
  private readonly root: Deck;
  private readonly start: Deck | null;
  private readonly iterator: DeckTreeIterator;
  /** App: cards answered with an interval below one day (Again), in the order they come back. */
  private readonly againQueue: CardRef[] = [];
  private cur: CardRef | null = null;
  private readonly startDay: string;
  private histogram: DueHistogram;
  private histogramDay: string;

  constructor(notes: ParsedNote[], deckPath: string | null, s: SrSettings, clock: Clock, rng: Rng = Math.random) {
    this.s = s;
    this.clock = clock;
    this.startDay = today(clock, s);
    this.all = cardRefs(structuredClone(notes));
    // DeckTreeFilter.filterForRemainingRepItems (review mode).
    this.root = deckTreeOf(this.all, (i) => i.card.schedule === null || isDue(i.card.schedule, this.startDay));
    this.start = this.root.find(segmentsOf(deckPath ?? ""));
    // CardDueDateHistogram.calculateFromDeckTree: every scheduled card of every deck, once.
    this.histogram = this.buildHistogram(this.startDay);
    this.histogramDay = this.startDay;
    this.iterator = new DeckTreeIterator(cardOrderOf(s.flashcardCardOrder), deckOrderOf(s.flashcardDeckOrder), rng);
    if (this.start) {
      this.iterator.setDeck(this.start);
      this.advance();
    }
  }

  /**
   * The card to show, or null when the session is done. The ref points into the session's
   * own copy: after answer() its question.srComment and card.schedule show the new state.
   */
  current(): CardRef | null {
    return this.cur;
  }

  /** The interval under each rating button for the current card. */
  labels(): Record<Rating, string> {
    const ref = this.requireCurrent();
    const day = this.today();
    return buttonLabels(ref.card.schedule, day, this.s, this.currentHistogram(day));
  }

  /** The same intervals in words ("3 Tage"), for screen readers. */
  spokenLabels(): Record<Rating, string> {
    const ref = this.requireCurrent();
    const day = this.today();
    return spokenButtonLabels(ref.card.schedule, day, this.s, this.currentHistogram(day));
  }

  /**
   * Rates the current card (processReviewReviewMode) and moves on. Returns the review to queue
   * for upload. The histogram and the local copy are updated.
   */
  answer(r: Rating): PendingReview {
    const ref = this.requireCurrent();
    const { question, card } = ref;
    const day = this.today();
    const histogram = this.currentHistogram(day);
    const old = card.schedule;
    const newSchedule = nextSchedule(old, r, day, this.s, histogram);

    const review: PendingReview = {
      id: crypto.randomUUID(),
      path: ref.path,
      questionText: reviewQuestionText(question.originalText),
      cardIndex: card.index,
      seenComment: question.srComment,
      newSchedule,
      reviewedAt: this.clock.now().toISOString(),
    };

    // Plugin: decrement the old due day, increment the new interval (not its due day).
    if (old !== null) histogram.decrement(daysBetween(day, old.due));
    histogram.increment(newSchedule.interval);

    question.srComment = commentAfterReview(question, card.index, newSchedule, this.s);
    card.schedule = newSchedule;

    const bury = this.s.burySiblingCards;
    // getShortTermRequeueMode: an interval below one day is due again at once (Again gives 0).
    if (newSchedule.interval < 1) {
      // Plugin: burySiblingCards + deleteSiblingCardsFromAllDecks, then moveCurrentRepItemToEndOfList.
      // App: the card comes back after all remaining cards of the session. The plugin puts it
      // at the end of the current deck's scheduled list instead, so with a random order it can
      // come back at once, and a new card answered Again after the deck's due cards is not
      // shown again until the session is restarted.
      if (bury) for (const sibling of this.siblings(ref)) this.remove(sibling);
      this.remove(ref);
      this.againQueue.push(ref);
    } else if (bury) {
      // deleteCurrentQuestionFromAllDecks. App: buried only for this session; the plugin also
      // keeps the question on its postponement list until the next day.
      for (const sibling of this.siblings(ref)) this.remove(sibling);
      this.remove(ref);
    } else {
      this.remove(ref);
    }
    this.advance();
    return review;
  }

  /** Cards still to review in this session (getDeckStats): due counts scheduled cards, new the others. */
  remaining(): { due: number; new: number } {
    const items = this.start ? this.start.distinctItems() : new Set<CardRef>();
    for (const item of this.againQueue) items.add(item);
    let due = 0;
    for (const item of items) if (item.card.schedule !== null) due++;
    return { due, new: items.size - due };
  }

  /** True once today() differs from the day the session started. */
  dayChanged(): boolean {
    return this.today() !== this.startDay;
  }

  private today(): string {
    return today(this.clock, this.s);
  }

  private requireCurrent(): CardRef {
    if (this.cur === null) throw new Error("Session: keine Karte mehr");
    return this.cur;
  }

  private buildHistogram(day: string): DueHistogram {
    return DueHistogram.fromSchedules(
      this.all.map((i) => i.card.schedule),
      day,
    );
  }

  /**
   * The histogram keys days from today. App: after midnight it is rebuilt from the current
   * schedules of all cards for the new day (the plugin keeps it until it reloads).
   */
  private currentHistogram(day: string): DueHistogram {
    if (day !== this.histogramDay) {
      this.histogram = this.buildHistogram(day);
      this.histogramDay = day;
    }
    return this.histogram;
  }

  private siblings(ref: CardRef): CardRef[] {
    return this.all.filter((i) => i.question === ref.question && i !== ref);
  }

  /** Removes a card from every deck and from the Again queue. */
  private remove(item: CardRef): void {
    removeFromAllDecks(this.root, item);
    const i = this.againQueue.indexOf(item);
    if (i !== -1) this.againQueue.splice(i, 1);
  }

  /** The next card from the decks, then the cards answered with Again. */
  private advance(): void {
    this.iterator.clearCurrent();
    this.cur = this.start && this.iterator.next() ? this.iterator.current : (this.againQueue[0] ?? null);
  }
}

/**
 * The notes as they will be once the queued reviews are uploaded: each file's queued reviews
 * applied with `applyReviews`, then parsed. Reviews the writer drops are ignored here (the
 * upload reports them), as are reviews of files not in `files`.
 */
export function applyQueueLocally(
  files: Array<{ path: string; text: string }>,
  queue: PendingReview[],
  s: SrSettings,
): ParsedNote[] {
  const byPath = new Map<string, PendingReview[]>();
  for (const review of queue) {
    const list = byPath.get(review.path);
    if (list) list.push(review);
    else byPath.set(review.path, [review]);
  }
  return files.map(({ path, text }) => {
    const reviews = byPath.get(path);
    return parseNote(path, reviews ? applyReviews(text, reviews, s).text : text, s);
  });
}
