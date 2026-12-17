#!/usr/bin/env node
// Erfasst Referenzdaten aus dem laufenden Obsidian (Plugin Spaced Repetition)
// und kopiert die zugehörigen Vault-Dateien nach fixtures/private/.
//
// Aufruf: node scripts/capture-reference.mjs [--config <datei>]
//
// Die Konfiguration (Vorgabe: fixtures/private/capture.json, nicht eingecheckt):
//   {
//     "vault": "/Pfad/zum/Vault",
//     "folders": [{ "dir": "Ordner/relativ/zum/Vault", "recursive": false }]
//   }
// "recursive": true nimmt auch Markdown-Dateien in Unterordnern mit.
//
// Nur lesend gegenüber dem Vault: Das Skript lässt das Plugin die Karteikarten-
// Dateien mit seinem eigenen Parser neu einlesen, aber in einem Schatten-Kern.
// Der Stapelbaum des Plugins, seine Einstellungen und data.json bleiben unberührt.
// Jeder Schreibversuch des Plugins (über vault, vault.adapter oder fileManager)
// wird abgefangen, protokolliert und verweigert; dann bricht das Skript ab.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, matchesGlob, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ID = "obsidian-spaced-repetition";
const PLUGIN_DATA = `.obsidian/plugins/${PLUGIN_ID}/data.json`;
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(projectRoot, "fixtures", "private");

function loadConfig(argv) {
  const i = argv.indexOf("--config");
  const file = i >= 0 ? resolve(argv[i + 1] ?? "") : join(outDir, "capture.json");
  if (!existsSync(file)) {
    console.error(`Konfiguration fehlt: ${file}\nAufruf: node scripts/capture-reference.mjs [--config <datei>]`);
    process.exit(2);
  }
  const config = JSON.parse(readFileSync(file, "utf8"));
  const ok =
    typeof config.vault === "string" &&
    Array.isArray(config.folders) &&
    config.folders.length > 0 &&
    config.folders.every((f) => typeof f.dir === "string" && typeof f.recursive === "boolean");
  if (!ok) {
    console.error(`Ungültige Konfiguration in ${file}: erwartet { vault: string, folders: [{ dir: string, recursive: boolean }] }`);
    process.exit(2);
  }
  return { vault: resolve(config.vault), folders: config.folders };
}

function listMarkdown(vault, dir, recursive) {
  const abs = join(vault, dir);
  const out = [];
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (recursive) out.push(...listMarkdown(vault, rel, true));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(rel);
    }
  }
  return out.sort();
}

// Wie SettingsUtil.isPathInFoldersToIgnore: startsWith oder Glob (minimatch).
function isIgnored(path, patterns) {
  return patterns.some((p) => path.startsWith(p) || matchesGlob(path, p));
}

// JavaScript, das im laufenden Obsidian ausgeführt wird. Muss ohne Backslash
// auskommen, weil die CLI "\n" und "\t" in Werten umwandelt.
function buildEvalCode(paths) {
  const code = `(async () => {
  const PATHS = ${JSON.stringify(paths)};
  const plugin = app.plugins.plugins[${JSON.stringify(PLUGIN_ID)}];
  if (!plugin) throw new Error("Plugin nicht geladen");
  const dm = plugin.dataManager;
  const core = dm && dm.osrCore;
  if (!core) throw new Error("OSR-Kern nicht initialisiert");

  // RepItemState im Plugin.
  const NEW_ITEM = 0 /* NewItem */;
  const DUE_ITEM = 1 /* DueItem */;
  const ANY_ITEM = 2 /* AnyItem */;

  // Schreibschutz: Jeder Schreibversuch wird protokolliert und verweigert.
  const writeAttempts = [];
  const refuse = (name) => () => {
    writeAttempts.push(name);
    throw new Error("blockiert: " + name);
  };
  const readOnly = (target, label, blocked, overrides = {}) => new Proxy(target, {
    get(t, key) {
      if (blocked.includes(key)) return refuse(label + "." + String(key));
      if (Object.hasOwn(overrides, key)) return overrides[key];
      const v = Reflect.get(t, key, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const readOnlyAdapter = readOnly(app.vault.adapter, "vault.adapter", ["write", "writeBinary", "append",
    "process", "mkdir", "remove", "rmdir", "rename", "copy", "trashSystem", "trashLocal"]);
  const readOnlyVault = readOnly(app.vault, "vault", ["modify", "modifyBinary", "process", "append",
    "create", "createBinary", "createFolder", "delete", "trash", "rename", "copy"], { adapter: readOnlyAdapter });
  // SRNoteTFile nutzt fileManager nur zum Schreiben (processFrontMatter).
  const refusingFileManager = new Proxy({}, {
    get(_, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      return refuse("fileManager." + key);
    },
  });
  const srFile = (tfile) => {
    const f = dm.createSRNoteTFile(tfile);
    f.vault = readOnlyVault;
    f.fileManager = refusingFileManager;
    f.write = refuse("write " + tfile.path);
    f.setNoteSchedule = refuse("setNoteSchedule " + tfile.path);
    return f;
  };

  // Schatten-Kern: erbt Einstellungen und Methoden, hat aber eigenen Stapelbaum.
  const Deck = core.reviewableDeckTree.constructor;
  const shadow = Object.create(core);
  shadow.osrNoteGraph = null;
  shadow.fullDeckTree = new Deck("root", null);
  shadow._noteReviewQueue = { addNoteToQueue() {} };
  const notes = new Map();
  const loadNote = Object.getPrototypeOf(core).loadNote;
  shadow.loadNote = async function (noteFile, topicPath) {
    const note = await loadNote.call(this, noteFile, topicPath);
    notes.set(noteFile.path, note);
    return note;
  };

  for (const path of PATHS) {
    const tfile = app.vault.getAbstractFileByPath(path);
    if (!tfile) throw new Error("Datei fehlt in Obsidian: " + path);
    await shadow.processFile(srFile(tfile));
  }

  // Wie OsrCore.finalizeLoad und DeckTreeFilter.filterForRemainingRepItems (Review).
  const tree = shadow.fullDeckTree.clone();
  tree.sortSubdecksList();
  const bury = core._questionPostponementList;
  const remaining = tree.copyWithRepItemFilter((r) => (r.isNew || r.isDue) && !bury.includes(r.question));
  const deckTree = [];
  const walk = (d, rd, prefix) => {
    for (let i = 0; i < d.subdecks.length; i++) {
      const s = d.subdecks[i];
      const rs = rd.subdecks[i];
      const path = prefix ? prefix + "/" + s.deckName : s.deckName;
      deckTree.push({
        path,
        total: s.getDistinctRepItemCount(ANY_ITEM, true),
        due: rs.getDistinctRepItemCount(DUE_ITEM, true),
        new: rs.getDistinctRepItemCount(NEW_ITEM, true),
      });
      walk(s, rs, path);
    }
  };
  walk(tree, remaining, "");

  // "Heute" wie LiveDateProvider.today.
  const sod = core.settings.startOfDay.split(":").map((x) => parseInt(x, 10));
  let today = window.moment().startOf("day");
  if (sod.length === 3 && sod[0] !== 0 && sod[1] !== 0 && sod[2] !== 0) {
    const boundary = window.moment().hour(sod[0]).minute(sod[1]).second(sod[2]).millisecond(0);
    if (window.moment().isBefore(boundary)) today = window.moment().startOf("day").subtract(1, "day");
  }

  const files = PATHS.map((path) => {
    const note = notes.get(path);
    const questions = note ? note.questionList.map((q) => ({
      deckPaths: q.topicPathList.list.map((tp) => tp.path.join("/")),
      originalText: q.questionText.original,
      cards: q.cards.map((c) => ({
        front: c.front,
        back: c.back,
        schedule: c.scheduleInfo ? c.scheduleInfo.formatScheduleAsSRHtmlComment() : null,
      })),
    })) : [];
    return { path, questions };
  });

  // Gegenprobe: CommentParser.parseSM2Schedule setzt delayedBeforeReviewTicks = dueDate - today.
  let todayFromPlugin = null;
  for (const card of tree.getFlattenedRepItemArray(ANY_ITEM, true)) {
    const s = card.scheduleInfo;
    if (s && s.dueDate) {
      todayFromPlugin = window.moment(s.dueDate.valueOf() - s.delayedBeforeReviewTicks).format("YYYY-MM-DD");
      break;
    }
  }

  return JSON.stringify({
    pluginVersion: plugin.manifest.version,
    today: today.format("YYYY-MM-DD"),
    todayFromPlugin,
    writeAttempts,
    files,
    deckTree,
  });
})()`;
  if (code.includes("\\")) throw new Error("Eval-Code darf keinen Backslash enthalten");
  return code;
}

// Obsidian nicht erreichbar: Die CLI hängt, bis alarm sie per Signal beendet.
class ObsidianUnreachable extends Error {}

function runObsidianEval(vaultName, code) {
  const res = spawnSync(
    "perl",
    ["-e", "alarm 60; exec @ARGV", "obsidian", "eval", `vault=${vaultName}`, `code=${code}`],
    { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const out = (res.stdout ?? "").trim();
  if (res.signal !== null) throw new ObsidianUnreachable(`obsidian eval abgebrochen (Signal ${res.signal})`);
  if (res.status === 0 && out.startsWith("=> ")) return out.slice(3);
  // JS-Ausnahmen meldet die CLI als "Error: …" (Status 0); alles andere auch: sofort abbrechen.
  throw new Error(`obsidian eval fehlgeschlagen (Status ${res.status}): ${(out || res.stderr || "").slice(0, 500)}`);
}

function evalWithRetry(vaultName, code) {
  const attempts = 3;
  for (let i = 1; ; i++) {
    try {
      return runObsidianEval(vaultName, code);
    } catch (err) {
      if (!(err instanceof ObsidianUnreachable) || i >= attempts) throw err;
      console.warn(`Versuch ${i}: ${err.message}. Starte Obsidian und warte 10 s …`);
      spawnSync("open", ["-g", "-a", "Obsidian"], { stdio: "ignore" });
      spawnSync("sleep", ["10"]);
    }
  }
}

function containsTrimmedLines(text, search) {
  const src = text.split(/\r?\n/).map((l) => l.trim());
  const needle = search.split(/\r?\n/).map((l) => l.trim());
  for (let i = 0; i + needle.length <= src.length; i++) {
    if (needle.every((l, j) => src[i + j] === l)) return true;
  }
  return false;
}

function main() {
  const { vault, folders } = loadConfig(process.argv.slice(2));
  const pluginData = JSON.parse(readFileSync(join(vault, PLUGIN_DATA), "utf8"));
  const ignore = pluginData.settings?.noteFoldersToIgnore ?? [];
  const paths = folders.flatMap((s) => listMarkdown(vault, s.dir, s.recursive)).filter((p) => !isIgnored(p, ignore));

  const raw = evalWithRetry(basename(vault), buildEvalCode(paths));
  const result = JSON.parse(raw);
  if (result.writeAttempts.length > 0) {
    throw new Error(`Plugin wollte schreiben (abgefangen): ${result.writeAttempts.join("; ")}`);
  }
  if (result.todayFromPlugin !== null && result.todayFromPlugin !== result.today) {
    throw new Error(`today ${result.today} weicht vom Plugin ab (${result.todayFromPlugin})`);
  }

  rmSync(join(outDir, "vault"), { recursive: true, force: true });
  for (const rel of [...paths, PLUGIN_DATA]) {
    const dest = join(outDir, "vault", rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(vault, rel), dest);
  }

  // Gegenprobe: Jede Frage steht in der kopierten Datei, wörtlich oder wie bei
  // MultiLineTextFinder.find zeilenweise getrimmt (das Plugin entfernt z. B.
  // Leerzeichen am Zeilenende aus QuestionText.original).
  let trimmedMatches = 0;
  for (const f of result.files) {
    const text = readFileSync(join(outDir, "vault", f.path), "utf8");
    for (const q of f.questions) {
      if (text.includes(q.originalText)) continue;
      if (!containsTrimmedLines(text, q.originalText)) throw new Error(`Frage nicht in Kopie gefunden: ${f.path}`);
      trimmedMatches++;
    }
  }

  const reference = {
    capturedAt: new Date().toISOString(),
    today: result.today,
    files: result.files,
    deckTree: result.deckTree,
  };
  writeFileSync(join(outDir, "reference.json"), JSON.stringify(reference, null, 2) + "\n");

  const cardCount = (prefix) =>
    reference.files.filter((f) => f.path.startsWith(prefix)).flatMap((f) => f.questions).reduce((n, q) => n + q.cards.length, 0);
  console.log(`Plugin ${result.pluginVersion}, today ${reference.today}`);
  for (const s of folders) console.log(`${s.dir}: ${cardCount(s.dir + "/")} Karten`);
  console.log("Stapel (path: total / due / new):");
  for (const d of reference.deckTree) console.log(`  ${d.path}: ${d.total} / ${d.due} / ${d.new}`);
  console.log(`Geschrieben: ${relative(projectRoot, join(outDir, "reference.json"))}, ${paths.length + 1} Dateien unter ${relative(projectRoot, join(outDir, "vault"))}/`);
  if (trimmedMatches > 0) console.log(`Hinweis: ${trimmedMatches} Fragen nur zeilenweise getrimmt in der Datei gefunden.`);
}

main();
