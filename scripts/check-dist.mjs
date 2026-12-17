// Checks the production build in dist/ before it goes public (runs at the end of `npm run build`).
//
// Fails on
//   - tokens, local paths and dev data: the generic patterns below;
//   - private strings from fixtures/private/forbidden.json (optional, git-ignored; a JSON array
//     of strings, compared case-insensitively). They are never printed, only their number;
//   - absolute URLs with a concrete host, except https://api.github.com, the XML namespace
//     URIs under http://www.w3.org/ and the one link in a Workbox console warning (text only,
//     never requested; see WORKBOX_WARNING);
//   - source maps (.map files or sourceMappingURL comments).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist");
const forbiddenFile = join(root, "fixtures", "private", "forbidden.json");

const GENERIC = [
  { text: "github_pat_", ignoreCase: false },
  { text: "ghp_", ignoreCase: false },
  { text: "gho_", ignoreCase: false },
  { text: "fixtures", ignoreCase: true },
  { text: "dev-fixtures", ignoreCase: true },
  { text: "/Users/", ignoreCase: false },
  { text: "BEGIN PRIVATE KEY", ignoreCase: false },
  { text: "sourceMappingURL", ignoreCase: false },
];

const TEXT_EXTENSIONS = new Set([".html", ".js", ".mjs", ".css", ".json", ".webmanifest", ".svg", ".txt", ".xml", ".map"]);
const URL_PATTERN = /\b(https?|wss?|ftp):\/\/([^\s"'`<>()\\{}|^]*)/gi;
const MAX_HITS_PER_RULE = 3;
// workbox-precaching (PrecacheController) logs "Learn more at <this URL>" for precache entries
// without revision info. Only allowed verbatim and only in the Workbox runtime file.
const WORKBOX_WARNING = "https://bit.ly/wb-precache";

function fail(message) {
  console.error(`check-dist: ${message}`);
  process.exit(1);
}

function loadPrivate() {
  if (!existsSync(forbiddenFile)) return [];
  let list;
  try {
    list = JSON.parse(readFileSync(forbiddenFile, "utf8"));
  } catch {
    fail("fixtures/private/forbidden.json ist kein gültiges JSON.");
  }
  if (!Array.isArray(list) || !list.every((s) => typeof s === "string" && s.trim() !== "")) {
    fail("fixtures/private/forbidden.json muss ein Array nicht leerer Strings sein.");
  }
  return list;
}

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

if (!existsSync(dist)) fail("dist/ fehlt, erst `vite build` ausführen.");

const privateStrings = loadPrivate();
const rules = [
  ...GENERIC.map((p) => ({
    label: `"${p.text}"`,
    regex: new RegExp(escapeRegExp(p.text), p.ignoreCase ? "gi" : "g"),
  })),
  ...privateStrings.map((s, i) => ({ label: `privater Eintrag Nr. ${i + 1}`, regex: new RegExp(escapeRegExp(s), "gi") })),
];
// Excerpts never show a private string or a token.
const masks = [
  ...privateStrings.map((s) => new RegExp(escapeRegExp(s), "gi")),
  /(?<=github_pat_|ghp_|gho_)[A-Za-z0-9_]+|(?:github_pat_|ghp_|gho_)(?=[A-Za-z0-9_])/g,
  // The user name after /Users/ (would land in public CI logs, where forbidden.json is missing).
  /(?<=\/Users\/)[^/\s"'`]+/g,
];

function excerpt(content, index, length) {
  // Masks are searched in a wider window, so a string cut off at the excerpt's edge is
  // recognised as well (fine-grained tokens are about 93 characters long).
  const from = Math.max(0, index - 30);
  const to = Math.min(content.length, index + length + 30);
  const windowStart = Math.max(0, from - 200);
  const window = content.slice(windowStart, to + 200);
  const hidden = new Uint8Array(to - from);
  for (const mask of masks) {
    for (const m of window.matchAll(mask)) {
      const start = windowStart + m.index;
      for (let i = Math.max(start, from); i < Math.min(start + m[0].length, to); i++) hidden[i - from] = 1;
    }
  }
  let text = "";
  for (let i = from; i < to; i++) {
    if (!hidden[i - from]) text += content[i];
    else if (i === from || !hidden[i - from - 1]) text += "***";
  }
  return text.replace(/\s+/g, " ");
}

const problems = [];
const files = listFiles(dist);
if (files.length === 0) fail("dist/ ist leer.");

for (const file of files) {
  const name = relative(dist, file);
  const shown = masks.reduce((text, mask) => text.replace(mask, "***"), name);
  const isText = TEXT_EXTENSIONS.has(extname(file).toLowerCase());
  // Binary files (images, fonts) are read as latin1: ASCII strings stay findable.
  const content = readFileSync(file, isText ? "utf8" : "latin1");

  if (extname(file).toLowerCase() === ".map") problems.push(`${shown}: Source Map im Build`);

  for (const rule of rules) {
    rule.regex.lastIndex = 0;
    if (rule.regex.test(name)) problems.push(`${shown}: Dateiname enthält ${rule.label}`);
    rule.regex.lastIndex = 0;
    let hits = 0;
    for (const match of content.matchAll(rule.regex)) {
      problems.push(`${shown}: ${rule.label} … "${excerpt(content, match.index, match[0].length)}"`);
      if (++hits >= MAX_HITS_PER_RULE) break;
    }
  }

  if (!isText) continue;
  let urlHits = 0;
  for (const match of content.matchAll(URL_PATTERN)) {
    const scheme = match[1].toLowerCase();
    const rest = match[2];
    const host = (/^[a-z0-9.-]*/i.exec(rest)?.[0] ?? "").toLowerCase();
    // "https://" + host or `https://${host}`: no concrete host.
    if (host === "") continue;
    // Allowed hosts only without userinfo or port (no ":" or "@" right after the host).
    const exact = !/[:@]/.test(rest[host.length] ?? "");
    if (exact && scheme === "https" && host === "api.github.com") continue;
    if (exact && scheme === "http" && host === "www.w3.org" && rest.startsWith("www.w3.org/")) continue;
    if (/^workbox-[\w-]+\.js$/.test(name) && content.startsWith(WORKBOX_WARNING, match.index) &&
      !/[\w/.-]/.test(content[match.index + WORKBOX_WARNING.length] ?? "")) continue;
    problems.push(`${shown}: URL mit fremdem Host … "${excerpt(content, match.index, match[0].length)}"`);
    if (++urlHits >= MAX_HITS_PER_RULE) break;
  }
}

if (problems.length > 0) {
  console.error(`check-dist: FEHLER (${problems.length})`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}

const privateNote = privateStrings.length > 0 ? `, ${privateStrings.length} private Einträge` : ", ohne private Liste";
console.log(`check-dist: OK (${files.length} Dateien${privateNote})`);
