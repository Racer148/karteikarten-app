/**
 * Obsidian links and embeds in card text, and the images they show.
 *
 * - `wikilinkPlugin` (markdown-it): `[[Notiz|Alias]]` becomes plain text, `![[x.png|300]]` an
 *   image placeholder `<img data-embed="x.png" width="300">`, `![[Notiz]]` the note name as text.
 * - `resolveImagePath`: which vault file an image link means, after Obsidian's rules.
 * - `createImageResolver`: image link → object URL, from the device cache or GitHub.
 * - `hydrateImages`: puts the object URLs into the placeholders of a rendered card.
 */

import type { MarkdownIt, StateInline } from "markdown-it";
import type { GitHub, RepoRef } from "../sync/github";
import type { Store } from "../sync/store";

/** Image link (file name or path) → object URL, or null if unknown or not loadable (offline). */
export type ImageResolver = (name: string, fromPath: string) => Promise<string | null>;

/** A resolver that owns its object URLs; `dispose()` revokes them all (e.g. on a new refresh). */
export type CachingImageResolver = ImageResolver & { dispose(): void };

const MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
};

function extension(name: string): string {
  const match = /\.([^./]+)$/.exec(name);
  return match ? match[1]!.toLowerCase() : "";
}

/** True for the file types Obsidian embeds as images. */
export function isImageName(name: string): boolean {
  return extension(name) in MIME_TYPES;
}

// --- Wikilinks and embeds ---

/** The text Obsidian shows for an unaliased link: "Notiz#Abschnitt" → "Notiz > Abschnitt". */
function linkText(target: string): string {
  return target
    .split("#")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join(" > ");
}

/** `[[target|display]]`; in tables the separator is written `\|`. */
function splitLink(inner: string): { target: string; display: string | null } {
  const bar = inner.indexOf("|");
  if (bar < 0) return { target: inner.trim(), display: null };
  const target = inner.slice(0, bar).replace(/\\$/, "").trim();
  const display = inner.slice(bar + 1).trim();
  return { target, display: display === "" ? null : display };
}

function wikilinkRule(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const embed = src.charCodeAt(state.pos) === 0x21; /* ! */
  const open = embed ? state.pos + 1 : state.pos;
  if (!src.startsWith("[[", open)) return false;
  const close = src.indexOf("]]", open + 2);
  if (close < 0 || close + 2 > state.posMax) return false;
  const inner = src.slice(open + 2, close);
  if (inner.trim() === "" || inner.includes("\n") || inner.includes("[[")) return false;

  if (!silent) {
    const { target, display } = splitLink(inner);
    const name = target.split("#")[0]!.trim();
    if (embed && isImageName(name)) {
      const token = state.push("obsidian_image", "img", 0);
      token.attrSet("data-embed", name);
      const size = display ? /^(\d+)(?:x(\d+))?$/.exec(display) : null;
      token.attrSet("alt", size || !display ? name : display);
      if (size) {
        token.attrSet("width", size[1]!);
        if (size[2]) token.attrSet("height", size[2]);
      }
    } else {
      const token = state.push("obsidian_link", "span", 0);
      token.attrSet("class", embed ? "embed" : "wikilink");
      token.content = display ?? linkText(target);
    }
  }
  state.pos = close + 2;
  return true;
}

/** markdown-it plugin for `[[…]]` and `![[…]]`. Wikilinks never become links (the app has no notes to open). */
export function wikilinkPlugin(md: MarkdownIt): void {
  // Before "link", which comes before "image": both would otherwise take the "[".
  md.inline.ruler.before("link", "wikilink", wikilinkRule);
  md.renderer.rules.obsidian_image = (tokens, idx, _options, _env, self) => `<img${self.renderAttrs(tokens[idx]!)}>`;
  md.renderer.rules.obsidian_link = (tokens, idx, _options, _env, self) => {
    const token = tokens[idx]!;
    return `<span${self.renderAttrs(token)}>${md.utils.escapeHtml(token.content)}</span>`;
  };
}

// --- Which file an image link means ---

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** Resolves "." and ".." and drops empty segments; ".." above the vault root is dropped. */
function normalizePath(path: string): string {
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") out.pop();
    else out.push(segment);
  }
  return out.join("/");
}

function segments(folder: string): string[] {
  return folder === "" ? [] : folder.split("/");
}

function commonPrefixLength(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/**
 * The vault path an image link from the note `fromPath` refers to, or null.
 * `index` is `Meta.imageIndex` (file name → paths). Order:
 * 1. The link as an exact vault path, for every link (`x.png` thus means a root `x.png`
 *    first). A link with a folder may also name a path relative to the note; `./` and `../`
 *    are only relative. If a link with a folder names no path, only paths that end with it count.
 * 2. A file in the note's folder.
 * 3. The only file with that name.
 * 4. Several: the longest common folder prefix with the note's folder, then the shortest
 *    path, then alphabetical.
 * File names are compared exactly first; only if none matches, ignoring case (as Obsidian does).
 */
export function resolveImagePath(link: string, fromPath: string, index: Record<string, string[]>): string | null {
  const cleaned = link.trim().replace(/^\/+/, "");
  const name = cleaned.slice(cleaned.lastIndexOf("/") + 1);
  if (name === "") return null;
  let candidates = index[name] ?? [];
  if (candidates.length === 0) {
    const lower = name.toLowerCase();
    candidates = Object.entries(index)
      .filter(([key]) => key.toLowerCase() === lower)
      .flatMap(([, paths]) => paths);
  }
  if (candidates.length === 0) return null;

  const folder = folderOf(fromPath);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  const hasFolder = cleaned.includes("/");
  const absolute = normalizePath(cleaned);
  const relative = normalizePath(`${folder}/${cleaned}`);
  const tries = /^\.\.?\//.test(cleaned) ? [relative] : hasFolder ? [absolute, relative] : [absolute];
  for (const wanted of tries) {
    const hit = candidates.find((c) => c === wanted) ?? candidates.find((c) => same(c, wanted));
    if (hit) return hit;
  }

  if (hasFolder) {
    const suffix = `/${absolute}`.toLowerCase();
    const tail = candidates.filter((c) => `/${c}`.toLowerCase().endsWith(suffix));
    // No path ends like the link: fall back to the file name, so a moved image still shows.
    if (tail.length > 0) candidates = tail;
  }

  const inFolder = candidates.filter((c) => folderOf(c) === folder);
  if (inFolder.length > 0) candidates = inFolder;
  if (candidates.length === 1) return candidates[0]!;

  const own = segments(folder);
  const ranked = candidates
    .map((path) => ({ path, common: commonPrefixLength(segments(folderOf(path)), own) }))
    .sort((a, b) => b.common - a.common || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return ranked[0]!.path;
}

// --- Loading ---

/**
 * Resolver over the device cache and GitHub. Cache first (`store.image`), else `gh.blob`,
 * stored with `store.putImage`. One object URL per blob SHA for the life of the resolver;
 * a failed load is not remembered, so it is tried again later (e.g. back online).
 * `dispose()` revokes every object URL made so far; later calls make new ones.
 */
export function createImageResolver(store: Store, gh: GitHub, repo: RepoRef): CachingImageResolver {
  const urls = new Map<string, Promise<string | null>>();
  const created = new Set<string>();

  async function load(sha: string, path: string): Promise<string> {
    const type = MIME_TYPES[extension(path)] ?? "application/octet-stream";
    let blob = await store.image(sha);
    if (!blob) {
      // GitHub sends application/octet-stream; <img> needs the real type, SVG above all.
      blob = new Blob([await gh.blob(repo, sha)], { type });
      try {
        await store.putImage(sha, blob);
      } catch {
        // Storage full or unavailable: the image still shows this time.
      }
    }
    const url = URL.createObjectURL(blob.type === type ? blob : new Blob([blob], { type }));
    created.add(url);
    return url;
  }

  const resolve: ImageResolver = async (name, fromPath) => {
    let index: Record<string, string[]>;
    let shas: Record<string, string>;
    try {
      const meta = await store.meta();
      index = meta.imageIndex ?? {};
      shas = meta.imageShas ?? {};
    } catch {
      return null;
    }
    const path = resolveImagePath(name, fromPath, index);
    const sha = path ? shas[path] : undefined;
    if (!path || !sha) return null;

    let url = urls.get(sha);
    if (!url) {
      url = load(sha, path).catch(() => {
        urls.delete(sha);
        return null;
      });
      urls.set(sha, url);
    }
    return url;
  };

  const dispose = () => {
    for (const url of created) URL.revokeObjectURL(url);
    created.clear();
    urls.clear();
  };

  return Object.assign(resolve, { dispose });
}

/**
 * Fills the image placeholders (`img[data-embed]` without `src`) of a rendered card. An image
 * that cannot be resolved becomes a short German note instead of a broken image.
 */
export async function hydrateImages(root: HTMLElement, fromPath: string, resolve: ImageResolver): Promise<void> {
  const images = [...root.querySelectorAll<HTMLImageElement>("img[data-embed]:not([src])")];
  await Promise.all(
    images.map(async (img) => {
      const name = img.getAttribute("data-embed") ?? "";
      let url: string | null = null;
      try {
        url = await resolve(name, fromPath);
      } catch {
        url = null;
      }
      if (url) {
        img.setAttribute("src", url);
        return;
      }
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      const note = img.ownerDocument.createElement("span");
      note.className = "bild-fehlt";
      note.textContent = `Bild nicht verfügbar${offline ? " (offline)" : ""}: ${name}`;
      img.replaceWith(note);
    }),
  );
}
