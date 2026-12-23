/** The screens outside a session: today's plan, one subject, and the archive. */

import type { ComponentChildren } from "preact";
import { countCards, type Counts, type SubjectPlan } from "../core/plan";
import { groupChapters, type Chapter } from "../core/subjects";
import { cardsText, examDateText, examText, newCardsText } from "./format";
import { BackIcon, CheckIcon, SettingsIcon } from "./icons";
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
}) {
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
      <div class="inhalt">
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

/** The main button: today's amount, an extra round once that is done, or nothing. */
function LearnButton({ plans, onLearn, onExtra }: { plans: SubjectPlan[]; onLearn: () => void; onExtra: () => void }) {
  const amount = amountOf(plans);
  if (amount > 0) {
    return (
      <button type="button" class="knopf" onClick={onLearn}>
        {`${cardsText(amount)} lernen`}
      </button>
    );
  }
  return (
    <>
      <p class="fertig-zeile">Fertig für heute</p>
      {plans.some((p) => p.more.length > 0) && (
        <button type="button" class="knopf knopf-zweit" onClick={onExtra}>
          Weitere neue Karten
        </button>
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
      footer={plans.length > 0 && <LearnButton plans={plans} onLearn={props.onLearn} onExtra={props.onExtra} />}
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

function ChapterRow(props: { chapter: Chapter; asQuizOf?: Chapter; day: string; onOpen: (chapter: Chapter) => void }) {
  const { chapter, asQuizOf } = props;
  const counts = countCards(chapter.cards, props.day);
  const { due, fresh } = counts;
  return (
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

export function SubjectPage(props: {
  plan: SubjectPlan;
  day: string;
  messages: Messages;
  onBack: () => void;
  onChapter: (chapter: Chapter) => void;
  onLearn: () => void;
  onExtra: () => void;
}) {
  const { plan, day } = props;
  const { chapters } = plan.subject;
  const { fresh, total } = countCards(chapters.flatMap((c) => c.cards), day);
  const numbered = chapters.some((c) => c.number !== null);
  return (
    <Page
      title={plan.subject.title}
      subtitle={examDateText(plan.subject.exam, plan.examIn)}
      onBack={props.onBack}
      messages={props.messages}
      footer={<LearnButton plans={[plan]} onLearn={props.onLearn} onExtra={props.onExtra} />}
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
            <ChapterRow chapter={chapter} day={day} onOpen={props.onChapter} />
            {quiz && (
              <div class="kapitel-quiz">
                <ChapterRow chapter={quiz} asQuizOf={chapter} day={day} onOpen={props.onChapter} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </Page>
  );
}
