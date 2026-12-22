/**
 * The deck list: the plugin's deck tree with "fällig · neu" per deck and a row for all
 * cards. Tapping a deck starts a session.
 */

import type { DeckNode } from "../core/session";

export type DeckCounts = { due: number; new: number };

const countText = (c: DeckCounts) => `${c.due} fällig · ${c.new} neu`;

function Counts(props: { counts: DeckCounts }) {
  const { due, new: fresh } = props.counts;
  return (
    <span class="zahlen">
      <span class={due === 0 ? "zahl-null" : "zahl-faellig"}>{due} fällig</span>
      <span class="trenner"> · </span>
      <span class={fresh === 0 ? "zahl-null" : "zahl-neu"}>{fresh} neu</span>
    </span>
  );
}

function DeckRow(props: {
  node: DeckNode;
  depth: number;
  expanded: Map<string, boolean>;
  toggle: (path: string, expanded: boolean) => void;
  onStart: (path: string, name: string) => void;
}) {
  const { node, depth } = props;
  const hasChildren = node.children.length > 0;
  // Like Obsidian: top-level decks open, deeper ones closed, until toggled.
  const expanded = props.expanded.get(node.path) ?? depth === 0;
  return (
    <li>
      <div class="zeile" style={{ "--tiefe": depth }}>
        {hasChildren ? (
          <button
            type="button"
            class={`aufklapper${expanded ? " offen" : ""}`}
            aria-expanded={expanded}
            aria-label={`Unterstapel von ${node.name} ${expanded ? "verbergen" : "zeigen"}`}
            onClick={() => props.toggle(node.path, !expanded)}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        ) : (
          <span class="aufklapper-platz" aria-hidden="true" />
        )}
        <button
          type="button"
          class="zeile-knopf"
          aria-label={`${node.name} ${countText(node)}`}
          onClick={() => props.onStart(node.path, node.name)}
        >
          <span class="zeile-name">{node.name}</span>
          <Counts counts={node} />
        </button>
      </div>
      {hasChildren && expanded && (
        <ul class="liste-unter">
          {node.children.map((child) => (
            <DeckRow key={child.path} {...props} node={child} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function Decks(props: {
  tree: DeckNode[];
  all: DeckCounts;
  /** Warnings that lock rating (plugin settings the app cannot write for). */
  warnings: string[];
  lastSync: string | null;
  /** Decks opened or closed by hand (kept by the app while reviewing). */
  expanded: Map<string, boolean>;
  onToggle: (path: string, expanded: boolean) => void;
  onStart: (deckPath: string | null, name: string) => void;
  onSetup: () => void;
}) {

  return (
    <div class="bildschirm">
      <div class="inhalt stapel-liste">
        <h1 class="titel-gross">Stapel</h1>

        {props.warnings.length > 0 && (
          <div class="hinweis hinweis-warnung" role="alert">
            {props.warnings.map((w) => (
              <p key={w}>{w}</p>
            ))}
            <p class="gedaempft">Lesen geht, Bewerten ist gesperrt.</p>
          </div>
        )}

        <ul class="liste">
          <li>
            <div class="zeile" style={{ "--tiefe": 0 }}>
              <span class="aufklapper-platz" aria-hidden="true" />
              <button
                type="button"
                class="zeile-knopf"
                aria-label={`Alle ${countText(props.all)}`}
                onClick={() => props.onStart(null, "Alle")}
              >
                <span class="zeile-name zeile-alle">Alle</span>
                <Counts counts={props.all} />
              </button>
            </div>
          </li>
        </ul>

        {props.tree.length > 0 ? (
          <ul class="liste">
            {props.tree.map((node) => (
              <DeckRow key={node.path} node={node} depth={0} expanded={props.expanded} toggle={props.onToggle} onStart={props.onStart} />
            ))}
          </ul>
        ) : (
          <p class="leer-text">Noch keine Karteikarten auf diesem Gerät. Tippe oben auf die Statuszeile, um zu laden.</p>
        )}

        <footer class="fusszeile">
          {props.lastSync && <p class="gedaempft">Zuletzt abgeglichen {props.lastSync}</p>}
          <p class="gedaempft">Vor dem Lernen am Mac in Obsidian Pull ausführen.</p>
          <button type="button" class="text-knopf" onClick={props.onSetup}>
            Zugang ändern
          </button>
        </footer>
      </div>
    </div>
  );
}
