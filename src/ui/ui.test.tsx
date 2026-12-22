// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "../core/clock";
import { parseNote } from "../core/parser";
import { buildDeckTree } from "../core/session";
import { parseSettings } from "../core/settings";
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

function renderApp(store: Store, extra: { standalone?: boolean; uploadDelayMs?: number } = {}) {
  return render(
    <App
      store={store}
      backend={fake.backend}
      clock={clock}
      standalone={extra.standalone ?? true}
      uploadDelayMs={extra.uploadDelayMs ?? 20}
      rng={() => 0}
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

let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  clock = new TestClock(`${TODAY}T10:00:00`);
  fake = fakeBackend();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
  // A phone: no mouse, animations on.
  window.matchMedia = ((query: string) => ({ matches: false, media: query })) as unknown as typeof window.matchMedia;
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
    expect(await screen.findByText("Alle")).toBeTruthy();
  });
});

describe("Anderes Repo", () => {
  const queue = [queuedReview("Fach/Karten.md", "Frage B::Antwort Frage B")];

  async function changeTo(repo: string) {
    fireEvent.click(await screen.findByRole("button", { name: "Zugang ändern" }));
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
    expect(await screen.findByRole("button", { name: /^Alle/ })).toBeTruthy();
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

describe("Stapel", () => {
  it("zeigen die Zahlen aus buildDeckTree und die Zeile „Alle“", async () => {
    renderApp(storeWith());
    const s = parseSettings("{}").settings;
    const tree = buildDeckTree(
      FILES.map((f) => parseNote(f.path, f.text, s)),
      TODAY,
    );
    const top = tree[0]!;
    expect(top.name).toBe("flashcards");
    const row = await screen.findByRole("button", { name: new RegExp(`^${top.name}`) });
    expect(row.textContent).toContain(`${top.due} fällig · ${top.new} neu`);
    for (const child of top.children) {
      const childRow = screen.getByRole("button", { name: new RegExp(`^${child.name}`) });
      expect(childRow.textContent).toContain(`${child.due} fällig · ${child.new} neu`);
    }
    const all = screen.getByRole("button", { name: /^Alle/ });
    expect(all.textContent).toContain("1 fällig · 2 neu");
  });

  it("erinnern unten daran, vor dem Lernen am Mac zu pullen", async () => {
    renderApp(storeWith());
    expect(await screen.findByText("Vor dem Lernen am Mac in Obsidian Pull ausführen.")).toBeTruthy();
  });

  it("rechnen die Warteschlange ein (noch nicht hochgeladene Bewertungen überleben einen Neustart)", async () => {
    const queue = [queuedReview("Fach/Karten.md", "Frage B::Antwort Frage B", { seenComment: "<!--SR:!2026-12-10,3,250-->" })];
    renderApp(storeWith({ queue }));
    const row = await screen.findByRole("button", { name: /^fach/ });
    expect(row.textContent).toContain("0 fällig · 1 neu");
  });

  it("zeigen bei falschem Algorithmus die Warnung des Plugins", async () => {
    const meta: Meta = { settingsJson: JSON.stringify({ settings: { algorithm: "FSRS" } }) };
    renderApp(storeWith({ meta }));
    expect(
      await screen.findByText("Dein Plugin nutzt FSRS. Die App unterstützt nur SM-2-OSR und schreibt keinen Lernstand."),
    ).toBeTruthy();
  });
});

async function openDeck(name: RegExp) {
  fireEvent.click(await screen.findByRole("button", { name }));
}

describe("Lernen", () => {
  it("Karte antippen → Antwort sichtbar → Gut → genau ein enqueue → nächste Karte", async () => {
    const store = storeWith();
    renderApp(store);
    await openDeck(/^fach/);

    // Due cards come before new ones.
    expect(await screen.findByText("Frage B")).toBeTruthy();
    expect(screen.getByText("Noch 1 fällig · 1 neu")).toBeTruthy();
    expect(screen.queryByText("Antwort Frage B")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Gut/ })).toBeNull();

    fireEvent.click(screen.getByText("Frage B"));
    expect(await screen.findByText("Antwort Frage B")).toBeTruthy();
    // Basic card: front, separator, back.
    expect(document.querySelector(".karte hr")).not.toBeNull();
    const labels = screen.getAllByRole("button", { name: /^(Nochmal|Schwer|Gut|Einfach)/ }).map((b) => b.textContent);
    expect(labels.map((l) => l!.replace(/\d.*$/, ""))).toEqual(["Nochmal", "Schwer", "Gut", "Einfach"]);

    fireEvent.click(screen.getByRole("button", { name: /^Gut/ }));
    expect(await screen.findByText("Frage A")).toBeTruthy();
    expect(store.enqueue).toHaveBeenCalledTimes(1);
    const review = (store.enqueue as ReturnType<typeof vi.fn>).mock.calls[0]![0] as PendingReview;
    expect(review.path).toBe("Fach/Karten.md");
    expect(review.questionText).toBe("Frage B::Antwort Frage B");
    expect(screen.getByText("Noch 0 fällig · 1 neu")).toBeTruthy();
  });

  it("Bewertungsknöpfe nennen das Intervall in Worten", async () => {
    renderApp(storeWith({ files: [{ path: "N.md", sha: "n", text: note("neu", card("Neue Frage")) }] }));
    await openDeck(/^neu/);
    fireEvent.click(await screen.findByRole("button", { name: "Karte antippen" }));
    expect(await screen.findByRole("button", { name: "Nochmal, 1 Minute" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Schwer, 1 Tag" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Gut, 3 Tage" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Einfach, 4 Tage" })).toBeTruthy();
  });

  it("der Fokus geht nach dem Aufdecken und dem Bewerten auf die Karte, am Ende auf „Zurück“", async () => {
    renderApp(storeWith());
    await openDeck(/^fach/);
    fireEvent.click(await screen.findByRole("button", { name: "Karte antippen" }));
    await waitFor(() => expect(document.activeElement?.classList.contains("karten-blatt")).toBe(true));
    (document.activeElement as HTMLElement).blur();
    fireEvent.click(screen.getByRole("button", { name: /^Gut/ }));
    await screen.findByText("Frage A");
    await waitFor(() => expect(document.activeElement?.classList.contains("karten-blatt")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Karte antippen" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Gut/ }));
    const done = await screen.findByRole("button", { name: "Zurück zu den Stapeln" });
    await waitFor(() => expect(document.activeElement).toBe(done));
  });

  it("zeigt über der Karte den Kontext wie das Plugin (Notiz > Überschriften)", async () => {
    const text = "#flashcards/kontext\n\n# Kapitel\n## [[Ziel|Alias]]\n\nFrage K::Antwort K\n";
    renderApp(storeWith({ files: [{ path: "Ordner/Meine Notiz.md", sha: "k", text }] }));
    await openDeck(/^kontext/);
    expect(await screen.findByText("Meine Notiz > Kapitel > Alias")).toBeTruthy();
  });

  it("zeigt keinen Kontext ohne showContextInCards", async () => {
    const meta: Meta = { settingsJson: JSON.stringify({ settings: { showContextInCards: false } }) };
    const text = "#flashcards/kontext\n\n# Kapitel\n\nFrage K::Antwort K\n";
    renderApp(storeWith({ meta, files: [{ path: "Meine Notiz.md", sha: "k", text }] }));
    await openDeck(/^kontext/);
    await screen.findByText("Frage K");
    expect(document.querySelector(".karten-kontext")).toBeNull();
  });

  it("schlägt das Speichern einer Bewertung fehl, endet die Sitzung mit Hinweis", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const store = storeWith();
    store.enqueue = vi.fn(async () => {
      throw new Error("voll");
    });
    renderApp(store);
    await openDeck(/^fach/);
    fireEvent.click(await screen.findByRole("button", { name: "Karte antippen" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Gut/ }));
    expect(await screen.findByText(/Bewertung konnte auf diesem Gerät nicht gespeichert werden/)).toBeTruthy();
    expect(await screen.findByRole("button", { name: /^Alle/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Karte antippen" })).toBeNull();
  });

  it("zeigt Intervalle unter den Knöpfen nur mit showIntervalInReviewButtons", async () => {
    const meta: Meta = { settingsJson: JSON.stringify({ settings: { showIntervalInReviewButtons: false, flashcardGoodText: "Passt" } }) };
    renderApp(storeWith({ meta }));
    await openDeck(/^fach/);
    fireEvent.click(await screen.findByRole("button", { name: "Karte antippen" }));
    const good = await screen.findByRole("button", { name: "Passt" });
    expect(good.textContent).toBe("Passt");
  });

  it("Lückentext: erst die verdeckte Vorderseite, dann nur die Rückseite", async () => {
    const files: StoredFile[] = [{ path: "L.md", sha: "l", text: "#flashcards/luecke\n\nDie Hauptstadt ist ==Berlin==.\n" }];
    renderApp(storeWith({ files }));
    await openDeck(/^luecke/);
    await screen.findByText("Karte antippen");
    const karte = document.querySelector(".karte")!;
    expect(karte.textContent).toContain("[...]");
    expect(karte.textContent).not.toContain("Berlin");
    fireEvent.click(screen.getByRole("button", { name: "Karte antippen" }));
    await waitFor(() => expect(document.querySelector(".karte")!.textContent).toContain("Berlin"));
    expect(document.querySelector(".karte")!.textContent).not.toContain("[...]");
    expect(document.querySelector(".karte hr")).toBeNull();
  });

  it("eine Sync-Anzeige zeichnet die Karte nicht neu (geöffnete Callouts bleiben offen)", async () => {
    const files: StoredFile[] = [
      { path: "C.md", sha: "c", text: "#flashcards/callout\n\nFrage?\n?\nKurz\n> [!abstract]- Details\n> mehr\n" },
    ];
    renderApp(storeWith({ files }));
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(1));
    await openDeck(/^callout/);
    fireEvent.click(await screen.findByRole("button", { name: "Karte antippen" }));
    await waitFor(() => expect(document.querySelector(".karte details")).not.toBeNull());
    const details = document.querySelector(".karte details") as HTMLDetailsElement;
    details.open = true;
    fireEvent.click(screen.getByRole("button", { name: /alles hochgeladen/ }));
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(2));
    await screen.findByRole("button", { name: /alles hochgeladen/ });
    expect(document.querySelector(".karte details")).toBe(details);
    expect(details.open).toBe(true);
  });

  it("„Zurück“ führt zu den Stapeln und gibt die Bilder frei", async () => {
    renderApp(storeWith({ files: [{ path: "B/K.md", sha: "k", text: "#flashcards/bilder\n\nBild ![[a.png]]::Antwort\n" }] }));
    // The background prefetch makes the first resolver, the session the second.
    await waitFor(() => expect(fake.resolvers[0]?.dispose).toHaveBeenCalled());
    await openDeck(/^bilder/);
    await screen.findByText("Karte antippen");
    expect(fake.resolvers).toHaveLength(2);
    const session = fake.resolvers[1]!;
    await waitFor(() => expect(session).toHaveBeenCalledWith("a.png", "B/K.md"));
    expect(session.dispose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Zurück/ }));
    expect(await screen.findByRole("button", { name: /^Alle/ })).toBeTruthy();
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it("nach Mitternacht endet die Sitzung und die Stapel werden neu gezählt", async () => {
    renderApp(storeWith());
    await openDeck(/^fach/);
    fireEvent.click(await screen.findByRole("button", { name: "Karte antippen" }));
    clock.set("2026-12-18T00:05:00");
    fireEvent.click(await screen.findByRole("button", { name: /^Gut/ }));
    expect(await screen.findByText(/Neuer Tag/)).toBeTruthy();
    const row = await screen.findByRole("button", { name: /^fach/ });
    // Frage B is in the queue now (due later), Frage A is new.
    expect(row.textContent).toContain("0 fällig · 1 neu");
  });

  it("sperrt das Bewerten bei writeBlocked", async () => {
    fake.engine.sync.mockResolvedValue(ok({ writeBlocked: ["Dein Plugin nutzt FSRS. Die App unterstützt nur SM-2-OSR und schreibt keinen Lernstand."] }));
    renderApp(storeWith());
    expect(await screen.findByText(/Dein Plugin nutzt FSRS/)).toBeTruthy();
    await openDeck(/^fach/);
    fireEvent.click(await screen.findByRole("button", { name: "Karte antippen" }));
    const good = await screen.findByRole("button", { name: /^Gut/ });
    expect((good as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("Antippen und Wischen", () => {
  const sheet = () => document.querySelector<HTMLElement>(".karten-blatt")!;
  const stack = () => document.querySelector<HTMLElement>(".stapel")!;

  /** One finger from (200, 300) by dx/dy. jsdom has no layout: the card is 0 px wide, so its width is set. */
  function drag(dx: number, dy = 0, end: "touchEnd" | "touchCancel" | null = "touchEnd") {
    Object.defineProperty(sheet(), "clientWidth", { configurable: true, value: 360 });
    const at = (share: number) => ({ touches: [{ clientX: 200 + dx * share, clientY: 300 + dy * share }] });
    fireEvent.touchStart(sheet(), at(0));
    for (const share of [0.25, 0.5, 0.75, 1]) fireEvent.touchMove(sheet(), at(share));
    if (end) fireEvent[end](sheet(), { touches: [] });
  }

  async function open(store: Store) {
    renderApp(store);
    await openDeck(/^fach/);
    await screen.findByText("Frage B");
  }
  const enqueued = (store: Store) => (store.enqueue as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as PendingReview);

  it("nach rechts wischen wertet Gut, genau einmal, und bringt die nächste Karte", async () => {
    const store = storeWith();
    await open(store);
    fireEvent.click(sheet());
    await screen.findByText("Antwort Frage B");
    drag(200);
    expect(stack().dataset.wisch).toBe("right");
    // A button pressed while the card is still leaving must not rate a second time.
    fireEvent.click(screen.getByRole("button", { name: /^Einfach/ }));
    expect(await screen.findByText("Frage A")).toBeTruthy();
    expect(screen.queryByText("Antwort Frage A")).toBeNull();
    expect(sheet().style.transform).toBe("");
    expect(stack().dataset.wisch).toBeUndefined();
    const [swiped, ...more] = enqueued(store);
    expect(more).toHaveLength(0);

    // The same card rated with the button gives the same schedule.
    cleanup();
    const other = storeWith();
    await open(other);
    fireEvent.click(sheet());
    fireEvent.click(await screen.findByRole("button", { name: /^Gut/ }));
    await waitFor(() => expect(other.enqueue).toHaveBeenCalledTimes(1));
    expect(swiped!.newSchedule).toEqual(enqueued(other)[0]!.newSchedule);
  });

  it("nach links wischen wertet Nochmal", async () => {
    const store = storeWith();
    await open(store);
    fireEvent.click(sheet());
    await screen.findByText("Antwort Frage B");
    drag(-200);
    expect(stack().dataset.wisch).toBe("left");
    await waitFor(() => expect(store.enqueue).toHaveBeenCalledTimes(1));

    cleanup();
    const other = storeWith();
    await open(other);
    fireEvent.click(sheet());
    fireEvent.click(await screen.findByRole("button", { name: /^Nochmal/ }));
    await waitFor(() => expect(other.enqueue).toHaveBeenCalledTimes(1));
    expect(enqueued(store)[0]!.newSchedule).toEqual(enqueued(other)[0]!.newSchedule);
  });

  it("wertet nicht: Vorderseite, senkrecht, abgebrochen", async () => {
    const store = storeWith();
    await open(store);
    drag(200);
    expect(stack().dataset.wisch).toBeUndefined();
    expect(sheet().style.transform).toBe("");
    fireEvent.click(sheet());
    await screen.findByText("Antwort Frage B");
    drag(10, 200);
    drag(200, 0, "touchCancel");
    await new Promise((r) => setTimeout(r, 300));
    expect(store.enqueue).not.toHaveBeenCalled();
    expect(screen.getByText("Antwort Frage B")).toBeTruthy();
    expect(stack().dataset.wisch).toBeUndefined();
  });

  it("wertet nicht, wenn das Bewerten gesperrt ist", async () => {
    fake.engine.sync.mockResolvedValue(ok({ writeBlocked: ["Gesperrt."] }));
    const store = storeWith();
    renderApp(store);
    await screen.findByText("Gesperrt.");
    await openDeck(/^fach/);
    fireEvent.click(await screen.findByText("Frage B"));
    await screen.findByText("Antwort Frage B");
    drag(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(store.enqueue).not.toHaveBeenCalled();
    expect(sheet().style.transform).toBe("");
  });

  it("„Zurück“ oder Wegschalten direkt nach dem Wischen verliert die Bewertung nicht", async () => {
    for (const leave of [
      () => fireEvent.click(screen.getByRole("button", { name: "Zurück" })),
      () => {
        visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        visibility = "visible";
      },
    ]) {
      const store = storeWith();
      await open(store);
      fireEvent.click(sheet());
      await screen.findByText("Antwort Frage B");
      drag(200);
      expect(store.enqueue).not.toHaveBeenCalled();
      leave();
      expect(store.enqueue).toHaveBeenCalledTimes(1);
      await new Promise((r) => setTimeout(r, 300));
      expect(store.enqueue).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("Tippen auf Details klappt sie auf und wertet oder dreht nichts", async () => {
    const text = "#flashcards/callout\n\nFrage?\n> [!tip]- Hinweis\n> mehr\n?\nKurz\n";
    renderApp(storeWith({ files: [{ path: "C.md", sha: "c", text }] }));
    await openDeck(/^callout/);
    await waitFor(() => expect(document.querySelector(".karte summary")).not.toBeNull());
    fireEvent.click(document.querySelector(".karte summary")!);
    expect(screen.getByRole("button", { name: "Karte antippen" })).toBeTruthy();
    expect(screen.queryByText("Kurz")).toBeNull();
  });
});

describe("Synchronisieren", () => {
  it("SyncBar zeigt „↑ 1 nicht hochgeladen“", async () => {
    const queue = [queuedReview("Fach/Karten.md", "Frage B::Antwort Frage B", { seenComment: "<!--SR:!2026-12-10,3,250-->" })];
    renderApp(storeWith({ queue }));
    expect(await screen.findByText("↑ 1 nicht hochgeladen")).toBeTruthy();
  });

  it("SyncBar zeigt „✓ alles hochgeladen“ und startet beim Tippen sync()", async () => {
    renderApp(storeWith());
    const bar = await screen.findByRole("button", { name: /alles hochgeladen/ });
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(1));
    fireEvent.click(bar);
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(2));
  });

  it("ein Fehler zu einer Datei nennt in der Statuszeile ihren Namen", async () => {
    const error = new GitHubError("Fach/Karten.md: im Repo vorhanden, aber ohne lesbaren Text", 0, "other", "Fach/Karten.md");
    fake.engine.sync.mockResolvedValue(ok({ error }));
    renderApp(storeWith());
    expect(
      await screen.findByText("Sync fehlgeschlagen: Karten.md nicht lesbar, tippen für neuen Versuch"),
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
    expect(store.removeFromQueue).not.toHaveBeenCalled();
    expect(await store.queue()).toHaveLength(1);
  });

  it.each([
    ["not-found", 404, "Repo nicht gefunden oder Schlüssel ohne Zugriff"],
    ["network", 0, "offline"],
    ["rate-limit", 403, "GitHub-Limit erreicht, später erneut"],
  ] as const)("Fehler %s → „%s“", async (kind, status, text) => {
    fake.engine.sync.mockResolvedValue(ok({ error: new GitHubError("x", status, kind) }));
    renderApp(storeWith());
    expect(await screen.findByText(new RegExp(text))).toBeTruthy();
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
    await openDeck(/^fach/);
    fireEvent.click(await screen.findByRole("button", { name: "Karte antippen" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Gut/ }));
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
    const bar = await screen.findByRole("button", { name: /Synchronisiere/ });
    fireEvent.click(bar);
    fireEvent.click(bar);
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    finish();
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(2));
    await screen.findByRole("button", { name: /alles hochgeladen/ });
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.engine.sync).toHaveBeenCalledTimes(2);
  });

  it("ruft während der Einrichtung nichts an der alten Engine auf", async () => {
    renderApp(storeWith());
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("button", { name: "Zugang ändern" }));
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
    fireEvent.click(await screen.findByRole("button", { name: "Zugang ändern" }));
    fireEvent.input(await screen.findByLabelText("Zugangsschlüssel"), { target: { value: "neu" } });
    fireEvent.click(screen.getByRole("button", { name: "Verbinden" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.gh.headCommit).not.toHaveBeenCalled();
    finish();
    await waitFor(() => expect(fake.gh.headCommit).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fake.engine.refresh).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("button", { name: /^Alle/ })).toBeTruthy();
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
      fireEvent.click(await screen.findByRole("button", { name: /alles hochgeladen|offline/ }));
      await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(calls));
      await new Promise((r) => setTimeout(r, 10));
      expect(screen.getByText(blocked)).toBeTruthy();
    }
    fireEvent.click(await screen.findByRole("button", { name: /offline/ }));
    await waitFor(() => expect(screen.queryByText(blocked)).toBeNull());
  });

  it("lädt Bilder nur beim Start, nach neuen Dateien oder nach dem Wiederverbinden vor", async () => {
    const files: StoredFile[] = [{ path: "B/Karten.md", sha: "x", text: "#flashcards/bilder\n\n![[a.png]]::b\n" }];
    renderApp(storeWith({ files }));
    await waitFor(() => expect(fake.resolvers[0]?.dispose).toHaveBeenCalled());
    const bar = await screen.findByRole("button", { name: /alles hochgeladen/ });
    fireEvent.click(bar);
    await waitFor(() => expect(fake.engine.sync).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.resolvers).toHaveLength(1);

    fake.engine.sync.mockResolvedValueOnce(ok({ downloadedFiles: 1 }));
    fireEvent.click(await screen.findByRole("button", { name: /alles hochgeladen/ }));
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
    fireEvent.click(screen.getByRole("button", { name: /alles hochgeladen/ }));
    const weiter = await screen.findByRole("button", { name: "Weiter (1)" });
    expect(screen.getByText("1 Karte war schon am Mac gelernt, Handy-Bewertung verworfen")).toBeTruthy();
    fireEvent.click(weiter);
    expect(await screen.findByText("1 Karte wurde am Mac geändert oder gelöscht, Handy-Bewertung verworfen")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("die Statuszeile ist ein Live-Bereich, der Knopf selbst nicht", async () => {
    renderApp(storeWith());
    const status = await screen.findByRole("status");
    expect(status.tagName).toBe("SPAN");
    expect(status.closest("button")!.getAttribute("role")).toBeNull();
    expect(status.closest("button")!.hasAttribute("aria-live")).toBe(false);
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

describe("SyncBar beim Lernen", () => {
  it("bleibt sichtbar", async () => {
    renderApp(storeWith());
    await openDeck(/^fach/);
    await screen.findByText("Frage B");
    const banner = screen.getByRole("status");
    expect(within(banner).getByText(/hochgeladen|Synchronisiere/)).toBeTruthy();
  });
});
