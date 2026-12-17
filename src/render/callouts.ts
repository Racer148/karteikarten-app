/**
 * Obsidian callouts for markdown-it.
 *
 * A blockquote whose first line is `[!typ]` (optionally `+` or `-`, then a title) becomes
 * - `> [!typ]- Titel`: `<details class="callout callout-typ">` with `<summary>`, closed,
 * - `> [!typ]+ Titel`: the same, open,
 * - `> [!typ] Titel`: a fixed `<div class="callout callout-typ">`.
 * Without a title, the type with a capital first letter is the title, as in Obsidian.
 * Aliases (faq, tldr, …) get the class of their main type; `data-callout` keeps the type
 * as written. Unknown types keep their own class and look like `note` (card.css).
 */

import type { MarkdownIt, StateCore, Token } from "markdown-it";

/** Obsidian's callout aliases → main type. */
const ALIASES: Record<string, string> = {
  summary: "abstract",
  tldr: "abstract",
  hint: "tip",
  important: "tip",
  check: "success",
  done: "success",
  help: "question",
  faq: "question",
  caution: "warning",
  attention: "warning",
  fail: "failure",
  missing: "failure",
  error: "danger",
  cite: "quote",
};

const HEADER = /^\[!([^\]\s]+)\]([+-]?)[ \t]*(.*)$/;

type CalloutMeta = { type: string; mainType: string; fold: "" | "+" | "-" };

function calloutRule(state: StateCore): void {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.type !== "blockquote_open") continue;
    const paragraph = tokens[i + 1];
    const inline = tokens[i + 2];
    if (paragraph?.type !== "paragraph_open" || inline?.type !== "inline") continue;
    const newline = inline.content.indexOf("\n");
    const firstLine = newline < 0 ? inline.content : inline.content.slice(0, newline);
    const match = HEADER.exec(firstLine.trim());
    if (!match) continue;

    // The matching blockquote_close.
    let close = -1;
    for (let j = i + 1, depth = 1; j < tokens.length; j++) {
      if (tokens[j]!.type === "blockquote_open") depth++;
      else if (tokens[j]!.type === "blockquote_close" && --depth === 0) {
        close = j;
        break;
      }
    }
    if (close < 0) continue;

    // Only letters, digits and "-" reach class names and attributes.
    const type = match[1]!.toLowerCase().replace(/[^\p{L}\p{N}-]+/gu, "-");
    const meta: CalloutMeta = { type, mainType: ALIASES[type] ?? type, fold: match[2] as CalloutMeta["fold"] };
    const title = match[3]!.trim() || match[1]!.charAt(0).toUpperCase() + match[1]!.slice(1).toLowerCase();

    const open = tokens[i]!;
    const make = (type: string, tag: string, nesting: Token["nesting"]) => {
      const token = new state.Token(type, tag, nesting);
      token.block = true;
      token.level = open.level;
      token.meta = meta;
      return token;
    };
    const titleInline = new state.Token("inline", "", 0);
    titleInline.content = title;
    titleInline.children = [];
    titleInline.map = inline.map;

    const head = [
      make("callout_open", meta.fold ? "details" : "div", 1),
      make("callout_title_open", meta.fold ? "summary" : "div", 1),
      titleInline,
      make("callout_title_close", meta.fold ? "summary" : "div", -1),
      make("callout_content_open", "div", 1),
    ];
    const tail = [make("callout_content_close", "div", -1), make("callout_close", meta.fold ? "details" : "div", -1)];

    // The rest of the first paragraph stays as content; with nothing left it goes.
    let removeFirstParagraph = 0;
    if (newline < 0) removeFirstParagraph = 3;
    else inline.content = inline.content.slice(newline + 1);

    tokens.splice(close, 1, ...tail);
    tokens.splice(i, 1 + removeFirstParagraph, ...head);
    i += head.length - 1;
  }
}

function attr(md: MarkdownIt, value: string): string {
  return md.utils.escapeHtml(value);
}

/** markdown-it plugin; runs after block parsing, before inline parsing (titles may hold Markdown). */
export function calloutPlugin(md: MarkdownIt): void {
  md.core.ruler.after("block", "obsidian_callouts", calloutRule);
  const rules = md.renderer.rules;
  rules.callout_open = (tokens, idx) => {
    const meta = tokens[idx]!.meta as CalloutMeta;
    const classes = `callout callout-${attr(md, meta.mainType)}`;
    const tag = meta.fold ? "details" : "div";
    return `<${tag} class="${classes}" data-callout="${attr(md, meta.type)}"${meta.fold === "+" ? " open" : ""}>\n`;
  };
  rules.callout_close = (tokens, idx) => `</${tokens[idx]!.tag}>\n`;
  rules.callout_title_open = (tokens, idx) => `<${tokens[idx]!.tag} class="callout-title">`;
  rules.callout_title_close = (tokens, idx) => `</${tokens[idx]!.tag}>\n`;
  rules.callout_content_open = () => `<div class="callout-content">\n`;
  rules.callout_content_close = () => `</div>\n`;
}
