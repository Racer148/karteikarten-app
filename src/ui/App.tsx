/**
 * The app shell: setup, today's plan, subjects, archive and the review session.
 *
 * Sync (upload, then refresh) runs at start, when the app becomes visible again, when the
 * device comes online and on request. Ratings go up 5 s after the last one, and at once when
 * a session is left or the app is hidden (iOS may suspend it). The last rating is held back
 * until the next one, the end of the session or hiding, because it can still be taken back;
 * it is stored on the device at once. All engine calls run one after the other on one chain,
 * also across a key change. The counts always include the queued ratings, so a restart before
 * the upload shows the same state.
 */

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { BOXES, boxCards, sortIntoBoxes, type BoxId } from "../core/boxes";
import { systemClock, today, type Clock } from "../core/clock";
import type { ParsedNote } from "../core/parser";
import { extraCards, isDue, isNew, orderCards, planDay, shuffled, startDay, type DayStart, type SubjectPlan } from "../core/plan";
import { applyQueueLocally, cardId, type CardRef } from "../core/session";
import { parseSettings, type SrSettings } from "../core/settings";
import { buildSubjects, type Chapter, type Subject } from "../core/subjects";
import type { PendingReview } from "../core/writer";
import { createImageResolver, renderMarkdown, type CachingImageResolver } from "../render/markdown";
import { SyncEngine, type SyncReport } from "../sync/engine";
import { createGitHub, GitHubError, type GitHub, type GitHubErrorKind, type RepoRef } from "../sync/github";
import type { Config, Store } from "../sync/store";
import "./app.css";
import { formatTime } from "./format";
import { Archive, SubjectPage, Today, type Messages, type Notice } from "./Home";
import { Review } from "./Review";
import { Setup, type Connection } from "./Setup";
import { Settings } from "./Settings";
import { droppedMessage, needsSetup, syncStatus, type SyncState } from "./status";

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
/** How often the app checks whether the day has changed. */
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
type Data = {
  notes: ParsedNote[];
  subjects: Subject[];
  /** Which cards were new when the day began; null until the first sync or rating of the day. */
  start: DayStart | null;
  includeArchive: boolean;
  mix: boolean;
  settings: SrSettings;
  problems: string[];
  lastSync: string | null;
};
type Place =
  | { kind: "heute" }
  | { kind: "archiv" }
  | {
      kind: "fach";
      key: string;
      from: "heute" | "archiv";
      /** The chosen boxes; absent while the chapters are shown. */
      boxes?: BoxId[];
      /** Key of the chapter whose boxes are shown; absent for the whole subject. */
      chapter?: string;
    };
type Screen =
  | Place
  | { kind: "einstellungen" }
  | {
      kind: "lernen";
      /** New for every session. */
      id: number;
      cards: string[];
      practice: boolean;
      name: string | null;
      from: Place;
    };
type Phase =
  | { kind: "start" }
  | { kind: "setup"; repo: RepoRef | null; reason: GitHubErrorKind | null }
  | { kind: "app" }
  | { kind: "fehler" };

const DEFAULT_SETTINGS = parseSettings("{}").settings;
const HOME: Place = { kind: "heute" };
const isOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
const yieldToMain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function App({
  store,
  backend = defaultBackend,
  clock = systemClock,
  standalone = isStandalone(),
  uploadDelayMs = UPLOAD_DELAY_MS,
  rng = Math.random,
}: AppProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "start" });
  const [screen, setScreen] = useState<Screen>(HOME);
  const [data, setData] = useState<Data>({
    notes: [],
    subjects: [],
    start: null,
    includeArchive: false,
    mix: false,
    settings: DEFAULT_SETTINGS,
    problems: [],
    lastSync: null,
  });
  const [day, setDay] = useState(() => today(clock, DEFAULT_SETTINGS));
  const [sync, setSync] = useState<SyncState>({ busy: false, pending: 0, online: isOnline(), error: null, progress: null });
  const [writeBlocked, setWriteBlocked] = useState<string[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  /** The rating that can still be taken back. */
  const [undoable, setUndoable] = useState<string | null>(null);
  /** The counts include the finished session. */
  const [counted, setCounted] = useState(false);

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
  const sessionId = useRef(0);
  /** Reads and writes of the queue and the day's list, one after the other. */
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  /** The last rating of the open session, not to be uploaded yet. */
  const lastReview = useRef<string | null>(null);
  /** Ratings taken back: never to be uploaded, even while they are being deleted. */
  const takenBack = useRef(new Set<string>());
  const held = () => new Set([...takenBack.current, ...(lastReview.current ? [lastReview.current] : [])]);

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

  function save<T>(run: () => Promise<T>): Promise<T> {
    const next = saving.current.then(run, run);
    saving.current = next.catch(() => undefined);
    return next;
  }

  /**
   * Notes from the device: stored files with the queued ratings applied. After the first
   * successful sync of the day (`synced`) the list of today's new cards is made.
   */
  function reload(synced = false): Promise<void> {
    return save(async () => {
      const [files, queue, meta] = await Promise.all([store.files(), store.queue(), store.meta()]);
      const { settings, problems } = parseSettings(meta.settingsJson ?? "{}");
      const notes = applyQueueLocally(files, queue, settings);
      const subjects = buildSubjects(notes, meta.overviews ?? {});
      const now = today(clock, settings);
      let start = meta.dayStart?.day === now ? meta.dayStart : null;
      if (synced && !start?.synced) {
        start = startDay(subjects, now, true, start);
        await store.setMeta({ dayStart: start });
      }
      if (!mounted.current) return;
      setData({
        notes,
        subjects,
        start,
        includeArchive: meta.includeArchive ?? false,
        mix: meta.mix ?? false,
        settings,
        problems,
        lastSync: meta.lastSync ?? null,
      });
      setDay(now);
      patchSync({ pending: queue.length });
    });
  }

  /**
   * Before the first sync of the day: remembers that this card was rated here today, so the
   * list made after the sync counts it. The first rating makes a provisional list.
   */
  async function noteRated(review: PendingReview): Promise<void> {
    const meta = await store.meta();
    const { settings } = parseSettings(meta.settingsJson ?? "{}");
    const now = today(clock, settings);
    let start = meta.dayStart?.day === now ? meta.dayStart : null;
    if (start?.synced) return;
    if (!start) {
      const [files, queue] = await Promise.all([store.files(), store.queue()]);
      const before = applyQueueLocally(files, queue.filter((r) => r.id !== review.id), settings);
      start = startDay(buildSubjects(before, meta.overviews ?? {}), now, false, null);
    }
    const id = cardId(review.path, review.questionText, review.cardIndex);
    await store.setMeta({ dayStart: { ...start, rated: [...start.rated, id] } });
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
    void reload(kind === "sync" && !report.error).catch((e) => console.error("Karteikarten: Neu laden fehlgeschlagen", e));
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
      report = await c.engine[kind](held);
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

  /** From now on the last rating may go up and can no longer be taken back. */
  function release() {
    lastReview.current = null;
    if (mounted.current) setUndoable(null);
  }

  /** Uploads at once what is waiting, after it is stored. */
  function uploadNow() {
    release();
    cancelUploadTimer();
    void saving.current.then(() => request("upload"));
  }

  function endSession(message: string) {
    release();
    setScreen(HOME);
    addNotice({ text: message, details: [] });
    void reload().catch(() => undefined);
  }

  function onReview(review: PendingReview) {
    // Held before it is stored: an upload never sees it unprotected.
    lastReview.current = review.id;
    setUndoable(review.id);
    void save(async () => {
      try {
        await store.enqueue(review);
      } catch (e) {
        console.error("Karteikarten: Bewertung nicht gespeichert", e);
        endSession("Die Bewertung konnte auf diesem Gerät nicht gespeichert werden. Die Sitzung ist beendet.");
        return;
      }
      // The rating is saved; a failure here only leaves numbers stale.
      try {
        await noteRated(review);
        patchSync({ pending: (await store.queue()).length });
      } catch (e) {
        console.error("Karteikarten: Tagesliste nicht gespeichert", e);
      }
      scheduleUpload();
    });
  }

  function onUndo(id: string): boolean {
    if (lastReview.current !== id) return false;
    takenBack.current.add(id);
    release();
    void save(async () => {
      try {
        await store.removeFromQueue([id]);
        patchSync({ pending: (await store.queue()).length });
      } catch (e) {
        console.error("Karteikarten: Zurückholen nicht gespeichert", e);
        endSession("Die Bewertung konnte nicht zurückgeholt werden. Die Sitzung ist beendet.");
      }
    });
    return true;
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
  const handlers = useRef({ request, uploadNow });
  handlers.current = { request, uploadNow };
  useEffect(() => {
    const onVisibility = () => {
      const h = handlers.current;
      if (document.visibilityState === "hidden") {
        h.uploadNow();
      } else if (document.visibilityState === "visible") {
        setDay(today(clock, settingsRef.current));
        void h.request("sync");
      }
    };
    const onOnline = () => {
      patchSync({ online: true });
      prefetchWanted.current = true;
      void handlers.current.request("sync");
    };
    const onOffline = () => patchSync({ online: false });
    const timer = setInterval(() => setDay(today(clock, settingsRef.current)), DAY_CHECK_MS);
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

  const plans = useMemo(() => planDay(data.subjects, day, data.start), [data.subjects, day, data.start]);
  const active = plans.filter((p) => !p.subject.archived || data.includeArchive);
  const archived = plans.filter((p) => p.subject.archived && !data.includeArchive);
  const rest = active.reduce((sum, p) => sum + p.due.length + p.fresh.length, 0);
  const warnings = useMemo(() => [...new Set([...data.problems, ...writeBlocked])], [data.problems, writeBlocked]);

  function openSetup(reason: GitHubErrorKind | null) {
    cancelUploadTimer();
    phaseRef.current = "setup";
    setPhase({ kind: "setup", repo: conn.current?.config.repo ?? null, reason });
  }

  /** Syncs, or opens the setup if only a new key helps. */
  function onStatus() {
    if (needsSetup(sync.error)) openSetup(sync.error!.kind);
    else void request("sync");
  }

  function learn(cards: string[], name: string | null, from: Place, practice = false) {
    if (cards.length === 0) return;
    setCounted(false);
    setScreen({ kind: "lernen", id: ++sessionId.current, cards, practice, name, from });
  }
  const learnPlans = (list: Array<Pick<SubjectPlan, "due" | "fresh">>, name: string | null, from: Place) =>
    learn(orderCards(list, data.settings, rng, data.mix), name, from);
  const learnExtra = (list: SubjectPlan[], from: Place) => {
    const cards = extraCards(list);
    learn(data.mix ? shuffled(cards, rng) : cards, "Zusatzrunde", from);
  };
  /** Every card of the chosen boxes; those not due yet are only practised. */
  const learnBoxes = (cards: CardRef[], boxes: BoxId[], from: Place) => {
    const sorted = sortIntoBoxes(cards);
    const filled = BOXES.filter((b) => boxes.includes(b.id) && sorted[b.id].length > 0);
    const name = filled.length === 1 ? `Kasten „${filled[0]!.name}“` : "Auswahl";
    learn(boxCards(cards, boxes, data.mix, rng), name, from, true);
  };
  /** The two device settings: kept in memory at once, stored behind it. */
  function setPreference(patch: { includeArchive: boolean } | { mix: boolean }) {
    setData((d) => ({ ...d, ...patch }));
    void store.setMeta(patch).catch((e) => console.error("Karteikarten: Einstellung nicht gespeichert", e));
  }
  const mixing = { mix: data.mix, onMix: (mix: boolean) => setPreference({ mix }) };
  /** All due cards of the chapter, then all its new ones, without a daily limit. */
  const learnChapter = (chapter: Chapter, from: Place) =>
    learnPlans([{ due: chapter.cards.filter((r) => isDue(r, day)), fresh: chapter.cards.filter(isNew) }], chapter.name, from);

  function onConnected(c: Connection) {
    conn.current = c;
    patchSync({ error: null, progress: null });
    setWriteBlocked([]);
    setScreen(HOME);
    phaseRef.current = "app";
    setPhase({ kind: "app" });
    prefetchWanted.current = false;
    void reload(true)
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

  function exitReview(reason: "back" | "home" | "day", from: Place) {
    uploadNow();
    if (reason === "day") {
      addNotice({ text: "Neuer Tag: Die Sitzung ist beendet, die Karten sind neu gezählt.", details: [] });
    }
    // Counted first, so the list does not show the old numbers for a moment.
    const leave = () => mounted.current && setScreen(reason === "back" ? from : HOME);
    void reload().then(leave, leave);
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

  const messages: Messages = {
    notice: notices[0] ?? null,
    moreNotices: Math.max(0, notices.length - 1),
    onDismiss: () => setNotices((list) => list.slice(1)),
    warnings,
  };
  const status = syncStatus(sync);
  // Quiet unless something is pending or wrong; a short sync says nothing, a download does.
  const quiet = status.tone === "ok" || (status.tone === "busy" && !(sync.progress && sync.progress.total > 0));

  if (screen.kind === "lernen") {
    const { from } = screen;
    return (
      <div class="app">
        <Review
          key={screen.id}
          notes={data.notes}
          ids={screen.cards}
          practice={screen.practice}
          name={screen.name}
          settings={data.settings}
          clock={clock}
          rng={rng}
          locked={warnings.length > 0}
          makeResolver={() => backend.images(store, conn.current!.gh, conn.current!.config.repo)}
          onReview={onReview}
          undoable={undoable}
          onUndo={onUndo}
          onFinished={() => {
            setCounted(false);
            void reload()
              .catch(() => undefined)
              .then(() => mounted.current && setCounted(true));
          }}
          rest={counted ? rest : null}
          onRest={() => {
            uploadNow();
            learnPlans(active, null, HOME);
          }}
          onExtra={
            extraCards(active).length > 0
              ? () => {
                  uploadNow();
                  learnExtra(active, HOME);
                }
              : null
          }
          onExit={(reason) => exitReview(reason, from)}
        />
      </div>
    );
  }

  const open = screen.kind === "fach" ? plans.find((p) => p.subject.key === screen.key) : undefined;
  if (screen.kind === "fach" && open) {
    return (
      <div class="app">
        <SubjectPage
          key={screen.key}
          plan={open}
          day={day}
          messages={messages}
          onBack={() => setScreen({ kind: screen.from })}
          onChapter={(chapter) => learnChapter(chapter, screen)}
          onLearn={() => learnPlans([open], open.subject.name, screen)}
          onExtra={() => learnExtra([open], screen)}
          mixing={mixing}
          boxes={screen.boxes ?? null}
          boxChapter={open.subject.chapters.find((c) => c.key === screen.chapter) ?? null}
          onBoxes={(boxes, chapter) => setScreen({ ...screen, boxes: boxes ?? undefined, chapter: chapter?.key })}
          onLearnBoxes={(boxes, cards) => learnBoxes(cards, boxes, screen)}
        />
      </div>
    );
  }
  if (screen.kind === "archiv" && archived.length > 0) {
    return (
      <div class="app">
        <Archive
          plans={archived}
          messages={messages}
          onBack={() => setScreen(HOME)}
          onSubject={(key) => setScreen({ kind: "fach", key, from: "archiv" })}
        />
      </div>
    );
  }

  if (screen.kind === "einstellungen") {
    return (
      <div class="app">
        <Settings
          status={status.text}
          lastSync={data.lastSync ? formatTime(data.lastSync, clock) : null}
          busy={sync.busy}
          mixing={mixing}
          includeArchive={data.includeArchive}
          messages={messages}
          onIncludeArchive={(includeArchive) => setPreference({ includeArchive })}
          onSync={onStatus}
          onSetup={() => openSetup(null)}
          onBack={() => setScreen(HOME)}
        />
      </div>
    );
  }

  return (
    <div class="app">
      <Today
        plans={active}
        archived={archived}
        status={quiet ? null : status}
        messages={messages}
        onStatus={onStatus}
        onSettings={() => setScreen({ kind: "einstellungen" })}
        onSubject={(key) => setScreen({ kind: "fach", key, from: "heute" })}
        onArchive={() => setScreen({ kind: "archiv" })}
        onLearn={() => learnPlans(active, null, HOME)}
        onExtra={() => learnExtra(active, HOME)}
        mixing={mixing}
      />
    </div>
  );
}
