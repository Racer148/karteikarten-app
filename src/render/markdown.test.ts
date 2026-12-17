// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseNote } from "../core/parser";
import { parseSettings } from "../core/settings";
import type { GitHub, RepoRef } from "../sync/github";
import type { Meta, Store } from "../sync/store";
import { createImageResolver, hydrateImages, renderMarkdown, resolveImagePath, type ImageResolver } from "./markdown";

/** Renders into a detached element for DOM queries. */
function dom(md: string, fromPath = "Fach/Karten.md"): HTMLElement {
  const div = document.createElement("div");
  div.innerHTML = renderMarkdown(md, fromPath).html;
  return div;
}

describe("renderMarkdown: Brief", () => {
  it("synthetische Karte mit Kurzantwort, Details-Callout und Seitenverweis", () => {
    const back = [
      "**Alpha · Beta · Gamma**",
      "> [!abstract]- Details",
      "> - **Alpha**: erste Ebene",
      "> - **Beta**: zweite Ebene",
      "> - **Gamma**: dritte Ebene",
      ">",
      "> 📖 Skript [[Skript 2026.pdf#page=54|S. 54]]",
    ].join("\n");
    const root = dom(back);
    expect(root.querySelector("p > strong")?.textContent).toBe("Alpha · Beta · Gamma");
    const details = root.querySelector("details");
    expect(details).not.toBeNull();
    expect(details!.classList.contains("callout")).toBe(true);
    expect(details!.classList.contains("callout-abstract")).toBe(true);
    expect(details!.hasAttribute("open")).toBe(false);
    expect(details!.querySelector("summary")?.textContent?.trim()).toBe("Details");
    expect(details!.querySelectorAll("ul > li")).toHaveLength(3);
    expect(details!.textContent).toContain("S. 54");
    expect(root.querySelector("a")).toBeNull();
    expect(root.innerHTML).not.toContain("Skript 2026.pdf");
  });

  it("$\\dot m = \\rho v A$ setzt KaTeX", () => {
    const { html } = renderMarkdown("Massenstrom $\\dot m = \\rho v A$", "a.md");
    expect(html).toContain('class="katex"');
  });

  it("![[q094.png]] ergibt einen Platzhalter mit data-embed", () => {
    const { html, images } = renderMarkdown("![[q094.png]]", "a.md");
    const root = dom("![[q094.png]]");
    const img = root.querySelector("img");
    expect(img?.getAttribute("data-embed")).toBe("q094.png");
    expect(img?.hasAttribute("src")).toBe(false);
    expect(images).toEqual(["q094.png"]);
    expect(html).toContain('data-embed="q094.png"');
  });

  it("<img src=x onerror=alert(1)> verliert onerror", () => {
    const { html } = renderMarkdown("<img src=x onerror=alert(1)>", "a.md");
    expect(html).toContain("<img");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("alert");
  });

  it("SR-Kommentare erscheinen nicht", () => {
    const { html } = renderMarkdown("Antwort <!--SR:!2026-01-01,3,250-->\nweiter <!--SR:!2026-01-02,4,270!2026-01-03,5,290-->", "a.md");
    expect(html).not.toContain("SR:");
    expect(html).not.toContain("2026-01");
    expect(html).toContain("Antwort");
  });
});

describe("renderMarkdown: Bereinigung", () => {
  it("entfernt <script> samt Inhalt", () => {
    const { html } = renderMarkdown("vorher\n\n<script>alert(1)</script>\n\nnachher", "a.md");
    expect(html).not.toContain("script");
    expect(html).not.toContain("alert");
    expect(html).toContain("nachher");
  });

  it("entfernt on*-Attribute und javascript:-Links", () => {
    const root = dom('<span onclick="alert(1)" onmouseover="x()">t</span> <a href="javascript:alert(1)">j</a> [m](javascript:alert(1))');
    for (const el of root.querySelectorAll("*")) {
      for (const { name, value } of el.attributes) {
        expect(name).not.toMatch(/^on/);
        expect(value).not.toMatch(/javascript:/i);
      }
    }
    expect(root.querySelector("a[href]")).toBeNull();
  });

  it("behält span/mark mit class und style, details/summary und Tabellen", () => {
    const md = [
      '<span class="x" style="color: red">rot</span> <mark class="m">markiert</mark>',
      "",
      "<details><summary>Mehr</summary>innen</details>",
      "",
      "| A | B |",
      "|---|--:|",
      "| 1 | 2 |",
    ].join("\n");
    const root = dom(md);
    const span = root.querySelector("span.x");
    expect(span?.getAttribute("style")).toContain("color");
    expect(root.querySelector("mark.m")?.textContent).toBe("markiert");
    expect(root.querySelector("details > summary")?.textContent).toBe("Mehr");
    expect(root.querySelectorAll("table td")).toHaveLength(2);
  });

  it("KaTeX bleibt vollständig, auch MathML und SVG", () => {
    const root = dom("$\\sqrt{x^2}$\n\n$$\n\\overrightarrow{AB}\n$$");
    expect(root.querySelector(".katex math semantics annotation")?.textContent).toBe("\\sqrt{x^2}");
    expect(root.querySelector(".katex svg path")).not.toBeNull();
    expect(root.querySelector(".katex-display")).not.toBeNull();
  });

  it("externe Links öffnen in neuem Tab mit noopener", () => {
    const root = dom("[Seite](https://example.com/x) und <a href=\"https://example.org\">roh</a>");
    const links = [...root.querySelectorAll("a")];
    expect(links).toHaveLength(2);
    for (const a of links) {
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toContain("noopener");
    }
  });

  it("interne Markdown-Links werden zu Text ohne Ziel", () => {
    const root = dom("[Andere Notiz](Andere%20Notiz.md)");
    expect(root.textContent).toContain("Andere Notiz");
    expect(root.querySelector("a[href]")).toBeNull();
  });

  it("srcset, sizes und externe SVG-<image> laden nichts", () => {
    const root = dom(
      '<img src="x.png" srcset="https://example.com/a.png 2x" sizes="10px"> ' +
        '<picture><source srcset="https://example.com/b.png"><img src="y.png"></picture> ' +
        '<svg><image href="https://example.com/c.png"></image><image xlink:href="https://example.com/d.png"></image>' +
        '<image href="ht&#9;tps://example.com/e.png"></image><image href="&#1;https://example.com/f.png"></image>' +
        '<image href="/\\example.com/g.png"></image></svg>',
    );
    expect(root.querySelector("[srcset], [sizes]")).toBeNull();
    for (const el of root.querySelectorAll("*")) {
      for (const { value } of el.attributes) expect(value).not.toContain("example.com");
    }
    expect([...root.querySelectorAll("img")].map((i) => i.getAttribute("data-embed"))).toEqual(["x.png", "y.png"]);
  });

  it("$…$ in <code> und <kbd> bleibt Text", () => {
    const root = dom("<code>$a$</code> und <kbd>x $b$</kbd> und <span>$c$</span>");
    expect(root.querySelector("code")?.textContent).toBe("$a$");
    expect(root.querySelector("kbd")?.textContent).toBe("x $b$");
    expect(root.querySelectorAll(".katex")).toHaveLength(1);
  });

  it("KaTeX erzeugt keine Links (trust aus): \\href und \\url", () => {
    const root = dom("$\\href{javascript:alert(1)}{x}$ und $\\url{javascript:alert(2)}$ und $\\href{https://example.com}{y}$");
    expect(root.querySelectorAll(".katex").length).toBeGreaterThan(0);
    expect(root.querySelector("[href]")).toBeNull();
    for (const el of root.querySelectorAll("*")) {
      for (const { value } of el.attributes) expect(value).not.toMatch(/javascript:/i);
    }
  });

  it("externe Bilder werden nicht geladen, sondern als Text gezeigt", () => {
    const root = dom('![Logo](https://example.com/logo.png) <img src="https://example.com/b.png">');
    expect(root.querySelector("img")).toBeNull();
    const placeholders = [...root.querySelectorAll(".bild-extern")].map((e) => e.textContent);
    expect(placeholders).toEqual(["Logo", "Bild extern"]);
    expect(root.innerHTML).not.toContain("example.com");
  });

  it("Lücken des Plugins werden als Lücke markiert", () => {
    const settings = parseSettings("{}").settings;
    const note = "---\ntags: [flashcards]\n---\n\nDie ==Hauptstadt== von ==Frankreich==\n";
    const card = parseNote("Ordner/Notiz.md", note, settings).questions[0]!.cards[0]!;
    const front = dom(card.front);
    expect(front.querySelector("span.cloze")?.textContent).toBe("[...]");
    const back = dom(card.back);
    expect(back.querySelector("span.cloze")?.textContent).toBe("Hauptstadt");
    const withMath = parseNote("Ordner/Notiz.md", "---\ntags: [flashcards]\n---\n\nMassenstrom ==$\\dot m = \\rho v A$==\n", settings);
    const mathBack = dom(withMath.questions[0]!.cards[0]!.back);
    expect(mathBack.querySelector("span.cloze .katex")).not.toBeNull();
    expect(dom("<span class='x'>vor $a$ und $b$</span>").querySelectorAll(".katex")).toHaveLength(2);
    // Sequence clozes (ah/ha) hide the other gap: the plugin's "hiding" formatter.
    const sequenced = parseNote("Ordner/Notiz.md", "---\ntags: [flashcards]\n---\n\n==ah;;Paris== liegt in ==ha;;Frankreich==\n", settings);
    const hidden = dom(sequenced.questions[0]!.cards[0]!.front);
    expect(hidden.querySelector("span.cloze:not(.cloze-hidden)")?.textContent).toBe("[...]");
    expect(hidden.querySelector("span.cloze.cloze-hidden")?.textContent).toBe("[...]");
    expect(hidden.querySelector("span[style]")).toBeNull();
  });

});

describe("renderMarkdown: Obsidian", () => {
  it("einfacher Zeilenumbruch wird zu <br> (strictLineBreaks aus)", () => {
    expect(renderMarkdown("eins\nzwei", "a.md").html).toMatch(/eins<br\s*\/?>\s*zwei/);
  });

  it("==x== wird zu <mark>, auch mit Formatierung innen", () => {
    const root = dom("ein ==wichtiges **Wort**== hier");
    expect(root.querySelector("mark")?.innerHTML).toBe("wichtiges <strong>Wort</strong>");
    expect(root.textContent).not.toContain("==");
  });

  it("==x== im Code bleibt stehen", () => {
    expect(dom("`a ==b== c`").querySelector("code")?.textContent).toBe("a ==b== c");
  });

  it("Wikilinks werden Text: Alias, Name, Abschnitt", () => {
    const root = dom("[[Notiz|Alias]] · [[Andere Notiz]] · [[Notiz#Abschnitt]] · [[Datei.pdf#page=3|S. 3]]");
    expect(root.textContent?.trim()).toBe("Alias · Andere Notiz · Notiz > Abschnitt · S. 3");
    expect(root.querySelector("a")).toBeNull();
  });

  it("eingebettete Notizen und PDFs werden zum Namen als Text", () => {
    const root = dom("![[Notiz]]\n\n![[Skript.pdf]]");
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain("Notiz");
    expect(root.textContent).toContain("Skript.pdf");
    expect(renderMarkdown("![[Notiz]]", "a.md").images).toEqual([]);
  });

  it("alle Bildendungen werden Platzhalter", () => {
    const names = ["a.png", "b.jpg", "c.jpeg", "d.gif", "e.svg", "f.webp", "g.bmp", "h.avif", "I.PNG"];
    const { images } = renderMarkdown(names.map((n) => `![[${n}]]`).join(" "), "a.md");
    expect(images).toEqual(names);
  });

  it("![[x.png|300]] setzt die Breite, |300x200 Breite und Höhe, sonst alt", () => {
    const root = dom("![[x.png|300]] ![[y.png|300x200]] ![[z.png|Ein Diagramm]]");
    const [x, y, z] = [...root.querySelectorAll("img")];
    expect(x!.getAttribute("width")).toBe("300");
    expect(x!.hasAttribute("height")).toBe(false);
    expect(y!.getAttribute("width")).toBe("300");
    expect(y!.getAttribute("height")).toBe("200");
    expect(z!.getAttribute("alt")).toBe("Ein Diagramm");
    expect(z!.hasAttribute("width")).toBe(false);
  });

  it("Markdown-Bilder ![alt|300](x.png) und |300x200 bekommen die Größe", () => {
    const root = dom("![Skizze|300](a.png) ![|300x200](b.png) ![Logo|50](https://example.com/c.png)");
    const [a, b] = [...root.querySelectorAll("img")];
    expect(a!.getAttribute("width")).toBe("300");
    expect(a!.hasAttribute("height")).toBe(false);
    expect(a!.getAttribute("alt")).toBe("Skizze");
    expect(b!.getAttribute("width")).toBe("300");
    expect(b!.getAttribute("height")).toBe("200");
    expect(root.querySelector(".bild-extern")?.textContent).toBe("Logo");
  });

  it("Markdown-Bilder mit relativem Pfad werden Platzhalter mit dekodiertem Pfad", () => {
    const { images } = renderMarkdown("![Skizze](Bilder/Skizze%20eins.png) ![](<Bilder/zwei b.png>)", "a.md");
    expect(images).toEqual(["Bilder/Skizze eins.png", "Bilder/zwei b.png"]);
    expect(dom("![Skizze](Bilder/s.png)").querySelector("img")?.getAttribute("alt")).toBe("Skizze");
  });

  it("dasselbe Bild zweimal steht einmal in images", () => {
    expect(renderMarkdown("![[a.png]] ![[a.png|100]]", "a.md").images).toEqual(["a.png"]);
  });

  it("reine Tag-Zeilen verschwinden, Überschriften und Tags im Text bleiben", () => {
    const root = dom("#flashcards/fach/thema\n#a #b/c\n# Überschrift\nText mit #tag\n\n```\n#include\n```");
    expect(root.textContent).not.toContain("flashcards");
    expect(root.textContent).not.toContain("#a");
    expect(root.querySelector("h1")?.textContent).toBe("Überschrift");
    expect(root.textContent).toContain("Text mit #tag");
    expect(root.querySelector("code")?.textContent).toContain("#include");
  });

  it("Obsidian-Kommentare %%…%% erscheinen nicht", () => {
    const root = dom("sichtbar %%geheim%% auch\n\n%%\nmehrzeilig\n%%");
    expect(root.textContent).not.toContain("geheim");
    expect(root.textContent).not.toContain("mehrzeilig");
    expect(root.textContent).toContain("sichtbar");
  });
});

describe("renderMarkdown: Callouts", () => {
  it("+ ist offen, ohne Zeichen ein festes div", () => {
    const root = dom("> [!tip]+ Offen\n> Inhalt\n\n> [!note] Fest\n> Text");
    const details = root.querySelector("details.callout.callout-tip");
    expect(details?.hasAttribute("open")).toBe(true);
    expect(details?.querySelector("summary")?.textContent?.trim()).toBe("Offen");
    expect(details?.textContent).toContain("Inhalt");
    const fixed = root.querySelector("div.callout.callout-note");
    expect(fixed).not.toBeNull();
    expect(fixed!.querySelector(".callout-title")?.textContent?.trim()).toBe("Fest");
    expect(fixed!.textContent).toContain("Text");
    expect(root.querySelector("blockquote")).toBeNull();
  });

  it("ohne Titel steht der Typ als Titel; Aliasse und unbekannte Typen", () => {
    const root = dom("> [!faq]\n> a\n\n> [!Unbekannt]\n> b");
    const [faq, unknown] = [...root.querySelectorAll(".callout")];
    expect(faq!.classList.contains("callout-question")).toBe(true);
    expect(faq!.getAttribute("data-callout")).toBe("faq");
    expect(faq!.querySelector(".callout-title")?.textContent?.trim()).toBe("Faq");
    expect(unknown!.getAttribute("data-callout")).toBe("unbekannt");
    expect(unknown!.querySelector(".callout-title")?.textContent?.trim()).toBe("Unbekannt");
  });

  it("Titel mit Formatierung und Formel; verschachtelte Callouts", () => {
    const root = dom("> [!info] **Fett** und $x$\n> > [!warning]- Innen\n> > tief");
    const outer = root.querySelector(".callout-info");
    expect(outer?.querySelector(".callout-title strong")?.textContent).toBe("Fett");
    expect(outer?.querySelector(".callout-title .katex")).not.toBeNull();
    expect(outer?.querySelector("details.callout-warning")?.textContent).toContain("tief");
  });

  it("gewöhnliches Zitat bleibt blockquote", () => {
    expect(dom("> nur ein Zitat").querySelector("blockquote")?.textContent?.trim()).toBe("nur ein Zitat");
  });

  it("Typ mit Sonderzeichen gelangt nicht ungefiltert in class", () => {
    const root = dom('> [!no"te<x>]\n> z');
    const callout = root.querySelector(".callout");
    expect(callout?.getAttribute("data-callout")).toBe("no-te-x-");
    expect([...callout!.classList]).toEqual(["callout", "callout-no-te-x-"]);
    expect(root.querySelector("x")).toBeNull();
  });
});

describe("resolveImagePath", () => {
  const index = (paths: string[]) => {
    const out: Record<string, string[]> = {};
    for (const p of paths) (out[p.slice(p.lastIndexOf("/") + 1)] ??= []).push(p);
    return out;
  };

  it("Brief: a/Bilder/x.png vor b/x.png für a/n.md", () => {
    expect(resolveImagePath("x.png", "a/n.md", index(["a/Bilder/x.png", "b/x.png"]))).toBe("a/Bilder/x.png");
  });

  it("exakter Vault-Pfad gewinnt auch ohne Ordner im Link", () => {
    expect(resolveImagePath("x.png", "a/b/n.md", index(["x.png", "a/b/c/x.png"]))).toBe("x.png");
  });

  it("exakter Vault-Pfad gewinnt", () => {
    const idx = index(["a/x.png", "b/x.png"]);
    expect(resolveImagePath("b/x.png", "a/n.md", idx)).toBe("b/x.png");
  });

  it("relativer Pfad zur Notiz, auch mit ../", () => {
    const idx = index(["a/b/Bilder/x.png", "Bilder/x.png", "a/Bilder/x.png"]);
    expect(resolveImagePath("Bilder/x.png", "a/b/n.md", idx)).toBe("Bilder/x.png");
    expect(resolveImagePath("./Bilder/x.png", "a/b/n.md", idx)).toBe("a/b/Bilder/x.png");
    expect(resolveImagePath("../Bilder/x.png", "a/b/n.md", idx)).toBe("a/Bilder/x.png");
  });

  it("Teilpfad passt auf das Ende", () => {
    expect(resolveImagePath("Bilder/x.png", "z/n.md", index(["a/Bilder/x.png", "a/x.png"]))).toBe("a/Bilder/x.png");
  });

  it("gleicher Ordner vor eindeutigem Namen", () => {
    expect(resolveImagePath("x.png", "a/b/n.md", index(["a/b/x.png", "a/b/c/x.png"]))).toBe("a/b/x.png");
  });

  it("eindeutiger Name", () => {
    expect(resolveImagePath("x.png", "q/n.md", index(["tief/drin/x.png"]))).toBe("tief/drin/x.png");
  });

  it("mehrere: längster gemeinsamer Ordner, dann kürzester Pfad, dann alphabetisch", () => {
    expect(resolveImagePath("x.png", "a/b/n.md", index(["a/c/x.png", "a/b/c/x.png", "z/x.png"]))).toBe("a/b/c/x.png");
    expect(resolveImagePath("x.png", "q/n.md", index(["lang/lang/x.png", "kurz/x.png"]))).toBe("kurz/x.png");
    expect(resolveImagePath("x.png", "q/n.md", index(["b/x.png", "a/x.png"]))).toBe("a/x.png");
  });

  it("Groß/klein nur, wenn exakt nichts passt", () => {
    expect(resolveImagePath("X.PNG", "q/n.md", index(["a/x.png"]))).toBe("a/x.png");
  });

  it("unbekannt → null", () => {
    expect(resolveImagePath("fehlt.png", "a/n.md", index(["a/x.png"]))).toBeNull();
  });
});

describe("createImageResolver", () => {
  const repo: RepoRef = { owner: "o", repo: "r", branch: "main" };
  let created: Blob[];

  beforeEach(() => {
    created = [];
    let n = 0;
    URL.createObjectURL = vi.fn((b: Blob) => {
      created.push(b);
      return `blob:test/${++n}`;
    }) as typeof URL.createObjectURL;
  });
  afterEach(() => vi.restoreAllMocks());

  function fakes(meta: Meta, cached: Record<string, Blob> = {}) {
    const images = new Map(Object.entries(cached));
    const store = {
      meta: vi.fn(async () => meta),
      image: vi.fn(async (sha: string) => images.get(sha) ?? null),
      putImage: vi.fn(async (sha: string, b: Blob) => void images.set(sha, b)),
    } as unknown as Store & { putImage: ReturnType<typeof vi.fn> };
    const gh = { blob: vi.fn(async () => new Blob(["raw"], { type: "application/octet-stream" })) } as unknown as GitHub & {
      blob: ReturnType<typeof vi.fn>;
    };
    return { store, gh };
  }

  const meta: Meta = {
    imageIndex: { "x.png": ["a/Bilder/x.png", "b/x.png"], "s.svg": ["s.svg"] },
    imageShas: { "a/Bilder/x.png": "sha-a", "b/x.png": "sha-b", "s.svg": "sha-s" },
  };

  it("lädt das nach Obsidian-Regeln gewählte Bild und speichert es", async () => {
    const { store, gh } = fakes(meta);
    const resolve = createImageResolver(store, gh, repo);
    expect(await resolve("x.png", "a/n.md")).toBe("blob:test/1");
    expect(gh.blob).toHaveBeenCalledWith(repo, "sha-a");
    expect(store.putImage).toHaveBeenCalledWith("sha-a", expect.any(Blob));
    expect(created[0]!.type).toBe("image/png");
  });

  it("Cache zuerst: kein GitHub-Aufruf", async () => {
    const { store, gh } = fakes(meta, { "sha-a": new Blob(["x"]) });
    const resolve = createImageResolver(store, gh, repo);
    expect(await resolve("x.png", "a/n.md")).toBe("blob:test/1");
    expect(gh.blob).not.toHaveBeenCalled();
  });

  it("SVG bekommt image/svg+xml", async () => {
    const { store, gh } = fakes(meta);
    await createImageResolver(store, gh, repo)("s.svg", "n.md");
    expect(created[0]!.type).toBe("image/svg+xml");
  });

  it("dispose gibt alle Object-URLs frei", async () => {
    URL.revokeObjectURL = vi.fn() as typeof URL.revokeObjectURL;
    const { store, gh } = fakes(meta);
    const resolve = createImageResolver(store, gh, repo);
    const urls = [await resolve("x.png", "a/n.md"), await resolve("s.svg", "n.md")];
    resolve.dispose();
    expect(vi.mocked(URL.revokeObjectURL).mock.calls.map((c) => c[0]).sort()).toEqual([...urls].sort());
    // Afterwards a new URL is made, not the revoked one handed out.
    expect(await resolve("x.png", "a/n.md")).toBe("blob:test/3");
  });

  it("eine Object-URL pro SHA", async () => {
    const { store, gh } = fakes(meta);
    const resolve = createImageResolver(store, gh, repo);
    const [u1, u2] = await Promise.all([resolve("x.png", "a/n.md"), resolve("Bilder/x.png", "a/m.md")]);
    expect(u1).toBe(u2);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(gh.blob).toHaveBeenCalledTimes(1);
  });

  it("unbekannter Name → null", async () => {
    const { store, gh } = fakes(meta);
    expect(await createImageResolver(store, gh, repo)("fehlt.png", "a/n.md")).toBeNull();
    expect(gh.blob).not.toHaveBeenCalled();
  });

  it("offline → null, später erneut versucht", async () => {
    const { store, gh } = fakes(meta);
    gh.blob.mockRejectedValueOnce(new Error("network"));
    const resolve = createImageResolver(store, gh, repo);
    expect(await resolve("x.png", "a/n.md")).toBeNull();
    expect(await resolve("x.png", "a/n.md")).toBe("blob:test/1");
  });
});

describe("hydrateImages", () => {
  it("setzt src, zeigt sonst einen Platzhalter", async () => {
    const root = dom("![[da.png|120]] ![[fehlt.png]] ![[kaputt.png]]");
    const resolve: ImageResolver = vi.fn(async (name: string) => {
      if (name === "da.png") return "blob:test/da";
      if (name === "kaputt.png") throw new Error("boom");
      return null;
    });
    await hydrateImages(root, "a/n.md", resolve);
    expect(resolve).toHaveBeenCalledWith("da.png", "a/n.md");
    const img = root.querySelector("img");
    expect(img?.getAttribute("src")).toBe("blob:test/da");
    expect(img?.getAttribute("width")).toBe("120");
    const missing = [...root.querySelectorAll(".bild-fehlt")];
    expect(missing).toHaveLength(2);
    expect(missing[0]!.textContent).toContain("Bild nicht verfügbar");
    expect(missing[0]!.textContent).toContain("fehlt.png");
  });
});
