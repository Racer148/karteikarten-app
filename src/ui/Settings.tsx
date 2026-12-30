/** "Einstellungen": sync, device settings, and every explanation the other screens leave out. */

import type { ComponentChildren } from "preact";
import { BOXES } from "../core/boxes";
import { Page, type Messages, type Mixing } from "./Home";
import { ChevronIcon } from "./icons";

function Switch(props: { name: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <li>
      <label class="zeile">
        <span class="zeile-name">{props.name}</span>
        <input
          type="checkbox"
          role="switch"
          class="schalter"
          checked={props.checked}
          onChange={(e) => props.onChange(e.currentTarget.checked)}
        />
      </label>
    </li>
  );
}

function Topic({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <li>
      <details class="erklaerung">
        <summary class="zeile">
          <span class="zeile-name">{title}</span>
          <ChevronIcon />
        </summary>
        <div class="erklaerung-text">{children}</div>
      </details>
    </li>
  );
}

/** The intervals of a box in words, from the bounds in core/boxes.ts. */
function boxInterval(index: number): string {
  const { upTo } = BOXES[index]!;
  if (upTo === null) return "noch nie gelernt";
  const from = index === 0 ? 0 : BOXES[index - 1]!.upTo! + 1;
  if (index === 0) return `bis ${upTo} Tag`;
  return upTo === Infinity ? `ab ${from} Tagen` : `${from} bis ${upTo} Tage`;
}

export function Settings(props: {
  status: string;
  lastSync: string | null;
  busy: boolean;
  mixing: Mixing;
  includeArchive: boolean;
  messages: Messages;
  onIncludeArchive: (on: boolean) => void;
  onSync: () => void;
  onSetup: () => void;
  onBack: () => void;
}) {
  return (
    <Page title="Einstellungen" onBack={props.onBack} messages={props.messages}>
      <section class="einstellung">
        <h2>Lernen</h2>
        <ul class="liste liste-eng">
          <Switch name="Karten mischen" checked={props.mixing.mix} onChange={props.mixing.onMix} />
          <Switch name="Fächer im Archiv mitlernen" checked={props.includeArchive} onChange={props.onIncludeArchive} />
        </ul>
      </section>

      <section class="einstellung">
        <h2>Abgleich</h2>
        <ul class="liste liste-eng">
          <li class="zeile">
            <span class="zeile-text">
              <span class="zeile-name abgleich-lage">{props.status}</span>
              <span class="zeile-unter">{props.lastSync ? `Zuletzt ${props.lastSync}` : "Noch nie abgeglichen"}</span>
            </span>
            <button type="button" class="klein-knopf" onClick={props.onSync} disabled={props.busy}>
              Jetzt abgleichen
            </button>
          </li>
          <li>
            <button type="button" class="zeile" onClick={props.onSetup}>
              <span class="zeile-name">Zugang ändern</span>
              <span class="gedaempft">
                <ChevronIcon />
              </span>
            </button>
          </li>
        </ul>
      </section>

      <section class="einstellung">
        <h2>So funktioniert es</h2>
        <ul class="liste liste-eng">
          <Topic title="Fällig und neu">
            <p>
              <b class="faellig">Fällig</b> heißt schon gelernt und heute zu wiederholen, <b class="neu">neu</b> noch nie
              gelernt.
            </p>
            <p>Die neuen Karten sind so verteilt, dass du eine Woche vor der Prüfung alle gesehen hast.</p>
          </Topic>
          <Topic title="Kästen">
            <p>Der Kasten zeigt, wie gut du eine Karte kannst. Es zählt der Abstand bis zur nächsten Wiederholung:</p>
            <dl>
              {BOXES.map((box, i) => (
                <div key={box.id}>
                  <dt>{box.number === null ? box.name : `${box.number} · ${box.name}`}</dt>
                  <dd>{boxInterval(i)}</dd>
                </div>
              ))}
            </dl>
            <p>„Gut“ bringt eine Karte nach und nach weiter, „Schwer“ zurück, „Nochmal“ wieder in Kasten 1.</p>
          </Topic>
          <Topic title="Übung">
            <p>
              Karten, die noch nicht fällig sind, übst du in den Kästen nur, mit „Nochmal“ oder „Gewusst“. Termin und Kasten
              bleiben gleich.
            </p>
          </Topic>
          <Topic title="Bewerten und wischen">
            <p>Nach dem Aufdecken nach rechts wischen heißt „Gut“, nach links „Nochmal“.</p>
            <p>Der Pfeil oben rechts holt die letzte Karte zurück.</p>
            <p>Quizfragen zeigen nur richtig oder falsch, bewerten musst du selbst.</p>
          </Topic>
          <Topic title="Mac und iPhone">
            <p>Vor dem Lernen am Mac in Obsidian Pull ausführen.</p>
            <p>Bewertest du eine Karte auf beiden Geräten, gilt die Bewertung, die zuerst auf GitHub ankommt.</p>
          </Topic>
        </ul>
      </section>
    </Page>
  );
}
