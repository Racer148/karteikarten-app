/**
 * Local preview with test data: `npm run dev`, then open the page with `?dev-fixtures`
 * (add `&setup` to start at the setup screen). Loaded only from the DEV branch in main.tsx,
 * so it is not part of the production build.
 *
 * The data come from the git-ignored test vault next to the project, read at build time by
 * import.meta.glob; without that folder the preview starts empty. Everything runs in memory:
 * the real SyncEngine against an in-memory repo and store. Ratings change only that memory,
 * never a file and never GitHub.
 */

import { SyncEngine } from "../sync/engine";
import { createImageResolver } from "../render/markdown";
import type { Config, Store } from "../sync/store";
import type { Backend } from "../ui/App";
import { createMemoryGitHub, createMemoryStore, type MemoryFile } from "./memory";

const ROOT = "/fixtures/private/vault/";

const notes = import.meta.glob("/fixtures/private/vault/**/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const pluginData = import.meta.glob("/fixtures/private/vault/.obsidian/plugins/obsidian-spaced-repetition/data.json", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const EMBED = /!\[\[([^\]|#]+\.(?:png|jpe?g|gif|webp|svg))(?:[|#][^\]]*)?\]\]/gi;

/** A grey stand-in picture with the image's name, since the test vault holds no images. */
function placeholder(name: string): () => Promise<Blob> {
  return () =>
    new Promise((resolve, reject) => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("canvas"));
      ctx.fillStyle = "#c7c7cc";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#3a3a3c";
      ctx.font = "28px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(`Bild: ${name}`, canvas.width / 2, canvas.height / 2);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob"))), "image/png");
    });
}

function vaultFiles(): Map<string, MemoryFile> {
  const files = new Map<string, MemoryFile>();
  for (const [key, text] of Object.entries({ ...notes, ...pluginData })) {
    files.set(key.slice(ROOT.length), text);
  }
  for (const [path, file] of [...files]) {
    if (typeof file !== "string" || !path.endsWith(".md")) continue;
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    for (const match of file.matchAll(EMBED)) {
      const name = match[1]!.trim();
      if (!files.has(folder + name)) files.set(folder + name, { blob: placeholder(name) });
    }
  }
  return files;
}

export async function devApp(params: URLSearchParams): Promise<{ store: Store; backend: Backend }> {
  const gh = createMemoryGitHub(vaultFiles());
  const config: Config = { repo: { owner: "beispiel", repo: "vault", branch: "main" }, token: "dev" };
  const store = createMemoryStore({ config: params.has("setup") ? null : config });
  const backend: Backend = {
    github: () => gh,
    engine: (s, g, onProgress) => new SyncEngine(s, g, onProgress),
    images: createImageResolver,
  };
  return { store, backend };
}
