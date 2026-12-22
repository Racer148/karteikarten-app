/**
 * A review session: question, answer and the four rating buttons, the way the plugin's review
 * view shows a card (main.js drawCardFrontContent / drawBack). Tapping the card shows the
 * answer; swiping it left or right rates it "Nochmal" or "Gut" (swipe.ts).
 */

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Clock } from "../core/clock";
import type { Card, ParsedNote, Question } from "../core/parser";
import { Response as Rating } from "../core/scheduler";
import { Session } from "../core/session";
import { DEFAULT_SETTINGS, type SrSettings } from "../core/settings";
import type { PendingReview } from "../core/writer";
import { hydrateImages, renderMarkdown, type CachingImageResolver } from "../render/markdown";
import { useSwipe } from "./swipe";

/**
 * The card's Markdown as the plugin shows it. Front: the front, leading space trimmed.
 * Back: a cloze shows only its back (the full text with the answer); other cards show
 * the front again, a separator, then the back.
 */
function cardHtml(card: Card, path: string, revealed: boolean): string {
  const front = () => renderMarkdown(card.front.trimStart(), path).html;
  const back = () => renderMarkdown(card.back, path).html;
  if (!revealed) return front();
  if (card.isCloze) return back();
  return `${front()}<hr>${back()}`;
}

/**
 * The line above the card (ContextSectionComponent._formatQuestionContextText): the note's
 * name, then the headings above the question, joined by " > ". A heading that is a whole
 * wikilink shows its alias, or the link target if it has none.
 */
export function contextText(path: string, question: Question): string {
  const file = path.slice(path.lastIndexOf("/") + 1);
  const dot = file.lastIndexOf(".");
  let result = dot > 0 ? file.slice(0, dot) : file;
  for (let context of question.context) {
    if (context.startsWith("[[") && context.endsWith("]]")) {
      context = context.replace("[[", "").replace("]]", "");
      if (context.includes("|")) context = context.split("|")[1]!;
    }
    result += " > " + context;
  }
  return result;
}

type ButtonText = "flashcardAgainText" | "flashcardHardText" | "flashcardGoodText" | "flashcardEasyText";
type RatingButton = { r: Rating; cls: string; key: ButtonText; german: string };

const AGAIN: RatingButton = { r: Rating.Again, cls: "again", key: "flashcardAgainText", german: "Nochmal" };
const GOOD: RatingButton = { r: Rating.Good, cls: "good", key: "flashcardGoodText", german: "Gut" };

/** Plugin order of the rating buttons. */
const RATINGS: RatingButton[] = [
  AGAIN,
  { r: Rating.Hard, cls: "hard", key: "flashcardHardText", german: "Schwer" },
  GOOD,
  { r: Rating.Easy, cls: "easy", key: "flashcardEasyText", german: "Einfach" },
];

/** A name chosen in the plugin's settings stays; its English default becomes German. */
const ratingText = (b: RatingButton, s: SrSettings) => (s[b.key] === DEFAULT_SETTINGS[b.key] ? b.german : s[b.key]);

/** Taps on these inside the card do their own thing. */
const OPERABLE = "a[href], button, input, textarea, select, summary, audio, video";

/** After this long the card scrolls to the answer even if an image is still loading. */
const IMAGES_WAIT_MS = 600;

/** With a large picture on the front the answer starts below the fold: scroll to it. */
function scrollToAnswer(sheet: HTMLElement) {
  const line = sheet.querySelector(".karte > hr");
  if (!line) return;
  const top = line.getBoundingClientRect().top - sheet.getBoundingClientRect().top;
  if (top < sheet.clientHeight * 0.6) return;
  const quiet = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  sheet.scrollTo?.({ top: sheet.scrollTop + top - sheet.clientHeight * 0.3, behavior: quiet ? "auto" : "smooth" });
}

/** How often an open session checks whether the day has changed. */
const DAY_CHECK_MS = 30_000;

export function Review(props: {
  notes: ParsedNote[];
  deckPath: string | null;
  deckName: string;
  settings: SrSettings;
  clock: Clock;
  rng: () => number;
  /** Rating is locked (settings the app must not write for). */
  locked: boolean;
  makeResolver: () => CachingImageResolver;
  onReview: (review: PendingReview) => void;
  onExit: (reason: "back" | "day") => void;
}) {
  const [session] = useState(() => new Session(props.notes, props.deckPath, props.settings, props.clock, props.rng));
  const [resolver] = useState(props.makeResolver);
  const [hasMouse] = useState(() => window.matchMedia?.("(hover: hover) and (pointer: fine)").matches ?? false);
  const [revealed, setRevealed] = useState(false);
  const [tick, setTick] = useState(0);
  const cardEl = useRef<HTMLDivElement>(null);
  const sheetEl = useRef<HTMLElement>(null);
  const doneEl = useRef<HTMLButtonElement>(null);
  const stackEl = useRef<HTMLDivElement>(null);
  /** After showing the answer or a rating the focus moves to what is shown next. */
  const moveFocus = useRef(false);
  const propsRef = useRef(props);
  propsRef.current = props;

  // Object URLs of this session's images go when the session ends.
  useEffect(() => () => resolver.dispose(), [resolver]);

  const current = session.current();

  const swipe = useSwipe(stackEl, sheetEl, current !== null, revealed && !props.locked, (direction) =>
    rate(direction === "left" ? AGAIN.r : GOOD.r),
  );

  useLayoutEffect(() => {
    const el = cardEl.current;
    const sheet = sheetEl.current;
    if (!el || !sheet || !current) return;
    el.innerHTML = cardHtml(current.card, current.path, revealed);
    const images = hydrateImages(el, current.path, resolver);
    if (!revealed) {
      sheet.scrollTop = 0;
      swipe.land();
      return;
    }
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      scrollToAnswer(sheet);
    };
    // Who already scrolls or touches the card decides alone where it stands.
    const taken = () => void (settled = true);
    const timer = setTimeout(settle, IMAGES_WAIT_MS);
    void images
      .then(() => Promise.all([...el.querySelectorAll("img")].map((img) => img.decode?.().catch(() => undefined))))
      .then(settle, settle);
    sheet.addEventListener("touchstart", taken, { passive: true });
    sheet.addEventListener("wheel", taken, { passive: true });
    return () => {
      settled = true;
      clearTimeout(timer);
      sheet.removeEventListener("touchstart", taken);
      sheet.removeEventListener("wheel", taken);
    };
    // Only a new card or the answer redraws: a sync bar update must not close opened callouts.
  }, [current, revealed, tick, resolver]);

  // The button that was tapped is gone; a screen reader goes on with the card (or the end).
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (current ? sheetEl.current : doneEl.current)?.focus({ preventScroll: true });
  }, [current, revealed, tick]);

  // A session belongs to one day: after midnight it ends and the decks are counted anew.
  useEffect(() => {
    const check = () => {
      if (session.dayChanged()) propsRef.current.onExit("day");
    };
    const timer = setInterval(check, DAY_CHECK_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [session]);

  function reveal() {
    if (!session.current() || revealed || swipe.flying()) return;
    moveFocus.current = true;
    setRevealed(true);
  }

  function onTapCard(e: MouseEvent) {
    if (e.target instanceof Element && e.target.closest(OPERABLE)) return;
    // Whoever has just marked text does not want to turn the card.
    const marked = document.getSelection();
    if (marked && !marked.isCollapsed && sheetEl.current?.contains(marked.anchorNode)) return;
    reveal();
  }

  function rate(r: Rating) {
    // A card swiped away already has its rating.
    if (swipe.flying()) return;
    if (props.locked || !revealed || session.current() === null) return;
    // A card shown before midnight and rated after it still counts, scheduled from the new day.
    const review = session.answer(r);
    props.onReview(review);
    if (session.dayChanged()) {
      props.onExit("day");
      return;
    }
    moveFocus.current = true;
    setRevealed(false);
    setTick((t) => t + 1);
  }

  /** "Zurück": a card still on its way out keeps its rating. */
  function leave() {
    swipe.flush();
    props.onExit("back");
  }

  // Keyboard on iPad or Mac: space shows the answer, 1–4 rate like the plugin's order.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // A focused control handles its own keys (space on "Zurück" must not also reveal).
      if (e.target instanceof Element && e.target.closest("button, input, textarea, select, summary, a")) return;
      if (!revealed && (e.key === " " || e.key === "Enter")) {
        e.preventDefault();
        reveal();
      } else if (revealed && /^[1-4]$/.test(e.key)) {
        rate(RATINGS[Number(e.key) - 1]!.r);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const remaining = session.remaining();
  const showIntervals = current && revealed && props.settings.showIntervalInReviewButtons;
  const labels = showIntervals ? session.labels() : null;
  const spoken = showIntervals ? session.spokenLabels() : null;

  return (
    <div class="bildschirm lernen">
      <nav class="navigation">
        <button type="button" class="zurueck" onClick={leave}>
          <svg viewBox="0 0 12 20" width="12" height="20" aria-hidden="true">
            <path d="M10 2 2 10l8 8" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          Zurück
        </button>
        <div class="navigation-titel">
          <span class="stapel-name">{props.deckName}</span>
          {current && <span class="rest">{`Noch ${remaining.due} fällig · ${remaining.new} neu`}</span>}
        </div>
        <span class="navigation-platz" aria-hidden="true" />
      </nav>

      {current ? (
        <>
          {props.locked && revealed && (
            <p class="hinweis hinweis-warnung lernen-hinweis">Bewerten ist gesperrt, siehe Hinweis bei den Stapeln.</p>
          )}
          <div class={`stapel${remaining.due + remaining.new > 1 ? " stapel-mehr" : ""}`} ref={stackEl}>
            {revealed &&
              ([["left", AGAIN], ["right", GOOD]] as const).map(([side, b]) => (
                <div key={side} class={`wisch wisch-${side}`} aria-hidden="true">
                  <span class="wisch-name">{ratingText(b, props.settings)}</span>
                  {labels && <span class="wisch-intervall">{labels[b.r]}</span>}
                </div>
              ))}
            <article
              key="blatt"
              class={`karten-blatt${revealed ? "" : " karten-vorne"}`}
              ref={sheetEl}
              tabIndex={-1}
              onClick={onTapCard}
            >
              {props.settings.showContextInCards && (
                <p class="karten-kontext">{contextText(current.path, current.question)}</p>
              )}
              <div class="karte" ref={cardEl} />
            </article>
          </div>
          <footer class="aktionen">
            {revealed ? (
              <div class="bewertung">
                {RATINGS.map((b) => (
                  <button
                    key={b.r}
                    type="button"
                    class={`bewerten bewerten-${b.cls}`}
                    disabled={props.locked}
                    aria-label={spoken ? `${ratingText(b, props.settings)}, ${spoken[b.r]}` : ratingText(b, props.settings)}
                    onClick={() => rate(b.r)}
                  >
                    <span class="bewerten-text">{ratingText(b, props.settings)}</span>
                    {labels && <span class="bewerten-intervall">{labels[b.r]}</span>}
                  </button>
                ))}
              </div>
            ) : (
              // The card itself is the big target; this hint is also the button for VoiceOver.
              <button type="button" class="tipp-hinweis" onClick={reveal}>
                {hasMouse ? "Karte anklicken oder Leertaste" : "Karte antippen"}
              </button>
            )}
          </footer>
        </>
      ) : (
        <div class="inhalt fertig">
          <div class="fertig-symbol" aria-hidden="true">
            <svg viewBox="0 0 48 48" width="48" height="48">
              <circle cx="24" cy="24" r="22" fill="none" stroke="currentColor" stroke-width="2.5" />
              <path d="m15 24.5 6 6 12-13" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </div>
          <h2>Geschafft</h2>
          <p class="gedaempft">In diesem Stapel ist heute nichts mehr fällig.</p>
          <button type="button" class="knopf knopf-sekundaer" ref={doneEl} onClick={() => props.onExit("back")}>
            Zurück zu den Stapeln
          </button>
        </div>
      )}
    </div>
  );
}
