/**
 * The app shell: setup, deck list and review, with the sync bar on top.
 *
 * Sync (upload, then refresh) runs at start, when the app becomes visible again, when the
 * device comes online and on a tap on the bar. Ratings go up 5 s after the last one, and at
 * once when the app is hidden (iOS may suspend it). All engine calls run one after the other
 * on one chain, also across a key change. The deck counts always include the queued ratings,
 * so a restart before the upload shows the same state.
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

type OpKind = "sync" | "upload";
export type Notice = { text: string; details: string[] };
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
  const [notices, setNotices] = useState<Notice[]>([]);
  const [expanded, setExpanded] = useState<Map<string, boolean>>(() => new Map());

  const conn = useRef<Connection | null>(null);
  const phaseRef = useRef<Phase["kind"]>("start");
  phaseRef.current = phase.kind;
  /** Every engine call of the app runs on this one chain, whichever engine it uses. */
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  /** A requested sync or upload that has not started yet; later requests join it. */
  const queued = useRef<Partial<Record<OpKind, Promise<void>>>>({});
  const busyCount = useRef(0);
  const uploadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefetching = useRef(false);
  /** Prefetch after the next successful refresh even without new files (start, reconnect). */
  const prefetchWanted = useRef(true);
  const settingsRef = useRef(data.settings);
  settingsRef.current = data.settings;
  const mounted = useRef(true);

  const patchSync = (patch: Partial<SyncState>) => {
    if (mounted.current) setSync((s) => ({ ...s, ...patch }));
  };

  /** Adds a notice after the ones already shown; the same text is not shown twice. */
  const addNotice = (notice: Notice) => {
    if (!mounted.current) return;
    setNotices((list) => (list.some((n) => n.text === notice.text) ? list : [...list, notice]));
  };

  function connect(config: Config): Connection {
    const gh = backend.github(config.token);
    const engine = backend.engine(store, gh, (done, total) => patchSync({ progress: { done, total } }));
    return { config, gh, engine };
  }

  /** Runs `run` after everything already on the chain; the chain goes on whatever it returns. */
  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = chain.current.then(run, run);
    chain.current = next.catch(() => undefined);
    return next;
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
            // missing or offline: tried again after a later refresh
          }
        }
      };
      await Promise.all(Array.from({ length: PREFETCH_CONCURRENCY }, worker));
    } finally {
      resolver.dispose();
      prefetching.current = false;
    }
  }

  function handleReport(kind: OpKind, report: SyncReport): void {
    patchSync({ error: report.error ?? null });
    // Only an upload that ran knows whether writing is blocked.
    if (report.writeBlocked) setWriteBlocked(report.writeBlocked);
    else if (!report.error && (report.uploaded > 0 || report.dropped.length > 0)) setWriteBlocked([]);
    const dropped = droppedMessage(report.dropped);
    if (dropped) addNotice({ text: dropped, details: report.dropped.map((d) => d.question) });
    // The upload stores what it committed, so files and queue always fit together.
    void reload().catch((e) => console.error("Karteikarten: Neu laden fehlgeschlagen", e));
    if (kind !== "upload" && !report.error && (report.downloadedFiles > 0 || prefetchWanted.current)) {
      prefetchWanted.current = false;
      void prefetchImages().catch(() => undefined);
    }
  }

  /** Runs one engine operation on the chain, with the engine current at that time. */
  async function runNow(kind: OpKind): Promise<void> {
    // Only the app screen syncs; the setup runs its own calls on the chain.
    const c = conn.current;
    if (!c || phaseRef.current !== "app" || !mounted.current) return;
    busyCount.current++;
    patchSync({ busy: true, progress: null });
    let report: SyncReport;
    try {
      report = await c.engine[kind]();
    } catch (e) {
      // Not a GitHub error (those come in the report): keep the cause for debugging.
      console.error("Karteikarten: Sync fehlgeschlagen", e);
      report = { uploaded: 0, dropped: [], downloadedFiles: 0, error: new GitHubError("Sync", 0, "other") };
    } finally {
      busyCount.current--;
      if (busyCount.current === 0) patchSync({ busy: false, progress: null });
    }
    if (conn.current === c && mounted.current) handleReport(kind, report);
  }

  /** Requests a sync or upload; while one waits to start, further requests join it. */
  function request(kind: OpKind): Promise<void> {
    if (phaseRef.current !== "app") return Promise.resolve();
    const waiting = queued.current[kind];
    if (waiting) return waiting;
    const op = exclusive(async () => {
      delete queued.current[kind];
      await runNow(kind);
    });
    queued.current[kind] = op;
    return op;
  }

  function cancelUploadTimer() {
    if (uploadTimer.current !== null) clearTimeout(uploadTimer.current);
    uploadTimer.current = null;
  }

  /** Uploads once no rating has come for a while. */
  function scheduleUpload() {
    cancelUploadTimer();
    uploadTimer.current = setTimeout(() => {
      uploadTimer.current = null;
      void request("upload");
    }, uploadDelayMs);
  }

  async function onReview(review: PendingReview) {
    try {
      await store.enqueue(review);
    } catch (e) {
      console.error("Karteikarten: Bewertung nicht gespeichert", e);
      setScreen({ kind: "stapel" });
      addNotice({
        text: "Die Bewertung konnte auf diesem Gerät nicht gespeichert werden. Die Sitzung ist beendet.",
        details: [],
      });
      void reload().catch(() => undefined);
      return;
    }
    // The rating is saved; a failing count read only leaves the bar's number stale.
    try {
      patchSync({ pending: (await store.queue()).length });
    } catch (e) {
      console.error("Karteikarten: Warteschlange nicht lesbar", e);
    }
    scheduleUpload();
  }

  // Start: stored config → decks from the device at once, then sync.
  useEffect(() => {
    mounted.current = true;
    void (async () => {
      try {
        const config = await store.getConfig();
        if (!mounted.current) return;
        if (!config) {
          setPhase({ kind: "setup", repo: null, reason: null });
          return;
        }
        conn.current = connect(config);
        await reload();
        if (!mounted.current) return;
        phaseRef.current = "app";
        setPhase({ kind: "app" });
        void request("sync");
      } catch (e) {
        console.error("Karteikarten: Start fehlgeschlagen", e);
        if (mounted.current) setPhase({ kind: "fehler" });
      }
    })();
    return () => {
      mounted.current = false;
      cancelUploadTimer();
    };
  }, []);

  // Visibility, network and the date.
  const handlers = useRef({ request, cancelUploadTimer, setDay });
  handlers.current = { request, cancelUploadTimer, setDay };
  useEffect(() => {
    const onVisibility = () => {
      const h = handlers.current;
      if (document.visibilityState === "hidden") {
        h.cancelUploadTimer();
        void h.request("upload");
      } else if (document.visibilityState === "visible") {
        h.setDay(today(clock, settingsRef.current));
        void h.request("sync");
      }
    };
    const onOnline = () => {
      patchSync({ online: true });
      prefetchWanted.current = true;
      void handlers.current.request("sync");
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
    phaseRef.current = "setup";
    setPhase({ kind: "setup", repo: conn.current?.config.repo ?? null, reason });
  }

  function onTapBar() {
    if (needsSetup(sync.error)) openSetup(sync.error!.kind);
    else void request("sync");
  }

  function onConnected(c: Connection) {
    conn.current = c;
    patchSync({ error: null, progress: null });
    setWriteBlocked([]);
    setScreen({ kind: "stapel" });
    phaseRef.current = "app";
    setPhase({ kind: "app" });
    prefetchWanted.current = false;
    void reload()
      .then(() => prefetchImages())
      .catch(() => undefined);
    // Ratings that waited for a new key go up now (the setup just refreshed).
    void store
      .queue()
      .then((queue) => {
        if (queue.length > 0) void request("upload");
      })
      .catch((e) => console.error("Karteikarten: Warteschlange nicht lesbar", e));
  }

  function exitReview(reason: "back" | "day") {
    setScreen({ kind: "stapel" });
    if (reason === "day") {
      addNotice({ text: "Neuer Tag: Die Sitzung ist beendet, die Stapel sind neu gezählt.", details: [] });
    }
    void reload().catch(() => undefined);
  }

  if (phase.kind === "start") return <div class="app app-start" />;
  if (phase.kind === "fehler") {
    return (
      <div class="app">
        <div class="bildschirm">
          <div class="inhalt">
            <p class="hinweis hinweis-fehler" role="alert">
              Die App konnte ihre Daten auf diesem Gerät nicht lesen. Im privaten Modus von Safari kann sie nichts
              ablegen. Schließe die App und öffne sie erneut.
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
          pending={sync.pending}
          connect={connect}
          exclusive={exclusive}
          onDone={onConnected}
          onCancel={
            conn.current
              ? () => {
                  phaseRef.current = "app";
                  setPhase({ kind: "app" });
                }
              : null
          }
        />
      </div>
    );
  }

  return (
    <div class="app">
      <SyncBar
        state={sync}
        notice={notices[0] ?? null}
        moreNotices={Math.max(0, notices.length - 1)}
        onTap={onTapBar}
        onDismissNotice={() => setNotices((list) => list.slice(1))}
      />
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
