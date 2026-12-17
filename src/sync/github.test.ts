import { describe, expect, it, vi } from "vitest";
import { createGitHub, GitHubError, type RepoRef } from "./github";
import { gitBlobSha } from "./gitsha";

const TOKEN = "github_pat_TESTTOKEN_0123456789abcdef";
const API = "https://api.github.com";
const REPO: RepoRef = { owner: "beispiel", repo: "notizen", branch: "main" };

type Call = { url: string; method: string; headers: Headers; body: unknown; init: RequestInit };
type Reply = Response | Error | ((call: Call) => Response | Error);

/** A fetch fake that records every call and answers from a queue of replies. */
function fakeFetch(...replies: Reply[]) {
  const calls: Call[] = [];
  const fn = vi.fn<typeof fetch>(async (input, init = {}) => {
    const url = String(input);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    const call: Call = { url, method: init.method ?? "GET", headers: new Headers(init.headers), body, init };
    calls.push(call);
    const next = replies.shift();
    if (next === undefined) throw new Error(`unexpected request ${call.method} ${url}`);
    const r = typeof next === "function" ? next(call) : next;
    if (r instanceof Error) throw r;
    return r;
  });
  return { fn, calls };
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

async function caught(p: Promise<unknown>): Promise<GitHubError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GitHubError);
    return e as GitHubError;
  }
  throw new Error("expected a GitHubError");
}

function expectNoToken(err: GitHubError) {
  expect(err.message).not.toContain(TOKEN);
  expect(String(err)).not.toContain(TOKEN);
  expect(err.stack ?? "").not.toContain(TOKEN);
  expect(JSON.stringify(err)).not.toContain(TOKEN);
  expect(JSON.stringify(Object.entries(err))).not.toContain(TOKEN);
  expect(err.message).not.toMatch(/bearer/i);
}

function expectStandardHeaders(call: Call) {
  expect(call.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  expect(call.headers.get("x-github-api-version")).toBe("2022-11-28");
}

describe("headCommit", () => {
  it("reads the branch ref, then its commit, with auth and version headers", async () => {
    const { fn, calls } = fakeFetch(
      json({ ref: "refs/heads/main", object: { type: "commit", sha: "c0ffee" } }),
      json({ sha: "c0ffee", tree: { sha: "7ree" }, parents: [] }),
    );
    const gh = createGitHub(TOKEN, fn);
    await expect(gh.headCommit(REPO)).resolves.toEqual({ commitSha: "c0ffee", treeSha: "7ree" });

    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", `${API}/repos/beispiel/notizen/git/ref/heads/main`],
      ["GET", `${API}/repos/beispiel/notizen/git/commits/c0ffee`],
    ]);
    for (const c of calls) {
      expectStandardHeaders(c);
      expect(c.headers.get("accept")).toBe("application/vnd.github+json");
    }
    // The browser's HTTP cache must not hand out a stale branch head; the commit is
    // addressed by SHA and may come from the cache.
    expect(calls[0]!.init.cache).toBe("no-store");
    expect(calls[1]!.init.cache).toBeUndefined();
  });

  it("encodes owner, repo and each branch segment, keeping the slashes of the branch", async () => {
    const { fn, calls } = fakeFetch(json({ object: { sha: "a1" } }), json({ sha: "a1", tree: { sha: "b2" } }));
    const gh = createGitHub(TOKEN, fn);
    await gh.headCommit({ owner: "o w", repo: "r#1", branch: "feature/ä b&c" });
    expect(calls[0]!.url).toBe(`${API}/repos/o%20w/r%231/git/ref/heads/feature/%C3%A4%20b%26c`);
    expect(calls[1]!.url).toBe(`${API}/repos/o%20w/r%231/git/commits/a1`);
  });
});

describe("tree", () => {
  it("fetches the tree recursively and keeps blobs and trees", async () => {
    const { fn, calls } = fakeFetch(
      json({
        sha: "7ree",
        truncated: false,
        tree: [
          { path: "Fach", mode: "040000", type: "tree", sha: "t1" },
          { path: "Fach/Notiz.md", mode: "100644", type: "blob", sha: "b1", size: 42 },
          { path: "modul", mode: "160000", type: "commit", sha: "s1" },
        ],
      }),
    );
    const gh = createGitHub(TOKEN, fn);
    await expect(gh.tree(REPO, "7ree")).resolves.toEqual([
      { path: "Fach", sha: "t1", type: "tree" },
      { path: "Fach/Notiz.md", sha: "b1", type: "blob", size: 42 },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe(`${API}/repos/beispiel/notizen/git/trees/7ree?recursive=1`);
    expectStandardHeaders(calls[0]!);
  });

  it("rejects a truncated tree with kind other", async () => {
    const { fn } = fakeFetch(json({ sha: "7ree", truncated: true, tree: [] }));
    const err = await caught(createGitHub(TOKEN, fn).tree(REPO, "7ree"));
    expect(err.kind).toBe("other");
    expect(err.message).toMatch(/truncated/i);
    expectNoToken(err);
  });
});

const utf8Length = (text: string) => new TextEncoder().encode(text).length;
const textBlob = (text: string) => ({ text, byteSize: utf8Length(text), isBinary: false, isTruncated: false, oid: "x" });
const rawReply = (bytes: Uint8Array<ArrayBuffer>) => new Response(bytes, { status: 200 });

/** Answers a GraphQL request: every expression gets a text blob, except those in `overrides`. */
function graphqlReply(overrides: Record<string, unknown> = {}) {
  return (call: Call) => {
    const { variables } = call.body as { variables: Record<string, string> };
    const repository: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(variables)) {
      if (!/^e\d+$/.test(key)) continue;
      const path = value.slice(value.indexOf(":") + 1);
      repository[`f${key.slice(1)}`] =
        path in overrides ? overrides[path] : textBlob(`Inhalt von ${path} – äöü`);
    }
    return json({ data: { repository } });
  };
}

describe("texts", () => {
  it("splits 120 paths into 3 GraphQL requests of at most 50", async () => {
    const paths = Array.from({ length: 120 }, (_, i) => `Fach/Notiz ${i}.md`);
    const { fn, calls } = fakeFetch(graphqlReply(), graphqlReply(), graphqlReply());
    const gh = createGitHub(TOKEN, fn);
    const result = await gh.texts(REPO, "c0ffee", paths);

    expect(calls).toHaveLength(3);
    const sizes = calls.map((c) => {
      expect(c.method).toBe("POST");
      expect(c.url).toBe(`${API}/graphql`);
      expectStandardHeaders(c);
      expect(c.headers.get("content-type")).toBe("application/json");
      const { variables } = c.body as { variables: Record<string, string> };
      expect(variables.owner).toBe("beispiel");
      expect(variables.name).toBe("notizen");
      return Object.keys(variables).filter((k) => /^e\d+$/.test(k)).length;
    });
    expect(sizes).toEqual([50, 50, 20]);
    expect(result.size).toBe(120);
    for (const p of paths) expect(result.get(p)).toBe(`Inhalt von ${p} – äöü`);
  });

  it("passes paths only as variables `<commit>:<path>`, never inside the query", async () => {
    const odd = 'Fächer/A & B/Notiz [1] #2 "zitat" \\ (x).md';
    const { fn, calls } = fakeFetch(graphqlReply());
    const result = await createGitHub(TOKEN, fn).texts(REPO, "c0ffee", [odd]);

    const { query, variables } = calls[0]!.body as { query: string; variables: Record<string, string> };
    expect(variables.e0).toBe(`c0ffee:${odd}`);
    expect(query).not.toContain("Fächer");
    expect(query).not.toContain("c0ffee");
    expect(query).toMatch(/object\(expression:\s*\$e0\)/);
    expect(query).toMatch(/\.\.\.\s*on Blob/);
    expect(query).toMatch(/\.\.\.\s*on Blob \{[^}]*\bbyteSize\b/);
    expect(result.get(odd)).toBe(`Inhalt von ${odd} – äöü`);
  });

  it("leaves out missing and binary objects", async () => {
    const { fn } = fakeFetch(
      graphqlReply({ "weg.md": null, "bild.md": { text: null, byteSize: 10, isBinary: true, isTruncated: false, oid: "y" } }),
    );
    const result = await createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["da.md", "weg.md", "bild.md"]);
    expect([...result.keys()]).toEqual(["da.md"]);
  });

  it("loads a truncated text through the REST blob, keeping a BOM", async () => {
    const full = "\uFEFFganz langer Text äöü\r\n";
    const { fn, calls } = fakeFetch(
      graphqlReply({ "lang.md": { text: "ganz la", byteSize: utf8Length(full), isBinary: false, isTruncated: true, oid: "b10b" } }),
      rawReply(new TextEncoder().encode(full)),
    );
    const result = await createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["lang.md"]);
    expect(calls[1]!.url).toBe(`${API}/repos/beispiel/notizen/git/blobs/b10b`);
    expect(calls[1]!.headers.get("accept")).toBe("application/vnd.github.raw");
    expect(result.get("lang.md")).toBe(full);
  });

  it("reads the REST blob when the GraphQL text does not have byteSize bytes", async () => {
    // E.g. GraphQL dropped a BOM or replaced invalid bytes: the text would not be byte-exact.
    const full = "\uFEFFText mit BOM\n";
    const { fn, calls } = fakeFetch(
      graphqlReply({ "bom.md": { text: "Text mit BOM\n", byteSize: utf8Length(full), isBinary: false, isTruncated: false, oid: "b0b" } }),
      rawReply(new TextEncoder().encode(full)),
    );
    const result = await createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["bom.md"]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toBe(`${API}/repos/beispiel/notizen/git/blobs/b0b`);
    expect(result.get("bom.md")).toBe(full);
  });

  it("reads the REST blob when GraphQL gives no text for a non-binary blob", async () => {
    const { fn, calls } = fakeFetch(
      graphqlReply({ "leer.md": { text: null, byteSize: 5, isBinary: false, isTruncated: false, oid: "b1" } }),
      rawReply(new TextEncoder().encode("hallo")),
    );
    const result = await createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["leer.md"]);
    expect(calls[1]!.url).toBe(`${API}/repos/beispiel/notizen/git/blobs/b1`);
    expect(result.get("leer.md")).toBe("hallo");
  });

  it("leaves out a file that is not valid UTF-8, never returning lossy text", async () => {
    const invalid = new Uint8Array([0x61, 0x62, 0xff, 0xfe, 0x63]); // "ab", two invalid bytes, "c"
    const { fn } = fakeFetch(
      graphqlReply({ "kaputt.md": { text: "ab\uFFFD\uFFFDc", byteSize: 5, isBinary: false, isTruncated: false, oid: "b2" } }),
      rawReply(invalid),
    );
    const result = await createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["da.md", "kaputt.md"]);
    expect([...result.keys()]).toEqual(["da.md"]);
    for (const text of result.values()) expect(text).not.toContain("\uFFFD");
  });

  it("checks text with U+FFFD against the raw bytes even if the byte length matches", async () => {
    const cut = new Uint8Array([0x61, 0xf0, 0x9f, 0x98, 0x41]); // "a", cut-off 4-byte sequence, "A"
    const { fn, calls } = fakeFetch(
      graphqlReply({ "kaputt.md": { text: "a\uFFFDA", byteSize: 5, isBinary: false, isTruncated: false, oid: "b3" } }),
      rawReply(cut),
    );
    const result = await createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["da.md", "kaputt.md"]);
    expect(calls[1]!.url).toBe(`${API}/repos/beispiel/notizen/git/blobs/b3`);
    expect([...result.keys()]).toEqual(["da.md"]);
  });

  it("asks for each path only once", async () => {
    const { fn, calls } = fakeFetch(graphqlReply());
    const result = await createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["a.md", "b.md", "a.md", "a.md"]);
    expect(calls).toHaveLength(1);
    const { variables } = calls[0]!.body as { variables: Record<string, string> };
    expect(Object.keys(variables).filter((k) => /^e\d+$/.test(k)).map((k) => variables[k])).toEqual(["c0ffee:a.md", "c0ffee:b.md"]);
    expect([...result.keys()]).toEqual(["a.md", "b.md"]);
  });

  it("fails the whole call when GraphQL reports errors next to partial data", async () => {
    const { fn } = fakeFetch(
      json({
        data: { repository: { f0: textBlob("eins"), f1: null } },
        errors: [{ type: "SERVICE_UNAVAILABLE", path: ["repository", "f1"], message: "Something went wrong" }],
      }),
    );
    const err = await caught(createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["a.md", "b.md"]));
    expect(err.kind).toBe("other");
    expect(err.message).toContain("Something went wrong");
  });

  it("makes no request for an empty list", async () => {
    const { fn, calls } = fakeFetch();
    await expect(createGitHub(TOKEN, fn).texts(REPO, "c0ffee", [])).resolves.toEqual(new Map());
    expect(calls).toHaveLength(0);
  });

  it("turns GraphQL errors without data into a GitHubError", async () => {
    const { fn } = fakeFetch(
      json({ data: null, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }] }),
    );
    const err = await caught(createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["a.md"]));
    expect(err.kind).toBe("not-found");
    expect(err.message).toContain("POST /graphql");
    expect(err.message).toContain("Could not resolve");
    expectNoToken(err);
  });

  it("maps a GraphQL RATE_LIMITED error to rate-limit", async () => {
    const { fn } = fakeFetch(json({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }));
    const err = await caught(createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["a.md"]));
    expect(err.kind).toBe("rate-limit");
  });

  it("maps HTTP 401 from the GraphQL endpoint to auth", async () => {
    const { fn } = fakeFetch(json({ message: "Bad credentials" }, 401));
    const err = await caught(createGitHub(TOKEN, fn).texts(REPO, "c0ffee", ["a.md"]));
    expect(err.kind).toBe("auth");
    expect(err.status).toBe(401);
  });
});

describe("blob", () => {
  it("fetches the raw blob as a Blob", async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255]);
    const { fn, calls } = fakeFetch(new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream" } }));
    const b = await createGitHub(TOKEN, fn).blob(REPO, "b10b");
    expect(b).toBeInstanceOf(Blob);
    expect(new Uint8Array(await b.arrayBuffer())).toEqual(bytes);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe(`${API}/repos/beispiel/notizen/git/blobs/b10b`);
    expect(calls[0]!.headers.get("accept")).toBe("application/vnd.github.raw");
    expectStandardHeaders(calls[0]!);
  });

  it("maps 404 to not-found", async () => {
    const { fn } = fakeFetch(json({ message: "Not Found" }, 404));
    const err = await caught(createGitHub(TOKEN, fn).blob(REPO, "b10b"));
    expect(err.kind).toBe("not-found");
    expect(err.status).toBe(404);
  });
});

describe("commitFiles", () => {
  const files = new Map([
    ["Fach/Eins.md", "erste\n<!--SR:!2026-12-20,3,250-->\n"],
    ["Fächer/A & B/Zwei [x].md", "zweite"],
  ]);

  function happyReplies() {
    return [
      json({ sha: "tree9" }, 201),
      json({ sha: "commit9" }, 201),
      json({ ref: "refs/heads/main", object: { sha: "commit9" } }, 200),
    ];
  }

  it("creates the tree with inline contents, then the commit, then moves the ref", async () => {
    const { fn, calls } = fakeFetch(...happyReplies());
    const sha = await createGitHub(TOKEN, fn).commitFiles(REPO, "parent1", "basetree1", files, "Karteikarten: 2 Wiederholungen");
    expect(sha).toBe("commit9");

    const base = `${API}/repos/beispiel/notizen/git`;
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["POST", `${base}/trees`],
      ["POST", `${base}/commits`],
      ["PATCH", `${base}/refs/heads/main`],
    ]);
    for (const c of calls) {
      expectStandardHeaders(c);
      expect(c.headers.get("content-type")).toBe("application/json");
    }
    for (const c of calls) expect(c.init.cache).toBeUndefined();
    expect(calls[0]!.body).toEqual({
      base_tree: "basetree1",
      tree: [
        { path: "Fach/Eins.md", mode: "100644", type: "blob", content: files.get("Fach/Eins.md") },
        { path: "Fächer/A & B/Zwei [x].md", mode: "100644", type: "blob", content: "zweite" },
      ],
    });
    // No author or committer: GitHub uses the token's user.
    expect(calls[1]!.body).toEqual({ message: "Karteikarten: 2 Wiederholungen", tree: "tree9", parents: ["parent1"] });
    expect(calls[2]!.body).toEqual({ sha: "commit9", force: false });
  });

  it("needs 3 requests however many files there are", async () => {
    const many = new Map(Array.from({ length: 40 }, (_, i) => [`Fach/N${i}.md`, `Text ${i}`] as [string, string]));
    const { fn, calls } = fakeFetch(...happyReplies());
    await createGitHub(TOKEN, fn).commitFiles(REPO, "p", "t", many, "m");
    expect(calls).toHaveLength(3);
    expect((calls[0]!.body as { tree: unknown[] }).tree).toHaveLength(40);
  });

  it("rejects an empty file map before any request", async () => {
    const { fn, calls } = fakeFetch();
    const err = await caught(createGitHub(TOKEN, fn).commitFiles(REPO, "p", "t", new Map(), "m"));
    expect(err.kind).toBe("other");
    expect(calls).toHaveLength(0);
  });

  it("reports the real status when a response lacks its SHA", async () => {
    const { fn } = fakeFetch(json({ url: "x" }, 201));
    const err = await caught(createGitHub(TOKEN, fn).commitFiles(REPO, "p", "t", files, "m"));
    expect(err.kind).toBe("other");
    expect(err.status).toBe(201);
    expect(err.message).toContain("POST /repos/beispiel/notizen/git/trees → 201");
  });

  it("encodes the branch in the ref update", async () => {
    const { fn, calls } = fakeFetch(...happyReplies());
    await createGitHub(TOKEN, fn).commitFiles({ ...REPO, branch: "lern/stand #1" }, "p", "t", files, "m");
    expect(calls[2]!.url).toBe(`${API}/repos/beispiel/notizen/git/refs/heads/lern/stand%20%231`);
  });

  it("maps 422 'not a fast forward' on the ref update to conflict", async () => {
    const replies = happyReplies();
    replies[2] = json({ message: "Update is not a fast forward", status: "422" }, 422);
    const { fn } = fakeFetch(...replies);
    const err = await caught(createGitHub(TOKEN, fn).commitFiles(REPO, "p", "t", files, "m"));
    expect(err.kind).toBe("conflict");
    expect(err.status).toBe(422);
    expect(err.message).toContain("PATCH /repos/beispiel/notizen/git/refs/heads/main");
    expectNoToken(err);
  });

  it("maps another 422 to other", async () => {
    const { fn } = fakeFetch(json({ message: "Invalid request" }, 422));
    const err = await caught(createGitHub(TOKEN, fn).commitFiles(REPO, "p", "t", files, "m"));
    expect(err.kind).toBe("other");
    expect(err.status).toBe(422);
  });

  it("checks the new tree against the contents before the commit", async () => {
    const eins = files.get("Fach/Eins.md")!;
    const replies = happyReplies();
    // Synthetic response that lists nested paths too (GitHub itself lists only the top level).
    replies[0] = json(
      {
        sha: "tree9",
        truncated: false,
        tree: [
          { path: "Fach", type: "tree", sha: "d1" },
          { path: "Fach/Eins.md", type: "blob", sha: await gitBlobSha(eins) },
          { path: "Fächer/A & B/Zwei [x].md", type: "blob", sha: await gitBlobSha("zweite") },
          { path: "Andere.md", type: "blob", sha: "0123" },
        ],
      },
      201,
    );
    const { fn, calls } = fakeFetch(...replies);
    expect(await createGitHub(TOKEN, fn).commitFiles(REPO, "p", "t", files, "m")).toBe("commit9");
    expect(calls).toHaveLength(3);
  });

  it("a tree with other content for a committed path throws before the commit and the ref update", async () => {
    const tree = [
      { path: "Fach/Eins.md", type: "blob", sha: await gitBlobSha("etwas anderes") },
      { path: "Fächer/A & B/Zwei [x].md", type: "blob", sha: await gitBlobSha("zweite") },
    ];
    const { fn, calls } = fakeFetch(json({ sha: "tree9", tree }, 201));
    const err = await caught(createGitHub(TOKEN, fn).commitFiles(REPO, "p", "t", files, "m"));
    expect(err.kind).toBe("other");
    expect(err.message).toContain("Fach/Eins.md");
    expect(calls).toHaveLength(1);
    expectNoToken(err);
  });

  it("skips the check for paths a truncated or partial listing leaves out", async () => {
    const replies = happyReplies();
    replies[0] = json({ sha: "tree9", truncated: true, tree: [{ path: "Fach", type: "tree", sha: "d1" }] }, 201);
    const { fn, calls } = fakeFetch(...replies);
    expect(await createGitHub(TOKEN, fn).commitFiles(REPO, "p", "t", files, "m")).toBe("commit9");
    expect(calls).toHaveLength(3);
  });

  it("stops at the first failing step", async () => {
    const { fn, calls } = fakeFetch(json({ sha: "tree9" }, 201), json({ message: "Server Error" }, 500));
    const err = await caught(createGitHub(TOKEN, fn).commitFiles(REPO, "p", "t", files, "m"));
    expect(err.kind).toBe("other");
    expect(calls).toHaveLength(2);
  });
});

describe("error mapping", () => {
  const cases: Array<[string, () => Response | Error, GitHubError["kind"], number]> = [
    ["401", () => json({ message: "Bad credentials" }, 401), "auth", 401],
    ["403 without rate headers", () => json({ message: "Resource not accessible by personal access token" }, 403), "auth", 403],
    [
      "403 with x-ratelimit-remaining 0",
      () => json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" }),
      "rate-limit",
      403,
    ],
    [
      "403 with remaining requests is still auth",
      () => json({ message: "Forbidden" }, 403, { "x-ratelimit-remaining": "4999" }),
      "auth",
      403,
    ],
    ["403 secondary limit with retry-after", () => json({ message: "secondary rate limit" }, 403, { "retry-after": "60" }), "rate-limit", 403],
    ["403 secondary limit named only in the message", () => json({ message: "You have exceeded a secondary rate limit." }, 403), "rate-limit", 403],
    ["429 with x-ratelimit-remaining 0", () => json({ message: "Too Many Requests" }, 429, { "x-ratelimit-remaining": "0" }), "rate-limit", 429],
    ["429 without rate headers", () => new Response("", { status: 429 }), "rate-limit", 429],
    ["404", () => json({ message: "Not Found" }, 404), "not-found", 404],
    ["500", () => json({ message: "Server Error" }, 500), "other", 500],
    ["502 with HTML body", () => new Response("<html>Bad gateway</html>", { status: 502 }), "other", 502],
    ["TypeError from fetch", () => new TypeError("Failed to fetch"), "network", 0],
  ];

  for (const [name, reply, kind, status] of cases) {
    it(`${name} → ${kind}`, async () => {
      const { fn } = fakeFetch(reply());
      const err = await caught(createGitHub(TOKEN, fn).tree(REPO, "7ree"));
      expect(err.kind).toBe(kind);
      expect(err.status).toBe(status);
      expect(err.name).toBe("GitHubError");
      // Method and path make the message diagnosable.
      expect(err.message).toContain("GET /repos/beispiel/notizen/git/trees/7ree");
      if (status !== 0) expect(err.message).toContain(String(status));
      expectNoToken(err);
    });
  }

  it("every request times out after 30 s; a timeout is a network error without the token", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    try {
      // A server that never answers: fetch settles only through the signal.
      const fn = vi.fn<typeof fetch>(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
          }),
      );
      const pending = caught(createGitHub(TOKEN, fn).headCommit(REPO));
      await vi.waitFor(() => expect(fn).toHaveBeenCalled());
      expect(timeout).toHaveBeenCalledWith(30_000);
      expect(fn.mock.calls[0]![1]!.signal).toBe(controller.signal);
      controller.abort(new DOMException("signal timed out", "TimeoutError"));
      const err = await pending;
      expect(err.kind).toBe("network");
      expect(err.status).toBe(0);
      expect(err.message).toContain("Zeitüberschreitung");
      expectNoToken(err);
    } finally {
      timeout.mockRestore();
    }
  });

  it("a timeout while reading the body is a network error too", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    try {
      const stalled = new Response(new ReadableStream({ start() {} }), { status: 200 });
      const fn = vi.fn<typeof fetch>(async () => stalled);
      // Headers arrived, the body stalls until the timeout fires.
      vi.spyOn(stalled, "json").mockImplementation(() => {
        const body = new Promise((_resolve, reject) =>
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason)),
        );
        controller.abort(new DOMException("signal timed out", "TimeoutError"));
        return body;
      });
      const err = await caught(createGitHub(TOKEN, fn).tree(REPO, "7ree"));
      expect(err.kind).toBe("network");
      expect(err.message).toContain("Zeitüberschreitung");
      expectNoToken(err);
    } finally {
      timeout.mockRestore();
    }
  });

  it("treats a 200 with an unreadable body as other", async () => {
    const { fn } = fakeFetch(new Response("not json", { status: 200 }));
    const err = await caught(createGitHub(TOKEN, fn).tree(REPO, "7ree"));
    expect(err.kind).toBe("other");
    expectNoToken(err);
  });

  it("never leaks the token, even if GitHub echoes it back", async () => {
    const { fn } = fakeFetch(json({ message: `token ${TOKEN} is invalid` }, 401));
    const err = await caught(createGitHub(TOKEN, fn).headCommit(REPO));
    expect(err.kind).toBe("auth");
    expectNoToken(err);
  });

  it("never leaks the token from a network error message", async () => {
    const { fn } = fakeFetch(new TypeError(`fetch failed for Bearer ${TOKEN}`));
    const err = await caught(createGitHub(TOKEN, fn).blob(REPO, "b"));
    expect(err.kind).toBe("network");
    expectNoToken(err);
  });

  it("keeps the token out of errors from every method", async () => {
    const gh = (reply: Response) => createGitHub(TOKEN, fakeFetch(reply).fn);
    const r401 = () => json({ message: "Bad credentials" }, 401);
    const errs = await Promise.all([
      caught(gh(r401()).headCommit(REPO)),
      caught(gh(r401()).tree(REPO, "t")),
      caught(gh(r401()).texts(REPO, "c", ["a.md"])),
      caught(gh(r401()).blob(REPO, "b")),
      caught(gh(r401()).commitFiles(REPO, "p", "t", new Map([["a.md", "x"]]), "m")),
    ]);
    for (const e of errs) {
      expect(e.kind).toBe("auth");
      expectNoToken(e);
    }
  });
});
