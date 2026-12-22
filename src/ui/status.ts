/**
 * The state of the sync in words: what is waiting for upload, whether the last sync failed,
 * and why. The home screen shows it only if something is pending or wrong; the settings
 * sheet always does. Tapping it syncs, or opens the setup when the key is the problem.
 */

import type { DroppedReview } from "../sync/engine";
import type { GitHubError } from "../sync/github";

export type SyncState = {
  busy: boolean;
  /** Reviews in the queue (not yet in the vault). */
  pending: number;
  online: boolean;
  error: GitHubError | null;
  /** Download progress of a running refresh, if any. */
  progress: { done: number; total: number } | null;
};

/** Errors that only a new key or repo can fix: tapping the status opens the setup. */
export const needsSetup = (error: GitHubError | null) => error?.kind === "auth" || error?.kind === "not-found";

const pendingText = (n: number) => (n === 1 ? "1 Antwort wartet" : `${n} Antworten warten`);

/** The status text and tone for a state. */
export function syncStatus(s: SyncState): { text: string; tone: "ok" | "pending" | "warn" | "error" | "busy" } {
  const { error } = s;
  if (error?.kind === "auth") return { text: "Schlüssel ungültig, neu eintragen", tone: "error" };
  if (error?.kind === "not-found") return { text: "Repo nicht gefunden oder Schlüssel ohne Zugriff", tone: "error" };
  if (s.busy) {
    const p = s.progress;
    return { text: p && p.total > 0 ? `Lade Karten … ${p.done}/${p.total}` : "Gleiche ab …", tone: "busy" };
  }
  const queued = s.pending > 0 ? `, ${pendingText(s.pending)}` : "";
  if (!s.online || error?.kind === "network") return { text: `Offline${queued}`, tone: "warn" };
  if (error?.kind === "rate-limit") return { text: `GitHub-Limit erreicht, später erneut${queued}`, tone: "warn" };
  if (error?.kind === "conflict") return { text: `Vault gerade geändert, tippen für neuen Versuch${queued}`, tone: "warn" };
  if (error?.path) {
    const name = error.path.slice(error.path.lastIndexOf("/") + 1);
    return { text: `Sync fehlgeschlagen: ${name} nicht lesbar, tippen für neuen Versuch${queued}`, tone: "warn" };
  }
  if (error) return { text: `Sync fehlgeschlagen, tippen für neuen Versuch${queued}`, tone: "warn" };
  if (s.pending > 0) return { text: pendingText(s.pending), tone: "pending" };
  return { text: "Alles hochgeladen", tone: "ok" };
}

/** German notice for reviews the upload dropped (first writer wins). */
export function droppedMessage(dropped: DroppedReview[]): string | null {
  if (dropped.length === 0) return null;
  const parts: string[] = [];
  const elsewhere = dropped.filter((d) => d.reason === "changed-elsewhere").length;
  const missing = dropped.length - elsewhere;
  if (elsewhere === 1) parts.push("1 Karte war schon am Mac gelernt, Handy-Bewertung verworfen");
  else if (elsewhere > 1) parts.push(`${elsewhere} Karten waren schon am Mac gelernt, Handy-Bewertungen verworfen`);
  if (missing === 1) parts.push("1 Karte wurde am Mac geändert oder gelöscht, Handy-Bewertung verworfen");
  else if (missing > 1) parts.push(`${missing} Karten wurden am Mac geändert oder gelöscht, Handy-Bewertungen verworfen`);
  return parts.join(". ");
}
