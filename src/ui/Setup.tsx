/**
 * First run and key renewal: repo and access key, checked against GitHub, then the first
 * download with a progress bar.
 */

import { useState } from "preact/hooks";
import type { SyncReport } from "../sync/engine";
import { GitHubError, type GitHub, type GitHubErrorKind, type RepoRef } from "../sync/github";
import type { Config, Store } from "../sync/store";
import type { Engine } from "./App";
import { CloseIcon } from "./icons";

/** No autofill, capitals or autocorrect in key and repo fields. */
const NO_TYPING_AIDS = { autocomplete: "off", autocapitalize: "off", autocorrect: "off" } as const;

/**
 * No spell check either. Set as the attribute: Preact would assign the DOM property, which
 * turns the string "false" into true, and it drops a boolean false where the DOM has no such
 * property (jsdom).
 */
const noSpellcheck = (el: HTMLInputElement | null) => el?.setAttribute("spellcheck", "false");

export type Connection = { config: Config; gh: GitHub; engine: Engine };

/** "owner/name": GitHub user or organisation, then the repository name. */
const REPO_FORMAT = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/;

/** Visible ASCII only: what an HTTP header value can carry (GitHub keys are letters, digits and "_"). */
const VALID_KEY = /^[\x21-\x7E]+$/;

export function parseRepo(input: string): { owner: string; repo: string } | null {
  const match = REPO_FORMAT.exec(input.trim());
  if (!match || match[2] === "." || match[2] === "..") return null;
  return { owner: match[1]!, repo: match[2]! };
}

/** What went wrong while connecting, in words that say what to do. */
function connectError(kind: GitHubErrorKind | null): string {
  switch (kind) {
    case "auth":
      return "Schlüssel ungültig. Prüfe, ob er vollständig kopiert und noch nicht abgelaufen ist.";
    case "not-found":
      return "Repo nicht gefunden oder Schlüssel ohne Zugriff. Prüfe den Namen, den Branch und ob der Schlüssel für dieses Repo freigegeben ist.";
    case "network":
      return "Keine Verbindung zu GitHub. Bitte online erneut versuchen.";
    case "rate-limit":
      return "GitHub-Limit erreicht. Bitte später erneut versuchen.";
    default:
      return "Verbinden hat nicht geklappt. Bitte erneut versuchen.";
  }
}

const kindOf = (e: unknown): GitHubErrorKind | null => (e instanceof GitHubError ? e.kind : null);

/** Whether `next` names another repo or branch than `stored` (owner and name ignore case, as on GitHub). */
function otherRepo(stored: RepoRef | null, next: RepoRef): boolean {
  if (!stored) return false;
  return (
    stored.owner.toLowerCase() !== next.owner.toLowerCase() ||
    stored.repo.toLowerCase() !== next.repo.toLowerCase() ||
    stored.branch !== next.branch
  );
}

function discardMessage(n: number): string {
  return n === 1
    ? "1 Bewertung für das alte Repo wird verworfen. Sie ist noch nicht hochgeladen."
    : `${n} Bewertungen für das alte Repo werden verworfen. Sie sind noch nicht hochgeladen.`;
}

/** The ratings that wait for the new key are safe. */
function savedMessage(n: number): string {
  if (n === 0) return "Trage einen neuen ein, dann geht es weiter.";
  return n === 1
    ? "1 Antwort ist sicher auf diesem Gerät gespeichert und geht danach hoch."
    : `${n} Antworten sind sicher auf diesem Gerät gespeichert und gehen danach hoch.`;
}

export function Setup(props: {
  store: Store;
  /** Repo to prefill (key renewal); the stored one. */
  initial: RepoRef | null;
  /** Why the setup was opened again, if because of an error. */
  reason: GitHubErrorKind | null;
  standalone: boolean;
  progress: { done: number; total: number } | null;
  /** Ratings on the device that are not uploaded yet. */
  pending: number;
  connect: (config: Config) => Connection;
  /** Runs `run` after every engine call the app has started (the app's one chain). */
  exclusive: <T>(run: () => Promise<T>) => Promise<T>;
  onDone: (connection: Connection, report: SyncReport) => void;
  onCancel: (() => void) | null;
}) {
  const { initial } = props;
  const [repo, setRepo] = useState(initial ? `${initial.owner}/${initial.repo}` : "");
  const [token, setToken] = useState("");
  const [branch, setBranch] = useState(initial?.branch ?? "main");
  const [phase, setPhase] = useState<"eingabe" | "pruefen" | "laden">("eingabe");
  /** Set while the user has to confirm that the queue of the old repo goes. */
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [error, setError] = useState<string | null>(
    props.reason === "not-found" ? connectError("not-found") : null,
  );

  /** Any edit takes back a pending confirmation. */
  const edited = (set: (value: string) => void) => (e: { currentTarget: HTMLInputElement }) => {
    set(e.currentTarget.value);
    setConfirmDiscard(false);
  };

  async function submit(event: Event) {
    event.preventDefault();
    if (phase !== "eingabe") return;
    const parsed = parseRepo(repo);
    if (!parsed) {
      setError("Bitte das Repo als besitzer/name eingeben, z. B. benutzer/notizen.");
      return;
    }
    // Whitespace never belongs to a key (a line break or space from copying). Anything else
    // outside visible ASCII cannot go into an HTTP header: fetch would fail like a lost
    // connection, so it is named here instead.
    const key = token.replace(/\s+/g, "");
    if (key === "") {
      setError("Bitte den Zugangsschlüssel einfügen.");
      return;
    }
    if (!VALID_KEY.test(key)) {
      setError("Der Schlüssel enthält ungültige Zeichen. Bitte erneut kopieren und einfügen.");
      return;
    }
    const config: Config = { repo: { ...parsed, branch: branch.trim() || "main" }, token: key };
    const discard = otherRepo(initial, config.repo) && props.pending > 0;
    if (discard && !confirmDiscard) {
      setError(null);
      setConfirmDiscard(true);
      return;
    }

    setError(null);
    setConfirmDiscard(false);
    setPhase("pruefen");
    // Wait for every sync the app has started, so no other engine writes to the store meanwhile.
    const outcome = await props.exclusive(async (): Promise<{ error: string } | { connection: Connection; report: SyncReport }> => {
      const connection = props.connect(config);
      try {
        await connection.gh.headCommit(config.repo);
      } catch (e) {
        if (!(e instanceof GitHubError)) console.error("Karteikarten: Prüfen fehlgeschlagen", e);
        return { error: connectError(kindOf(e)) };
      }

      try {
        if (discard) {
          // The old repo's ratings cannot be written to the new one.
          const queue = await props.store.queue();
          await props.store.removeFromQueue(queue.map((r) => r.id));
          await props.store.setMeta({ inflight: undefined });
        }
        // The day's list of new cards belongs to the old repo's cards.
        if (otherRepo(initial, config.repo)) await props.store.setMeta({ dayStart: undefined });
        await props.store.setConfig(config);
      } catch (e) {
        console.error("Karteikarten: Zugang nicht gespeichert", e);
        return { error: "Der Zugang konnte auf diesem Gerät nicht gespeichert werden." };
      }
      // Ask iOS to keep the cards and the queue; it may still say no.
      try {
        void navigator.storage?.persist?.().catch(() => false);
      } catch {
        // not available
      }

      setPhase("laden");
      let report: SyncReport;
      try {
        report = await connection.engine.refresh();
      } catch (e) {
        console.error("Karteikarten: Laden fehlgeschlagen", e);
        report = { uploaded: 0, dropped: [], downloadedFiles: 0, error: new GitHubError("refresh", 0, "other") };
      }
      if (report.error) {
        return { error: `${connectError(report.error.kind)} Der Zugang ist gespeichert; „Verbinden“ lädt weiter.` };
      }
      return { connection, report };
    });

    if ("error" in outcome) {
      setError(outcome.error);
      setPhase("eingabe");
      return;
    }
    props.onDone(outcome.connection, outcome.report);
  }

  const busy = phase !== "eingabe";
  const p = props.progress;
  /** Only the key is missing: repo and branch are known and move out of the way. */
  const keyOnly = props.reason === "auth" && initial !== null;

  const repoField = (
    <div class="feld">
      <label for="setup-repo">Repo</label>
      <input
        id="setup-repo"
        type="text"
        value={repo}
        onInput={edited(setRepo)}
        placeholder="benutzer/notizen"
        {...NO_TYPING_AIDS}
        ref={noSpellcheck}
        enterkeyhint="next"
        disabled={busy}
      />
    </div>
  );

  return (
    <div class="bildschirm">
      <div class="inhalt setup">
        <header class="setup-kopf">
          {props.onCancel && (
            <button type="button" class="kopf-knopf" aria-label="Abbrechen" onClick={props.onCancel} disabled={busy}>
              <CloseIcon />
            </button>
          )}
          <h1>{keyOnly ? "Neuer Schlüssel nötig" : "Karteikarten"}</h1>
          <p class="gedaempft">
            {keyOnly
              ? `Dein Zugangsschlüssel gilt nicht mehr. ${savedMessage(props.pending)}`
              : "Die App liest deine Karteikarten aus deinem privaten Vault-Repo auf GitHub und schreibt den Lernstand dorthin zurück."}
          </p>
        </header>

        {!props.standalone && (
          <div class="hinweis hinweis-info">
            Lege die App zuerst auf den Home-Bildschirm und richte sie dort ein. Safari und die Home-Bildschirm-App
            haben getrennte Speicher.
          </div>
        )}

        <form class="formular" onSubmit={submit} noValidate>
          <div class="gruppe">
            {!keyOnly && repoField}
            <div class="feld">
              <label for="setup-token">Zugangsschlüssel</label>
              <input
                id="setup-token"
                type="password"
                value={token}
                onInput={edited(setToken)}
                placeholder="Token einfügen"
                {...NO_TYPING_AIDS}
                ref={noSpellcheck}
                enterkeyhint="go"
                disabled={busy}
              />
            </div>
          </div>

          <details class="erweitert">
            <summary>{keyOnly ? "Repo und Branch" : "Erweitert"}</summary>
            <div class="gruppe">
              {keyOnly && repoField}
              <div class="feld">
                <label for="setup-branch">Branch</label>
                <input
                  id="setup-branch"
                  type="text"
                  value={branch}
                  onInput={edited(setBranch)}
                  {...NO_TYPING_AIDS}
                  ref={noSpellcheck}
                  disabled={busy}
                />
              </div>
            </div>
          </details>

          {error && (
            <p class="hinweis hinweis-fehler" role="alert">
              {error}
            </p>
          )}

          {phase === "laden" ? (
            <div class="laden" aria-live="polite">
              <p>{p && p.total > 0 ? `Lade Karten … ${p.done}/${p.total}` : "Lade Karten …"}</p>
              <div class="balken">
                <div style={{ width: p && p.total > 0 ? `${(100 * p.done) / p.total}%` : "0%" }} />
              </div>
            </div>
          ) : confirmDiscard ? (
            <div class="bestaetigen">
              <p class="hinweis hinweis-warnung" role="alert">
                {discardMessage(props.pending)}
              </p>
              <button type="submit" class="knopf knopf-gefahr">
                Trotzdem verbinden
              </button>
              <button type="button" class="knopf knopf-leise" onClick={() => setConfirmDiscard(false)}>
                Zurück
              </button>
            </div>
          ) : (
            <button type="submit" class="knopf" disabled={busy}>
              {phase === "pruefen" ? "Prüfe …" : "Verbinden"}
            </button>
          )}
        </form>

        <details class="anleitung" open={!initial}>
          <summary>So bekommst du den Zugangsschlüssel</summary>
          <ol>
            <li>
              Auf github.com: Profilbild → <b>Settings</b> → <b>Developer settings</b> → <b>Personal access tokens</b> →{" "}
              <b>Fine-grained tokens</b> → <b>Generate new token</b>.
            </li>
            <li>Einen Namen vergeben, z. B. „Karteikarten iPhone“. Bei <b>Expiration</b> die Laufzeit nach Wunsch wählen.</li>
            <li>
              <b>Repository access</b>: <b>Only select repositories</b> und dort nur dein Vault-Repo auswählen.
            </li>
            <li>
              <b>Permissions</b> → <b>Repository permissions</b> → <b>Contents</b>: <b>Read and write</b>. Sonst nichts
              freigeben.
            </li>
            <li>
              <b>Generate token</b> tippen, den Schlüssel kopieren (GitHub zeigt ihn nur einmal) und oben einfügen.
            </li>
          </ol>
          <p class="gedaempft">
            Der Schlüssel bleibt nur auf diesem Gerät. Läuft er ab, meldet die App „Schlüssel ungültig“; dann hier einen
            neuen eintragen.
          </p>
        </details>
      </div>
    </div>
  );
}
