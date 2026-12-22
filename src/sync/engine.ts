/**
 * Keeps the device in step with the vault repo.
 *
 * - `refresh` loads the card files of the branch head into the store, only what changed.
 * - `upload` applies the queued reviews to the current texts on GitHub and writes them in
 *   one commit. The Mac commits to the same branch (obsidian-git), so every upload starts
 *   from a fresh head and the first writer wins: a review whose card changed elsewhere is
 *   dropped and reported, never forced.
 */

import { parseNote } from "../core/parser";
import { parseSettings, type SrSettings } from "../core/settings";
import { isOverviewPath, parseSubjectInfo } from "../core/subjects";
import { noteTags, stripBom } from "../core/tags";
import { applyReviews, reviewQuestionText, type DropReason, type PendingReview } from "../core/writer";
import { GitHubError, type GitHub, type RepoRef } from "./github";
import { gitBlobSha } from "./gitsha";
import type { InflightReview, Meta, Store, StoredFile } from "./store";

/** The Spaced Repetition plugin's settings: the only file below `.obsidian/` the app reads. */
export const SETTINGS_PATH = ".obsidian/plugins/obsidian-spaced-repetition/data.json";

const EXCLUDED_PREFIXES = ["_System/Exporte/", ".trash/", ".obsidian/"];
/** Folders excluded wherever they are: `<Bereich>/<Fach>/Material/`, `.../Abschriften/`. */
const EXCLUDED_SEGMENTS = ["Material", "Abschriften"];
const EXCLUDED_SUFFIX = ".excalidraw.md";
/** Paths per texts() call during refresh; each call's results are stored before the next one. */
const REFRESH_CHUNK = 50;
/** Further attempts after the branch moved under an upload. */
const MAX_CONFLICT_RETRIES = 3;
const QUESTION_PREVIEW_LENGTH = 80;

export type DroppedReview = { id: string; reason: DropReason; question: string };

export type SyncReport = {
  /** Reviews now in the vault: committed, or found already there after a lost response. */
  uploaded: number;
  /** Reviews removed from the queue without being written (first writer wins). */
  dropped: DroppedReview[];
  /** Card files that refresh loaded and stored (new or changed). */
  downloadedFiles: number;
  error?: GitHubError;
  /**
   * Set when the plugin's settings forbid writing (another algorithm, another data store,
   * unreadable data.json): the messages to show. Nothing was written and the queue is kept.
   */
  writeBlocked?: string[];
};

/** Paths where the app never looks for cards and never writes (global constraints). */
export function isExcludedPath(path: string): boolean {
  return (
    EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix)) ||
    path.split("/").some((segment) => EXCLUDED_SEGMENTS.includes(segment)) ||
    path.endsWith(EXCLUDED_SUFFIX)
  );
}

/** A card file carries one of the flashcard tags, or a tag below one (`#tag/...`). */
export function isCardFile(text: string, flashcardTags: string[]): boolean {
  return noteTags(stripBom(text)).some((tag) => flashcardTags.some((ft) => tag === ft || tag.startsWith(ft + "/")));
}

/** Reviews that must not go up yet (the last one can still be taken back). Asked at every attempt. */
export type Held = () => ReadonlySet<string>;
const noneHeld: Held = () => new Set();

const emptyReport = (): SyncReport => ({ uploaded: 0, dropped: [], downloadedFiles: 0 });

const missingConfig = () => new GitHubError("Kein Zugang zum Vault-Repo eingerichtet", 0, "auth");

/** A file in the tree that texts() did not return: never read as a deletion. */
const missingText = (path: string) =>
  new GitHubError(`${path}: im Repo vorhanden, aber ohne lesbaren Text`, 0, "other", path);

/** The first line of the question, shortened for display. */
function questionPreview(questionText: string): string {
  const firstLine = questionText.split("\n")[0]!.trim();
  return firstLine.length > QUESTION_PREVIEW_LENGTH
    ? `${firstLine.slice(0, QUESTION_PREVIEW_LENGTH - 1)}…`
    : firstLine;
}

/** data.json that the plugin could read: a JSON object. */
function isReadableSettings(json: string): boolean {
  try {
    const data: unknown = JSON.parse(json);
    return typeof data === "object" && data !== null && !Array.isArray(data);
  } catch {
    return false;
  }
}

const sameList = (a: string[] | undefined, b: string[]) =>
  a !== undefined && a.length === b.length && a.every((x, i) => x === b[i]);

export class SyncEngine {
  /** Runs refresh, upload and sync one after the other, never overlapping. */
  private running: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: Store,
    private readonly gh: GitHub,
    private readonly onProgress?: (done: number, total: number) => void,
  ) {}

  refresh(): Promise<SyncReport> {
    return this.exclusive(() => this.withConfig((repo) => this.doRefresh(repo)));
  }

  upload(held: Held = noneHeld): Promise<SyncReport> {
    return this.exclusive(() => this.doUpload(held));
  }

  /** Upload, then refresh. A failed upload skips the refresh and returns its error. */
  sync(held: Held = noneHeld): Promise<SyncReport> {
    return this.exclusive(async () => {
      const up = await this.doUpload(held);
      if (up.error) return up;
      const down = await this.withConfig((repo) => this.doRefresh(repo));
      const report: SyncReport = { uploaded: up.uploaded, dropped: up.dropped, downloadedFiles: down.downloadedFiles };
      if (down.error) report.error = down.error;
      if (up.writeBlocked) report.writeBlocked = up.writeBlocked;
      return report;
    });
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.running.then(run, run);
    this.running = next.catch(() => undefined);
    return next;
  }

  /** Runs with the stored repo; every GitHubError ends up in the report. */
  private async withConfig(run: (repo: RepoRef, report: SyncReport) => Promise<SyncReport>): Promise<SyncReport> {
    const report = emptyReport();
    const config = await this.store.getConfig();
    if (!config) return { ...report, error: missingConfig() };
    try {
      return await run(config.repo, report);
    } catch (e) {
      if (e instanceof GitHubError) return { ...report, error: e };
      throw e;
    }
  }

  // --- refresh ---

  private async doRefresh(repo: RepoRef): Promise<SyncReport> {
    const { store, gh } = this;
    const report = emptyReport();
    const head = await gh.headCommit(repo);
    const meta = await store.meta();
    if (meta.headSha === head.commitSha && meta.overviews) {
      await store.setMeta({ lastSync: new Date().toISOString() });
      return report;
    }

    const blobs = (await gh.tree(repo, head.treeSha)).filter((e) => e.type === "blob");

    // Settings first: they decide which notes are card files.
    const settingsEntry = blobs.find((e) => e.path === SETTINGS_PATH);
    let settingsJson: string | undefined;
    let settingsSha = settingsEntry?.sha;
    if (settingsEntry && settingsEntry.sha === meta.settingsSha && meta.settingsJson !== undefined) {
      settingsJson = meta.settingsJson;
    } else if (settingsEntry) {
      settingsJson = (await gh.texts(repo, head.commitSha, [SETTINGS_PATH])).get(SETTINGS_PATH);
      if (settingsJson === undefined) throw missingText(SETTINGS_PATH);
      // An unreadable data.json (e.g. half written) must not reclassify stored files with the
      // plugin defaults: keep the previous valid settings. The old SHA stays, so the next
      // refresh loads data.json again. Upload reads data.json itself and stays blocked.
      if (!isReadableSettings(settingsJson) && meta.settingsJson !== undefined && isReadableSettings(meta.settingsJson)) {
        settingsJson = meta.settingsJson;
        settingsSha = meta.settingsSha;
      }
    }
    const flashcardTags = parseSettings(settingsJson ?? "{}").settings.flashcardTags;

    const notes = new Map(
      blobs.filter((e) => e.path.endsWith(".md") && !isExcludedPath(e.path)).map((e) => [e.path, e.sha]),
    );
    // Notes known to be no card files; worthless once the card tags change.
    const skipped: Record<string, string> = sameList(meta.skippedNotes?.flashcardTags, flashcardTags)
      ? { ...meta.skippedNotes!.shas }
      : {};
    for (const path of Object.keys(skipped)) if (!notes.has(path)) delete skipped[path];

    // Stored files that left the tree or are no card files any more go; the rest is kept.
    const kept = new Map<string, string>();
    const gone: string[] = [];
    for (const f of await store.files()) {
      if (!notes.has(f.path)) {
        gone.push(f.path);
      } else if (!isCardFile(f.text, flashcardTags)) {
        gone.push(f.path);
        skipped[f.path] = f.sha;
      } else {
        kept.set(f.path, f.sha);
        delete skipped[f.path];
      }
    }
    if (gone.length > 0) await store.deleteFiles(gone);

    const overviews: NonNullable<Meta["overviews"]> = {};
    for (const [path, info] of Object.entries(meta.overviews ?? {})) if (notes.has(path)) overviews[path] = info;

    const toLoad = [...notes]
      .filter(
        ([path, sha]) =>
          (kept.get(path) !== sha && skipped[path] !== sha) || (isOverviewPath(path) && overviews[path]?.sha !== sha),
      )
      .map(([p]) => p);
    let done = 0;
    this.onProgress?.(done, toLoad.length);
    for (let start = 0; start < toLoad.length; start += REFRESH_CHUNK) {
      const chunk = toLoad.slice(start, start + REFRESH_CHUNK);
      const texts = await gh.texts(repo, head.commitSha, chunk);
      const cards: StoredFile[] = [];
      const notCards: string[] = [];
      for (const path of chunk) {
        const sha = notes.get(path)!;
        const text = texts.get(path);
        if (text !== undefined && isOverviewPath(path)) overviews[path] = { ...parseSubjectInfo(text), sha };
        // Missing text at the same commit means binary or not UTF-8: no card file either way.
        if (text !== undefined && isCardFile(text, flashcardTags)) {
          cards.push({ path, sha, text });
          delete skipped[path];
        } else {
          skipped[path] = sha;
          if (kept.has(path)) notCards.push(path); // a stored card file that lost its tag
        }
      }
      // Each chunk is saved before the next one is loaded, so a cut-off run resumes here.
      if (cards.length > 0) await store.putFiles(cards);
      if (notCards.length > 0) await store.deleteFiles(notCards);
      await store.setMeta({ skippedNotes: { flashcardTags, shas: skipped }, overviews });
      report.downloadedFiles += cards.length;
      done += chunk.length;
      this.onProgress?.(done, toLoad.length);
    }

    // Embeddable files by name. Hidden folders (.obsidian, .trash) are not part of the vault for Obsidian.
    const imageIndex: Record<string, string[]> = {};
    const imageShas: Record<string, string> = {};
    for (const e of blobs) {
      if (e.path.endsWith(".md") || e.path.split("/").some((segment) => segment.startsWith("."))) continue;
      const name = e.path.slice(e.path.lastIndexOf("/") + 1);
      (imageIndex[name] ??= []).push(e.path);
      imageShas[e.path] = e.sha;
    }
    for (const paths of Object.values(imageIndex)) paths.sort();

    // Only now does the store belong to this commit.
    await store.setMeta({
      headSha: head.commitSha,
      lastSync: new Date().toISOString(),
      settingsJson,
      settingsSha,
      imageIndex,
      imageShas,
      overviews,
      skippedNotes: { flashcardTags, shas: skipped },
    });
    return report;
  }

  // --- upload ---

  /** The queue without the held reviews. `held` is asked after reading, so it is never older than the queue. */
  private async uploadable(held: Held): Promise<PendingReview[]> {
    const queue = await this.store.queue();
    const ids = held();
    return queue.filter((r) => !ids.has(r.id));
  }

  private async doUpload(held: Held): Promise<SyncReport> {
    // Nothing to upload needs no GitHub call at all.
    if ((await this.uploadable(held)).length === 0) return emptyReport();
    return this.withConfig(async (repo, report) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.uploadOnce(repo, report, held);
        } catch (e) {
          // The branch moved between reading and writing: start again from the new head.
          if (e instanceof GitHubError && e.kind === "conflict" && attempt < MAX_CONFLICT_RETRIES) continue;
          if (e instanceof GitHubError) return { ...report, error: e };
          throw e;
        }
      }
    });
  }

  /**
   * One attempt: fresh head, fresh texts, reviews applied from scratch, one commit.
   * Throws GitHubError; the queue changes only after the commit, except for reviews found
   * already written by an earlier commit whose response was lost.
   */
  private async uploadOnce(repo: RepoRef, report: SyncReport, held: Held): Promise<SyncReport> {
    const { store, gh } = this;
    const queue = await this.uploadable(held);
    if (queue.length === 0) return report;

    const head = await gh.headCommit(repo);
    const excluded = queue.filter((r) => isExcludedPath(r.path));
    const writable = queue.filter((r) => !isExcludedPath(r.path));
    const paths = [...new Set(writable.map((r) => r.path))];
    const texts = await gh.texts(repo, head.commitSha, [...paths, SETTINGS_PATH]);

    // The tree is loaded only if a text is missing, to tell a deletion from an error.
    let treePaths: Set<string> | null = null;
    const inTree = async (path: string) => {
      treePaths ??= new Set((await gh.tree(repo, head.treeSha)).filter((e) => e.type === "blob").map((e) => e.path));
      return treePaths.has(path);
    };

    const settingsJson = texts.get(SETTINGS_PATH);
    if (settingsJson === undefined && (await inTree(SETTINGS_PATH))) throw missingText(SETTINGS_PATH);
    const { settings, problems } = parseSettings(settingsJson ?? "{}");
    if (problems.length > 0) return { ...report, writeBlocked: problems };

    const deleted = new Set<string>();
    for (const path of paths) {
      if (texts.has(path)) continue;
      if (await inTree(path)) throw missingText(path);
      deleted.add(path);
    }

    // Reviews an earlier commit already wrote (its response was lost) are not applied again.
    const confirmed = await this.settleInflight(queue, texts, settings);
    report.uploaded += confirmed.size;

    const dropped = new Map<string, DropReason>();
    for (const r of excluded) dropped.set(r.id, "card-not-found");
    const byPath = new Map<string, PendingReview[]>();
    for (const r of writable) {
      if (confirmed.has(r.id)) continue;
      if (deleted.has(r.path)) dropped.set(r.id, "card-not-found");
      else byPath.set(r.path, [...(byPath.get(r.path) ?? []), r]);
    }

    const files = new Map<string, string>();
    const applied: string[] = [];
    /** Applied reviews whose file changed, i.e. that are part of the commit. */
    let committed = 0;
    const inflight: Record<string, InflightReview> = {};
    for (const [path, reviews] of byPath) {
      const original = texts.get(path)!;
      const result = applyReviews(original, reviews, settings);
      for (const d of result.dropped) dropped.set(d.id, d.reason);
      if (result.applied.length === 0) continue;
      applied.push(...result.applied);
      if (result.text !== original) {
        files.set(path, result.text);
        committed += result.applied.length;
      }
      // What the commit will hold for each review: its question's comment in the new text.
      const questions = parseNote(path, result.text, settings).questions;
      for (const id of result.applied) {
        const { questionText } = reviews.find((r) => r.id === id)!;
        const matches = questions.filter((q) => reviewQuestionText(q.originalText) === questionText);
        const comment = matches.length === 1 ? (matches[0]!.srComment ?? "") : "";
        inflight[id] = { path, questionText, comment };
      }
    }

    if (files.size > 0) {
      await store.setMeta({ inflight });
      await gh.commitFiles(
        repo,
        head.commitSha,
        head.treeSha,
        files,
        `Karteikarten (iPhone): ${committed} Wiederholungen`,
      );
    }
    // The branch now holds every file read here: the committed texts, and the others as read
    // (also files whose reviews were all confirmed or dropped). Store them with their blob
    // SHAs, so the notes are current without a refresh and the next refresh does not load
    // them again. headSha stays, so that refresh still runs (other files may have changed).
    // A failed attempt throws before this point; it has stored only notes with confirmed reviews.
    const current = paths.filter((p) => texts.has(p)).map((p) => [p, files.get(p) ?? texts.get(p)!] as const);
    if (current.length > 0) {
      const stored = await Promise.all(current.map(async ([path, text]) => ({ path, sha: await gitBlobSha(text), text })));
      await store.putFiles(stored);
    }
    await store.removeFromQueue([...applied, ...dropped.keys()]);
    if (files.size > 0) await store.setMeta({ inflight: undefined });

    report.uploaded += applied.length;
    report.dropped = queue
      .filter((r) => dropped.has(r.id))
      .map((r) => ({ id: r.id, reason: dropped.get(r.id)!, question: questionPreview(r.questionText) }));
    return report;
  }

  /**
   * Checks the reviews of an unconfirmed commit against the current texts. A review whose
   * question is there exactly once with the comment that commit wrote is already uploaded:
   * it leaves the queue. Afterwards the record is cleared, whatever the outcome.
   */
  private async settleInflight(
    queue: PendingReview[],
    texts: Map<string, string>,
    settings: SrSettings,
  ): Promise<Set<string>> {
    const confirmed = new Set<string>();
    const inflight = (await this.store.meta()).inflight;
    if (!inflight) return confirmed;
    const parsed = new Map<string, ReturnType<typeof parseNote>>();
    for (const r of queue) {
      const entry = inflight[r.id];
      if (!entry || entry.path !== r.path) continue;
      const text = texts.get(r.path);
      if (text === undefined) continue;
      if (!parsed.has(r.path)) parsed.set(r.path, parseNote(r.path, text, settings));
      const matches = parsed
        .get(r.path)!
        .questions.filter((q) => reviewQuestionText(q.originalText) === entry.questionText);
      if (matches.length === 1 && matches[0]!.srComment === entry.comment) confirmed.add(r.id);
    }
    if (confirmed.size > 0) {
      // Their notes are stored first: if this upload fails later, the cards must not look unrated.
      const paths = new Set(queue.filter((r) => confirmed.has(r.id)).map((r) => r.path));
      await this.store.putFiles(
        await Promise.all([...paths].map(async (path) => ({ path, sha: await gitBlobSha(texts.get(path)!), text: texts.get(path)! }))),
      );
      await this.store.removeFromQueue([...confirmed]);
    }
    await this.store.setMeta({ inflight: undefined });
    return confirmed;
  }
}
