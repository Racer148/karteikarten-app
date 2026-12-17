/**
 * First run and key renewal: repo and access key, checked against GitHub, then the first
 * download with a progress bar.
 */

import { useState } from "preact/hooks";
import type { SyncReport } from "../sync/engine";
import { GitHubError, type GitHub, type GitHubErrorKind, type RepoRef } from "../sync/github";
import type { Config, Store } from "../sync/store";
import type { Engine } from "./App";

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

export function Setup(props: {
  store: Store;
  /** Repo to prefill (key renewal). */
  initial: RepoRef | null;
  /** Why the setup was opened again, if because of an error. */
  reason: GitHubErrorKind | null;
  standalone: boolean;
  progress: { done: number; total: number } | null;
  connect: (config: Config) => Connection;
  onDone: (connection: Connection, report: SyncReport) => void;
  onCancel: (() => void) | null;
}) {
  const { initial } = props;
  const [repo, setRepo] = useState(initial ? `${initial.owner}/${initial.repo}` : "");
  const [token, setToken] = useState("");
  const [branch, setBranch] = useState(initial?.branch ?? "main");
  const [phase, setPhase] = useState<"eingabe" | "pruefen" | "laden">("eingabe");
  const [error, setError] = useState<string | null>(
    props.reason === "auth"
      ? "Der gespeicherte Schlüssel gilt nicht mehr. Trage einen neuen ein; deine noch nicht hochgeladenen Bewertungen bleiben erhalten."
      : props.reason === "not-found"
        ? connectError("not-found")
        : null,
  );

  async function submit(event: Event) {
    event.preventDefault();
    if (phase !== "eingabe") return;
    const parsed = parseRepo(repo);
    if (!parsed) {
      setError("Bitte das Repo als besitzer/name eingeben, z. B. benutzer/notizen.");
      return;
    }
    const key = token.trim();
    if (key === "") {
      setError("Bitte den Zugangsschlüssel einfügen.");
      return;
    }
    const config: Config = { repo: { ...parsed, branch: branch.trim() || "main" }, token: key };

    setError(null);
    setPhase("pruefen");
    const connection = props.connect(config);
    try {
      await connection.gh.headCommit(config.repo);
    } catch (e) {
      setError(connectError(kindOf(e)));
      setPhase("eingabe");
      return;
    }

    try {
      await props.store.setConfig(config);
    } catch {
      setError("Der Zugang konnte auf diesem Gerät nicht gespeichert werden.");
      setPhase("eingabe");
      return;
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
    } catch {
      report = { uploaded: 0, dropped: [], downloadedFiles: 0, error: new GitHubError("refresh", 0, "other") };
    }
    if (report.error) {
      setError(`${connectError(report.error.kind)} Der Zugang ist gespeichert; „Verbinden“ lädt weiter.`);
      setPhase("eingabe");
      return;
    }
    props.onDone(connection, report);
  }

  const busy = phase !== "eingabe";
  const p = props.progress;

  return (
    <div class="bildschirm">
      <div class="inhalt setup">
        <header class="setup-kopf">
          {props.onCancel && (
            <button type="button" class="text-knopf setup-abbrechen" onClick={props.onCancel} disabled={busy}>
              Abbrechen
            </button>
          )}
          <h1>Karteikarten</h1>
          <p class="gedaempft">
            Die App liest deine Karteikarten aus deinem privaten Vault-Repo auf GitHub und schreibt den Lernstand
            dorthin zurück.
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
            <div class="feld">
              <label for="setup-repo">Repo</label>
              <input
                id="setup-repo"
                type="text"
                value={repo}
                onInput={(e) => setRepo(e.currentTarget.value)}
                placeholder="benutzer/notizen"
                {...NO_TYPING_AIDS}
                ref={noSpellcheck}
                enterkeyhint="next"
                disabled={busy}
              />
            </div>
            <div class="feld">
              <label for="setup-token">Zugangsschlüssel</label>
              <input
                id="setup-token"
                type="password"
                value={token}
                onInput={(e) => setToken(e.currentTarget.value)}
                placeholder="Token einfügen"
                {...NO_TYPING_AIDS}
                ref={noSpellcheck}
                enterkeyhint="go"
                disabled={busy}
              />
            </div>
          </div>

          <details class="erweitert">
            <summary>Erweitert</summary>
            <div class="gruppe">
              <div class="feld">
                <label for="setup-branch">Branch</label>
                <input
                  id="setup-branch"
                  type="text"
                  value={branch}
                  onInput={(e) => setBranch(e.currentTarget.value)}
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
          ) : (
            <button type="submit" class="knopf knopf-primaer" disabled={busy}>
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
