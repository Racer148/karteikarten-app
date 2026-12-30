/**
 * Everything the app keeps on the device, in IndexedDB (via idb).
 *
 * DB "karteikarten" with the object stores config, files, images, queue and meta. Only
 * card files are stored, with the blob SHA they had at `Meta.headSha`.
 */

import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { DayStart } from "../core/plan";
import type { SubjectInfo } from "../core/subjects";
import type { PendingReview } from "../core/writer";
import type { RepoRef } from "./github";

export type Config = { repo: RepoRef; token: string };
export type StoredFile = { path: string; sha: string; text: string };

/** What an upload wrote for one review, kept until it is known whether the commit landed. */
export type InflightReview = { path: string; questionText: string; comment: string };

export type Meta = {
  /** ISO time of the last completed refresh. */
  lastSync?: string;
  /** The commit the stored files belong to; set only when a refresh has finished. */
  headSha?: string;
  /** The plugin's data.json at `headSha`; absent if the vault has none (plugin defaults). */
  settingsJson?: string;
  /** Blob SHA of `settingsJson`, so an unchanged data.json is not loaded again. */
  settingsSha?: string;
  /** File name → paths of every non-Markdown file in the vault (for embeds like ![[x.png]]). */
  imageIndex?: Record<string, string[]>;
  /** Path → blob SHA for every path in `imageIndex` (needed for GitHub.blob and the image cache). */
  imageShas?: Record<string, string>;
  /**
   * Markdown files that were loaded and are no card files: path → blob SHA. They are not
   * loaded again while their SHA and the card tags stay the same.
   */
  skippedNotes?: { flashcardTags: string[]; shas: Record<string, string> };
  /**
   * Exam date and names from each subject's `_Übersicht.md`: path → properties and blob SHA.
   * Absent on installations from before the study plan: the next refresh loads them.
   */
  overviews?: Record<string, SubjectInfo & { sha: string }>;
  /** Which cards were new when the day began (study plan). */
  dayStart?: DayStart;
  /** Subjects below `Archiv/` are part of the daily plan. Only on this device. */
  includeArchive?: boolean;
  /** Sessions show their cards in random order. Only on this device. */
  mix?: boolean;
  /**
   * Reviews of a commit whose ref update has no confirmed answer: review id → what it wrote.
   * The next upload checks them against the branch before applying anything again.
   */
  inflight?: Record<string, InflightReview>;
};

export interface Store {
  getConfig(): Promise<Config | null>;
  setConfig(c: Config): Promise<void>;
  files(): Promise<StoredFile[]>;
  putFiles(f: StoredFile[]): Promise<void>;
  deleteFiles(paths: string[]): Promise<void>;
  image(sha: string): Promise<Blob | null>;
  putImage(sha: string, b: Blob): Promise<void>;
  /** The pending reviews in the order they were made (`reviewedAt`). */
  queue(): Promise<PendingReview[]>;
  enqueue(r: PendingReview): Promise<void>;
  removeFromQueue(ids: string[]): Promise<void>;
  meta(): Promise<Meta>;
  /** Merges the patch into the stored meta; a key set to `undefined` is removed. */
  setMeta(patch: Partial<Meta>): Promise<void>;
}

interface Schema extends DBSchema {
  config: { key: string; value: Config };
  files: { key: string; value: StoredFile };
  images: { key: string; value: Blob };
  queue: { key: string; value: PendingReview };
  meta: { key: string; value: Meta };
}

const DB_NAME = "karteikarten";
const DB_VERSION = 1;
/** config and meta are single records under this key. */
const ONLY = "only";

export async function openStore(name: string = DB_NAME): Promise<Store> {
  const db: IDBPDatabase<Schema> = await openDB<Schema>(name, DB_VERSION, {
    upgrade(d) {
      d.createObjectStore("config");
      d.createObjectStore("files", { keyPath: "path" });
      d.createObjectStore("images");
      d.createObjectStore("queue", { keyPath: "id" });
      d.createObjectStore("meta");
    },
  });

  return {
    async getConfig() {
      return (await db.get("config", ONLY)) ?? null;
    },
    async setConfig(c) {
      await db.put("config", c, ONLY);
    },

    files: () => db.getAll("files"),
    async putFiles(files) {
      const tx = db.transaction("files", "readwrite");
      await Promise.all([...files.map((f) => tx.store.put(f)), tx.done]);
    },
    async deleteFiles(paths) {
      const tx = db.transaction("files", "readwrite");
      await Promise.all([...paths.map((p) => tx.store.delete(p)), tx.done]);
    },

    async image(sha) {
      return (await db.get("images", sha)) ?? null;
    },
    async putImage(sha, b) {
      await db.put("images", b, sha);
    },

    async queue() {
      const all = await db.getAll("queue");
      return all.sort((a, b) =>
        a.reviewedAt !== b.reviewedAt ? (a.reviewedAt < b.reviewedAt ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
      );
    },
    async enqueue(r) {
      await db.put("queue", r);
    },
    async removeFromQueue(ids) {
      const tx = db.transaction("queue", "readwrite");
      await Promise.all([...ids.map((id) => tx.store.delete(id)), tx.done]);
    },

    async meta() {
      return (await db.get("meta", ONLY)) ?? {};
    },
    async setMeta(patch) {
      // Read and write in one transaction, so two patches never overwrite each other.
      const tx = db.transaction("meta", "readwrite");
      const current: Record<string, unknown> = { ...((await tx.store.get(ONLY)) ?? {}) };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete current[key];
        else current[key] = value;
      }
      await Promise.all([tx.store.put(current as Meta, ONLY), tx.done]);
    },
  };
}
