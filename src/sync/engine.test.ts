import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { PendingReview } from "../core/writer";
import { GitHubError, type GitHub, type RepoRef, type TreeEntry } from "./github";
import { SETTINGS_PATH, SyncEngine, isExcludedPath } from "./engine";
import { gitBlobSha } from "./gitsha";
import { openStore, type Store } from "./store";

// --- In-memory GitHub -------------------------------------------------------------------

type Content = string | Uint8Array;
type Commit = { sha: string; treeSha: string; files: Map<string, Content>; parent: string | null; message: string };
type RefFault = "network" | "network-after-move" | "conflict";

const sha1 = (data: string | Uint8Array) => createHash("sha1").update(data).digest("hex");
const bytesOf = (c: Content) => (typeof c === "string" ? new TextEncoder().encode(c) : c);
/** Git's blob SHA, so equal content gives an equal SHA like on GitHub. */
const blobSha = (c: Content) => {
  const b = bytesOf(c);
  return sha1(Buffer.concat([Buffer.from(`blob ${b.length}\0`), Buffer.from(b)]));
};

/**
 * A repo that really applies commits. Records every call; faults can be injected per call.
 * `commitFiles` follows GitHub: tree, commit, then a fast-forward-only ref update.
 */
class FakeGitHub implements GitHub {
  private commits = new Map<string, Commit>();
  private counter = 0;
  ref: string;
  calls = {
    headCommit: 0,
    tree: [] as string[],
    texts: [] as Array<{ commit: string; paths: string[] }>,
    commitFiles: [] as Array<{ parent: string; files: Map<string, string>; message: string }>,
  };
  /** Faults for the ref update, one per commitFiles call (undefined = success). */
  refFaults: Array<RefFault | undefined> = [];
  /** Thrown by commitFiles before anything is created. */
  commitError: GitHubError | null = null;
  headError: GitHubError | null = null;
  /** Thrown by texts on the n-th call (1-based). */
  textsErrorOnCall: { call: number; error: GitHubError } | null = null;
  /** Paths texts() leaves out although they are in the tree. */
  hiddenTexts = new Set<string>();
  /** Runs inside commitFiles before the ref update, e.g. a commit from the Mac. */
  beforeRefUpdate: (() => void) | null = null;
  /** Commits that moved the branch through commitFiles. */
  landed: Commit[] = [];

  constructor(files: Record<string, Content>) {
    this.ref = this.addCommit(new Map(Object.entries(files)), null, "init").sha;
  }

  private addCommit(files: Map<string, Content>, parent: string | null, message: string): Commit {
    const listing = [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, c]) => `${p}:${blobSha(c)}`).join("\n");
    const treeSha = sha1(`tree ${listing}`);
    const sha = sha1(`commit ${treeSha} ${parent} ${message} ${++this.counter}`);
    const commit = { sha, treeSha, files, parent, message };
    this.commits.set(sha, commit);
    return commit;
  }

  get head(): Commit {
    return this.commits.get(this.ref)!;
  }

  file(path: string): string | undefined {
    const c = this.head.files.get(path);
    return typeof c === "string" ? c : undefined;
  }

  /** A commit from elsewhere (the Mac): change or delete files and move the branch. */
  push(changes: Record<string, Content | null>) {
    const files = new Map(this.head.files);
    for (const [p, c] of Object.entries(changes)) {
      if (c === null) files.delete(p);
      else files.set(p, c);
    }
    this.ref = this.addCommit(files, this.ref, "vault backup").sha;
  }

  allTextPaths(): string[] {
    return this.calls.texts.flatMap((t) => t.paths);
  }

  async headCommit(_r: RepoRef) {
    this.calls.headCommit++;
    if (this.headError) throw this.headError;
    return { commitSha: this.ref, treeSha: this.head.treeSha };
  }

  async tree(_r: RepoRef, treeSha: string): Promise<TreeEntry[]> {
    this.calls.tree.push(treeSha);
    const commit = [...this.commits.values()].find((c) => c.treeSha === treeSha);
    if (!commit) throw new GitHubError("tree not found", 404, "not-found");
    const entries: TreeEntry[] = [];
    const dirs = new Set<string>();
    for (const [path, content] of commit.files) {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
      entries.push({ path, sha: blobSha(content), type: "blob", size: bytesOf(content).length });
    }
    for (const d of dirs) entries.push({ path: d, sha: sha1(`dir ${d}`), type: "tree" });
    return entries;
  }

  async texts(_r: RepoRef, commitSha: string, paths: string[]) {
    this.calls.texts.push({ commit: commitSha, paths: [...paths] });
    const n = this.calls.texts.length;
    if (this.textsErrorOnCall && this.textsErrorOnCall.call === n) throw this.textsErrorOnCall.error;
    const commit = this.commits.get(commitSha);
    if (!commit) throw new GitHubError("commit not found", 404, "not-found");
    const result = new Map<string, string>();
    for (const p of paths) {
      const c = commit.files.get(p);
      if (typeof c === "string" && !this.hiddenTexts.has(p)) result.set(p, c);
    }
    return result;
  }

  async blob(): Promise<Blob> {
    throw new Error("not used");
  }

  async commitFiles(_r: RepoRef, parentSha: string, baseTreeSha: string, files: Map<string, string>, message: string) {
    this.calls.commitFiles.push({ parent: parentSha, files: new Map(files), message });
    if (this.commitError) throw this.commitError;
    const base = [...this.commits.values()].find((c) => c.treeSha === baseTreeSha);
    if (!base) throw new GitHubError("base tree not found", 404, "not-found");
    const merged = new Map(base.files);
    for (const [p, c] of files) merged.set(p, c);
    const commit = this.addCommit(merged, parentSha, message);
    this.beforeRefUpdate?.();
    this.beforeRefUpdate = null;
    const fault = this.refFaults.shift();
    if (fault === "network") throw new GitHubError("PATCH ref: network error", 0, "network");
    if (fault === "conflict" || this.ref !== parentSha) {
      throw new GitHubError("PATCH ref → 422: Update is not a fast forward", 422, "conflict");
    }
    this.ref = commit.sha;
    this.landed.push(commit);
    if (fault === "network-after-move") throw new GitHubError("PATCH ref: network error", 0, "network");
    return commit.sha;
  }
}

// --- Synthetic vault ----------------------------------------------------------------------

const REPO: RepoRef = { owner: "beispiel", repo: "notizen", branch: "main" };
const SETTINGS = JSON.stringify({ settings: { flashcardTags: ["#lernen"], baseEase: 250 } });

const PHYSIK = "Fächer/Physik/Karten.md";
const CHEMIE = "Fächer/Chemie/Karten.md";

const physik = [
  "---",
  "tags: [lernen/physik]",
  "---",
  "",
  "Kraft::Newton",
  "",
  "Energie::Joule",
  "<!--SR:!2026-12-18,2,250-->",
  "",
].join("\n");
const chemie = "#lernen\n\nWasser::H2O\n";

function vault(): Record<string, Content> {
  return {
    [SETTINGS_PATH]: SETTINGS,
    ".obsidian/app.json": "{}",
    [PHYSIK]: physik,
    [CHEMIE]: chemie,
    // Markdown without a card tag (#flashcards is not in flashcardTags here).
    "Fächer/Physik/_Übersicht.md": "---\ntags: [flashcards]\n---\n# Physik\n",
    "Dashboard.md": "# Start\n",
    // Excluded paths, even with a card tag.
    "Material/x.md": "#lernen\n\nA::B\n",
    "Bereich/Fach/Material/notiz.md": "#lernen\n\nK::L\n",
    "Fach/Abschriften/y.md": "#lernen\n\nC::D\n",
    "Fach/Skizze Kraft.excalidraw.md": "#lernen\n\nE::F\n",
    ".trash/alt.md": "#lernen\n\nG::H\n",
    "_System/Exporte/export.md": "#lernen\n\nI::J\n",
    // Non-Markdown files.
    "Fächer/Physik/Bilder/kraft.png": new Uint8Array([137, 80, 78, 71, 1]),
    "Anhang/kraft.png": new Uint8Array([137, 80, 78, 71, 2]),
    "Material/Skript.pdf": new Uint8Array([37, 80, 68, 70]),
  };
}

let dbCounter = 0;
let store: Store;

beforeEach(async () => {
  store = await openStore(`karteikarten-test-${++dbCounter}`);
  await store.setConfig({ repo: REPO, token: "test-token" });
});

const review = (over: Partial<PendingReview> & Pick<PendingReview, "id" | "path" | "questionText">): PendingReview => ({
  cardIndex: 0,
  seenComment: null,
  newSchedule: { due: "2026-12-20", interval: 3, ease: 250 },
  reviewedAt: "2026-12-17T10:00:00.000Z",
  ...over,
});

const r1 = () =>
  review({ id: "r1", path: PHYSIK, questionText: "Kraft::Newton", reviewedAt: "2026-12-17T10:00:01.000Z" });
const r2 = () =>
  review({
    id: "r2",
    path: PHYSIK,
    questionText: "Energie::Joule",
    seenComment: "<!--SR:!2026-12-18,2,250-->",
    newSchedule: { due: "2026-12-25", interval: 7, ease: 270 },
    reviewedAt: "2026-12-17T10:00:02.000Z",
  });
const r3 = () =>
  review({
    id: "r3",
    path: CHEMIE,
    questionText: "Wasser::H2O",
    newSchedule: { due: "2026-12-19", interval: 2, ease: 250 },
    reviewedAt: "2026-12-17T10:00:03.000Z",
  });

const physikAfter = [
  "---",
  "tags: [lernen/physik]",
  "---",
  "",
  "Kraft::Newton",
  "<!--SR:!2026-12-20,3,250-->",
  "",
  "Energie::Joule",
  "<!--SR:!2026-12-25,7,270-->",
  "",
].join("\n");
const chemieAfter = "#lernen\n\nWasser::H2O\n<!--SR:!2026-12-19,2,250-->\n";

async function enqueueAll(...reviews: PendingReview[]) {
  for (const r of reviews) await store.enqueue(r);
}

const queueIds = async () => (await store.queue()).map((r) => r.id).sort();

// --- Store ----------------------------------------------------------------------------------

describe("Store", () => {
  it("keeps config, files, images, queue and meta", async () => {
    expect(await store.getConfig()).toEqual({ repo: REPO, token: "test-token" });

    await store.putFiles([
      { path: "a.md", sha: "1", text: "A" },
      { path: "b.md", sha: "2", text: "B" },
    ]);
    await store.putFiles([{ path: "a.md", sha: "3", text: "A2" }]);
    await store.deleteFiles(["b.md"]);
    expect(await store.files()).toEqual([{ path: "a.md", sha: "3", text: "A2" }]);

    expect(await store.image("x")).toBeNull();
    await store.putImage("x", new Blob([new Uint8Array([1, 2])], { type: "image/png" }));
    const img = await store.image("x");
    expect(img?.size).toBe(2);
    expect(img?.type).toBe("image/png");

    await enqueueAll(r3(), r1(), r2());
    expect((await store.queue()).map((r) => r.id)).toEqual(["r1", "r2", "r3"]); // reviewedAt order
    await store.removeFromQueue(["r2"]);
    expect(await queueIds()).toEqual(["r1", "r3"]);

    expect(await store.meta()).toEqual({});
    await store.setMeta({ headSha: "h1", lastSync: "t1" });
    await store.setMeta({ headSha: "h2" });
    expect(await store.meta()).toEqual({ headSha: "h2", lastSync: "t1" });
    await store.setMeta({ headSha: undefined });
    expect(await store.meta()).toEqual({ lastSync: "t1" });
  });

  it("isExcludedPath follows the global constraints", () => {
    for (const p of [
      "Material/x.md",
      "_System/Exporte/a.md",
      ".trash/a.md",
      ".obsidian/a.md",
      "Fach/Abschriften/y.md",
      "Abschriften/y.md",
      "Fach/Skizze.excalidraw.md",
      "Fach/Material/x.md",
      "Bereich/Fach/Material/Unterordner/x.md",
    ]) {
      expect(isExcludedPath(p), p).toBe(true);
    }
    for (const p of [
      "Fächer/Physik/Karten.md",
      "Fach/Materialien/x.md",
      "Fach/Material.md",
      "_System/Vorlagen/a.md",
      "Fach/Abschriften.md",
    ]) {
      expect(isExcludedPath(p), p).toBe(false);
    }
  });
});

// --- refresh ----------------------------------------------------------------------------------

describe("refresh", () => {
  it("loads only card files; excluded paths are never requested", async () => {
    const gh = new FakeGitHub(vault());
    const progress: Array<[number, number]> = [];
    const engine = new SyncEngine(store, gh, (done, total) => progress.push([done, total]));

    const report = await engine.refresh();
    expect(report.error).toBeUndefined();
    expect(report.downloadedFiles).toBe(2);

    const requested = gh.allTextPaths().sort();
    expect(requested).toEqual(
      [SETTINGS_PATH, PHYSIK, CHEMIE, "Fächer/Physik/_Übersicht.md", "Dashboard.md"].sort(),
    );
    for (const c of gh.calls.texts) expect(c.commit).toBe(gh.ref);

    const files = await store.files();
    expect(files.map((f) => f.path).sort()).toEqual([CHEMIE, PHYSIK]);
    expect(files.find((f) => f.path === PHYSIK)?.text).toBe(physik);

    const meta = await store.meta();
    expect(meta.headSha).toBe(gh.ref);
    expect(meta.settingsJson).toBe(SETTINGS);
    expect(meta.lastSync).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(meta.imageIndex).toEqual({
      "kraft.png": ["Anhang/kraft.png", "Fächer/Physik/Bilder/kraft.png"],
      "Skript.pdf": ["Material/Skript.pdf"],
    });
    expect(meta.imageShas?.["Anhang/kraft.png"]).toBe(blobSha(new Uint8Array([137, 80, 78, 71, 2])));

    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toEqual([4, 4]);
  });

  it("a second refresh without changes requests no texts", async () => {
    const gh = new FakeGitHub(vault());
    const engine = new SyncEngine(store, gh);
    await engine.refresh();
    const textCalls = gh.calls.texts.length;
    const report = await engine.refresh();
    expect(report.error).toBeUndefined();
    expect(report.downloadedFiles).toBe(0);
    expect(gh.calls.texts.length).toBe(textCalls);
  });

  it("after a commit elsewhere it loads only changed paths and drops removed or untagged files", async () => {
    const gh = new FakeGitHub(vault());
    const engine = new SyncEngine(store, gh);
    await engine.refresh();
    gh.calls.texts = [];

    const physikEdited = physik.replace("Newton", "Newton (N)");
    gh.push({
      [PHYSIK]: physikEdited,
      [CHEMIE]: null, // deleted
      "Fächer/Bio/Karten.md": "#lernen/bio\n\nZelle::Einheit\n", // new card file
      "Notiz.md": "neu ohne Tag\n", // new, no card file
    });
    const report = await engine.refresh();
    expect(report.error).toBeUndefined();
    expect(gh.allTextPaths().sort()).toEqual([PHYSIK, "Fächer/Bio/Karten.md", "Notiz.md"].sort());
    expect(report.downloadedFiles).toBe(2);

    const files = await store.files();
    expect(files.map((f) => f.path).sort()).toEqual(["Fächer/Bio/Karten.md", PHYSIK]);
    expect(files.find((f) => f.path === PHYSIK)?.text).toBe(physikEdited);

    // The card tag is removed: the file leaves the store.
    gh.calls.texts = [];
    gh.push({ [PHYSIK]: "keine Karten mehr\n" });
    await engine.refresh();
    expect(gh.allTextPaths()).toEqual([PHYSIK]);
    expect((await store.files()).map((f) => f.path)).toEqual(["Fächer/Bio/Karten.md"]);
  });

  it("a cut-off refresh keeps its finished chunks and resumes without loading them again", async () => {
    const files = vault();
    for (let i = 0; i < 120; i++) files[`Fächer/Viele/K${String(i).padStart(3, "0")}.md`] = `#lernen\n\nF${i}::A${i}\n`;
    const gh = new FakeGitHub(files);
    const engine = new SyncEngine(store, gh);

    // texts call 1 = data.json, 2 = first chunk, 3 = second chunk fails.
    gh.textsErrorOnCall = { call: 3, error: new GitHubError("network", 0, "network") };
    const first = await engine.refresh();
    expect(first.error?.kind).toBe("network");
    const meta = await store.meta();
    expect(meta.headSha).toBeUndefined();
    expect(meta.lastSync).toBeUndefined();
    const firstChunk = gh.calls.texts[1]!.paths;
    expect((await store.files()).length).toBeGreaterThan(0);

    gh.textsErrorOnCall = null;
    gh.calls.texts = [];
    const second = await engine.refresh();
    expect(second.error).toBeUndefined();
    const again = gh.allTextPaths().filter((p) => p !== SETTINGS_PATH);
    for (const p of firstChunk) expect(again).not.toContain(p);
    expect((await store.files()).length).toBe(122);
    expect((await store.meta()).headSha).toBe(gh.ref);
  });

  it("not-found from headCommit is a setup error and changes nothing", async () => {
    const gh = new FakeGitHub(vault());
    gh.headError = new GitHubError("GET ref → 404", 404, "not-found");
    const report = await new SyncEngine(store, gh).refresh();
    expect(report.error?.kind).toBe("not-found");
    expect(await store.files()).toEqual([]);
    expect(await store.meta()).toEqual({});
  });
});

// --- upload -----------------------------------------------------------------------------------

async function refreshed(files: Record<string, Content> = vault()) {
  const gh = new FakeGitHub(files);
  const engine = new SyncEngine(store, gh);
  await engine.refresh();
  gh.calls = { headCommit: 0, tree: [], texts: [], commitFiles: [] };
  return { gh, engine };
}

describe("upload", () => {
  it("3 reviews in 2 files make exactly one commit with 2 files, then the queue is empty", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r2(), r3());

    const report = await engine.upload();
    expect(report.error).toBeUndefined();
    expect(report.uploaded).toBe(3);
    expect(report.dropped).toEqual([]);

    expect(gh.calls.commitFiles).toHaveLength(1);
    const call = gh.calls.commitFiles[0]!;
    expect(call.message).toBe("Karteikarten (iPhone): 3 Wiederholungen");
    expect([...call.files.keys()].sort()).toEqual([CHEMIE, PHYSIK]);
    expect(gh.landed).toHaveLength(1);
    expect(gh.file(PHYSIK)).toBe(physikAfter);
    expect(gh.file(CHEMIE)).toBe(chemieAfter);
    // Untouched files stay as they were.
    expect(gh.file("Dashboard.md")).toBe("# Start\n");

    // Only the affected files (and the settings) were read, from the current head.
    expect(gh.allTextPaths().sort()).toEqual([CHEMIE, PHYSIK, SETTINGS_PATH].sort());
    expect(await store.queue()).toEqual([]);
    expect((await store.meta()).inflight).toBeUndefined();
  });

  it("Review Focus 1: a card edited in Obsidian is dropped as card-not-found, the rest goes up", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r2(), r3());
    gh.push({ [PHYSIK]: physik.replace("Kraft::Newton", "Kraft::Newton = kg·m/s²") });

    const report = await engine.upload();
    expect(report.error).toBeUndefined();
    expect(report.uploaded).toBe(2);
    expect(report.dropped).toEqual([{ id: "r1", reason: "card-not-found", question: "Kraft::Newton" }]);
    expect(gh.calls.commitFiles).toHaveLength(1);
    expect(gh.calls.commitFiles[0]!.message).toBe("Karteikarten (iPhone): 2 Wiederholungen");
    expect(gh.file(PHYSIK)).toBe(
      physik.replace("Kraft::Newton", "Kraft::Newton = kg·m/s²").replace("2026-12-18,2,250", "2026-12-25,7,270"),
    );
    expect(gh.file(CHEMIE)).toBe(chemieAfter);
    expect(await store.queue()).toEqual([]);
  });

  it("a card rated elsewhere is dropped as changed-elsewhere", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r2(), r3());
    const ratedOnMac = physik.replace("2026-12-18,2,250", "2026-12-21,4,250");
    gh.push({ [PHYSIK]: ratedOnMac });

    const report = await engine.upload();
    expect(report.uploaded).toBe(1);
    expect(report.dropped).toEqual([{ id: "r2", reason: "changed-elsewhere", question: "Energie::Joule" }]);
    expect(gh.calls.commitFiles).toHaveLength(1);
    expect([...gh.calls.commitFiles[0]!.files.keys()]).toEqual([CHEMIE]);
    expect(gh.file(PHYSIK)).toBe(ratedOnMac); // first writer wins
    expect(await store.queue()).toEqual([]);
  });

  it("Review Focus 2: auth error keeps the queue and reports the error", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r2(), r3());
    gh.commitError = new GitHubError("POST trees → 401", 401, "auth");

    const before = gh.ref;
    const report = await engine.upload();
    expect(report.error?.kind).toBe("auth");
    expect(report.uploaded).toBe(0);
    expect(await queueIds()).toEqual(["r1", "r2", "r3"]);
    expect(gh.ref).toBe(before);

    // New key: the queue goes up.
    gh.commitError = null;
    const next = await engine.upload();
    expect(next.uploaded).toBe(3);
    expect(gh.file(PHYSIK)).toBe(physikAfter);
    expect(await store.queue()).toEqual([]);
  });

  it("Review Focus 3: ref update fails without moving; the next upload makes exactly one commit", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r2(), r3());
    gh.refFaults = ["network"];

    const report = await engine.upload();
    expect(report.error?.kind).toBe("network");
    expect(gh.landed).toHaveLength(0);
    expect(await queueIds()).toEqual(["r1", "r2", "r3"]);

    gh.calls.commitFiles = [];
    const next = await engine.upload();
    expect(next.error).toBeUndefined();
    expect(next.uploaded).toBe(3);
    expect(next.dropped).toEqual([]);
    expect(gh.calls.commitFiles).toHaveLength(1);
    expect(gh.landed).toHaveLength(1);
    expect(gh.file(PHYSIK)).toBe(physikAfter); // each review applied exactly once
    expect(gh.file(CHEMIE)).toBe(chemieAfter);
    expect(await store.queue()).toEqual([]);
  });

  it("lost response: the ref moved but the answer never came; the next upload commits nothing", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r2(), r3());
    gh.refFaults = ["network-after-move"];

    const report = await engine.upload();
    expect(report.error?.kind).toBe("network");
    expect(gh.landed).toHaveLength(1);
    expect(await queueIds()).toEqual(["r1", "r2", "r3"]);
    expect(Object.keys((await store.meta()).inflight ?? {}).sort()).toEqual(["r1", "r2", "r3"]);

    gh.calls.commitFiles = [];
    const next = await engine.upload();
    expect(next.error).toBeUndefined();
    expect(gh.calls.commitFiles).toHaveLength(0);
    expect(next.uploaded).toBe(3);
    expect(next.dropped).toEqual([]);
    expect(await store.queue()).toEqual([]);
    expect((await store.meta()).inflight).toBeUndefined();
    expect(gh.file(PHYSIK)).toBe(physikAfter);
  });

  it("lost response, then a failing commit: the confirmed rating stays in the stored note", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r2());
    gh.refFaults = ["network-after-move"];
    await engine.upload();
    await enqueueAll(r3());
    gh.commitError = new GitHubError("POST trees → 500", 500, "other");

    expect((await engine.upload()).error).toBeDefined();
    expect(await queueIds()).toEqual(["r3"]);
    const texts = new Map((await store.files()).map((f) => [f.path, f.text]));
    expect(texts.get(PHYSIK)).toBe(gh.file(PHYSIK));
    expect(texts.get(PHYSIK)).not.toBe(physik);
    expect(texts.get(CHEMIE)).toBe(chemie);
  });

  it("lost response with two reviews of the same card: both count as uploaded", async () => {
    const { gh, engine } = await refreshed();
    const first = r1();
    const second = review({
      id: "r1b",
      path: PHYSIK,
      questionText: "Kraft::Newton",
      seenComment: "<!--SR:!2026-12-20,3,250-->",
      newSchedule: { due: "2026-12-27", interval: 7, ease: 270 },
      reviewedAt: "2026-12-17T11:00:00.000Z",
    });
    await enqueueAll(first, second);
    gh.refFaults = ["network-after-move"];
    await engine.upload();
    expect(gh.file(PHYSIK)).toContain("Kraft::Newton\n<!--SR:!2026-12-27,7,270-->");

    gh.calls.commitFiles = [];
    const next = await engine.upload();
    expect(gh.calls.commitFiles).toHaveLength(0);
    expect(next.uploaded).toBe(2);
    expect(next.dropped).toEqual([]);
    expect(await store.queue()).toEqual([]);
  });

  it("Review Focus 4: reviews of a deleted file are dropped, the rest goes up", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r2(), r3());
    gh.push({ [PHYSIK]: null });

    const report = await engine.upload();
    expect(report.error).toBeUndefined();
    expect(report.uploaded).toBe(1);
    expect(report.dropped.map((d) => [d.id, d.reason])).toEqual([
      ["r1", "card-not-found"],
      ["r2", "card-not-found"],
    ]);
    expect(gh.calls.commitFiles).toHaveLength(1);
    expect(gh.calls.commitFiles[0]!.message).toBe("Karteikarten (iPhone): 1 Wiederholungen");
    expect([...gh.calls.commitFiles[0]!.files.keys()]).toEqual([CHEMIE]);
    expect(gh.file(PHYSIK)).toBeUndefined();
    expect(gh.file(CHEMIE)).toBe(chemieAfter);
    expect(await store.queue()).toEqual([]);
  });

  it("conflict on the first ref update: reloads fresh text and succeeds with one commit", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r2(), r3());
    // The Mac commits a change to the same file while the upload runs.
    const macEdit = physik + "\nImpuls::kg·m/s\n";
    gh.beforeRefUpdate = () => gh.push({ [PHYSIK]: macEdit });

    const report = await engine.upload();
    expect(report.error).toBeUndefined();
    expect(report.uploaded).toBe(3);
    expect(gh.calls.commitFiles).toHaveLength(2);
    expect(gh.landed).toHaveLength(1);
    expect(gh.calls.commitFiles[1]!.parent).toBe(gh.landed[0]!.parent);
    // The Mac's edit survives; both reviews are applied once on top of it.
    expect(gh.file(PHYSIK)).toBe(physikAfter + "\nImpuls::kg·m/s\n");
    expect(gh.file(CHEMIE)).toBe(chemieAfter);
    // The second attempt read the files again at the new head.
    expect(gh.calls.texts.at(-1)!.commit).toBe(gh.landed[0]!.parent);
    expect(await store.queue()).toEqual([]);
  });

  it("gives up after 3 retries with a conflict error and keeps the queue", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r3());
    gh.refFaults = ["conflict", "conflict", "conflict", "conflict"];

    const report = await engine.upload();
    expect(report.error?.kind).toBe("conflict");
    expect(gh.calls.commitFiles).toHaveLength(4);
    expect(gh.landed).toHaveLength(0);
    expect(await queueIds()).toEqual(["r1", "r3"]);
  });

  it("an empty queue makes no GitHub calls", async () => {
    const { gh, engine } = await refreshed();
    const report = await engine.upload();
    expect(report).toEqual({ uploaded: 0, dropped: [], downloadedFiles: 0 });
    expect(gh.calls).toEqual({ headCommit: 0, tree: [], texts: [], commitFiles: [] });
  });

  it("when every review is dropped there is no commit, and the dropped ones leave the queue", async () => {
    const { gh, engine } = await refreshed();
    const long = "L".repeat(120);
    await enqueueAll(
      r2(),
      review({ id: "rx", path: CHEMIE, questionText: `${long}\nzweite Zeile`, reviewedAt: "2026-12-17T10:00:09.000Z" }),
    );
    gh.push({ [PHYSIK]: physik.replace("2026-12-18,2,250", "2026-12-21,4,250") });

    const report = await engine.upload();
    expect(report.error).toBeUndefined();
    expect(report.uploaded).toBe(0);
    expect(gh.calls.commitFiles).toHaveLength(0);
    expect(report.dropped).toEqual([
      { id: "r2", reason: "changed-elsewhere", question: "Energie::Joule" },
      { id: "rx", reason: "card-not-found", question: `${"L".repeat(79)}…` },
    ]);
    expect(await store.queue()).toEqual([]);
  });

  it("another algorithm in data.json blocks writing and keeps the queue", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r3());
    gh.push({ [SETTINGS_PATH]: JSON.stringify({ settings: { flashcardTags: ["#lernen"], algorithm: "FSRS" } }) });

    const report = await engine.upload();
    expect(report.error).toBeUndefined();
    expect(report.uploaded).toBe(0);
    expect(report.writeBlocked).toEqual([
      "Dein Plugin nutzt FSRS. Die App unterstützt nur SM-2-OSR und schreibt keinen Lernstand.",
    ]);
    expect(gh.calls.commitFiles).toHaveLength(0);
    expect(await queueIds()).toEqual(["r1", "r3"]);
  });

  it("not-found from headCommit is a setup error, never a deletion", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r3());
    gh.headError = new GitHubError("GET ref → 404", 404, "not-found");

    const report = await engine.upload();
    expect(report.error?.kind).toBe("not-found");
    expect(report.dropped).toEqual([]);
    expect(await queueIds()).toEqual(["r1", "r3"]);
  });

  it("a file in the tree without text is an error, not a deletion", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r3());
    gh.hiddenTexts.add(PHYSIK);

    const report = await engine.upload();
    expect(report.error).toBeInstanceOf(GitHubError);
    // The message and the error name the file, so the app can show it.
    expect(report.error?.message).toContain(PHYSIK);
    expect(report.error?.path).toBe(PHYSIK);
    expect(report.dropped).toEqual([]);
    expect(gh.calls.commitFiles).toHaveLength(0);
    expect(await queueIds()).toEqual(["r1", "r3"]);
  });

  it("never writes below an excluded path", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(review({ id: "rm", path: "Material/x.md", questionText: "A::B" }), r3());

    const report = await engine.upload();
    expect(report.uploaded).toBe(1);
    expect(report.dropped).toEqual([{ id: "rm", reason: "card-not-found", question: "A::B" }]);
    expect(gh.allTextPaths()).not.toContain("Material/x.md");
    expect([...gh.calls.commitFiles[0]!.files.keys()]).toEqual([CHEMIE]);
  });
});

describe("upload: fix round 1", () => {
  it("a review below a Material segment in a subject folder is dropped and never read or written", async () => {
    const { gh, engine } = await refreshed();
    const path = "Bereich/Fach/Material/notiz.md";
    await enqueueAll(review({ id: "rmat", path, questionText: "K::L" }), r3());

    const report = await engine.upload();
    expect(report.error).toBeUndefined();
    expect(report.uploaded).toBe(1);
    expect(report.dropped).toEqual([{ id: "rmat", reason: "card-not-found", question: "K::L" }]);
    expect(gh.allTextPaths()).not.toContain(path);
    expect(gh.calls.tree).toEqual([]);
    expect([...gh.calls.commitFiles[0]!.files.keys()]).toEqual([CHEMIE]);
    expect(gh.file(path)).toBe("#lernen\n\nK::L\n");
    expect(await store.queue()).toEqual([]);
  });

  it("the commit message counts only reviews whose file is part of the commit", async () => {
    const { gh, engine } = await refreshed();
    // Same schedule as already written: applied, but the file does not change.
    const unchanged = review({
      id: "r2same",
      path: PHYSIK,
      questionText: "Energie::Joule",
      seenComment: "<!--SR:!2026-12-18,2,250-->",
      newSchedule: { due: "2026-12-18", interval: 2, ease: 250 },
    });
    await enqueueAll(unchanged, r3());

    const report = await engine.upload();
    expect(report.error).toBeUndefined();
    expect(report.uploaded).toBe(2);
    expect(gh.calls.commitFiles).toHaveLength(1);
    expect([...gh.calls.commitFiles[0]!.files.keys()]).toEqual([CHEMIE]);
    expect(gh.calls.commitFiles[0]!.message).toBe("Karteikarten (iPhone): 1 Wiederholungen");
    expect(gh.file(PHYSIK)).toBe(physik);
    expect(await store.queue()).toEqual([]);
  });
});

describe("refresh with an unreadable data.json", () => {
  it("keeps classifying with the previous valid settings and deletes nothing because of defaults", async () => {
    const gh = new FakeGitHub(vault());
    const engine = new SyncEngine(store, gh);
    await engine.refresh();

    const physikEdited = physik.replace("Newton", "Newton (N)");
    gh.push({
      [SETTINGS_PATH]: "{ kaputt",
      [PHYSIK]: physikEdited,
      "Fächer/Bio/Karten.md": "#lernen/bio\n\nZelle::Einheit\n",
      "Fächer/Bio/Alt.md": "---\ntags: [flashcards]\n---\nA::B\n",
    });
    const report = await engine.refresh();
    expect(report.error).toBeUndefined();

    const files = await store.files();
    expect(files.map((f) => f.path).sort()).toEqual(["Fächer/Bio/Karten.md", CHEMIE, PHYSIK].sort());
    expect(files.find((f) => f.path === PHYSIK)?.text).toBe(physikEdited);
    const meta = await store.meta();
    expect(meta.settingsJson).toBe(SETTINGS);
    expect(meta.headSha).toBe(gh.ref);

    // Fixed on the Mac: the new data.json is loaded again, not taken from the cache.
    gh.calls.texts = [];
    const fixed = JSON.stringify({ settings: { flashcardTags: ["#lernen"], baseEase: 260 } });
    gh.push({ [SETTINGS_PATH]: fixed });
    await engine.refresh();
    expect(gh.allTextPaths()).toEqual([SETTINGS_PATH]);
    expect((await store.meta()).settingsJson).toBe(fixed);
  });

  it("on the first sync without valid settings it uses the plugin defaults", async () => {
    const files = vault();
    files[SETTINGS_PATH] = "{ kaputt";
    files["Fächer/Alt/Karten.md"] = "#flashcards\n\nA::B\n";
    const gh = new FakeGitHub(files);
    const report = await new SyncEngine(store, gh).refresh();
    expect(report.error).toBeUndefined();
    // Default tag #flashcards: only the notes with that tag are card files.
    expect((await store.files()).map((f) => f.path).sort()).toEqual(
      ["Fächer/Alt/Karten.md", "Fächer/Physik/_Übersicht.md"].sort(),
    );
  });
});

describe("sync", () => {
  it("uploads, then refreshes the store with the new texts", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r2(), r3());
    const report = await engine.sync();
    expect(report.error).toBeUndefined();
    expect(report.uploaded).toBe(3);
    // The upload stored the committed texts already: the refresh has nothing to load.
    expect(report.downloadedFiles).toBe(0);
    const files = await store.files();
    expect(files.find((f) => f.path === PHYSIK)?.text).toBe(physikAfter);
    expect((await store.meta()).headSha).toBe(gh.ref);
  });
});

describe("upload stores what it committed and read", () => {
  it("gitBlobSha is git's blob SHA", async () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(await gitBlobSha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    expect(await gitBlobSha(physikAfter)).toBe(blobSha(physikAfter));
    expect(await gitBlobSha("\uFEFFÄ\r\n")).toBe(blobSha("\uFEFFÄ\r\n"));
  });

  it("after upload the store holds the committed texts with the repo's blob SHAs; headSha stays", async () => {
    const { gh, engine } = await refreshed();
    const headBefore = (await store.meta()).headSha;
    await enqueueAll(r1(), r2(), r3());
    const report = await engine.upload();
    expect(report.error).toBeUndefined();

    const tree = new Map((await gh.tree(REPO, gh.head.treeSha)).map((e) => [e.path, e.sha]));
    const files = new Map((await store.files()).map((f) => [f.path, f]));
    expect(files.get(PHYSIK)?.text).toBe(physikAfter);
    expect(files.get(PHYSIK)?.sha).toBe(tree.get(PHYSIK));
    expect(files.get(CHEMIE)?.text).toBe(chemieAfter);
    expect(files.get(CHEMIE)?.sha).toBe(tree.get(CHEMIE));
    // The next refresh must still run: the store does not claim the new head.
    expect((await store.meta()).headSha).toBe(headBefore);
  });

  it("a following refresh requests no text for the committed paths", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r2(), r3());
    await engine.upload();
    gh.calls.texts = [];
    const report = await engine.refresh();
    expect(report.error).toBeUndefined();
    expect(report.downloadedFiles).toBe(0);
    expect(gh.allTextPaths()).not.toContain(PHYSIK);
    expect(gh.allTextPaths()).not.toContain(CHEMIE);
    expect((await store.meta()).headSha).toBe(gh.ref);
  });

  it("files whose reviews were all dropped or confirmed are stored as read, without a commit", async () => {
    const { gh, engine } = await refreshed();
    // PHYSIK: rated on the Mac → r2 dropped. CHEMIE: an earlier commit landed, its answer was lost.
    await enqueueAll(r3());
    gh.refFaults = ["network-after-move"];
    expect((await engine.upload()).error?.kind).toBe("network");
    const ratedOnMac = physik.replace("2026-12-18,2,250", "2026-12-21,4,250");
    gh.push({ [PHYSIK]: ratedOnMac });
    await enqueueAll(r2());
    gh.calls.commitFiles = [];

    const report = await engine.upload();
    expect(report.error).toBeUndefined();
    expect(report.uploaded).toBe(1);
    expect(report.dropped.map((d) => d.id)).toEqual(["r2"]);
    expect(gh.calls.commitFiles).toHaveLength(0);

    const tree = new Map((await gh.tree(REPO, gh.head.treeSha)).map((e) => [e.path, e.sha]));
    const files = new Map((await store.files()).map((f) => [f.path, f]));
    expect(files.get(PHYSIK)).toEqual({ path: PHYSIK, sha: tree.get(PHYSIK), text: ratedOnMac });
    expect(files.get(CHEMIE)).toEqual({ path: CHEMIE, sha: tree.get(CHEMIE), text: chemieAfter });
    // Not part of any review: not stored by the upload.
    expect(files.has(SETTINGS_PATH)).toBe(false);
  });

  it("after a conflict only the texts of the successful attempt are stored", async () => {
    const { gh, engine } = await refreshed();
    await enqueueAll(r1(), r3());
    const macEdit = chemie + "\nSalz::NaCl\n";
    gh.beforeRefUpdate = () => gh.push({ [CHEMIE]: macEdit });

    const report = await engine.upload();
    expect(report.error).toBeUndefined();
    expect(gh.calls.commitFiles).toHaveLength(2);
    const tree = new Map((await gh.tree(REPO, gh.head.treeSha)).map((e) => [e.path, e.sha]));
    const files = new Map((await store.files()).map((f) => [f.path, f]));
    expect(files.get(CHEMIE)?.text).toBe(gh.file(CHEMIE));
    expect(files.get(CHEMIE)?.sha).toBe(tree.get(CHEMIE));
    expect(files.get(PHYSIK)?.sha).toBe(tree.get(PHYSIK));
  });

  it("a failed commit stores nothing", async () => {
    const { gh, engine } = await refreshed();
    const before = await store.files();
    gh.commitError = new GitHubError("401", 401, "auth");
    await enqueueAll(r1());
    await engine.upload();
    expect(await store.files()).toEqual(before);
  });
});

describe("Übersichten der Fächer", () => {
  const PATH = "Fächer/Physik/_Übersicht.md";
  const overview = (exam: string) => `---\nfach: Physik I\nkurzname: Physik\nprüfungstermin: ${exam}\n---\n# Physik\n`;

  it("Termin und Namen landen in meta, werden nur bei Änderung neu geladen und verschwinden mit der Datei", async () => {
    const gh = new FakeGitHub({ ...vault(), [PATH]: overview("2027-02-05") });
    const engine = new SyncEngine(store, gh);
    await engine.refresh();
    expect((await store.meta()).overviews).toEqual({
      [PATH]: { exam: "2027-02-05", short: "Physik", title: "Physik I", sha: blobSha(overview("2027-02-05")) },
    });
    expect((await store.files()).map((f) => f.path)).not.toContain(PATH);

    gh.calls.texts = [];
    gh.push({ "Dashboard.md": "# Neu\n" });
    await engine.refresh();
    expect(gh.allTextPaths()).toEqual(["Dashboard.md"]);

    gh.push({ [PATH]: overview("2027-03-01") });
    await engine.refresh();
    expect((await store.meta()).overviews![PATH]!.exam).toBe("2027-03-01");

    gh.push({ [PATH]: null });
    await engine.refresh();
    expect((await store.meta()).overviews).toEqual({});
  });

  it("Review Focus 2: eine Installation ohne Übersichten lädt sie einmal nach, auch bei gleichem Stand", async () => {
    const gh = new FakeGitHub({ ...vault(), [PATH]: overview("2027-02-05") });
    const engine = new SyncEngine(store, gh);
    await engine.refresh();
    await store.setMeta({ overviews: undefined });
    const files = await store.files();
    gh.calls.texts = [];
    const report = await engine.refresh();
    expect(report).toMatchObject({ downloadedFiles: 0 });
    expect(gh.allTextPaths()).toEqual([PATH]);
    expect((await store.meta()).overviews![PATH]!.exam).toBe("2027-02-05");
    expect(await store.files()).toEqual(files);
    gh.calls.texts = [];
    await engine.refresh();
    expect(gh.allTextPaths()).toEqual([]);
  });
});

describe("zurückgehaltene Bewertung", () => {
  it("bleibt in der Warteschlange, die übrigen gehen hoch", async () => {
    const gh = new FakeGitHub(vault());
    const engine = new SyncEngine(store, gh);
    await enqueueAll(r1(), r2(), r3());
    const report = await engine.upload(() => new Set(["r3"]));
    expect(report.uploaded).toBe(2);
    expect(await queueIds()).toEqual(["r3"]);
    expect(gh.file(PHYSIK)).toBe(physikAfter);
    expect(gh.file(CHEMIE)).toBe(chemie);
    await engine.upload();
    expect(gh.file(CHEMIE)).toBe(chemieAfter);
    expect(gh.landed).toHaveLength(2);
  });

  it("ist sie die einzige, gibt es keinen Aufruf bei GitHub", async () => {
    const gh = new FakeGitHub(vault());
    await enqueueAll(r1());
    await new SyncEngine(store, gh).upload(() => new Set(["r1"]));
    expect(gh.calls.headCommit).toBe(0);
    expect(await queueIds()).toEqual(["r1"]);
  });

  it("Review Focus 1: wird während des Hochladens weiter bewertet, geht die neue zurückgehaltene nicht mit", async () => {
    const gh = new FakeGitHub(vault());
    await enqueueAll(r1());
    let held = new Set<string>();
    gh.refFaults = ["conflict"]; // the second attempt reads the queue again
    gh.beforeRefUpdate = () => {
      held = new Set(["r3"]);
      void store.enqueue(r3());
    };
    const report = await new SyncEngine(store, gh).upload(() => held);
    expect(report.error).toBeUndefined();
    expect(await queueIds()).toEqual(["r3"]);
    expect(gh.file(CHEMIE)).toBe(chemie);
  });
});
