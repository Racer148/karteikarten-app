/**
 * In-memory stand-ins for the device store and the vault repo, for tests and the local
 * preview (`npm run dev`). Nothing here touches IndexedDB, the disk or the network.
 */

import { GitHubError, type GitHub, type RepoRef, type TreeEntry } from "../sync/github";
import type { Config, Meta, Store, StoredFile } from "../sync/store";
import type { PendingReview } from "../core/writer";

export type MemoryStoreInit = {
  config?: Config | null;
  files?: StoredFile[];
  queue?: PendingReview[];
  meta?: Meta;
};

/** A Store kept in memory, with the same semantics as the IndexedDB one. */
export function createMemoryStore(init: MemoryStoreInit = {}): Store {
  let config: Config | null = init.config ?? null;
  const files = new Map((init.files ?? []).map((f) => [f.path, { ...f }]));
  const images = new Map<string, Blob>();
  const queue = new Map((init.queue ?? []).map((r) => [r.id, structuredClone(r)]));
  let meta: Meta = structuredClone(init.meta ?? {});

  return {
    async getConfig() {
      return config ? structuredClone(config) : null;
    },
    async setConfig(c) {
      config = structuredClone(c);
    },
    async files() {
      return [...files.values()].map((f) => ({ ...f }));
    },
    async putFiles(list) {
      for (const f of list) files.set(f.path, { ...f });
    },
    async deleteFiles(paths) {
      for (const p of paths) files.delete(p);
    },
    async image(sha) {
      return images.get(sha) ?? null;
    },
    async putImage(sha, b) {
      images.set(sha, b);
    },
    async queue() {
      return [...queue.values()]
        .map((r) => structuredClone(r))
        .sort((a, b) =>
          a.reviewedAt !== b.reviewedAt ? (a.reviewedAt < b.reviewedAt ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        );
    },
    async enqueue(r) {
      queue.set(r.id, structuredClone(r));
    },
    async removeFromQueue(ids) {
      for (const id of ids) queue.delete(id);
    },
    async meta() {
      return structuredClone(meta);
    },
    async setMeta(patch) {
      const next: Record<string, unknown> = { ...meta };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete next[key];
        else next[key] = structuredClone(value);
      }
      meta = next as Meta;
    },
  };
}

/** FNV-1a as hex: stable stand-in for git blob SHAs. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** A file in the in-memory repo: text, or a binary made on demand (e.g. an image). */
export type MemoryFile = string | { blob: () => Promise<Blob> };

/**
 * A GitHub repo in memory: one branch, commits only move it forward. `commitFiles`
 * changes the in-memory files and nothing else.
 */
export function createMemoryGitHub(initial: Map<string, MemoryFile>): GitHub {
  const files = new Map(initial);
  let commit = 1;
  const head = () => ({ commitSha: `c${commit}`, treeSha: `t${commit}` });
  const shaOf = (path: string, file: MemoryFile) => hash(typeof file === "string" ? `text\0${file}` : `bin\0${path}`);

  return {
    async headCommit(_r: RepoRef) {
      return head();
    },
    async tree(_r: RepoRef, treeSha: string): Promise<TreeEntry[]> {
      if (treeSha !== head().treeSha) throw new GitHubError("tree not found", 404, "not-found");
      const entries: TreeEntry[] = [];
      for (const [path, file] of files) entries.push({ path, sha: shaOf(path, file), type: "blob" });
      return entries;
    },
    async texts(_r: RepoRef, _commitSha: string, paths: string[]) {
      const out = new Map<string, string>();
      for (const p of paths) {
        const file = files.get(p);
        if (typeof file === "string") out.set(p, file);
      }
      return out;
    },
    async blob(_r: RepoRef, sha: string) {
      for (const [path, file] of files) {
        if (shaOf(path, file) !== sha) continue;
        return typeof file === "string" ? new Blob([file]) : file.blob();
      }
      throw new GitHubError("blob not found", 404, "not-found");
    },
    async commitFiles(_r: RepoRef, parentSha: string, _baseTreeSha: string, changed: Map<string, string>) {
      if (parentSha !== head().commitSha) throw new GitHubError("not a fast forward", 422, "conflict");
      for (const [p, text] of changed) files.set(p, text);
      commit++;
      return head().commitSha;
    },
  };
}
