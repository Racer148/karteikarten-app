/**
 * Tags of a note, read from its text. Replaces Obsidian's metadataCache, which
 * the Spaced Repetition plugin asks for tags:
 *
 * - `noteTags` = Obsidian's `getAllTags(cache)`: frontmatter tags, then inline tags.
 * - `inlineTags` = `cache.tags`: inline tags with their (0-based) line.
 * - `pluginFrontmatterTags` = the plugin's `SRTFile.getFrontmatterTags`.
 *
 * Obsidian's rules, taken from its app bundle (1.15):
 * - Frontmatter: `parseFrontMatterTags` takes the first key matching /^tags$/i. A string
 *   counts as one tag; in a list only strings count. Empty values and values with a
 *   space are dropped, a missing "#" is added.
 * - Inline: a tag matches TAG_REGEX at a position where the inline tokenizer stops,
 *   i.e. at the start of the inline text or after whitespace. Pure numbers (#123) are
 *   no tags. Code, math, HTML comments, wikilinks and link targets hold no tags.
 *
 * The inline scan is an approximation of Obsidian's Markdown parser: it handles
 * fenced code blocks, $$ math blocks, HTML comments, inline code and math, escapes,
 * wikilinks and link targets line by line. Indented code blocks and tags directly
 * after inline markup (like "**#tag**") are not treated like Obsidian.
 */

/** Obsidian's tag pattern (`sM` in its bundle). */
const TAG_CHARS = String.raw`[^ -⁯⸀-⹿'!"#$%&()*+,.:;<=>?@^\x60{|}~\[\]\\\s]+`;
const INLINE_TAG = new RegExp(String.raw`(^|\s)(#${TAG_CHARS})`, "g");
const NUMBER_TAG = /^#\d+$/;

/** A frontmatter value as YAML would read it (only what tags need). */
type YamlValue = string | number | boolean | null | YamlValue[];

export type TagWithLine = { tag: string; line: number };

/** The frontmatter as Obsidian reads it, or null if the note has none. */
type Frontmatter = { keys: Map<string, YamlValue>; lineCount: number };

/** The text without a leading byte order mark (Obsidian drops it before parsing). */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function splitLines(text: string): string[] {
  return stripBom(text).split(/\r\n|\r|\n/);
}

/**
 * Number of lines of the frontmatter block including both fences, 0 if there is none.
 * One rule for tags and parser, the plugin's (`splitNoteIntoFrontmatterAndContent`):
 * the first line is exactly "---" and a later line is exactly "---". Obsidian opens the
 * same way; it would also close on a line that merely starts with "---" (e.g. "----"),
 * which we do not mirror.
 */
export function frontmatterLineCount(lines: string[]): number {
  if (lines[0] !== "---") return 0;
  const end = lines.indexOf("---", 1);
  return end < 0 ? 0 : end + 1;
}

function readFrontmatter(lines: string[]): Frontmatter | null {
  const lineCount = frontmatterLineCount(lines);
  if (lineCount === 0) return null;
  return { keys: parseYamlTopLevel(lines.slice(1, lineCount - 1)), lineCount };
}

// --- Minimal YAML: top-level keys with scalar, flow list or block list values. ---

function parseYamlScalar(raw: string): YamlValue {
  const text = raw.trim();
  if (text.startsWith('"')) {
    const end = text.lastIndexOf('"');
    const inner = end > 0 ? text.slice(1, end) : text.slice(1);
    return inner.replace(/\\(.)/g, (_m, c: string) => ({ n: "\n", t: "\t" })[c] ?? c);
  }
  if (text.startsWith("'")) {
    const end = text.lastIndexOf("'");
    return (end > 0 ? text.slice(1, end) : text.slice(1)).replace(/''/g, "'");
  }
  const plain = text.replace(/\s+#.*$/, "");
  if (plain === "" || /^(null|Null|NULL|~)$/.test(plain)) return null;
  if (/^(true|True|TRUE)$/.test(plain)) return true;
  if (/^(false|False|FALSE)$/.test(plain)) return false;
  if (/^[-+]?(\d+|\d*\.\d+|\d+\.\d*)([eE][-+]?\d+)?$/.test(plain)) return Number(plain);
  return plain;
}

/** Splits a flow list body "a, 'b, c', d" at top-level commas. */
function splitFlowList(body: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const ch of body) {
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      items.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  items.push(current);
  return items.map((item) => item.trim()).filter((item, i, all) => item !== "" || i < all.length - 1);
}

function parseYamlTopLevel(lines: string[]): Map<string, YamlValue> {
  const keys = new Map<string, YamlValue>();
  for (let i = 0; i < lines.length; i++) {
    const match = /^([^\s#'"\-][^:]*?|"[^"]*"|'[^']*')\s*:(?:\s+(.*)|\s*)$/.exec(lines[i]!);
    if (!match) continue;
    const key = match[1]!.replace(/^["']|["']$/g, "");
    const rest = (match[2] ?? "").trim();
    if (rest.startsWith("[")) {
      let flow = rest;
      while (!flow.includes("]") && i + 1 < lines.length) flow += " " + lines[++i]!.trim();
      const body = flow.slice(1, flow.lastIndexOf("]") >= 0 ? flow.lastIndexOf("]") : undefined);
      keys.set(key, splitFlowList(body).map(parseYamlScalar));
    } else if (rest === "" || rest.startsWith("#")) {
      const items: YamlValue[] = [];
      while (i + 1 < lines.length) {
        const item = /^\s*-(?:\s+(.*)|\s*)$/.exec(lines[i + 1]!);
        if (!item) {
          if (lines[i + 1]!.trim() === "") {
            i++;
            continue;
          }
          break;
        }
        items.push(parseYamlScalar(item[1] ?? ""));
        i++;
      }
      keys.set(key, items.length > 0 ? items : null);
    } else {
      keys.set(key, parseYamlScalar(rest));
    }
  }
  return keys;
}

// --- Frontmatter tags ---

/** Obsidian's `parseFrontMatterTags`. */
function obsidianFrontmatterTags(frontmatter: Frontmatter | null): string[] {
  if (!frontmatter) return [];
  let value: YamlValue | undefined;
  for (const [key, v] of frontmatter.keys) {
    if (/^tags$/i.test(key)) {
      value = v;
      break;
    }
  }
  if (!value) return [];
  const list = typeof value === "string" ? [value.trim()] : Array.isArray(value) ? value.filter((v) => typeof v === "string").map((v) => v.trim()) : [];
  return list.filter((tag) => tag !== "" && !tag.includes(" ")).map((tag) => (tag.startsWith("#") ? tag : "#" + tag));
}

/** JavaScript's `value + ""`. */
function jsString(value: YamlValue | undefined): string {
  if (Array.isArray(value)) return value.map((v) => (v === null ? "" : jsString(v))).join(",");
  return String(value);
}

/**
 * The plugin's `SRTFile.getFrontmatterTags`: `frontmatter["tags"] + ""`, split at
 * commas, "#" added. Mirrors its quirks (a missing key gives "#undefined").
 */
export function pluginFrontmatterTags(text: string): string[] {
  const frontmatter = readFrontmatter(splitLines(text));
  if (!frontmatter || frontmatter.keys.size === 0) return [];
  const str = jsString(frontmatter.keys.get("tags"));
  if (!str) return [];
  return str
    .split(",")
    .filter((tag) => tag !== "")
    .map((tag) => (tag.startsWith("#") ? tag : "#" + tag));
}

// --- Inline tags ---

/** Blanks out parts of a line that cannot hold tags. */
function maskInline(line: string): string {
  return (
    line
      // Escapes like \# (two characters, like Obsidian's escape token).
      .replace(/\\[!-/:-@[-`{-~]/g, "  ")
      // Inline code: a backtick run up to the same run.
      .replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, (m) => " ".repeat(m.length))
      // Inline math.
      .replace(/\$\$[^$]*\$\$|\$(?=\S)[^$]*?\S\$|\$[^\s$]\$/g, (m) => " ".repeat(m.length))
      // Wikilinks and embeds.
      .replace(/!?\[\[[^\]]*\]\]/g, (m) => " ".repeat(m.length))
      // Targets of Markdown links.
      .replace(/\]\([^)]*\)/g, (m) => "]" + " ".repeat(m.length - 1))
  );
}

/** Inline tags like Obsidian's `cache.tags`, with 0-based line numbers. */
export function inlineTags(text: string): TagWithLine[] {
  const lines = splitLines(text);
  const frontmatter = readFrontmatter(lines);
  const result: TagWithLine[] = [];
  let fence: { char: string; length: number } | null = null;
  let inMathBlock = false;
  let inComment = false;

  for (let lineNo = frontmatter ? frontmatter.lineCount : 0; lineNo < lines.length; lineNo++) {
    let line = lines[lineNo]!;
    const content = line.replace(/^(\s*>)*\s*/, "");

    if (fence) {
      const close = new RegExp(`^${fence.char === "`" ? "`" : "~"}{${fence.length},}\\s*$`);
      if (close.test(content)) fence = null;
      continue;
    }
    if (inMathBlock) {
      if (content.includes("$$")) inMathBlock = false;
      continue;
    }

    // HTML comments, also across lines.
    let visible = "";
    while (line.length > 0) {
      if (inComment) {
        const end = line.indexOf("-->");
        if (end < 0) {
          visible += " ".repeat(line.length);
          line = "";
        } else {
          visible += " ".repeat(end + 3);
          line = line.slice(end + 3);
          inComment = false;
        }
      } else {
        const start = line.indexOf("<!--");
        if (start < 0) {
          visible += line;
          line = "";
        } else {
          visible += line.slice(0, start) + "    ";
          line = line.slice(start + 4);
          inComment = true;
        }
      }
    }

    const opening = /^(`{3,}|~{3,})/.exec(visible.replace(/^(\s*>)*\s*/, ""));
    if (opening) {
      fence = { char: opening[1]![0]!, length: opening[1]!.length };
      continue;
    }
    const trimmed = visible.trim();
    if (trimmed.startsWith("$$") && !(trimmed.length > 2 && trimmed.slice(2).includes("$$"))) {
      inMathBlock = true;
      continue;
    }

    for (const match of maskInline(visible).matchAll(INLINE_TAG)) {
      const tag = match[2]!;
      if (!NUMBER_TAG.test(tag)) result.push({ tag, line: lineNo });
    }
  }
  return result;
}

/** All tags of a note like Obsidian's `getAllTags`: frontmatter tags first, then inline tags. */
export function noteTags(text: string): string[] {
  const frontmatter = readFrontmatter(splitLines(text));
  return [...obsidianFrontmatterTags(frontmatter), ...inlineTags(text).map((t) => t.tag)];
}
