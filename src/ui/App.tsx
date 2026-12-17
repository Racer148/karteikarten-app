/**
 * The app shell: setup, deck list and review, with the sync bar on top.
 *
 * Sync runs at start, when the app becomes visible again, when the device comes online, on a
 * tap on the bar and 5 s after the last rating. When the app is hidden, queued ratings go up
 * at once (iOS may suspend it). The deck counts always include the queued ratings, so a
 * restart before the upload shows the same state.
 */

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { systemClock, today, type Clock } from "../core/clock";
import type { ParsedNote } from "../core/parser";
import { applyQueueLocally, buildDeckTree } from "../core/session";
import { parseSettings, type SrSettings } from "../core/settings";
import type { PendingReview } from "../core/writer";
import { createImageResolver, renderMarkdown, type CachingImageResolver } from "../render/markdown";
import { SyncEngine, type SyncReport } from "../sync/engine";
import { createGitHub, GitHubError, type GitHub, type GitHubErrorKind, type RepoRef } from "../sync/github";
import type { Config, Store } from "../sync/store";
import "./app.css";
import { Decks, type DeckCounts } from "./Decks";
import { Review } from "./Review";
import { Setup, type Connection } from "./Setup";
import { droppedMessage, needsSetup, SyncBar, type SyncState } from "./SyncBar";

export type Engine = Pick<SyncEngine, "refresh" | "upload" | "sync">;

/** Everything that talks to GitHub; replaced in tests and the local preview. */
export type Backend = {
  github(token: string): GitHub;
  engine(store: Store, gh: GitHub, onProgress: (done: number, total: number) => void): Engine;
  images(store: Store, gh: GitHub, repo: RepoRef): CachingImageResolver;
};

export const defaultBackend: Backend = {
  github: (token) => createGitHub(token),
  engine: (store, gh, onProgress) => new SyncEngine(store, gh, onProgress),
  images: createImageResolver,
};

export type AppProps = {
  store: Store;
  backend?: Backend;
  clock?: Clock;
  /** Running as the Home Screen app (Safari's `navigator.standalone`). */
  standalone?: boolean;
  /** Pause after the last rating before syncing. */
  uploadDelayMs?: number;
  rng?: () => number;
};

const UPLOAD_DELAY_MS = 5000;
/** How often the deck list checks whether the day has changed. */
const DAY_CHECK_MS = 60_000;
/** Parallel image downloads in the background. */
const PREFETCH_CONCURRENCY = 3;

export function isStandalone(): boolean {
  if (typeof navigator !== "undefined" && (navigator as Navigator & { standalone?: boolean }).standalone === true) {
    return true;
  }
  return typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches;
}

type Data = { notes: ParsedNote[]; settings: SrSettings; problems: string[]; lastSync: string | null };
type Screen = { kind: "stapel" } | { kind: "lernen"; deckPath: string | null; name: string };
type Phase =
  | { kind: "start" }
  | { kind: "setup"; repo: RepoRef | null; reason: GitHubErrorKind | null }
  | { kind: "app" }
  | { kind: "fehler" };

const DEFAULT_SETTINGS = parseSettings("{}").settings;
const isOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
const yieldToMain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function formatTime(iso: string, clock: Clock): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  const sameDay = d.toDateString() === clock.now().toDateString();
  return sameDay ? `heute ${time}` : `${d.toLocaleDateString("de-DE", { day: "numeric", month: "numeric" })} ${time}`;
}

/** All cards once, counted like a deck: due = scheduled and due today, new = unscheduled. */
function countAll(notes: ParsedNote[], day: string): DeckCounts {
  let due = 0;
  let fresh = 0;
  for (const note of notes)
    for (const q of note.questions)
      for (const c of q.cards) {
        if (c.schedule === null) fresh++;
        else if (c.schedule.due <= day) due++;
      }
  return { due, new: fresh };
}

export function App({
  store,
  backend = defaultBackend,
  clock = systemClock,
  standalone = isStandalone(),
  uploadDelayMs = UPLOAD_DELAY_MS,
  rng = Math.random,
}: AppProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "start" });
  const [screen, setScreen] = useState<Screen>({ kind: "stapel" });
  const [data, setData] = useState<Data>({ notes: [], settings: DEFAULT_SETTINGS, problems: [], lastSync: null });
  const [day, setDay] = useState(() => today(clock, DEFAULT_SETTINGS));
  const [sync, setSync] = useState<SyncState>({ busy: false, pending: 0, online: isOnline(), error: null, progress: null });
  const [writeBlocked, setWriteBlocked] = useState<string[]>([]);
  const [notice, setNotice] = useState<{ text: string; details: string[] } | null>(null);
  const [expanded, setExpanded] = useState<Map<string, boolean>>(() => new Map());

  const conn = useRef<Connection | null>(null);
  const busyCount = useRef(0);
  const uploadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefetching = useRef(false);
  const settingsRef = useRef(data.settings);
  settingsRef.current = data.settings;
  const mounted = useRef(true);

  const patchSync = (patch: Partial<SyncState>) => {
    if (mounted.current) setSync((s) => ({ ...s, ...patch }));
  };

  function connect(config: Config): Connection {
    const gh = backend.github(config.token);
    const engine = backend.engine(store, gh, (done, total) => patchSync({ progress: { done, total } }));
    return { config, gh, engine };
  }

  /** Notes from the device: stored files with the queued ratings applied. */
  async function reload(): Promise<void> {
    const [files, queue, meta] = await Promise.all([store.files(), store.queue(), store.meta()]);
    const { settings, problems } = parseSettings(meta.settingsJson ?? "{}");
    const notes = applyQueueLocally(files, queue, settings);
    if (!mounted.current) return;
    setData({ notes, settings, problems, lastSync: meta.lastSync ?? null });
    setDay(today(clock, settings));
    patchSync({ pending: queue.length });
  }

  async function updatePending(): Promise<void> {
    const queue = await store.queue();
    patchSync({ pending: queue.length });
  }

  /** Loads every image the card files embed into the device cache, a few at a time. */
  async function prefetchImages(): Promise<void> {
    const c = conn.current;
    if (!c || prefetching.current) return;
    prefetching.current = true;
    const resolver = backend.images(store, c.gh, c.config.repo);
    try {
      const jobs: Array<{ name: string; path: string }> = [];
      const seen = new Set<string>();
      for (const file of await store.files()) {
        if (!isOnline()) return;
        let images: string[];
        try {
          images = renderMarkdown(file.text, file.path).images;
        } catch {
          continue;
        }
        const folder = file.path.slice(0, file.path.lastIndexOf("/") + 1);
        for (const name of images) {
          const key = `${folder}\0${name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          jobs.push({ name, path: file.path });
        }
        await yieldToMain();
      }
      let next = 0;
      const worker = async () => {
        while (next < jobs.length && isOnline() && mounted.current) {
          const job = jobs[next++]!;
          try {
            await resolver(job.name, job.path);
          } catch {
            // missing or offline: tried again after the next refresh
          }
        }
      };
      await Promise.all(Array.from({ length: PREFETCH_CONCURRENCY }, worker));
    } finally {
      resolver.dispose();
      prefetching.current = false;
    }
  }

  function handleReport(kind: "sync" | "upload" | "refresh", report: SyncReport): void {
    patchSync({ error: report.error ?? null });
    // Only an upload knows whether writing is blocked; a refresh says nothing about it.
    if (kind !== "refresh" && !report.error) setWriteBlocked(report.writeBlocked ?? []);
    const dropped = droppedMessage(report.dropped);
    if (dropped && mounted.current) setNotice({ text: dropped, details: report.dropped.map((d) => d.question) });
    if (kind === "upload") {
      // The stored files are older than the commit until the next refresh: keep the notes.
      void updatePending();
      return;
    }
    // After a commit whose refresh failed, the stored files miss it while the queue no
    // longer has it; the notes stay as they are until a refresh succeeds.
    if (!report.error || report.uploaded === 0) void reload();
    else void updatePending();
    if (!report.error) void prefetchImages().catch(() => undefined);
  }

  async function run(kind: "sync" | "upload" | "refresh"): Promise<void> {
    const c = conn.current;
    if (!c) return;
    busyCount.current++;
    patchSync({ busy: true, progress: null });
    let report: SyncReport;
    try {
      report = await c.engine[kind]();
    } catch {
      report = { uploaded: 0, dropped: [], downloadedFiles: 0, error: new GitHubError("Sync", 0, "other") };
    } finally {
      busyCount.current--;
      if (busyCount.current === 0) patchSync({ busy: false, progress: null });
    }
    if (conn.current === c && mounted.current) handleReport(kind, report);
  }

  function cancelUploadTimer() {
    if (uploadTimer.current !== null) clearTimeout(uploadTimer.current);
    uploadTimer.current = null;
  }

  /** Sync (upload, then refresh) once no rating has come for a while. */
  function scheduleUpload() {
    cancelUploadTimer();
    uploadTimer.current = setTimeout(() => {
      uploadTimer.current = null;
      void run("sync");
    }, uploadDelayMs);
  }

  async function onReview(review: PendingReview) {
    try {
      await store.enqueue(review);
    } catch {
      setNotice({ text: "Die Bewertung konnte auf diesem Gerät nicht gespeichert werden.", details: [] });
      return;
    }
    patchSync({ pending: (await store.queue()).length });
    scheduleUpload();
  }

  // Start: stored config → decks from the device at once, then sync.
  useEffect(() => {
    mounted.current = true;
    void (async () => {
      let config: Config | null;
      try {
        config = await store.getConfig();
      } catch {
        if (mounted.current) setPhase({ kind: "fehler" });
        return;
      }
      if (!mounted.current) return;
      if (!config) {
        setPhase({ kind: "setup", repo: null, reason: null });
        return;
      }
      conn.current = connect(config);
      await reload();
      if (!mounted.current) return;
      setPhase({ kind: "app" });
      void run("sync");
    })();
    return () => {
      mounted.current = false;
      cancelUploadTimer();
    };
  }, []);

  // Visibility, network and the date.
  const handlers = useRef({ run, cancelUploadTimer, setDay });
  handlers.current = { run, cancelUploadTimer, setDay };
  useEffect(() => {
    const onVisibility = () => {
      const h = handlers.current;
      if (document.visibilityState === "hidden") {
        h.cancelUploadTimer();
        void h.run("upload");
      } else if (document.visibilityState === "visible") {
        h.setDay(today(clock, settingsRef.current));
        void h.run("sync");
      }
    };
    const onOnline = () => {
      patchSync({ online: true });
      void handlers.current.run("sync");
    };
    const onOffline = () => patchSync({ online: false });
    const timer = setInterval(() => handlers.current.setDay(today(clock, settingsRef.current)), DAY_CHECK_MS);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const tree = useMemo(() => buildDeckTree(data.notes, day), [data.notes, day]);
  const all = useMemo(() => countAll(data.notes, day), [data.notes, day]);
  const warnings = useMemo(() => [...new Set([...data.problems, ...writeBlocked])], [data.problems, writeBlocked]);

  function openSetup(reason: GitHubErrorKind | null) {
    cancelUploadTimer();
    setPhase({ kind: "setup", repo: conn.current?.config.repo ?? null, reason });
  }

  function onTapBar() {
    if (needsSetup(sync.error)) openSetup(sync.error!.kind);
    else void run("sync");
  }

  function onConnected(c: Connection) {
    conn.current = c;
    patchSync({ error: null, progress: null });
    setWriteBlocked([]);
    setScreen({ kind: "stapel" });
    setPhase({ kind: "app" });
    void reload().then(() => prefetchImages().catch(() => undefined));
    // Ratings that waited for a new key go up now (sync: the refresh brings their commit).
    void store.queue().then((queue) => {
      if (queue.length > 0) void run("sync");
    });
  }

  function exitReview(reason: "back" | "day") {
    setScreen({ kind: "stapel" });
    if (reason === "day") {
      setNotice({ text: "Neuer Tag: Die Sitzung ist beendet, die Stapel sind neu gezählt.", details: [] });
    }
    void reload();
  }

  if (phase.kind === "start") return <div class="app app-start" />;
  if (phase.kind === "fehler") {
    return (
      <div class="app">
        <div class="bildschirm">
          <div class="inhalt">
            <p class="hinweis hinweis-fehler">
              Der Speicher dieses Geräts ist nicht verfügbar. Im privaten Modus von Safari kann die App nichts ablegen.
            </p>
          </div>
        </div>
      </div>
    );
  }
  if (phase.kind === "setup") {
    return (
      <div class="app">
        <Setup
          store={store}
          initial={phase.repo}
          reason={phase.reason}
          standalone={standalone}
          progress={sync.progress}
          connect={connect}
          onDone={onConnected}
          onCancel={conn.current ? () => setPhase({ kind: "app" }) : null}
        />
      </div>
    );
  }

  return (
    <div class="app">
      <SyncBar state={sync} notice={notice} onTap={onTapBar} onDismissNotice={() => setNotice(null)} />
      {screen.kind === "lernen" ? (
        <Review
          key={`${screen.deckPath ?? ""}`}
          notes={data.notes}
          deckPath={screen.deckPath}
          deckName={screen.name}
          settings={data.settings}
          clock={clock}
          rng={rng}
          locked={warnings.length > 0}
          makeResolver={() => backend.images(store, conn.current!.gh, conn.current!.config.repo)}
          onReview={(r) => void onReview(r)}
          onExit={exitReview}
        />
      ) : (
        <Decks
          tree={tree}
          all={all}
          warnings={warnings}
          lastSync={data.lastSync ? formatTime(data.lastSync, clock) : null}
          expanded={expanded}
          onToggle={(path, open) => setExpanded((m) => new Map(m).set(path, open))}
          onStart={(deckPath, name) => setScreen({ kind: "lernen", deckPath, name })}
          onSetup={() => openSetup(null)}
        />
      )}
    </div>
  );
}
