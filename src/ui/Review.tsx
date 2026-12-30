/**
 * A review session: question, "Antwort zeigen", answer and the four rating buttons. After
 * the last card the same screen says what is done and what is left.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Clock } from "../core/clock";
import type { ParsedNote, Question } from "../core/parser";
import { shuffled } from "../core/plan";
import { parseQuiz, type Quiz } from "../core/quiz";
import { Response as Rating } from "../core/scheduler";
import { Session, type CardRef } from "../core/session";
import type { SrSettings } from "../core/settings";
import type { PendingReview } from "../core/writer";
import { hydrateImages, renderMarkdown, type CachingImageResolver } from "../render/markdown";
import { colourCloze, colourTerms } from "../render/terms";
import { cardsText, practiceText, ratingText } from "./format";
import { CheckIcon, CloseIcon, CrossIcon, UndoIcon } from "./icons";
import { attachSwipe, reducedMotion, type Direction, type Swipe } from "./swipe";

/**
 * Where the card comes from (ContextSectionComponent._formatQuestionContextText): the note's
 * name, then the headings above the question, joined by " > ". A heading that is a whole
 * wikilink shows its alias, or the link target if it has none. App: a heading that repeats
 * the note's name is left out.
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
    if (context !== result) result += " > " + context;
  }
  return result;
}

/** Plugin order of the rating buttons. */
const RATINGS = [
  { r: Rating.Again, key: "Again", cls: "nochmal" },
  { r: Rating.Hard, key: "Hard", cls: "schwer" },
  { r: Rating.Good, key: "Good", cls: "gut" },
  { r: Rating.Easy, key: "Easy", cls: "einfach" },
] as const;

/** How often an open session checks whether the day has changed. */
const DAY_CHECK_MS = 30_000;

// --- One card as shown ---

/** What belongs to one showing of a card; kept for taking the rating back. */
type Showing = {
  /** New for every showing: the card is built anew, with its entry animation. */
  key: number;
  ref: CardRef;
  quiz: Quiz | null;
  /** Option at each position. Mixed anew at every showing, then fixed until the rating. */
  order: number[];
  /** Tapped options (indices into the quiz's options). */
  chosen: number[];
  revealed: boolean;
  /** The card is not due yet: known or not, its schedule stays. */
  practice: boolean;
};

function newShowing(key: number, ref: CardRef, practice: boolean, rng: () => number): Showing {
  const quiz = parseQuiz(ref.card);
  let order = quiz && "options" in quiz ? quiz.options.map((_, i) => i) : [];
  if (quiz?.kind === "choice" || quiz?.kind === "order") order = shuffled(order, rng);
  // An unsolved sequence must not happen to stand in the right order.
  if (quiz?.kind === "order" && order.every((o, i) => o === i)) order = [...order.slice(1), order[0]!];
  return { key, ref, quiz, order, chosen: [], revealed: false, practice };
}

/** Null if nothing was tapped. */
function answeredRight({ quiz, chosen }: Showing): boolean | null {
  if (chosen.length === 0 || (quiz?.kind !== "choice" && quiz?.kind !== "truth")) return null;
  return quiz.options.every((o, i) => o.right === chosen.includes(i));
}

function Markdown(props: {
  text: string;
  path: string;
  resolver: CachingImageResolver;
  class: string;
  /** Runs on the rendered content, e.g. to colour it. */
  after?: (root: Element) => void;
}) {
  const { text, path, resolver, after } = props;
  const el = useRef<HTMLDivElement>(null);
  const html = useMemo(() => renderMarkdown(text, path).html, [text, path]);
  // Only new text draws again: any other update must not close opened details.
  useLayoutEffect(() => {
    el.current!.innerHTML = html;
    after?.(el.current!);
    void hydrateImages(el.current!, path, resolver);
  }, [html, path, resolver]);
  return <div class={props.class} ref={el} />;
}

/** Short questions are set large; long ones and those with lists or tables like normal text. */
function questionClass(text: string): string {
  const plain = text.replace(/!\[\[[^\]]*\]\]|<[^>]*>|[*_$]/g, "").trim();
  if (plain.length > 180 || /^\s*([-*+]\s|\d+\.\s|[|>])/m.test(text)) return "frage frage-text";
  return plain.length > 60 ? "frage frage-lang" : "frage";
}

function Options(props: { showing: Showing; resolver: CachingImageResolver; onTap: (option: number) => void }) {
  const { showing, resolver } = props;
  const { quiz, order, chosen, revealed } = showing;
  if (!quiz || quiz.kind === "free") return null;
  const path = showing.ref.path;
  const text = (t: string) => <Markdown text={t} path={path} resolver={resolver} class="wahl-text" />;

  if (quiz.kind === "order") {
    const shown = revealed ? quiz.options.map((_, i) => i) : order;
    return (
      <ol class={`wahl${revealed ? " wahl-richtig" : ""}`}>
        {shown.map((option, i) => (
          <li key={option} class="wahl-zeile">
            <b>{revealed ? i + 1 : String.fromCharCode(65 + i)}</b>
            {text(quiz.options[option]!)}
          </li>
        ))}
      </ol>
    );
  }

  const several = quiz.options.filter((o) => o.right).length > 1;
  return (
    <>
      {several && !revealed && <p class="wahl-hinweis">Mehrere Antworten sind richtig.</p>}
      <ul class="wahl">
        {order.map((option, i) => {
          const { text: label, right } = quiz.options[option]!;
          const picked = chosen.includes(option);
          const content = (
            <>
              {quiz.kind === "choice" && <b>{String.fromCharCode(65 + i)}</b>}
              {text(label)}
            </>
          );
          if (!revealed) {
            return (
              <li key={option}>
                <button
                  type="button"
                  class={`wahl-zeile${picked ? " gewaehlt" : ""}`}
                  aria-pressed={several ? picked : undefined}
                  onClick={() => props.onTap(option)}
                >
                  {content}
                </button>
              </li>
            );
          }
          const state = right ? " richtig" : picked ? " falsch" : " uebrig";
          return (
            <li key={option} class={`wahl-zeile${state}${picked ? " gewaehlt" : ""}`}>
              {content}
              {(right || picked) && (
                <span class="wahl-zeichen">
                  {right ? <CheckIcon /> : <CrossIcon />}
                  <span class="nur-vorlesen">{`${right ? "richtig" : "falsch"}${picked ? ", deine Wahl" : ""}`}</span>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function CardContent(props: {
  showing: Showing;
  settings: SrSettings;
  resolver: CachingImageResolver;
  onTapOption: (option: number) => void;
}) {
  const { showing, resolver } = props;
  const { ref, quiz, revealed } = showing;
  const { card, path } = ref;
  // A cloze shows its full text instead of the gap; every other card keeps the question.
  const question = quiz ? quiz.question : card.isCloze && revealed ? card.back : card.front.trimStart();
  const answer = quiz ? (quiz.kind === "free" ? quiz.answer : "") : card.isCloze ? "" : card.back;
  return (
    <div class={`karte${revealed ? " aufgedeckt" : ""}`}>
      <Markdown
        key={card.isCloze ? String(revealed) : "frage"}
        text={question}
        path={path}
        resolver={resolver}
        class={questionClass(question)}
        after={card.isCloze ? colourCloze : undefined}
      />
      <Options showing={showing} resolver={resolver} onTap={props.onTapOption} />
      {revealed && (
        <div class="antwort-bereich">
          {answer !== "" && <Markdown text={answer} path={path} resolver={resolver} class="antwort" after={colourTerms} />}
          {quiz && quiz.rest !== "" && <Markdown text={quiz.rest} path={path} resolver={resolver} class="zitat" />}
          {props.settings.showContextInCards && <p class="karten-kontext">{contextText(path, ref.question)}</p>}
        </div>
      )}
    </div>
  );
}

// --- The session ---

export function Review(props: {
  notes: ParsedNote[];
  ids: string[];
  /** Also show the cards of `ids` that are not due yet, as practice. */
  practice: boolean;
  /** Name of the chapter or subject; null for the plan of the day. */
  name: string | null;
  settings: SrSettings;
  clock: Clock;
  rng: () => number;
  /** Rating is locked (settings the app must not write for). */
  locked: boolean;
  makeResolver: () => CachingImageResolver;
  onReview: (review: PendingReview) => void;
  /** The review that can still be taken back; null once it is released for upload. */
  undoable: string | null;
  /** False if it was released meanwhile. */
  onUndo: (reviewId: string) => boolean;
  /** The last card is rated; `rest` is counted anew. */
  onFinished: () => void;
  /** Cards still open today in all active subjects; null while it is being counted. */
  rest: number | null;
  onRest: () => void;
  /** Starts an extra round; null if there are no new cards left. */
  onExtra: (() => void) | null;
  onExit: (reason: "back" | "home" | "day") => void;
}) {
  const { settings, rng } = props;
  const [session] = useState(() => new Session(props.notes, props.ids, settings, props.clock, props.practice));
  const [resolver] = useState(props.makeResolver);
  const nextKey = useRef(1);
  const show = () => {
    const ref = session.current();
    return ref && newShowing(nextKey.current++, ref, session.isEarly(ref), rng);
  };
  const [showing, setShowing] = useState<Showing | null>(show);
  /** The card rated last, as it looked. */
  const previous = useRef<Showing | null>(null);
  const [drag, setDrag] = useState<{ direction: Direction; share: number } | null>(null);
  const areaEl = useRef<HTMLDivElement>(null);
  const sheetEl = useRef<HTMLElement>(null);
  const doneEl = useRef<HTMLHeadingElement>(null);
  /** After revealing or rating the focus moves to what is shown next. */
  const moveFocus = useRef(false);
  const propsRef = useRef(props);
  propsRef.current = props;

  // Object URLs of this session's images go when the session ends.
  useEffect(() => () => resolver.dispose(), [resolver]);

  // The button that was tapped is gone; a screen reader goes on with the card (or the end).
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (showing ? sheetEl.current : doneEl.current)?.focus({ preventScroll: true });
  }, [showing?.key, showing?.revealed]);

  const finished = showing === null;
  useEffect(() => {
    if (finished) propsRef.current.onFinished();
  }, [finished]);

  /** Set once the session ends: until the next screen is there, a tap must not rate anything. */
  const leaving = useRef(false);
  const swipe = useRef<Swipe | null>(null);
  function exit(reason: "back" | "home" | "day") {
    // A card already swiped away still counts.
    swipe.current?.flush();
    if (leaving.current) return;
    leaving.current = true;
    propsRef.current.onExit(reason);
  }

  // A session belongs to one day: after midnight it ends and the cards are counted anew.
  useEffect(() => {
    const check = () => {
      if (session.dayChanged()) exit("day");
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

  function reveal(chosen: number[] = showing?.chosen ?? []) {
    if (!showing || showing.revealed) return;
    moveFocus.current = true;
    setShowing({ ...showing, chosen, revealed: true });
  }

  function tapOption(option: number) {
    if (!showing || showing.revealed || !showing.quiz || !("options" in showing.quiz) || showing.quiz.kind === "order") return;
    const several = showing.quiz.options.filter((o) => o.right).length > 1;
    if (!several) return reveal([option]);
    const { chosen } = showing;
    setShowing({ ...showing, chosen: chosen.includes(option) ? chosen.filter((o) => o !== option) : [...chosen, option] });
  }

  function rate(r: Rating) {
    if (leaving.current || swipe.current?.flying() || !showing?.revealed) return;
    if (showing.practice) {
      session.practise(r !== Rating.Again);
    } else {
      if (props.locked) return;
      // A card shown before midnight and rated after it still counts, scheduled from the new day.
      props.onReview(session.answer(r));
    }
    if (session.dayChanged()) {
      exit("day");
      return;
    }
    previous.current = showing;
    moveFocus.current = true;
    setShowing(show());
  }

  const last = session.lastStep();
  const canUndo = last !== null && (last.reviewId === null || last.reviewId === props.undoable) && previous.current !== null;
  function undo() {
    if (leaving.current || swipe.current?.flying() || !canUndo) return;
    if (last.reviewId !== null && !props.onUndo(last.reviewId)) return;
    session.undo();
    moveFocus.current = true;
    setShowing({ ...previous.current!, key: nextKey.current++, ref: session.current()! });
    previous.current = null;
  }

  const handlers = useRef({ rate, reveal });
  handlers.current = { rate, reveal };
  const swipeOn = useRef(false);
  swipeOn.current = showing?.revealed === true && (showing.practice || !props.locked);
  useEffect(() => {
    if (!areaEl.current || !sheetEl.current) return;
    const attached = attachSwipe(areaEl.current, sheetEl.current, {
      enabled: () => swipeOn.current,
      onDrag: (direction, share) => setDrag(direction && { direction, share }),
      onSwipe: (direction) => handlers.current.rate(direction === "left" ? Rating.Again : Rating.Good),
    });
    swipe.current = attached;
    return () => {
      attached.detach();
      swipe.current = null;
    };
  }, [showing?.key]);

  // Below a large picture or a long question the answer starts out of sight: scroll to it.
  // A quiz answers in its options, where the eye already is.
  useEffect(() => {
    const area = areaEl.current;
    if (!area || !showing?.revealed || (showing.quiz && showing.quiz.kind !== "free")) return;
    const answer = area.querySelector(".antwort");
    if (!answer) return;
    const top = answer.getBoundingClientRect().top - area.getBoundingClientRect().top;
    if (top < area.clientHeight * 0.6) return;
    area.scrollTo?.({ top: area.scrollTop + top - area.clientHeight * 0.3, behavior: reducedMotion() ? "auto" : "smooth" });
  }, [showing?.key, showing?.revealed]);

  // Keyboard on iPad or Mac: space shows the answer, 1–4 rate like the plugin's order.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || !showing) return;
      // A focused control handles its own keys.
      if (e.target instanceof Element && e.target.closest("button, input, textarea, select, summary, a")) return;
      if (!showing.revealed && (e.key === " " || e.key === "Enter")) {
        e.preventDefault();
        reveal();
      } else if (showing.revealed && /^[1-4]$/.test(e.key)) {
        rate(RATINGS[Number(e.key) - 1]!.r);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /** A tap anywhere on the card reveals, unless it has options to tap or text is being selected. */
  function tapCard(e: MouseEvent) {
    if (!showing || showing.revealed) return;
    if (showing.quiz?.kind === "choice" || showing.quiz?.kind === "truth") return;
    if (e.target instanceof Element && e.target.closest("a, button, summary")) return;
    if (getSelection()?.isCollapsed === false) return;
    reveal();
  }

  const { done, total } = session.progress();
  const revealed = showing?.revealed === true;
  const practice = showing?.practice === true;
  const labels = revealed && !practice && settings.showIntervalInReviewButtons ? session.labels() : null;
  const suggested = showing && answeredRight(showing) === false ? Rating.Again : Rating.Good;
  const verdict = drag && RATINGS.find((x) => x.r === (drag.direction === "left" ? Rating.Again : Rating.Good))!;
  const buttonText = (key: (typeof RATINGS)[number]["key"]) =>
    practice && key === "Good" ? "Gewusst" : ratingText(key, settings);

  return (
    <div class="bildschirm lernen">
      <nav class="kopf">
        <button type="button" class="kopf-knopf" aria-label="Sitzung beenden" onClick={() => exit("back")}>
          <CloseIcon />
        </button>
        <div class="fortschritt" role="progressbar" aria-label="Fortschritt" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
          <div style={{ transform: `scaleX(${total === 0 ? 1 : done / total})` }} />
        </div>
        <span class="zaehler">{`${Math.min(done + 1, total)} / ${total}`}</span>
        <button type="button" class="kopf-knopf" aria-label="Letzte Karte zurückholen" disabled={!canUndo} onClick={undo}>
          <UndoIcon />
        </button>
      </nav>

      {showing ? (
        <>
          <div class="feld-lernen">
            {verdict && (
              <div class={`urteil urteil-${verdict.cls}`} style={{ opacity: drag.share }} aria-hidden="true">
                {buttonText(verdict.key)}
                {labels && <small>{labels[verdict.r]}</small>}
              </div>
            )}
            <div class="karten-flaeche" ref={areaEl} key={showing.key} onClick={tapCard}>
              <article class="karten-blatt" ref={sheetEl} tabIndex={-1}>
                {props.locked && revealed && !practice && (
                  <p class="hinweis hinweis-warnung">Bewerten ist gesperrt, siehe Hinweis auf der Startseite.</p>
                )}
                <CardContent showing={showing} settings={settings} resolver={resolver} onTapOption={tapOption} />
              </article>
            </div>
          </div>
          <footer class="unten">
            {revealed && practice && <p class="uebung">{practiceText(showing.ref.card.schedule!.due)}</p>}
            {revealed ? (
              <div class={`bewertung${practice ? " bewertung-uebung" : ""}`}>
                {RATINGS.filter(({ r }) => !practice || r === Rating.Again || r === Rating.Good).map(({ r, key, cls }) => (
                  <button
                    key={r}
                    type="button"
                    class={`bewerten bewerten-${cls}${r === suggested ? " vorschlag" : ""}`}
                    disabled={props.locked && !practice}
                    aria-label={labels ? `${buttonText(key)}, ${labels[r]}` : buttonText(key)}
                    onClick={() => rate(r)}
                  >
                    <span class="bewerten-text">{buttonText(key)}</span>
                    {labels && <small>{labels[r]}</small>}
                  </button>
                ))}
              </div>
            ) : (
              <button type="button" class="knopf" onClick={() => reveal()}>
                {showing.chosen.length > 0 ? "Prüfen" : "Antwort zeigen"}
              </button>
            )}
          </footer>
        </>
      ) : (
        <Finish {...props} onExit={exit} total={total} practised={session.practised} headingRef={doneEl} />
      )}
    </div>
  );
}

function Finish(props: {
  total: number;
  /** How many of them were not due yet. */
  practised: number;
  name: string | null;
  rest: number | null;
  onRest: () => void;
  onExtra: (() => void) | null;
  onExit: (reason: "home") => void;
  headingRef: { current: HTMLHeadingElement | null };
}) {
  const { total, practised, name, rest } = props;
  const all = rest === 0;
  const title = all ? "Fertig für heute" : name === null ? "Geschafft" : `${name} geschafft`;
  const onlyPractice = practised > 0 && practised === total;
  const share = practised > 0 && !onlyPractice ? ` Davon ${practised} nur geübt.` : "";
  const learned = `${cardsText(total)} ${onlyPractice ? "geübt" : "gelernt"}.${share}`;
  return (
    <>
      <div class="fertig">
        <h1 ref={props.headingRef} tabIndex={-1}>
          {rest === null ? "Geschafft" : title}
        </h1>
        <p class="gedaempft">{all && name === null ? `${learned} Das war deine Tagesmenge.` : learned}</p>
      </div>
      <footer class="unten">
        {rest !== null && rest > 0 && (
          <button type="button" class="knopf" onClick={props.onRest}>
            {rest === 1 ? "Weiter mit der letzten Karte" : `Weiter mit den übrigen ${cardsText(rest)}`}
          </button>
        )}
        <button type="button" class={`knopf${rest !== null && rest > 0 ? " knopf-leise" : ""}`} onClick={() => props.onExit("home")}>
          Zur Übersicht
        </button>
        {all && props.onExtra && (
          <button type="button" class="knopf knopf-leise" onClick={props.onExtra}>
            Weitere neue Karten
          </button>
        )}
      </footer>
    </>
  );
}
