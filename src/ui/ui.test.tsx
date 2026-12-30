// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "../core/clock";
import type { PendingReview } from "../core/writer";
import { createMemoryStore } from "../dev/memory";
import { GitHubError, type GitHub } from "../sync/github";
import type { SyncReport } from "../sync/engine";
import type { Config, Meta, Store, StoredFile } from "../sync/store";
import { App, type Backend, type Engine } from "./App";

const TODAY = "2026-12-17";

class TestClock implements Clock {
  private time: Date;
  constructor(local: string) {
    this.time = new Date(local);
  }
  now() {
    return new Date(this.time);
  }
  set(local: string) {
    this.time = new Date(local);
  }
}

const CONFIG: Config = { repo: { owner: "benutzer", repo: "notizen", branch: "main" }, token: "geheim" };

/** Basic card "front::Antwort front", scheduled if given. */
const card = (front: string, schedule?: string) =>
  `${front}::Antwort ${front}` + (schedule ? `\n<!--SR:${schedule}-->` : "");
const note = (deck: string, ...cards: string[]) => `#flashcards/${deck}\n\n${cards.join("\n\n")}\n`;

/** Two groups by tag (no subject folder, no exam date): only due cards are planned. */
const FILES: StoredFile[] = [
  { path: "Fach/Karten.md", sha: "a", text: note("fach", card("Frage A"), card("Frage B", "!2026-12-10,3,250")) },
  { path: "Andere/Karten.md", sha: "b", text: note("andere", card("Frage C", "!2026-12-30,3,250"), card("Frage D")) },
];

const ok = (over: Partial<SyncReport> = {}): SyncReport => ({ uploaded: 0, dropped: [], downloadedFiles: 0, ...over });

type Fake = {
  backend: Backend;
  engine: { [K in keyof Engine]: ReturnType<typeof vi.fn> };
  gh: { [K in keyof GitHub]: ReturnType<typeof vi.fn> };
  /** Every image resolver the app made, in order (review sessions and prefetch runs). */
  resolvers: Array<ReturnType<typeof vi.fn> & { dispose: ReturnType<typeof vi.fn> }>;
  progress: ((done: number, total: number) => void) | null;
};

function fakeBackend(): Fake {
  const fake: Fake = {
    engine: {
      refresh: vi.fn(async () => ok()),
      upload: vi.fn(async () => ok()),
      sync: vi.fn(async () => ok()),
    },
    gh: {
      headCommit: vi.fn(async () => ({ commitSha: "c1", treeSha: "t1" })),
      tree: vi.fn(async () => []),
      texts: vi.fn(async () => new Map()),
      blob: vi.fn(async () => new Blob()),
      commitFiles: vi.fn(async () => "c2"),
    },
    resolvers: [],
    progress: null,
    backend: undefined as unknown as Backend,
  };
  fake.backend = {
    github: vi.fn(() => fake.gh as unknown as GitHub),
    engine: vi.fn((_store, _gh, onProgress) => {
      fake.progress = onProgress;
      return fake.engine as unknown as Engine;
    }),
    images: vi.fn(() => {
      const resolver = Object.assign(
        vi.fn(async () => null),
        { dispose: vi.fn() },
      );
      fake.resolvers.push(resolver);
      return resolver;
    }),
  };
  return fake;
}

function storeWith(over: { config?: Config | null; files?: StoredFile[]; queue?: PendingReview[]; meta?: Meta } = {}) {
  const store = createMemoryStore({
    config: over.config === undefined ? CONFIG : over.config,
    files: over.files ?? FILES,
    queue: over.queue ?? [],
    meta: over.meta ?? {},
  });
  const spied: Store = {
    ...store,
    enqueue: vi.fn(store.enqueue),
    removeFromQueue: vi.fn(store.removeFromQueue),
    setConfig: vi.fn(store.setConfig),
  };
  return spied;
}

let clock: TestClock;
let fake: Fake;

function renderApp(store: Store, extra: { standalone?: boolean; uploadDelayMs?: number; rng?: () => number } = {}) {
  return render(
    <App
      store={store}
      backend={fake.backend}
      clock={clock}
      standalone={extra.standalone ?? true}
      uploadDelayMs={extra.uploadDelayMs ?? 20}
      rng={extra.rng ?? (() => 0)}
    />,
  );
}

/** A review of the given card, made with the app's own session rules, for the queue. */
function queuedReview(path: string, questionText: string, over: Partial<PendingReview> = {}): PendingReview {
  return {
    id: "r1",
    path,
    questionText,
    cardIndex: 0,
    seenComment: null,
    newSchedule: { due: "2026-12-21", interval: 4, ease: 250 },
    reviewedAt: `${TODAY}T09:00:00.000Z`,
    ...over,
  };
}

/** The home screen is shown. */
const onHome = () => screen.findByRole("heading", { name: "Heute" });

async function openSettings() {
  await onHome();
  fireEvent.click(screen.getByRole("button", { name: "Einstellungen" }));
  await screen.findByRole("heading", { name: "Einstellungen" });
}
const back = () => fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
/** Syncs through the settings and goes back home. */
async function syncNow() {
  await openSettings();
  fireEvent.click(await screen.findByRole("button", { name: "Jetzt abgleichen" }));
  back();
  await onHome();
}
const syncState = () => document.querySelector(".abgleich-lage")!.textContent;

let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  clock = new TestClock(`${TODAY}T10:00:00`);
  fake = fakeBackend();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Einrichtung", () => {
  it("erscheint ohne Config", async () => {
    renderApp(storeWith({ config: null, files: [] }));
    expect(await screen.findByRole("button", { name: "Verbinden" })).toBeTruthy();
    expect(screen.getByLabelText("Repo")).toBeTruthy();
    const token = screen.getByLabelText("Zugangsschlüssel") as HTMLInputElement;
    expect(token.type).toBe("password");
    expect(token.getAttribute("autocomplete")).toBe("off");
    expect(token.getAttribute("autocapitalize")).toBe("off");
    expect(token.getAttribute("spellcheck")).toBe("false");
    expect(fake.engine.sync).not.toHaveBeenCalled();
  });

  it("zeigt den Home-Bildschirm-Hinweis nur außerhalb der Home-Bildschirm-App", async () => {
    renderApp(storeWith({ config: null, files: [] }), { standalone: false });
    expect(await screen.findByText(/Lege die App zuerst auf den Home-Bildschirm/)).toBeTruthy();
    cleanup();
    renderApp(storeWith({ config: null, files: [] }), { standalone: true });
    await screen.findByRole("button", { name: "Verbinden" });
    expect(screen.queryByText(/Lege die App zuerst auf den Home-Bildschirm/)).toBeNull();
  });

  it("prüft das Repo-Format", async () => {
    const store = storeWith({ config: null, files: [] });
    renderApp(store);
    fireEvent.input(await screen.findByLabelText("Repo"), { target: { value: "nur-ein-name" } });
    fireEvent.input(screen.getByLabelText("Zugangsschlüssel"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Verbinden" }));
    expect(await screen.findByText(/besitzer\/name/)).toBeTruthy();
    expect(fake.gh.headCommit).not.toHaveBeenCalled();
    expect(store.setConfig).not.toHaveBeenCalled();
  });

  it("falscher Schlüssel (auth) zeigt „Schlüssel ungültig“ und speichert nichts", async () => {
    fake.gh.headCommit.mockRejectedValue(new GitHubError("GitHub GET … → 401", 401, "auth"));
    const store = storeWith({ config: null, files: [] });
    renderApp(store);
    fireEvent.input(await screen.findByLabelText("Repo"), { target: { value: "benutzer/notizen" } });
    fireEvent.input(screen.getByLabelText("Zugangsschlüssel"), { target: { value: "falsch" } });
    fireEvent.click(screen.getByRole("button", { name: "Verbinden" }));
    expect(await screen.findByText(/Schlüssel ungültig/)).toBeTruthy();
    expect(store.setConfig).not.toHaveBeenCalled();
  });

  it("entfernt Leerraum im Schlüssel und lehnt Zeichen ab, die in keinen HTTP-Header passen", async () => {
    const store = storeWith({ config: null, files: [] });
    renderApp(store);
    fireEvent.input(await screen.findByLabelText("Repo"), { target: { value: "benutzer/notizen" } });
    for (const bad of ["schlüssel", "github_pat_ab\u200Bcd", "github_pat_ab\u0007cd"]) {
      fireEvent.input(screen.getByLabelText("Zugangsschlüssel"), { target: { value: bad } });
      fireEvent.click(screen.getByRole("button", { name: "Verbinden" }));
      expect(await screen.findByText(/Der Schlüssel enthält ungültige Zeichen/)).toBeTruthy();
      expect(screen.queryByText(/Keine Verbindung/)).toBeNull();
    }
    expect(fake.backend.github).not.toHaveBeenCalled();
    expect(fake.gh.headCommit).not.toHaveBeenCalled();
    expect(store.setConfig).not.toHaveBeenCalled();

    // Spaces and tabs from copying are removed, not rejected.
    fireEvent.input(screen.getByLabelText("Zugangsschlüssel"), { target: { value: " github_pat_ab \tcd\u00A0" } });
    fireEvent.click(screen.getByRole("button", { name: "Verbinden" }));
    await waitFor(() => expect(fake.backend.github).toHaveBeenCalledWith("github_pat_abcd"));
  });

  it("verbindet: prüft mit headCommit, speichert, lädt mit Fortschritt und bittet um dauerhaften Speicher", async () => {
    const persist = vi.fn(async () => true);
    Object.defineProperty(navigator, "storage", { configurable: true, value: { persist } });
    let finish!: (r: SyncReport) => void;
    fake.engine.refresh.mockImplementation(
      () =>
        new Promise<SyncReport>((resolve) => {
          fake.progress?.(120, 340);
          finish = resolve;
        }),
    );
    const store = storeWith({ config: null, files: [] });
    renderApp(store);
    fireEvent.input(await screen.findByLabelText("Repo"), { target: { value: " benutzer/notizen " } });
    fireEvent.input(screen.getByLabelText("Zugangsschlüssel"), { target: { value: " schluessel " } });
    fireEvent.click(screen.getByRole("button", { name: "Verbinden" }));

    expect(await screen.findByText("Lade Karten … 120/340")).toBeTruthy();
    expect(fake.backend.github).toHaveBeenCalledWith("schluessel");
    expect(fake.gh.headCommit).toHaveBeenCalledWith({ owner: "benutzer", repo: "notizen", branch: "main" });
    expect(store.setConfig).toHaveBeenCalledWith({
      repo: { owner: "benutzer", repo: "notizen", branch: "main" },
      token: "schluessel",
    });
    expect(persist).toHaveBeenCalled();

    finish(ok({ downloadedFiles: 2 }));
    await onHome();
  });
});

describe("Anderes Repo", () => {
  const queue = [queuedReview("Fach/Karten.md", "Frage B::Antwort Frage B")];

  async function changeTo(repo: string) {
    await openSettings();
    fireEvent.click(screen.getByRole("button", { name: "Zugang ändern" }));
    fireEvent.input(await screen.findByLabelText("Repo"), { target: { value: repo } });
    fireEvent.input(screen.getByLabelText("Zugangsschlüssel"), { target: { value: "neu" } });
    fireEvent.click(screen.getByRole("button", { name: "Verbinden" }));
  }

  it("warnt, dass die Bewertungen des alten Repos verworfen werden, und verwirft sie erst nach Bestätigung", async () => {
    fake.engine.sync.mockResolvedValue(ok({ error: new GitHubError("x", 0, "network") }));
    const store = storeWith({ queue, meta: { inflight: { r0: { path: "x", questionText: "y", comment: "z" } } } });
    renderApp(store);
    await changeTo("benutzer/anderes");
    expect(await screen.findByText("1 Bewertung für das alte Repo wird verworfen. Sie ist noch nicht hochgeladen.")).toBeTruthy();
    expect(fake.gh.headCommit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
    expect(screen.queryByText(/für das alte Repo/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Verbinden" }));
    fireEvent.click(await screen.findByRole("button", { name: "Trotzdem verbinden" }));

    await waitFor(() => expect(fake.engine.refresh).toHaveBeenCalledTimes(1));
    expect(fake.gh.headCommit).toHaveBeenCalledWith({ owner: "benutzer", repo: "anderes", branch: "main" });
    expect(await store.queue()).toHaveLength(0);
    expect((await store.meta()).inflight).toBeUndefined();
    expect((await store.getConfig())!.repo.repo).toBe("anderes");
    await onHome();
  });

  it("schlägt das Prüfen fehl, bleibt die Warteschlange", async () => {
    fake.engine.sync.mockResolvedValue(ok({ error: new GitHubError("x", 0, "network") }));
    fake.gh.headCommit.mockRejectedValue(new GitHubError("404", 404, "not-found"));
    const store = storeWith({ queue });
    renderApp(store);
    await changeTo("benutzer/anderes");
    fireEvent.click(await screen.findByRole("button", { name: "Trotzdem verbinden" }));
    expect(await screen.findByText(/Repo nicht gefunden/)).toBeTruthy();
    expect(await store.queue()).toHaveLength(1);
  });

  it("ein neuer Schlüssel für dasselbe Repo fragt nicht und behält die Warteschlange", async () => {
    fake.engine.sync.mockResolvedValue(ok({ error: new GitHubError("x", 0, "network") }));
    const store = storeWith({ queue });
    renderApp(store);
    await changeTo("Benutzer/Notizen");
    await waitFor(() => expect(fake.engine.refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/für das alte Repo/)).toBeNull();
    expect(await store.queue()).toHaveLength(1);
    await waitFor(() => expect(fake.engine.upload).toHaveBeenCalledTimes(1));
  });
});

describe("Start", () => {
  it("zeigt eine Fehlerseite, wenn der Gerätespeicher nicht lesbar ist, ohne den Schlüssel zu loggen", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const store = storeWith();
    store.getConfig = vi.fn(async () => {
      throw new Error("IndexedDB kaputt");
    });
    renderApp(store);
    expect(await screen.findByText(/konnte ihre Daten auf diesem Gerät nicht lesen/)).toBeTruthy();
    expect(error).toHaveBeenCalled();
    expect(JSON.stringify(error.mock.calls.map((c) => c.map(String)))).not.toContain("geheim");
  });
});

const row = (name: RegExp) => screen.findByRole("button", { name });
/** Opens a subject, then one of its chapters (every test file has one, named like the file). */
async function openChapter(subject: RegExp, chapter = /^Karten/) {
  fireEvent.click(await row(subject));
  fireEvent.click(await row(chapter));
  await screen.findByRole("button", { name: "Antwort zeigen" });
}
const reveal = async () => fireEvent.click(await screen.findByRole("button", { name: "Antwort zeigen" }));
const rate = async (name: RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
const enqueued = (store: Store) => (store.enqueue as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as PendingReview);

describe("Heute", () => {
  /** Seventeen days to the exam: ten without the last week, so 20 new cards make 2 a day. */
  const SUBJECT = "Fächer/Physik";
  const cards = (n: number) => Array.from({ length: n }, (_, i) => card(`Neu ${i + 1}`));
  const physics: StoredFile[] = [
    { path: `${SUBJECT}/01 Kraft.md`, sha: "p", text: note("physik/01-kraft", card("Alt", "!2026-12-10,3,250"), ...cards(20)) },
    { path: "Archiv/Chemie/01 Stoffe.md", sha: "c", text: note("chemie/01-stoffe", card("Säure", "!2026-12-10,3,250")) },
  ];
  const overviews: Meta["overviews"] = {
    [`${SUBJECT}/_Übersicht.md`]: { sha: "o", exam: "2027-01-03", short: "Physik", title: "Technische Physik" },
  };

  it("zeigt je Fach Termin, fällige und neue Karten; der Knopf zählt beide, das Archiv steht für sich", async () => {
    renderApp(storeWith({ files: physics, meta: { overviews } }));
    expect((await row(/^Physik/)).textContent).toBe("PhysikPrüfung in 17 Tagen1 fällig2 neu");
    expect(screen.getByRole("button", { name: "3 Karten lernen" })).toBeTruthy();
    expect(screen.queryByText(/Säure|1 Karte lernen/)).toBeNull();
    // The archive row does not say what is inside.
    expect(screen.queryByText(/Chemie/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Archiv" }));
    fireEvent.click(await row(/^Chemie/));
    expect(await screen.findByRole("button", { name: "1 Karte lernen" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
    expect(await screen.findByRole("heading", { name: "Archiv" })).toBeTruthy();
  });

  it("der Schalter nimmt das Archiv in die Tagesmenge auf und bleibt gespeichert", async () => {
    const store = storeWith({ files: physics, meta: { overviews } });
    renderApp(store);
    await openSettings();
    fireEvent.click(screen.getByRole("switch", { name: "Fächer im Archiv mitlernen" }));
    back();
    expect(await screen.findByRole("button", { name: "4 Karten lernen" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Archiv/ })).toBeNull();
    expect(await row(/^Chemie/)).toBeTruthy();
    await waitFor(async () => expect((await store.meta()).includeArchive).toBe(true));
  });

  it("das Fach zeigt vollen Namen, Termin und Kapitel; ein Kapitel lernt alle fälligen, dann alle neuen", async () => {
    renderApp(storeWith({ files: physics, meta: { overviews } }));
    fireEvent.click(await row(/^Physik/));
    expect(await screen.findByRole("heading", { name: "Technische Physik" })).toBeTruthy();
    expect(screen.getByText("Prüfung am 3. Januar, in 17 Tagen")).toBeTruthy();
    const chapter = screen.getByRole("button", { name: /^Kraft/ });
    expect(chapter.textContent).toBe("Kraft1 fällig20 neu");
    // Today's share and why, apart from all cards of the subject.
    const box = screen.getByRole("heading", { name: "Heute dran" }).parentElement!;
    expect(box.textContent).toBe("Heute dran1 fällig2 neu");
    expect(screen.getByText("1 von 21 gelernt")).toBeTruthy();
    fireEvent.click(chapter);
    expect(await screen.findByText("Alt")).toBeTruthy();
    expect(screen.getByText("1 / 21")).toBeTruthy();
  });

  it("das Quiz steht eingerückt unter seinem Kapitel und lernt nur die Quizkarten", async () => {
    const quiz: StoredFile = {
      path: "_System/Quiz/Physik/Quiz 01_Kraft_WS26-27_notes.md",
      sha: "q",
      text: note("quiz-physik/01-kraft", card("Quizfrage")),
    };
    renderApp(storeWith({ files: [...physics, quiz], meta: { overviews } }));
    fireEvent.click(await row(/^Physik/));
    const button = await row(/^Quiz zu Kraft/);
    expect(button.closest("li")).toBe(screen.getByRole("button", { name: /^Kraft/ }).closest("li"));
    fireEvent.click(button);
    expect(await screen.findByText("Quizfrage")).toBeTruthy();
    expect(screen.getByText("1 / 1")).toBeTruthy();
  });

  it("nach der Tagesmenge: „Fertig für heute“, eine Zusatzrunde auf Wunsch, und die Zahlen bleiben nach einem Neustart", async () => {
    const store = storeWith({ files: physics, meta: { overviews } });
    const { unmount } = renderApp(store);
    fireEvent.click(await screen.findByRole("button", { name: "3 Karten lernen" }));
    for (const front of ["Alt", "Neu 1", "Neu 2"]) {
      await screen.findByText(front);
      await reveal();
      await rate(/^Gut/);
    }
    expect(await screen.findByRole("heading", { name: "Fertig für heute" })).toBeTruthy();
    expect(screen.getByText("3 Karten gelernt")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Weitere neue Karten" }));
    await screen.findByText("Neu 3");
    expect(screen.getByText("1 / 2")).toBeTruthy();
    unmount();

    renderApp(store);
    expect(await screen.findByText("Fertig für heute")).toBeTruthy();
    expect((await row(/^Physik/)).textContent).toContain("nichts offen");
    expect(screen.getByRole("button", { name: "Weitere neue Karten" })).toBeTruthy();
  });

  it("nach einem Kapitel nennt der Abschluss, was heute noch offen ist", async () => {
    renderApp(storeWith());
    await openChapter(/^Andere/);
    await reveal();
    await rate(/^Gut/);
    expect(await screen.findByRole("heading", { name: "Karten geschafft" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Weiter mit der letzten Karte" }));
    expect(await screen.findByText("Frage B")).toBeTruthy();
  });

  it("vor dem ersten Abgleich gelernte Karten zählen nach dem Abgleich mit", async () => {
    fake.engine.sync.mockResolvedValue(ok({ error: new GitHubError("x", 0, "network") }));
    const store = storeWith({ files: physics, meta: { overviews } });
    renderApp(store);
    fireEvent.click(await screen.findByRole("button", { name: "3 Karten lernen" }));
    for (let i = 0; i < 2; i++) {
      await reveal();
      await rate(/^Gut/);
    }
    fireEvent.click(screen.getByRole("button", { name: "Sitzung beenden" }));
    expect(await screen.findByRole("button", { name: "1 Karte lernen" })).toBeTruthy();
    expect((await store.meta()).dayStart).toMatchObject({ day: TODAY, synced: false });
    fake.engine.sync.mockResolvedValue(ok());
    await syncNow();
    await waitFor(async () => expect((await store.meta()).dayStart).toMatchObject({ day: TODAY, synced: true, rated: [] }));
    expect((await store.meta()).dayStart!.fresh.Physik).toHaveLength(20);
    expect(screen.getByRole("button", { name: "1 Karte lernen" })).toBeTruthy();
  });

  it("die Erklärungen stehen zugeklappt in den Einstellungen, die Abstände passen zu den Kästen", async () => {
    renderApp(storeWith());
    await openSettings();
    const topics = [...document.querySelectorAll("details")];
    expect(topics.map((d) => d.querySelector("summary")!.textContent)).toEqual([
      "Fällig und neu",
      "Kästen",
      "Übung",
      "Bewerten und wischen",
      "Mac und iPhone",
    ]);
    expect(topics.some((d) => d.open)).toBe(false);
    expect(topics[4]!.textContent).toContain("Vor dem Lernen am Mac in Obsidian Pull ausführen.");
    expect([...topics[1]!.querySelectorAll("dd")].map((el) => el.textContent)).toEqual([
      "bis 1 Tag",
      "2 bis 3 Tage",
      "4 bis 9 Tage",
      "10 bis 20 Tage",
      "ab 21 Tagen",
      "noch nie gelernt",
    ]);
  });

  it("rechnet die Warteschlange ein (noch nicht hochgeladene Bewertungen überleben einen Neustart)", async () => {
    const queue = [queuedReview("Fach/Karten.md", "Frage B::Antwort Frage B", { seenComment: "<!--SR:!2026-12-10,3,250-->" })];
    renderApp(storeWith({ queue }));
    expect((await row(/^Fach/)).textContent).not.toContain("fällig");
  });

  it("zeigt bei falschem Algorithmus die Warnung des Plugins", async () => {
    const meta: Meta = { settingsJson: JSON.stringify({ settings: { algorithm: "FSRS" } }) };
    renderApp(storeWith({ meta }));
    expect(
      await screen.findByText("Dein Plugin nutzt FSRS. Die App unterstützt nur SM-2-OSR und schreibt keinen Lernstand."),
    ).toBeTruthy();
  });
});

/** One file, one group: opens its only chapter. */
async function learnFile(text: string, meta: Meta = {}, extra: Parameters<typeof renderApp>[1] = {}) {
  const store = storeWith({ meta, files: [{ path: "Meine Notiz.md", sha: "k", text }] });
  renderApp(store, extra);
  await openChapter(/^Probe/, /^Meine Notiz/);
  return store;
}
const karte = () => document.querySelector(".karte")!;

describe("Lernen", () => {
  it("Antwort zeigen → Antwort unter der Frage → Gut → genau ein enqueue → nächste Karte", async () => {
    const store = storeWith();
    renderApp(store);
    await openChapter(/^Fach/);

    // Due cards come before new ones.
    expect(await screen.findByText("Frage B")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.queryByText("Antwort Frage B")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Gut/ })).toBeNull();

    await reveal();
    expect(await screen.findByText("Antwort Frage B")).toBeTruthy();
    expect(screen.getByText("Frage B")).toBeTruthy();
    const names = [...document.querySelectorAll(".bewerten-text")].map((el) => el.textContent);
    expect(names).toEqual(["Nochmal", "Schwer", "Gut", "Einfach"]);

    await rate(/^Gut/);
    expect(await screen.findByText("Frage A")).toBeTruthy();
    expect(store.enqueue).toHaveBeenCalledTimes(1);
    expect(enqueued(store)[0]).toMatchObject({ path: "Fach/Karten.md", questionText: "Frage B::Antwort Frage B" });
    expect(screen.getByText("2 / 2")).toBeTruthy();
  });

  it("ein Tipp auf die Karte deckt auf, ein Tipp auf die aufgedeckte ändert nichts", async () => {
    await learnFile(note("probe", card("Frage")));
    fireEvent.click(karte());
    expect(await screen.findByText("Antwort Frage")).toBeTruthy();
    fireEvent.click(karte());
    expect(screen.getByText("Antwort Frage")).toBeTruthy();
  });

  it("Bewertungsknöpfe nennen das Intervall in Worten", async () => {
    await learnFile(note("probe", card("Neue Frage")));
    await reveal();
    for (const name of ["Nochmal, 1 Minute", "Schwer, 1 Tag", "Gut, 3 Tage", "Einfach, 4 Tage"]) {
      expect(await screen.findByRole("button", { name })).toBeTruthy();
    }
  });

  it("eigene Knopftexte haben Vorrang; ohne showIntervalInReviewButtons keine Intervalle", async () => {
    await learnFile(note("probe", card("Frage")), {
      settingsJson: JSON.stringify({ settings: { showIntervalInReviewButtons: false, flashcardGoodText: "Passt" } }),
    });
    await reveal();
    expect((await screen.findByRole("button", { name: "Passt" })).textContent).toBe("Passt");
    expect(screen.getByRole("button", { name: "Schwer" }).textContent).toBe("Schwer");
  });

  it("der Fokus geht nach „Antwort zeigen“ und nach dem Bewerten auf die Karte, am Ende auf die Überschrift", async () => {
    renderApp(storeWith());
    await openChapter(/^Fach/);
    const onCard = () => waitFor(() => expect(document.activeElement?.classList.contains("karten-blatt")).toBe(true));
    await reveal();
    await onCard();
    (document.activeElement as HTMLElement).blur();
    await rate(/^Gut/);
    await screen.findByText("Frage A");
    await onCard();
    await reveal();
    await rate(/^Gut/);
    const done = await screen.findByRole("heading", { level: 1 });
    await waitFor(() => expect(document.activeElement).toBe(done));
  });

  it("zeigt nach dem Aufdecken, woher die Karte ist; der Name der Notiz steht nicht doppelt", async () => {
    await learnFile("#flashcards/probe\n\n# Meine Notiz\n## Kapitel\n### [[Ziel|Alias]]\n\nFrage K::Antwort K\n");
    expect(document.querySelector(".karten-kontext")).toBeNull();
    await reveal();
    expect(await screen.findByText("Meine Notiz > Kapitel > Alias")).toBeTruthy();
  });

  it("zeigt keinen Kontext ohne showContextInCards", async () => {
    await learnFile(note("probe", card("Frage")), { settingsJson: JSON.stringify({ settings: { showContextInCards: false } }) });
    await reveal();
    await screen.findByText("Antwort Frage");
    expect(document.querySelector(".karten-kontext")).toBeNull();
  });

  it("färbt die Schlüsselbegriffe der Antwort, nicht die der Frage", async () => {
    await learnFile("#flashcards/probe\n\nWas ist **das**?::Ein **Haus** mit **Dach**\n");
    await reveal();
    await screen.findByText("Haus");
    expect([...karte().querySelectorAll("strong")].map((el) => el.className)).toEqual(["", "begriff-1", "begriff-2"]);
  });

  it("schlägt das Speichern einer Bewertung fehl, endet die Sitzung mit Hinweis", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const store = storeWith();
    store.enqueue = vi.fn(async () => {
      throw new Error("voll");
    });
    renderApp(store);
    await openChapter(/^Fach/);
    await reveal();
    await rate(/^Gut/);
    expect(await screen.findByText(/Bewertung konnte auf diesem Gerät nicht gespeichert werden/)).toBeTruthy();
    await onHome();
    expect(screen.queryByRole("button", { name: "Antwort zeigen" })).toBeNull();
  });

  it("Lückentext: erst die verdeckte Vorderseite, dann nur der ganze Text mit blauer Lücke", async () => {
    await learnFile("#flashcards/probe\n\nDie Hauptstadt ist ==Berlin==.\n");
    expect(karte().textContent).toContain("[...]");
    expect(karte().textContent).not.toContain("Berlin");
    await reveal();
    await waitFor(() => expect(karte().querySelector(".cloze")?.className).toBe("cloze begriff-1"));
    expect(karte().querySelector(".frage")!.textContent!.trim()).toBe("Die Hauptstadt ist Berlin.");
    expect(document.querySelector(".antwort")).toBeNull();
  });

  it("ein Sync zeichnet die Karte nicht neu (geöffnete Callouts bleiben offen)", async () => {
    await learnFile("#flashcards/probe\n\nFrage?\n?\nKurz\n> [!abstract]- Details\n> mehr\n");
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(1));
    await reveal();
    await waitFor(() => expect(document.querySelector(".karte details")).not.toBeNull());
    const details = document.querySelector(".karte details") as HTMLDetailsElement;
    details.open = true;
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelector(".karte details")).toBe(details);
    expect(details.open).toBe(true);
  });

  it("„Sitzung beenden“ führt dorthin zurück, wo sie begann, und gibt die Bilder frei", async () => {
    renderApp(storeWith({ files: [{ path: "B/K.md", sha: "k", text: "#flashcards/bilder\n\nBild ![[a.png]]::Antwort\n" }] }));
    // The background prefetch makes the first resolver, the session the second.
    await waitFor(() => expect(fake.resolvers[0]?.dispose).toHaveBeenCalled());
    await openChapter(/^Bilder/, /^K(?!apitel|ästen)/);
    expect(fake.resolvers).toHaveLength(2);
    const session = fake.resolvers[1]!;
    await waitFor(() => expect(session).toHaveBeenCalledWith("a.png", "B/K.md"));
    expect(session.dispose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Sitzung beenden" }));
    expect(await screen.findByRole("heading", { name: "Bilder" })).toBeTruthy();
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it("nach Mitternacht endet die Sitzung und die Karten werden neu gezählt", async () => {
    renderApp(storeWith());
    await openChapter(/^Fach/);
    await reveal();
    clock.set("2026-12-18T00:05:00");
    await rate(/^Gut/);
    expect(await screen.findByText(/Neuer Tag/)).toBeTruthy();
    // Frage B is in the queue now (due later), Frage A is new.
    expect((await row(/^Fach/)).textContent).not.toContain("fällig");
  });

  it("während die Sitzung endet, bewertet ein weiterer Tipp nichts mehr", async () => {
    const store = storeWith();
    renderApp(store);
    await openChapter(/^Fach/);
    await reveal();
    const good = await screen.findByRole("button", { name: /^Gut/ });
    // The start screen waits for the new count.
    let count!: () => void;
    const counted = new Promise<void>((r) => (count = r));
    const files = store.files;
    store.files = async () => {
      await counted;
      return files();
    };
    clock.set("2026-12-18T00:00:05");
    fireEvent.click(good);
    fireEvent.click(good);
    fireEvent.click(screen.getByRole("button", { name: "Sitzung beenden" }));
    await new Promise((r) => setTimeout(r, 20));
    count();
    await onHome();
    expect(enqueued(store).map((r) => r.questionText)).toEqual(["Frage B::Antwort Frage B"]);
    expect(screen.getAllByText(/Neuer Tag/)).toHaveLength(1);
  });

  it("sperrt das Bewerten bei writeBlocked", async () => {
    fake.engine.sync.mockResolvedValue(ok({ writeBlocked: ["Dein Plugin nutzt FSRS. Die App unterstützt nur SM-2-OSR und schreibt keinen Lernstand."] }));
    renderApp(storeWith());
    expect(await screen.findByText(/Dein Plugin nutzt FSRS/)).toBeTruthy();
    await openChapter(/^Fach/);
    await reveal();
    const good = await screen.findByRole("button", { name: /^Gut/ });
    expect((good as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Bewerten ist gesperrt/)).toBeTruthy();
  });
});

describe("Mischen", () => {
  const mix = () => screen.getByRole("button", { name: "Mischen" });
  const files: StoredFile[] = [
    { path: "Fach/Karten.md", sha: "a", text: note("fach", card("Alt", "!2026-12-10,3,250"), card("Neu 1"), card("Neu 2")) },
  ];

  it("ist aus, gilt eingeschaltet für jede Sitzung und bleibt gespeichert", async () => {
    const store = storeWith({ files });
    const { unmount } = renderApp(store);
    await row(/^Fach/);
    expect(mix().getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(mix());
    expect(await screen.findByRole("button", { name: "1 Karte gemischt lernen" })).toBeTruthy();
    await waitFor(async () => expect((await store.meta()).mix).toBe(true));
    unmount();

    renderApp(store);
    await openChapter(/^Fach/);
    // The due card would be first without mixing.
    expect(await screen.findByText("Neu 1")).toBeTruthy();
    expect(screen.getByText("1 / 3")).toBeTruthy();
  });
});

describe("Kästen", () => {
  const files: StoredFile[] = [
    {
      path: "Fach/Karten.md",
      sha: "a",
      text: note(
        "fach",
        card("Schlecht fällig", "!2026-12-17,1,210"),
        card("Schlecht später", "!2026-12-18,1,210"),
        card("Gut später", "!2026-12-30,15,250"),
        card("Neu"),
      ),
    },
  ];
  async function openBoxes(store = storeWith({ files })) {
    renderApp(store);
    fireEvent.click(await row(/^Fach/));
    fireEvent.click(await screen.findByRole("button", { name: "Kästen" }));
    await screen.findByRole("checkbox", { name: /Schlecht/ });
    return store;
  }
  const box = (name: RegExp) => screen.getByRole("checkbox", { name }) as HTMLInputElement;

  it("zeigt jeden Kasten mit Anzahl; der schlechteste ist gewählt, leere sind gesperrt", async () => {
    await openBoxes();
    expect(screen.getAllByRole("checkbox")).toHaveLength(6);
    expect(box(/Schlecht/).closest("label")!.textContent).toBe("1 · Schlecht1 fällig2 Karten");
    expect(box(/Schlecht/).checked).toBe(true);
    expect(box(/Mittel/).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "2 Karten lernen" })).toBeTruthy();
    fireEvent.click(box(/Gut/));
    expect(await screen.findByRole("button", { name: "3 Karten lernen" })).toBeTruthy();
    fireEvent.click(box(/Gut/));
    fireEvent.click(box(/Schlecht/));
    const none = await screen.findByRole("button", { name: "Kasten auswählen" });
    expect((none as HTMLButtonElement).disabled).toBe(true);
  });

  it("fällige Karten zählen, nicht fällige werden nur geübt; danach geht es zurück zu den Kästen", async () => {
    const store = await openBoxes();
    fireEvent.click(screen.getByRole("button", { name: "2 Karten lernen" }));
    await screen.findByText("Schlecht fällig");
    await reveal();
    await rate(/^Gut/);
    await screen.findByText("Schlecht später");
    await reveal();
    expect(await screen.findByText("Übung")).toBeTruthy();
    expect([...document.querySelectorAll(".bewerten-text")].map((el) => el.textContent)).toEqual(["Nochmal", "Gewusst"]);
    await rate(/^Nochmal/);
    // Not known: it comes back, still without a rating.
    await reveal();
    await rate(/^Gewusst/);
    expect(await screen.findByText("2 Karten gelernt")).toBeTruthy();
    expect(store.enqueue).toHaveBeenCalledTimes(1);
    expect(enqueued(store)[0]!.questionText).toContain("Schlecht fällig");
    fireEvent.click(screen.getByRole("button", { name: "Sitzung beenden" }));
    expect(await screen.findByRole("button", { name: "Kästen", pressed: true })).toBeTruthy();
  });

  it("eine geübte Karte lässt sich zurückholen, die Bewertung davor bleibt", async () => {
    const store = await openBoxes();
    fireEvent.click(screen.getByRole("button", { name: "2 Karten lernen" }));
    await screen.findByText("Schlecht fällig");
    await reveal();
    await rate(/^Gut/);
    await screen.findByText("Schlecht später");
    await reveal();
    await rate(/^Gewusst/);
    fireEvent.click(await screen.findByRole("button", { name: "Letzte Karte zurückholen" }));
    expect(await screen.findByText("Antwort Schlecht später")).toBeTruthy();
    await waitFor(async () => expect(await store.queue()).toHaveLength(1));
    expect(store.removeFromQueue).not.toHaveBeenCalled();
  });

  it("ein Kapitel hat eigene Kästen, nur mit seinen Karten; zurück geht es zur Kapitelliste", async () => {
    const two: StoredFile[] = [
      { path: "Fächer/Physik/01 Kraft.md", sha: "k", text: note("physik/01-kraft", card("K1", "!2026-12-17,1,210"), card("K2")) },
      { path: "Fächer/Physik/02 Wärme.md", sha: "w", text: note("physik/02-waerme", card("W1", "!2026-12-17,1,210")) },
    ];
    renderApp(storeWith({ files: two }));
    fireEvent.click(await row(/^Physik/));
    const content = () => document.querySelector(".inhalt")!;
    const button = await row(/^Kästen zu Kraft/);
    content().scrollTop = 120;
    fireEvent.scroll(content());
    fireEvent.click(button);
    expect(await screen.findByRole("heading", { name: "Kraft" })).toBeTruthy();
    expect(content().scrollTop).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
    await screen.findByRole("heading", { name: "Alle Kapitel" });
    expect(content().scrollTop).toBe(120);
    fireEvent.click(await row(/^Kästen zu Kraft/));
    await screen.findByRole("heading", { name: "Kraft" });
    expect(box(/Schlecht/).closest("label")!.textContent).toContain("1 Karte");
    fireEvent.click(box(/Neu/));
    fireEvent.click(await screen.findByRole("button", { name: "2 Karten lernen" }));
    expect(await screen.findByText("K1")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sitzung beenden" }));
    // Back at the chapter's boxes, then at the list; the subject's boxes hold all cards.
    expect(await screen.findByRole("heading", { name: "Kraft" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Zurück" }));
    expect(await screen.findByRole("heading", { name: "Alle Kapitel" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Kästen" }));
    expect((await screen.findByRole("checkbox", { name: /Schlecht/ })).closest("label")!.textContent).toContain("2 Karten");
  });

  it("Üben geht auch, wenn das Bewerten gesperrt ist", async () => {
    fake.engine.sync.mockResolvedValue(ok({ writeBlocked: ["Gesperrt."] }));
    const store = await openBoxes();
    await screen.findByText("Gesperrt.");
    fireEvent.click(box(/Schlecht/));
    fireEvent.click(box(/Gut/));
    fireEvent.click(await screen.findByRole("button", { name: "1 Karte lernen" }));
    await screen.findByText("Gut später");
    await reveal();
    await rate(/^Gewusst/);
    expect(await screen.findByText("1 Karte geübt")).toBeTruthy();
    expect(store.enqueue).not.toHaveBeenCalled();
  });
});

describe("Letzte Karte zurückholen", () => {
  const undoButton = () => screen.getByRole("button", { name: "Letzte Karte zurückholen" }) as HTMLButtonElement;

  it("löscht die Bewertung, zeigt die Karte aufgedeckt, und die neue Bewertung ist die einzige", async () => {
    const store = storeWith();
    renderApp(store);
    await openChapter(/^Fach/);
    expect(undoButton().disabled).toBe(true);
    await reveal();
    await rate(/^Einfach/);
    await screen.findByText("Frage A");
    fireEvent.click(undoButton());
    expect(await screen.findByText("Antwort Frage B")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(undoButton().disabled).toBe(true);
    await waitFor(async () => expect(await store.queue()).toEqual([]));
    await rate(/^Schwer/);
    await waitFor(async () => expect(await store.queue()).toHaveLength(1));
    const [first, second] = enqueued(store);
    expect((await store.queue())[0]!.id).toBe(second!.id);
    expect(second!.seenComment).toBe(first!.seenComment);
  });

  it("hält nur die letzte Bewertung zurück und gibt sie beim Verlassen frei", async () => {
    const store = storeWith();
    renderApp(store, { uploadDelayMs: 5 });
    await openChapter(/^Fach/);
    await reveal();
    await rate(/^Gut/);
    await waitFor(() => expect(fake.engine.upload).toHaveBeenCalled());
    const held = fake.engine.upload.mock.calls[0]![0] as () => ReadonlySet<string>;
    const [first] = enqueued(store);
    expect([...held()]).toEqual([first!.id]);
    await reveal();
    await rate(/^Gut/);
    await waitFor(() => expect(store.enqueue).toHaveBeenCalledTimes(2));
    expect([...held()]).toEqual([enqueued(store)[1]!.id]);
    // Even the last card can be taken back from the final screen.
    await screen.findByRole("heading", { level: 1 });
    expect(undoButton().disabled).toBe(false);
    const uploads = fake.engine.upload.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Sitzung beenden" }));
    await waitFor(() => expect(fake.engine.upload.mock.calls.length).toBeGreaterThan(uploads));
    expect([...held()]).toEqual([]);
  });

  it("liegt die App im Hintergrund, geht die Bewertung hoch und bleibt gültig", async () => {
    renderApp(storeWith(), { uploadDelayMs: 10_000 });
    await openChapter(/^Fach/);
    await reveal();
    await rate(/^Gut/);
    await screen.findByText("Frage A");
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(fake.engine.upload).toHaveBeenCalledTimes(1));
    expect([...(fake.engine.upload.mock.calls[0]![0] as () => ReadonlySet<string>)()]).toEqual([]);
    await waitFor(() => expect(undoButton().disabled).toBe(true));
  });

  it("eine zurückgeholte Bewertung geht nie hoch, auch wenn das Löschen noch läuft", async () => {
    const store = storeWith();
    store.removeFromQueue = vi.fn(() => new Promise<void>(() => undefined));
    renderApp(store, { uploadDelayMs: 5 });
    await openChapter(/^Fach/);
    await reveal();
    await rate(/^Gut/);
    await screen.findByText("Frage A");
    await waitFor(() => expect(fake.engine.upload).toHaveBeenCalled());
    const held = fake.engine.upload.mock.calls[0]![0] as () => ReadonlySet<string>;
    fireEvent.click(undoButton());
    await screen.findByText("Antwort Frage B");
    await rate(/^Gut/);
    expect(held().has(enqueued(store)[0]!.id)).toBe(true);
    expect(held().size).toBe(2);
  });
});

describe("Quizkarten", () => {
  const CHOICE = "#flashcards/probe\n\nWas ist rot?\nA) Gras\nB) Tomate\nC) Himmel\n?\n**B** Tomate\n„Rot wie eine Tomate“ [[Ordner/Notiz|Notiz]], S. 4\n";
  const options = () => [...document.querySelectorAll(".wahl-zeile")].map((el) => el.textContent!.trim());
  const option = (name: RegExp) => screen.getByRole("button", { name });

  it("die Möglichkeiten stehen gemischt, die Buchstaben folgen dem Platz", async () => {
    await learnFile(CHOICE, {}, { rng: () => 0 });
    expect(options()).toEqual(["ATomate", "BHimmel", "CGras"]);
    cleanup();
    await learnFile(CHOICE, {}, { rng: () => 0.99 });
    expect(options()).toEqual(["AGras", "BTomate", "CHimmel"]);
  });

  it("beim nächsten Zeigen derselben Karte wird neu gemischt, beim Aufdecken und Zurückholen nicht", async () => {
    let value = 0;
    const store = await learnFile(CHOICE, {}, { rng: () => value });
    fireEvent.click(option(/Tomate/));
    expect(options().map((o) => o!.slice(0, 5))).toEqual(["ATomat".slice(0, 5), "BHimm", "CGras"]);
    value = 0.99;
    await rate(/^Nochmal/);
    await waitFor(() => expect(options()).toEqual(["AGras", "BTomate", "CHimmel"]));
    fireEvent.click(screen.getByRole("button", { name: "Letzte Karte zurückholen" }));
    await waitFor(() => expect(options()[0]).toContain("ATomate"));
    // The vault text is what it was.
    expect(enqueued(store)[0]!.questionText).toContain("A) Gras\nB) Tomate\nC) Himmel");
  });

  it("richtig getippt: aufgedeckt, Haken, „Gut“ vorgeschlagen; vom Zitat bleibt die Seite", async () => {
    await learnFile(CHOICE);
    fireEvent.click(option(/Tomate/));
    expect(await screen.findByText("richtig, deine Wahl")).toBeTruthy();
    expect(document.querySelector(".vorschlag")!.textContent).toContain("Gut");
    expect(document.querySelector(".zitat")!.textContent!.trim()).toBe("„Rot wie eine Tomate“ S.\u00a04");
  });

  it("falsch getippt: Kreuz, die richtige grün, „Nochmal“ vorgeschlagen; bewertet wird erst mit dem Knopf", async () => {
    const store = await learnFile(CHOICE);
    fireEvent.click(option(/Gras/));
    expect(await screen.findByText("falsch, deine Wahl")).toBeTruthy();
    expect(screen.getByText("richtig").closest("li")!.textContent).toContain("Tomate");
    expect(document.querySelector(".vorschlag")!.textContent).toContain("Nochmal");
    expect(store.enqueue).not.toHaveBeenCalled();
  });

  it("ein Tipp neben die Möglichkeiten deckt nicht auf, „Antwort zeigen“ schon, ohne Urteil", async () => {
    await learnFile(CHOICE);
    fireEvent.click(document.querySelector(".frage")!);
    expect(document.querySelector(".bewertung")).toBeNull();
    await reveal();
    expect(await screen.findByText("richtig")).toBeTruthy();
    expect(document.querySelector(".vorschlag")!.textContent).toContain("Gut");
  });

  it("mehrere richtige: erst wählen, dann prüfen; eine fehlende zählt als falsch", async () => {
    const text = CHOICE.replace("**B** Tomate\n", "**A** Gras\n**B** Tomate\n");
    await learnFile(text);
    expect(screen.getByText("Mehrere Antworten sind richtig.")).toBeTruthy();
    fireEvent.click(option(/Himmel/));
    fireEvent.click(option(/Himmel/));
    fireEvent.click(option(/Gras/));
    expect(option(/Gras/).getAttribute("aria-pressed")).toBe("true");
    expect(option(/Himmel/).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Prüfen" }));
    await waitFor(() => expect(document.querySelector(".vorschlag")!.textContent).toContain("Nochmal"));
    cleanup();
    await learnFile(text);
    fireEvent.click(option(/Tomate/));
    fireEvent.click(option(/Gras/));
    fireEvent.click(screen.getByRole("button", { name: "Prüfen" }));
    await waitFor(() => expect(document.querySelector(".vorschlag")!.textContent).toContain("Gut"));
  });

  it("wahr/falsch: zwei Knöpfe in fester Reihenfolge", async () => {
    await learnFile("#flashcards/probe\n\nGras ist rot.\n(wahr/falsch)\n?\n**falsch**\n„Gras ist grün“ [[N]], S. 1\n");
    expect(options()).toEqual(["Wahr", "Falsch"]);
    fireEvent.click(option(/^Falsch/));
    expect(await screen.findByText("richtig, deine Wahl")).toBeTruthy();
  });

  it("Reihenfolge: gemischt und nie zufällig schon richtig, danach nummeriert in der richtigen Folge", async () => {
    await learnFile("#flashcards/probe\n\nOrdne.\nA) zwei\nB) eins\nC) drei\n?\n**B → A → C**\neins → zwei → drei\n", {}, { rng: () => 0.99 });
    expect(options()).toEqual(["Azwei", "Bdrei", "Ceins"]);
    fireEvent.click(karte());
    await waitFor(() => expect(options()).toEqual(["1eins", "2zwei", "3drei"]));
    expect(document.querySelector(".zitat")).toBeNull();
  });
});

describe("Wischen", () => {
  const area = () => document.querySelector(".karten-flaeche") as HTMLElement;
  /** One finger; jsdom has no layout, so the width is given here. */
  function swipe(dx: number, dy = 0, ms = 400, target: Element = karte()) {
    Object.defineProperty(area(), "clientWidth", { configurable: true, value: 390 });
    const send = (type: string, x: number, y: number, time: number) => {
      const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
      Object.defineProperties(e, {
        pointerId: { value: 1 }, isPrimary: { value: true }, pointerType: { value: "touch" }, timeStamp: { value: time },
      });
      fireEvent(target, e);
    };
    send("pointerdown", 200, 300, 0);
    send("pointermove", 200 + dx / 2, 300 + dy / 2, ms / 2);
    send("pointermove", 200 + dx, 300 + dy, ms);
    send("pointerup", 200 + dx, 300 + dy, ms);
  }
  const pause = () => new Promise((r) => setTimeout(r, 250));

  it.each([
    ["rechts", 130, 8],
    ["links", -130, 0],
  ])("nach %s: rechts Gut, links Nochmal", async (_name, dx, interval) => {
    const store = await learnFile(note("probe", card("Frage", "!2026-12-10,3,250"), card("Zwei")));
    await reveal();
    await screen.findByText("Antwort Frage");
    swipe(dx);
    await screen.findByText("Zwei");
    expect(enqueued(store).map((r) => r.newSchedule.interval)).toEqual([interval]);
  });

  it("„Sitzung beenden“ oder Wegschalten direkt nach dem Wischen verliert die Bewertung nicht", async () => {
    for (const leave of [
      () => fireEvent.click(screen.getByRole("button", { name: "Sitzung beenden" })),
      () => {
        visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        visibility = "visible";
      },
    ]) {
      const store = await learnFile(note("probe", card("Frage"), card("Zwei")));
      await reveal();
      await screen.findByText("Antwort Frage");
      swipe(200);
      // A button pressed while the card is leaving does not rate a second time.
      fireEvent.click(screen.getByRole("button", { name: /^Einfach/ }));
      expect(store.enqueue).not.toHaveBeenCalled();
      leave();
      await pause();
      expect(enqueued(store).map((r) => r.questionText)).toEqual(["Frage::Antwort Frage"]);
      cleanup();
    }
  });

  it("zurück zur Mitte geworfen bewertet nicht", async () => {
    const store = await learnFile(note("probe", card("Frage"), card("Zwei")));
    await reveal();
    await screen.findByText("Antwort Frage");
    Object.defineProperty(area(), "clientWidth", { configurable: true, value: 390 });
    const points: Array<[string, number, number]> = [["pointerdown", 100, 0], ["pointermove", 330, 300], ["pointermove", 260, 380], ["pointerup", 260, 385]];
    for (const [type, x, time] of points) {
      const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 300 });
      Object.defineProperties(e, { pointerId: { value: 1 }, isPrimary: { value: true }, pointerType: { value: "touch" }, timeStamp: { value: time } });
      fireEvent(karte(), e);
    }
    await pause();
    expect(store.enqueue).not.toHaveBeenCalled();
  });

  it("zwei Finger auf dem Trackpad: weit genug zur Seite bewertet einmal, senkrecht scrollt", async () => {
    const store = await learnFile(note("probe", card("Frage"), card("Zwei")));
    await reveal();
    await screen.findByText("Antwort Frage");
    for (let i = 0; i < 6; i++) fireEvent.wheel(karte(), { deltaY: 60 });
    await pause();
    expect(store.enqueue).not.toHaveBeenCalled();
    // Natural scrolling: fingers to the right give a negative deltaX.
    for (let i = 0; i < 8; i++) fireEvent.wheel(karte(), { deltaX: -40 });
    await screen.findByText("Zwei");
    expect(enqueued(store).map((r) => r.newSchedule.interval)).toEqual([3]);
  });

  it("ein Wisch in einer breiten Tabelle verschiebt nur die Tabelle", async () => {
    const store = await learnFile("#flashcards/probe\n\nFrage\n?\n| a | b |\n|---|---|\n| c | d |\n");
    await reveal();
    const table = await waitFor(() => karte().querySelector("table")!);
    table.style.overflowX = "auto";
    Object.defineProperty(table, "scrollWidth", { value: 600 });
    Object.defineProperty(table, "clientWidth", { value: 300 });
    swipe(200, 0, 400, table);
    await pause();
    expect(store.enqueue).not.toHaveBeenCalled();
    swipe(200);
    await waitFor(() => expect(store.enqueue).toHaveBeenCalledTimes(1));
  });

  it("vor dem Aufdecken, zu kurz oder senkrecht bewertet nicht; ein schneller kurzer Wisch schon", async () => {
    const store = await learnFile(note("probe", card("Frage"), card("Zwei")));
    swipe(200);
    await pause();
    expect(screen.queryByText("Antwort Frage")).toBeNull();
    await reveal();
    await screen.findByText("Antwort Frage");
    swipe(100);
    swipe(130, 120);
    await pause();
    expect(store.enqueue).not.toHaveBeenCalled();
    swipe(60, 0, 80);
    await screen.findByText("Zwei");
    expect(store.enqueue).toHaveBeenCalledTimes(1);
  });
});

describe("Synchronisieren", () => {
  it("die Startseite zeigt wartende Antworten", async () => {
    const queue = [queuedReview("Fach/Karten.md", "Frage B::Antwort Frage B", { seenComment: "<!--SR:!2026-12-10,3,250-->" })];
    renderApp(storeWith({ queue }));
    expect(await screen.findByText("1 Antwort wartet", { selector: ".lage" })).toBeTruthy();
  });

  it("ist alles in Ordnung, sagen nur die Einstellungen „Alles hochgeladen“ und gleicht auf Wunsch ab", async () => {
    renderApp(storeWith());
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(1));
    await openSettings();
    await waitFor(() => expect(syncState()).toBe("Alles hochgeladen"));
    expect(document.querySelector(".lage")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Jetzt abgleichen" }));
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(2));
  });

  it("ein Fehler zu einer Datei nennt in der Statuszeile ihren Namen", async () => {
    const error = new GitHubError("Fach/Karten.md: im Repo vorhanden, aber ohne lesbaren Text", 0, "other", "Fach/Karten.md");
    fake.engine.sync.mockResolvedValue(ok({ error }));
    renderApp(storeWith());
    expect(
      await screen.findByText("Sync fehlgeschlagen: Karten.md nicht lesbar, tippen für neuen Versuch", { selector: ".lage" }),
    ).toBeTruthy();
  });

  it("auth: „Schlüssel ungültig, neu eintragen“ öffnet die Einrichtung mit dem Repo, die Warteschlange bleibt", async () => {
    fake.engine.sync.mockResolvedValue(ok({ error: new GitHubError("401", 401, "auth") }));
    const queue = [queuedReview("Fach/Karten.md", "Frage B::Antwort Frage B")];
    const store = storeWith({ queue });
    renderApp(store);
    fireEvent.click(await screen.findByRole("button", { name: /Schlüssel ungültig, neu eintragen/ }));
    const repo = (await screen.findByLabelText("Repo")) as HTMLInputElement;
    expect(repo.value).toBe("benutzer/notizen");
    expect((screen.getByLabelText("Zugangsschlüssel") as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("heading", { name: "Neuer Schlüssel nötig" })).toBeTruthy();
    expect(screen.getByText(/1 Antwort ist sicher auf diesem Gerät gespeichert/)).toBeTruthy();
    expect(repo.closest("details")!.open).toBe(false);
    expect(store.removeFromQueue).not.toHaveBeenCalled();
    expect(await store.queue()).toHaveLength(1);
  });

  it.each([
    ["not-found", 404, "Repo nicht gefunden oder Schlüssel ohne Zugriff"],
    ["network", 0, "Offline"],
    ["rate-limit", 403, "GitHub-Limit erreicht, später erneut"],
  ] as const)("Fehler %s → „%s“", async (kind, status, text) => {
    fake.engine.sync.mockResolvedValue(ok({ error: new GitHubError("x", status, kind) }));
    renderApp(storeWith());
    expect(await screen.findByText(new RegExp(text), { selector: ".lage" })).toBeTruthy();
  });

  it("meldet verworfene Bewertungen", async () => {
    fake.engine.sync.mockResolvedValue(
      ok({ dropped: [{ id: "r1", reason: "changed-elsewhere", question: "Frage B" }] }),
    );
    renderApp(storeWith());
    expect(await screen.findByText("1 Karte war schon am Mac gelernt, Handy-Bewertung verworfen")).toBeTruthy();
  });

  it("nach einer Bewertung: entprellt upload(); beim Verstecken sofort upload(); beim Zeigen sync()", async () => {
    renderApp(storeWith(), { uploadDelayMs: 30 });
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(1));
    await openChapter(/^Fach/);
    await reveal();
    await rate(/^Gut/);
    await screen.findByText("Frage A");
    expect(fake.engine.upload).not.toHaveBeenCalled();
    await waitFor(() => expect(fake.engine.upload).toHaveBeenCalledTimes(1));
    expect(fake.engine.sync).toHaveBeenCalledTimes(1);

    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(fake.engine.upload).toHaveBeenCalledTimes(2));
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(2));
  });

  it("legt Sync-Anfragen während eines laufenden Syncs zu höchstens einem weiteren zusammen", async () => {
    let finish!: () => void;
    fake.engine.sync.mockImplementationOnce(() => new Promise<SyncReport>((resolve) => (finish = () => resolve(ok()))));
    renderApp(storeWith());
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(1));
    await openSettings();
    await waitFor(() => expect(syncState()).toBe("Gleiche ab …"));
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    finish();
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(syncState()).toBe("Alles hochgeladen"));
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.engine.sync).toHaveBeenCalledTimes(2);
  });

  it("ruft während der Einrichtung nichts an der alten Engine auf", async () => {
    renderApp(storeWith());
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(1));
    await openSettings();
    fireEvent.click(screen.getByRole("button", { name: "Zugang ändern" }));
    await screen.findByLabelText("Repo");
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.engine.sync).toHaveBeenCalledTimes(1);
    expect(fake.engine.upload).not.toHaveBeenCalled();
    expect(fake.engine.refresh).not.toHaveBeenCalled();
  });

  it("die Einrichtung wartet auf einen laufenden Sync, bevor sie GitHub fragt", async () => {
    let finish!: () => void;
    fake.engine.sync.mockImplementationOnce(() => new Promise<SyncReport>((resolve) => (finish = () => resolve(ok()))));
    renderApp(storeWith());
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(1));
    await openSettings();
    fireEvent.click(screen.getByRole("button", { name: "Zugang ändern" }));
    fireEvent.input(await screen.findByLabelText("Zugangsschlüssel"), { target: { value: "neu" } });
    fireEvent.click(screen.getByRole("button", { name: "Verbinden" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.gh.headCommit).not.toHaveBeenCalled();
    finish();
    await waitFor(() => expect(fake.gh.headCommit).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fake.engine.refresh).toHaveBeenCalledTimes(1));
    await onHome();
  });

  it("writeBlocked bleibt, bis ein Upload wirklich lief", async () => {
    const blocked = "Dein Plugin nutzt FSRS. Die App unterstützt nur SM-2-OSR und schreibt keinen Lernstand.";
    fake.engine.sync
      .mockResolvedValueOnce(ok({ writeBlocked: [blocked] }))
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(ok({ uploaded: 1, error: new GitHubError("x", 0, "network") }))
      .mockResolvedValueOnce(ok({ uploaded: 1 }));
    renderApp(storeWith());
    expect(await screen.findByText(blocked)).toBeTruthy();
    for (const calls of [2, 3]) {
      await syncNow();
      await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(calls));
      await new Promise((r) => setTimeout(r, 10));
      expect(screen.getByText(blocked)).toBeTruthy();
    }
    fireEvent.click(await screen.findByRole("button", { name: /Offline/ }));
    await waitFor(() => expect(screen.queryByText(blocked)).toBeNull());
  });

  it("lädt Bilder nur beim Start, nach neuen Dateien oder nach dem Wiederverbinden vor", async () => {
    const files: StoredFile[] = [{ path: "B/Karten.md", sha: "x", text: "#flashcards/bilder\n\n![[a.png]]::b\n" }];
    renderApp(storeWith({ files }));
    await waitFor(() => expect(fake.resolvers[0]?.dispose).toHaveBeenCalled());
    await syncNow();
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.resolvers).toHaveLength(1);

    fake.engine.sync.mockResolvedValueOnce(ok({ downloadedFiles: 1 }));
    await syncNow();
    await waitFor(() => expect(fake.resolvers).toHaveLength(2));
    await waitFor(() => expect(fake.resolvers[1]!.dispose).toHaveBeenCalled());

    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(fake.resolvers).toHaveLength(3));
  });

  it("zeigt Hinweise nacheinander statt sie zu überschreiben", async () => {
    fake.engine.sync
      .mockResolvedValueOnce(ok({ dropped: [{ id: "r1", reason: "changed-elsewhere", question: "Frage B" }] }))
      .mockResolvedValueOnce(ok({ dropped: [{ id: "r2", reason: "card-not-found", question: "Frage A" }] }));
    renderApp(storeWith());
    expect(await screen.findByText("1 Karte war schon am Mac gelernt, Handy-Bewertung verworfen")).toBeTruthy();
    await syncNow();
    const weiter = await screen.findByRole("button", { name: "Weiter (1)" });
    expect(screen.getByText("1 Karte war schon am Mac gelernt, Handy-Bewertung verworfen")).toBeTruthy();
    fireEvent.click(weiter);
    expect(await screen.findByText("1 Karte wurde am Mac geändert oder gelöscht, Handy-Bewertung verworfen")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("der Platz der Statuszeile ist ein Live-Bereich, auch solange er leer ist", async () => {
    renderApp(storeWith());
    await onHome();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("startet sync() bei online", async () => {
    renderApp(storeWith());
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(2));
  });

  it("lädt nach erfolgreichem Refresh eingebettete Bilder im Hintergrund vor", async () => {
    const files: StoredFile[] = [
      { path: "B/Karten.md", sha: "x", text: "#flashcards/bilder\n\nWas zeigt ![[a.png]]?::![[b.png|200]]\n" },
    ];
    renderApp(storeWith({ files }));
    await waitFor(() => expect(fake.resolvers).toHaveLength(1));
    const prefetch = fake.resolvers[0]!;
    await waitFor(() => expect(prefetch).toHaveBeenCalledWith("a.png", "B/Karten.md"));
    await waitFor(() => expect(prefetch).toHaveBeenCalledWith("b.png", "B/Karten.md"));
    await waitFor(() => expect(prefetch.dispose).toHaveBeenCalled());
  });

  it("lädt offline keine Bilder vor", async () => {
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
    const files: StoredFile[] = [{ path: "B/Karten.md", sha: "x", text: "#flashcards/bilder\n\n![[a.png]]::b\n" }];
    renderApp(storeWith({ files }));
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    for (const r of fake.resolvers) expect(r).not.toHaveBeenCalled();
  });
});
