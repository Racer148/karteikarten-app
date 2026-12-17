/**
 * Card text (Markdown with Obsidian extensions) → sanitised HTML, the way Obsidian shows it.
 *
 * `renderMarkdown` is synchronous and does no I/O; images come out as placeholders
 * `<img data-embed="…">` that `hydrateImages` fills later. It needs a DOM (DOMPurify):
 * the browser, or jsdom in tests. Without one it throws rather than return unchecked HTML.
 *
 * The HTML belongs in an element with class `karte` (styles in card.css).
 */

import DOMPurify from "dompurify";
import MarkdownIt, { type StateInline } from "markdown-it";
import markdownItKatex from "@vscode/markdown-it-katex";
import "katex/dist/katex.min.css";
import "./card.css";
import { calloutPlugin } from "./callouts";
import { wikilinkPlugin } from "./embeds";

export { createImageResolver, hydrateImages, resolveImagePath, type CachingImageResolver, type ImageResolver } from "./embeds";

// --- Text that Obsidian does not show ---

/** SR scheduling comments, also several per line or across lines. */
const SR_COMMENT = /<!--SR:[\s\S]*?-->/g;
/** Obsidian comments `%%…%%`, inline or across lines. */
const OBSIDIAN_COMMENT = /%%[\s\S]*?%%/g;
/** The plugin's OBSIDIAN_TAG_AT_STARTOFLINE_REGEX (main.js), without its g/i flags. */
const OBSIDIAN_TAG_AT_STARTOFLINE_REGEX = /^#[^\s#]+/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** A line that holds nothing but tags, like "#flashcards/fach #wichtig". */
function isTagLine(line: string): boolean {
  let rest = line.trim();
  if (rest === "") return false;
  while (rest !== "") {
    const match = OBSIDIAN_TAG_AT_STARTOFLINE_REGEX.exec(rest);
    if (!match) return false;
    rest = rest.slice(match[0].length).trimStart();
  }
  return true;
}

/** Drops SR comments everywhere; Obsidian comments and pure tag lines outside fenced code. */
function hideNonContent(md: string): string {
  const lines = md.replace(SR_COMMENT, "").split("\n");
  const out: string[] = [];
  let prose: string[] = [];
  const flushProse = () => {
    out.push(...prose.join("\n").replace(OBSIDIAN_COMMENT, "").split("\n").filter((line) => !isTagLine(line)));
    prose = [];
  };
  let fence: string | null = null;
  for (const line of lines) {
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      out.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
    } else if (marker) {
      flushProse();
      out.push(line);
      fence = marker;
    } else {
      prose.push(line);
    }
  }
  flushProse();
  return out.join("\n");
}

// --- ==highlight== ---

const isSpace = (code: number) => code === 0x20 || code === 0x09 || code === 0x0a;

/**
 * Obsidian's `==text==` → `<mark>`. The text must not start or end with a space (so
 * "a == b" stays as it is). Simplification: the first fitting "==" closes, even inside code.
 */
function highlightRule(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const start = state.pos;
  if (src.charCodeAt(start) !== 0x3d || src.charCodeAt(start + 1) !== 0x3d) return false;
  const first = src.charCodeAt(start + 2);
  if (Number.isNaN(first) || isSpace(first) || first === 0x3d) return false;
  let end = src.indexOf("==", start + 3);
  while (end >= 0 && end + 2 <= state.posMax && isSpace(src.charCodeAt(end - 1))) end = src.indexOf("==", end + 1);
  if (end < 0 || end + 2 > state.posMax) return false;

  if (!silent) {
    state.push("mark_open", "mark", 1);
    const max = state.posMax;
    state.pos = start + 2;
    state.posMax = end;
    state.md.inline.tokenize(state);
    state.posMax = max;
    state.push("mark_close", "mark", -1);
  }
  state.pos = end + 2;
  return true;
}

// --- $…$ right after inline HTML ---

/**
 * @vscode/markdown-it-katex refuses `$…$` while the last token is an opening inline HTML tag
 * like `<span style=…>`, even with text in between. Obsidian renders such math, and the
 * plugin's clozes are exactly such spans (`==$x$==` → `<span style='color:#2196f3'>$x$</span>`).
 * This rule runs just before the math rules and only ends the HTML token's run (flushes the
 * pending text, or adds an empty text token); it never consumes input. Inside an open
 * `<code>` or `<kbd>` it does nothing, so `$…$` there stays literal text.
 */
function mathAfterHtmlRule(state: StateInline, silent: boolean): boolean {
  if (silent || state.src.charCodeAt(state.pos) !== 0x24 /* $ */) return false;
  if (insideLiteralHtml(state.tokens)) return false;
  if (state.pending !== "") state.pushPending();
  else if (state.tokens.at(-1)?.type === "html_inline") state.push("text", "", 0);
  return false;
}

const LITERAL_TAGS = new Set(["code", "kbd"]);

/** True if the inline HTML tags so far leave a `<code>` or `<kbd>` open. */
function insideLiteralHtml(tokens: StateInline["tokens"]): boolean {
  const open: string[] = [];
  for (const token of tokens) {
    if (token.type !== "html_inline") continue;
    const tag = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(token.content);
    if (!tag) continue;
    const name = tag[2]!.toLowerCase();
    if (tag[1]) {
      const at = open.lastIndexOf(name);
      if (at >= 0) open.length = at;
    } else if (!token.content.endsWith("/>")) {
      open.push(name);
    }
  }
  return open.some((name) => LITERAL_TAGS.has(name));
}

// --- Parser ---

const md = new MarkdownIt({
  html: true,
  linkify: true,
  // Obsidian's "strictLineBreaks" is off in the vault (Obsidian's default): a single newline
  // is a line break. Fixed here on purpose; the app does not read the vault's app.json.
  breaks: true,
});
// The plugin brings KaTeX itself (its CommonJS build); importing "katex" here as well would
// bundle a second copy.
// The package is CommonJS (`exports.default`). The build and Vitest hand over the function;
// Vite's dev pre-bundling hands over the module object, so take its `default` if there is one.
const katexPlugin =
  (markdownItKatex as unknown as { default?: typeof markdownItKatex }).default ?? markdownItKatex;
md.use(katexPlugin, { throwOnError: false });
md.inline.ruler.after("escape", "math_after_html", mathAfterHtmlRule);
md.use(calloutPlugin);
md.use(wikilinkPlugin);
md.inline.ruler.before("emphasis", "highlight", highlightRule);

// --- Sanitising ---

const PURIFY_CONFIG = {
  // KaTeX's MathML keeps the TeX source in <semantics><annotation encoding="application/x-tex">.
  ADD_TAGS: ["semantics", "annotation"],
  ADD_ATTR: ["encoding"],
  // <style> would restyle the whole app; form controls have no place on a card.
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option"],
  RETURN_DOM: true as const,
};

const CLOZE_SHOWN = /^\s*color\s*:\s*#2196f3\s*;?\s*$/i;
const CLOZE_HIDDEN = /^\s*color\s*:\s*var\(--code-comment\)\s*;?\s*$/i;

/** An URL that would load from outside the app: any scheme (except data:image) or `//host`. */
function isForeignUrl(url: string): boolean {
  // Normalise like a browser's URL parser: control characters and spaces vanish, "\" acts as "/".
  const u = url.replace(/[\u0000-\u0020\u007f]/g, "").replace(/\\/g, "/");
  return /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(u) && !/^data:image\//i.test(u);
}

function safeDecode(src: string): string {
  try {
    return decodeURI(src);
  } catch {
    return src;
  }
}

/**
 * Fix-ups on the sanitised tree (an inert document, so nothing loads): links, images and
 * the plugin's cloze spans. Returns the image names in order of appearance.
 */
function finish(body: HTMLElement): string[] {
  const doc = body.ownerDocument;

  for (const a of body.querySelectorAll("a")) {
    const href = a.getAttribute("href") ?? "";
    if (/^(https?:|mailto:)/i.test(href)) {
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
    } else {
      // Note links and anchors have nothing to open in the app: plain text.
      a.removeAttribute("href");
      a.removeAttribute("target");
    }
  }

  // Responsive sources would load past the placeholder logic below.
  for (const el of body.querySelectorAll("[srcset], [sizes]")) {
    el.removeAttribute("srcset");
    el.removeAttribute("sizes");
  }
  // SVG <image href> / xlink:href to anything outside the app: the element goes.
  for (const el of body.querySelectorAll("image, feImage")) {
    const foreign = [...el.attributes].some((a) => (a.localName === "href" || a.name.endsWith(":href")) && isForeignUrl(a.value));
    if (foreign) el.remove();
  }

  for (const img of body.querySelectorAll("img")) {
    // Obsidian's size in Markdown images: ![alt|300](x.png), ![alt|300x200](x.png).
    const sized = /^(.*?)\|(\d+)(?:x(\d+))?$/.exec(img.getAttribute("alt") ?? "");
    if (sized) {
      img.setAttribute("alt", sized[1]!.trim());
      img.setAttribute("width", sized[2]!);
      if (sized[3]) img.setAttribute("height", sized[3]);
    }
    if (img.hasAttribute("data-embed")) {
      img.removeAttribute("src");
      continue;
    }
    const src = img.getAttribute("src");
    if (src === null || /^data:image\//i.test(src)) continue;
    if (isForeignUrl(src)) {
      // External (the CSP would block it anyway) or another scheme: alt text instead.
      const note = doc.createElement("span");
      note.className = "bild-extern";
      note.textContent = img.getAttribute("alt")?.trim() || "Bild extern";
      img.replaceWith(note);
    } else {
      // A vault path, e.g. ![](Bilder/x.png) or <img src="x.png">.
      img.setAttribute("data-embed", safeDecode(src));
      img.removeAttribute("src");
    }
  }

  // The plugin's cloze markup (see clozeFormatter in core/parser.ts): style → class.
  for (const span of body.querySelectorAll("span[style]")) {
    const style = span.getAttribute("style") ?? "";
    if (CLOZE_SHOWN.test(style)) span.classList.add("cloze");
    else if (CLOZE_HIDDEN.test(style)) span.classList.add("cloze", "cloze-hidden");
    else continue;
    span.removeAttribute("style");
  }

  const images: string[] = [];
  for (const img of body.querySelectorAll("img[data-embed]")) {
    const name = img.getAttribute("data-embed")!;
    if (!images.includes(name)) images.push(name);
  }
  return images;
}

/**
 * Card Markdown → sanitised HTML and the image names it embeds (as written, resolved later
 * against `fromPath`). `fromPath` is the note's vault path; rendering itself does not use it.
 */
export function renderMarkdown(text: string, _fromPath: string): { html: string; images: string[] } {
  if (!DOMPurify.isSupported) {
    throw new Error("renderMarkdown braucht ein DOM (DOMPurify), sonst bliebe das HTML ungeprüft.");
  }
  const raw = md.render(hideNonContent(text));
  const body = DOMPurify.sanitize(raw, PURIFY_CONFIG) as HTMLElement | null;
  if (!body) return { html: "", images: [] };
  const images = finish(body);
  return { html: body.innerHTML, images };
}
