/**
 * A review session: question, "Antwort zeigen", answer and the four rating buttons, the way
 * the plugin's review view shows a card (main.js drawCardFrontContent / drawBack).
 */

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Clock } from "../core/clock";
import type { Card, ParsedNote, Question } from "../core/parser";
import { Response as Rating } from "../core/scheduler";
import { Session } from "../core/session";
import type { SrSettings } from "../core/settings";
import type { PendingReview } from "../core/writer";
import { hydrateImages, renderMarkdown, type CachingImageResolver } from "../render/markdown";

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

/** Plugin order of the rating buttons. */
const RATINGS: Array<{ r: Rating; cls: string; text: (s: SrSettings) => string }> = [
  { r: Rating.Again, cls: "again", text: (s) => s.flashcardAgainText },
  { r: Rating.Hard, cls: "hard", text: (s) => s.flashcardHardText },
  { r: Rating.Good, cls: "good", text: (s) => s.flashcardGoodText },
  { r: Rating.Easy, cls: "easy", text: (s) => s.flashcardEasyText },
];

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
  const [revealed, setRevealed] = useState(false);
  const [tick, setTick] = useState(0);
  const cardEl = useRef<HTMLDivElement>(null);
  const sheetEl = useRef<HTMLElement>(null);
  const doneEl = useRef<HTMLButtonElement>(null);
  const scrollEl = useRef<HTMLDivElement>(null);
  /** After "Antwort zeigen" or a rating the focus moves to what is shown next. */
  const moveFocus = useRef(false);
  const propsRef = useRef(props);
  propsRef.current = props;

  // Object URLs of this session's images go when the session ends.
  useEffect(() => () => resolver.dispose(), [resolver]);

  const current = session.current();

  useLayoutEffect(() => {
    const el = cardEl.current;
    if (!el || !current) return;
    el.innerHTML = cardHtml(current.card, current.path, revealed);
    if (!revealed && scrollEl.current) scrollEl.current.scrollTop = 0;
    void hydrateImages(el, current.path, resolver);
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
    if (!session.current()) return;
    moveFocus.current = true;
    setRevealed(true);
  }

  function rate(r: Rating) {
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
        <button type="button" class="zurueck" onClick={() => props.onExit("back")}>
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
          <div class="inhalt karten-flaeche" ref={scrollEl}>
            {props.locked && revealed && (
              <p class="hinweis hinweis-warnung">Bewerten ist gesperrt, siehe Hinweis bei den Stapeln.</p>
            )}
            {props.settings.showContextInCards && (
              <p class="karten-kontext">{contextText(current.path, current.question)}</p>
            )}
            <article class="karten-blatt" ref={sheetEl} tabIndex={-1}>
              <div class="karte" ref={cardEl} />
            </article>
          </div>
          <footer class="aktionen">
            {revealed ? (
              <div class="bewertung">
                {RATINGS.map(({ r, cls, text }) => (
                  <button
                    key={r}
                    type="button"
                    class={`bewerten bewerten-${cls}`}
                    disabled={props.locked}
                    aria-label={spoken ? `${text(props.settings)}, ${spoken[r]}` : text(props.settings)}
                    onClick={() => rate(r)}
                  >
                    <span class="bewerten-text">{text(props.settings)}</span>
                    {labels && <span class="bewerten-intervall">{labels[r]}</span>}
                  </button>
                ))}
              </div>
            ) : (
              <button type="button" class="knopf knopf-primaer" onClick={reveal}>
                Antwort zeigen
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
