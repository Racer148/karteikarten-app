/** The screens outside a session: today's plan, one subject, and the archive. */

import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { BOXES, sortIntoBoxes, type BoxId } from "../core/boxes";
import { countCards, type Counts, type SubjectPlan } from "../core/plan";
import type { CardRef } from "../core/session";
import { groupChapters, type Chapter } from "../core/subjects";
import { cardsText, examDateText, examText, newCardsText } from "./format";
import { BackIcon, BoxIcon, CheckIcon, MixIcon, SettingsIcon } from "./icons";
import type { syncStatus } from "./status";

export type Notice = { text: string; details: string[] };

/** What the user must see on every screen outside a session. */
export type Messages = {
  notice: Notice | null;
  /** Notices waiting behind the shown one. */
  moreNotices: number;
  onDismiss: () => void;
  /** Rating is locked because of these. */
  warnings: string[];
};

function MessageList({ notice, moreNotices, onDismiss, warnings }: Messages) {
  return (
    <>
      {warnings.map((text) => (
        <p key={text} class="hinweis hinweis-warnung">
          {text}
        </p>
      ))}
      {notice && (
        <div class="hinweis hinweis-info meldung" role="alert">
          <div>
            <p>{notice.text}</p>
            {notice.details.length > 0 && (
              <ul>
                {notice.details.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            )}
          </div>
          <button type="button" class="text-knopf" onClick={onDismiss}>
            {moreNotices > 0 ? `Weiter (${moreNotices})` : "OK"}
          </button>
        </div>
      )}
    </>
  );
}

/** Title at the top, a list that scrolls, the main action at the bottom. */
function Page(props: {
  title: string;
  subtitle?: string;
  onBack?: () => void;
  action?: ComponentChildren;
  below?: ComponentChildren;
  messages: Messages;
  children: ComponentChildren;
  footer?: ComponentChildren;
  /** Where the list was scrolled to: read when the page appears, kept up to date after that. */
  scroll?: { current: number };
}) {
  const { scroll } = props;
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroll) content.current!.scrollTop = scroll.current;
  }, []);
  return (
    <div class="bildschirm">
      {props.onBack && (
        <nav class="kopf">
          <button type="button" class="kopf-knopf" aria-label="Zurück" onClick={props.onBack}>
            <BackIcon />
          </button>
        </nav>
      )}
      <header class={`seiten-kopf ${props.onBack ? "seiten-kopf-unter" : "seiten-kopf-oben"}`}>
        <div class="titel-zeile">
          <h1>{props.title}</h1>
          {props.action}
        </div>
        {props.subtitle && <p class="gedaempft">{props.subtitle}</p>}
        {props.below}
      </header>
      <div class="inhalt" ref={content} onScroll={scroll && ((e) => (scroll.current = e.currentTarget.scrollTop))}>
        <MessageList {...props.messages} />
        {props.children}
      </div>
      {props.footer && <footer class="unten">{props.footer}</footer>}
    </div>
  );
}

const Done = () => (
  <span class="erledigt">
    <CheckIcon />
    <span class="nur-vorlesen">nichts offen</span>
  </span>
);

function SubjectRow({ plan, onOpen }: { plan: SubjectPlan; onOpen: () => void }) {
  const due = plan.due.length;
  const fresh = plan.fresh.length;
  return (
    <li>
      <button type="button" class="zeile" onClick={onOpen}>
        <span class="zeile-text">
          <span class="zeile-name">{plan.subject.name}</span>
          <span class="zeile-unter">{examText(plan.examIn)}</span>
        </span>
        <span class="zahlen">
          {due > 0 && <b class="faellig">{`${due} fällig`}</b>}
          {fresh > 0 && <span class="neu">{`${fresh} neu`}</span>}
          {due + fresh === 0 && <Done />}
        </span>
      </button>
    </li>
  );
}

const amountOf = (plans: SubjectPlan[]) => plans.reduce((sum, p) => sum + p.due.length + p.fresh.length, 0);

/** Random order for every session, wherever it is started. */
export type Mixing = { mix: boolean; onMix: (on: boolean) => void };

/** A button that starts a session, with the switch for the order beside it. */
function StartRow({ mix, onMix, children }: Mixing & { children: ComponentChildren }) {
  return (
    <div class="start-zeile">
      {children}
      <button type="button" class="misch-knopf" aria-label="Mischen" aria-pressed={mix} onClick={() => onMix(!mix)}>
        <MixIcon />
      </button>
    </div>
  );
}

const learnText = (amount: number, mix: boolean) => `${cardsText(amount)}${mix ? " gemischt" : ""} lernen`;

/** The main button: today's amount, an extra round once that is done, or nothing. */
function LearnButton(props: { plans: SubjectPlan[]; mixing: Mixing; onLearn: () => void; onExtra: () => void }) {
  const { plans, mixing, onLearn, onExtra } = props;
  const amount = amountOf(plans);
  if (amount > 0) {
    return (
      <StartRow {...mixing}>
        <button type="button" class="knopf" onClick={onLearn}>
          {learnText(amount, mixing.mix)}
        </button>
      </StartRow>
    );
  }
  return (
    <>
      <p class="fertig-zeile">Fertig für heute</p>
      {plans.some((p) => p.more.length > 0) && (
        <StartRow {...mixing}>
          <button type="button" class="knopf knopf-zweit" onClick={onExtra}>
            Weitere neue Karten
          </button>
        </StartRow>
      )}
    </>
  );
}

export function Today(props: {
  plans: SubjectPlan[];
  archived: SubjectPlan[];
  status: ReturnType<typeof syncStatus> | null;
  messages: Messages;
  onStatus: () => void;
  onSettings: () => void;
  onSubject: (key: string) => void;
  onArchive: () => void;
  onLearn: () => void;
  onExtra: () => void;
  mixing: Mixing;
}) {
  const { plans, archived, status } = props;
  const empty = plans.length === 0 && archived.length === 0;
  return (
    <Page
      title="Heute"
      action={
        <button type="button" class="rund-knopf" aria-label="Abgleich und Einstellungen" onClick={props.onSettings}>
          <SettingsIcon />
        </button>
      }
      below={
        // The place is always there, so the list does not jump when a status appears.
        <div class="lage-platz" role="status">
          {status && (
            <button type="button" class={`lage ton-${status.tone}`} onClick={props.onStatus}>
              {status.text}
            </button>
          )}
        </div>
      }
      messages={props.messages}
      footer={plans.length > 0 && <LearnButton plans={plans} mixing={props.mixing} onLearn={props.onLearn} onExtra={props.onExtra} />}
    >
      {empty && <p class="leer-text">Noch keine Karten auf diesem Gerät. Nach dem nächsten Abgleich stehen hier deine Fächer.</p>}
      <ul class="liste">
        {plans.map((plan) => (
          <SubjectRow key={plan.subject.key} plan={plan} onOpen={() => props.onSubject(plan.subject.key)} />
        ))}
        {archived.length > 0 && (
          <li>
            <button type="button" class="zeile zeile-leise" onClick={props.onArchive}>
              <span class="zeile-name">Archiv</span>
            </button>
          </li>
        )}
      </ul>
    </Page>
  );
}

export function Archive(props: { plans: SubjectPlan[]; messages: Messages; onBack: () => void; onSubject: (key: string) => void }) {
  return (
    <Page title="Archiv" subtitle="Zählt nicht zur Tagesmenge." onBack={props.onBack} messages={props.messages}>
      <ul class="liste">
        {props.plans.map((plan) => (
          <SubjectRow key={plan.subject.key} plan={plan} onOpen={() => props.onSubject(plan.subject.key)} />
        ))}
      </ul>
    </Page>
  );
}

/** Learned, due and new cards as shares of one bar; the numbers beside it say the same. */
function Progress({ due, fresh, total }: Counts) {
  const share = (n: number) => ({ width: `${(n / total) * 100}%` });
  return (
    <span class="anteil" aria-hidden="true">
      <span class="anteil-gelernt" style={share(total - due - fresh)} />
      <span class="anteil-faellig" style={share(due)} />
    </span>
  );
}

function ChapterRow(props: {
  chapter: Chapter;
  asQuizOf?: Chapter;
  day: string;
  onOpen: (chapter: Chapter) => void;
  onBoxes: (chapter: Chapter) => void;
}) {
  const { chapter, asQuizOf } = props;
  const counts = countCards(chapter.cards, props.day);
  const { due, fresh } = counts;
  return (
    <div class="kapitel-reihe">
      <button type="button" class="kapitel-zeile" disabled={due + fresh === 0} onClick={() => props.onOpen(chapter)}>
        <span class="kapitel-name">
          {asQuizOf ? "Quiz " : chapter.name}
          {asQuizOf && <span class="nur-vorlesen">{`zu ${asQuizOf.name}`}</span>}
        </span>
        <span class="kapitel-stand">
          <Progress {...counts} />
          <span class="kapitel-zahlen">
            {due > 0 && <b class="faellig">{`${due} fällig`}</b>}
            {fresh > 0 && <span class="neu">{`${fresh} neu`}</span>}
            {due + fresh === 0 && <Done />}
          </span>
        </span>
      </button>
      <button
        type="button"
        class="kapitel-kaesten"
        aria-label={asQuizOf ? `Kästen zum Quiz ${asQuizOf.name}` : `Kästen zu ${chapter.name}`}
        onClick={() => props.onBoxes(chapter)}
      >
        <BoxIcon />
      </button>
    </div>
  );
}

/** What the button at the bottom starts, and why these cards. */
function TodayBox({ plan }: { plan: SubjectPlan }) {
  const due = plan.due.length;
  const fresh = plan.fresh.length;
  if (due + fresh === 0) return null;
  return (
    <section class="heute-kasten">
      <h2>Heute dran</h2>
      <dl>
        {due > 0 && (
          <div>
            <dt class="faellig">{`${due} fällig`}</dt>
            <dd>Schon gelernt, zum Wiederholen.</dd>
          </div>
        )}
        {fresh > 0 && (
          <div>
            <dt class="neu">{`${fresh} neu`}</dt>
            <dd>{`Noch nie gelernt. ${newCardsText(plan.examIn)}`}</dd>
          </div>
        )}
      </dl>
    </section>
  );
}

const BOX_INTERVAL: Record<BoxId, string> = {
  schlecht: "Abstand höchstens 1 Tag",
  wackelig: "2 bis 3 Tage",
  mittel: "4 bis 9 Tage",
  gut: "10 bis 20 Tage",
  sicher: "ab 3 Wochen",
  neu: "Noch nie gelernt",
};

/** The cards by how well they are known; any number of boxes can be chosen. */
function Boxes(props: { cards: CardRef[]; day: string; chosen: BoxId[]; onChoose: (boxes: BoxId[]) => void }) {
  const { chosen, onChoose } = props;
  const boxes = sortIntoBoxes(props.cards);
  // Far more cards are new than learned: measured against them, the other bars would vanish.
  const largest = Math.max(1, ...BOXES.filter((b) => b.id !== "neu").map((b) => boxes[b.id].length));
  return (
    <>
      <ul class="kaesten">
        {BOXES.map(({ id, name, number }) => {
          const amount = boxes[id].length;
          const { due } = countCards(boxes[id], props.day);
          const on = chosen.includes(id);
          return (
            <li key={id}>
              <label class={`kasten kasten-${id}${amount === 0 ? " kasten-leer" : ""}`}>
                <input
                  type="checkbox"
                  checked={on && amount > 0}
                  disabled={amount === 0}
                  onChange={() => onChoose(on ? chosen.filter((b) => b !== id) : [...chosen, id])}
                />
                <span class="kasten-text">
                  <span class="kasten-kopf">
                    <span class="kasten-name">{number === null ? name : `${number} · ${name}`}</span>
                    <span class="kasten-anzahl">{cardsText(amount)}</span>
                  </span>
                  {id !== "neu" && (
                    <span class="kasten-balken" aria-hidden="true">
                      <span style={{ width: `${(amount / largest) * 100}%` }} />
                    </span>
                  )}
                  <span class="kasten-unter">
                    <span>{BOX_INTERVAL[id]}</span>
                    {due > 0 && <span class="faellig">{`${due} fällig`}</span>}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      <p class="kasten-hinweis">
        „Gut“ bringt eine Karte nach und nach weiter, „Schwer“ zurück, „Nochmal“ wieder in Kasten 1. Noch nicht fällige
        Karten übst du hier nur, ihr Termin ändert sich nicht.
      </p>
    </>
  );
}

/** The worst box that holds cards, to start with. */
const firstChoice = (cards: CardRef[]): BoxId[] => {
  const boxes = sortIntoBoxes(cards);
  return BOXES.filter((b) => boxes[b.id].length > 0)
    .slice(0, 1)
    .map((b) => b.id);
};

export function SubjectPage(props: {
  plan: SubjectPlan;
  day: string;
  messages: Messages;
  onBack: () => void;
  onChapter: (chapter: Chapter) => void;
  onLearn: () => void;
  onExtra: () => void;
  mixing: Mixing;
  /** The chosen boxes; null while the chapters are shown. */
  boxes: BoxId[] | null;
  /** The boxes hold only this chapter's cards; null for the whole subject. */
  boxChapter: Chapter | null;
  onBoxes: (boxes: BoxId[] | null, chapter: Chapter | null) => void;
  onLearnBoxes: (boxes: BoxId[], cards: CardRef[]) => void;
}) {
  const { plan, day, boxes, boxChapter, mixing } = props;
  const { chapters } = plan.subject;
  const allCards = chapters.flatMap((c) => c.cards);
  /** Back from the boxes, the chapter list stands where it was. */
  const listScroll = useRef(0);
  const views = (
    <div class="ansichten" role="group" aria-label="Karten nach">
      <button type="button" aria-pressed={boxes === null} onClick={() => props.onBoxes(null, null)}>
        Kapitel
      </button>
      <button type="button" aria-pressed={boxes !== null} onClick={() => boxes ?? props.onBoxes(firstChoice(allCards), null)}>
        Kästen
      </button>
    </div>
  );
  const page = {
    title: plan.subject.title,
    subtitle: examDateText(plan.subject.exam, plan.examIn),
    onBack: props.onBack,
    messages: props.messages,
    below: views,
  };
  if (boxes !== null) {
    const cards = boxChapter?.cards ?? allCards;
    const sorted = sortIntoBoxes(cards);
    const amount = boxes.reduce((sum, id) => sum + sorted[id].length, 0);
    return (
      <Page
        key={`kaesten ${boxChapter?.key ?? ""}`}
        {...page}
        {...(boxChapter && {
          title: boxChapter.name,
          subtitle: plan.subject.name,
          onBack: () => props.onBoxes(null, null),
          below: undefined,
        })}
        footer={
          <StartRow {...mixing}>
            <button type="button" class="knopf" disabled={amount === 0} onClick={() => props.onLearnBoxes(boxes, cards)}>
              {amount === 0 ? "Kasten auswählen" : learnText(amount, mixing.mix)}
            </button>
          </StartRow>
        }
      >
        <Boxes cards={cards} day={day} chosen={boxes} onChoose={(chosen) => props.onBoxes(chosen, boxChapter)} />
      </Page>
    );
  }
  const { fresh, total } = countCards(allCards, day);
  const openBoxes = (chapter: Chapter) => props.onBoxes(firstChoice(chapter.cards), chapter);
  const numbered = chapters.some((c) => c.number !== null);
  return (
    <Page
      key="kapitel"
      {...page}
      scroll={listScroll}
      footer={<LearnButton plans={[plan]} mixing={mixing} onLearn={props.onLearn} onExtra={props.onExtra} />}
    >
      <TodayBox plan={plan} />
      <div class="abschnitt">
        <h2>Alle Kapitel</h2>
        <p>{`${total - fresh} von ${total} gelernt`}</p>
      </div>
      <ul class={`kapitel-liste${numbered ? " mit-nummern" : ""}`}>
        {groupChapters(chapters).map(({ chapter, quiz }) => (
          <li key={chapter.key} class="kapitel">
            {chapter.number !== null && (
              <span class="kapitel-nummer" aria-hidden="true">
                {chapter.number}
              </span>
            )}
            <ChapterRow chapter={chapter} day={day} onOpen={props.onChapter} onBoxes={openBoxes} />
            {quiz && (
              <div class="kapitel-quiz">
                <ChapterRow chapter={quiz} asQuizOf={chapter} day={day} onOpen={props.onChapter} onBoxes={openBoxes} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </Page>
  );
}
