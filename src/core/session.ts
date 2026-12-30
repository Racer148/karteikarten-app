/**
 * Review sessions and the deck tree, like the Spaced Repetition plugin (v1.15.4).
 * Port of `Deck` (deck tree, distinct counts), `FlashcardReviewSequencer` (review mode) and
 * `CardDueDateHistogram.calculateFromDeckTree` from the plugin's main.js. Which cards a
 * session holds, and in which order, is the app's own study plan (core/plan.ts).
 *
 * Deviations from the plugin are marked "App:".
 *
 * Ported from obsidian-spaced-repetition (MIT, https://github.com/st3v3nmw/obsidian-spaced-repetition);
 * licence and copyright in THIRD_PARTY_NOTICES.md.
 */

import { daysBetween, today, type Clock } from "./clock";
import { parseNote, type Card, type ParsedNote, type Question, type Schedule } from "./parser";
import { buttonLabels, DueHistogram, nextSchedule, Response as Rating } from "./scheduler";
import type { SrSettings } from "./settings";
import { applyReviews, commentAfterReview, reviewQuestionText, type PendingReview } from "./writer";

export type CardRef = {
  /** Stays the same when the card is scheduled, see `cardId`. */
  id: string;
  path: string;
  question: Question;
  card: Card;
};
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

/** Identifies a card by its note, its question without the SR comment, and its place in the question. */
export const cardId = (path: string, questionText: string, cardIndex: number) => [path, questionText, cardIndex].join("\0");

/** Every card of the notes once, in file order. */
export function cardRefs(notes: ParsedNote[]): CardRef[] {
  const seen = new Map<string, number>();
  return notes.flatMap((note) =>
    note.questions.flatMap((question) => {
      const text = reviewQuestionText(question.originalText);
      return question.cards.map((card): CardRef => {
        const id = cardId(note.path, text, card.index);
        // The same question twice in a note: both are shown, so both need an id.
        const n = seen.get(id) ?? 0;
        seen.set(id, n + 1);
        return { id: n === 0 ? id : `${id}\0${n}`, path: note.path, question, card };
      });
    }),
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
function deckTreeOf(items: CardRef[]): Deck {
  const root = new Deck("root");
  for (const item of items) append(root, item);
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

// --- Session (main.js "src/scheduling/flashcard-review-sequencer.ts", review mode) ---

/** The state before the last answer, for `undo`. */
type Snapshot = {
  /** Null for a practised card: there is no review to take back. */
  reviewId: string | null;
  ref: CardRef;
  queue: CardRef[];
  schedule: Schedule | null;
  srComment: string | null;
  histogram: DueHistogram;
  histogramDay: string;
};

/**
 * One review session over the cards `ids`, in this order; ids that no longer exist are left
 * out, and so are cards that are neither due nor new unless `practice` is set. Those are only
 * practised, like the plugin's cram mode: `practise` leaves their schedule alone. Rated early,
 * the scheduler would push them far beyond their date. Works on its own copy of `notes` (all
 * notes, for the histogram); each answer updates that copy so that a later answer to the same
 * question sees the SR comment the writer will produce.
 */
export class Session {
  private readonly s: SrSettings;
  private readonly clock: Clock;
  private readonly all: CardRef[];
  /** The cards still to review, the current one first. */
  private queue: CardRef[];
  private readonly total: number;
  /** How many cards of the session are only practised. */
  readonly practised: number;
  private last: Snapshot | null = null;
  private readonly startDay: string;
  private histogram: DueHistogram;
  private histogramDay: string;

  constructor(notes: ParsedNote[], ids: string[], s: SrSettings, clock: Clock, practice = false) {
    this.s = s;
    this.clock = clock;
    this.startDay = today(clock, s);
    this.all = cardRefs(structuredClone(notes));
    const byId = new Map(this.all.map((ref) => [ref.id, ref]));
    // DeckTreeFilter.filterForRemainingRepItems (review mode).
    this.queue = [...new Set(ids)].flatMap((id) => {
      const ref = byId.get(id);
      return ref && (practice || !this.isEarly(ref)) ? [ref] : [];
    });
    this.total = this.queue.length;
    this.practised = this.queue.filter((ref) => this.isEarly(ref)).length;
    // CardDueDateHistogram.calculateFromDeckTree: every scheduled card of every deck, once.
    this.histogram = this.buildHistogram(this.startDay);
    this.histogramDay = this.startDay;
  }

  /**
   * The card to show, or null when the session is done. The ref points into the session's
   * own copy: after answer() its question.srComment and card.schedule show the new state.
   */
  current(): CardRef | null {
    return this.queue[0] ?? null;
  }

  /** Neither due nor new when the session began: to be practised, not rated. */
  isEarly({ card }: CardRef): boolean {
    return card.schedule !== null && !isDue(card.schedule, this.startDay);
  }

  /** The interval of each rating for the current card, in words ("3 Tage"). */
  labels(): Record<Rating, string> {
    const ref = this.requireCurrent();
    const day = this.today();
    return buttonLabels(ref.card.schedule, day, this.s, this.currentHistogram(day));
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
    this.last = {
      reviewId: review.id,
      ref,
      queue: [...this.queue],
      schedule: old,
      srComment: question.srComment,
      histogram: histogram.clone(),
      histogramDay: this.histogramDay,
    };

    // Plugin: decrement the old due day, increment the new interval (not its due day).
    if (old !== null) histogram.decrement(daysBetween(day, old.due));
    histogram.increment(newSchedule.interval);

    question.srComment = commentAfterReview(question, card.index, newSchedule, this.s);
    card.schedule = newSchedule;

    // deleteCurrentQuestionFromAllDecks. App: siblings are buried only for this session; the
    // plugin also keeps the question on its postponement list until the next day.
    const gone = this.s.burySiblingCards ? (i: CardRef) => i.question === question : (i: CardRef) => i === ref;
    this.queue = this.queue.filter((i) => !gone(i));
    // getShortTermRequeueMode: an interval below one day is due again at once (Again gives 0).
    // App: the card comes back after all remaining cards of the session. The plugin puts it at
    // the end of the current deck's scheduled list, so it can come back at once.
    if (newSchedule.interval < 1) this.queue.push(ref);
    return review;
  }

  /**
   * Moves on without a rating (processReviewCramMode): a known card leaves the session,
   * another one comes back at its end.
   */
  practise(known: boolean): void {
    const ref = this.requireCurrent();
    const { question, card } = ref;
    this.last = {
      reviewId: null,
      ref,
      queue: [...this.queue],
      schedule: card.schedule,
      srComment: question.srComment,
      histogram: this.histogram,
      histogramDay: this.histogramDay,
    };
    this.queue = this.queue.slice(1);
    if (!known) this.queue.push(ref);
  }

  /** What `undo` would take back: a review, a practised card (no review id), or nothing. */
  lastStep(): { reviewId: string | null } | null {
    return this.last && { reviewId: this.last.reviewId };
  }

  /** Takes back the last answer (one step): card, order, counts and histogram are as before it. */
  undo(): void {
    if (this.last === null) throw new Error("Session: nichts zurückzuholen");
    const { ref, queue, schedule, srComment, histogram, histogramDay } = this.last;
    this.queue = queue;
    ref.card.schedule = schedule;
    ref.question.srComment = srComment;
    this.histogram = histogram;
    this.histogramDay = histogramDay;
    this.last = null;
  }

  /** A card counts as done when it leaves the session, so Again does not advance. */
  progress(): { done: number; total: number } {
    return { done: this.total - this.queue.length, total: this.total };
  }

  /** True once today() differs from the day the session started. */
  dayChanged(): boolean {
    return this.today() !== this.startDay;
  }

  private today(): string {
    return today(this.clock, this.s);
  }

  private requireCurrent(): CardRef {
    const ref = this.current();
    if (ref === null) throw new Error("Session: keine Karte mehr");
    return ref;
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
