/**
 * Minimal GitHub client for the vault repo, built on fetch alone.
 *
 * REST (https://api.github.com, API version 2022-11-28) for refs, trees, blobs and commits;
 * GraphQL for reading many note texts at once. Every failure is a GitHubError whose message
 * names method, path and status but never the token.
 */

import { gitBlobSha } from "./gitsha";

export type RepoRef = { owner: string; repo: string; branch: string };
export type TreeEntry = { path: string; sha: string; type: "blob" | "tree"; size?: number };
export type GitHubErrorKind = "auth" | "not-found" | "conflict" | "rate-limit" | "network" | "other";

export class GitHubError extends Error {
  readonly status: number;
  readonly kind: GitHubErrorKind;
  /** The vault file the error is about, if it concerns one file (shown to the user). */
  readonly path?: string;

  /** `status` is the HTTP status, 0 when no response arrived. */
  constructor(message: string, status: number, kind: GitHubErrorKind, path?: string) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    this.kind = kind;
    if (path !== undefined) this.path = path;
  }
}

export interface GitHub {
  /** The branch head: its commit and that commit's root tree. */
  headCommit(r: RepoRef): Promise<{ commitSha: string; treeSha: string }>;
  /** All entries below the tree (recursive). Submodules are left out; a truncated tree is an error. */
  tree(r: RepoRef, treeSha: string): Promise<TreeEntry[]>;
  /** UTF-8 texts of the files at the commit. Missing and binary files are absent from the map. */
  texts(r: RepoRef, commitSha: string, paths: string[]): Promise<Map<string, string>>;
  /** Raw blob content, e.g. an image. */
  blob(r: RepoRef, sha: string): Promise<Blob>;
  /**
   * One commit on top of `parentSha` that replaces the given files; moves the branch without force. Returns the new commit SHA.
   * The new tree is checked against the contents first: a mismatch throws (kind "other") before the commit exists.
   */
  commitFiles(r: RepoRef, parentSha: string, baseTreeSha: string, files: Map<string, string>, message: string): Promise<string>;
}

const API = "https://api.github.com";
const API_VERSION = "2022-11-28";
const ACCEPT_JSON = "application/vnd.github+json";
const ACCEPT_RAW = "application/vnd.github.raw";
/** Paths per GraphQL request. */
const TEXTS_PER_QUERY = 50;
/** Longest wait for one request, from sending to the last byte of the response. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** File mode of a regular, non-executable file. */
const FILE_MODE = "100644";

const enc = encodeURIComponent;
const utf8 = new TextEncoder();
const repoPath = (r: RepoRef) => `/repos/${enc(r.owner)}/${enc(r.repo)}`;
/** Branch names may contain slashes; each segment is encoded on its own. */
const branchPath = (branch: string) => branch.split("/").map(enc).join("/");

type Json = Record<string, unknown>;
type GraphQLError = { type?: unknown; message?: unknown };

export function createGitHub(token: string, fetchImpl?: typeof fetch): GitHub {
  const doFetch: typeof fetch = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const redact = (s: string) => (token ? s.split(token).join("***") : s);
  const fail = (message: string, status: number, kind: GitHubErrorKind) =>
    new GitHubError(redact(`GitHub ${message}`), status, kind);

  type SendOptions = { body?: unknown; accept?: string; noStore?: boolean; signal?: AbortSignal };

  async function send(
    method: string,
    path: string,
    { body, accept = ACCEPT_JSON, noStore = false, signal }: SendOptions = {},
  ): Promise<Response> {
    const where = `${method} ${path}`;
    const headers: Record<string, string> = {
      Accept: accept,
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": API_VERSION,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (noStore) init.cache = "no-store";
    // The timeout also covers reading the body: a stalled response must not hang a sync.
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    init.signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await doFetch(API + path, init);
    } catch (e) {
      // fetch rejects (TypeError, or AbortError/TimeoutError) only when no response arrived.
      if (timeout.aborted) throw timedOut(where);
      throw fail(`${where}: network error (${errorText(e)})`, 0, "network");
    }
    if (!res.ok) throw await httpError(where, res);
    return res;
  }

  const timedOut = (where: string) =>
    fail(`${where}: Zeitüberschreitung, keine Antwort nach ${REQUEST_TIMEOUT_MS / 1000} s`, 0, "network");

  async function httpError(where: string, res: Response): Promise<GitHubError> {
    let detail = "";
    try {
      const parsed: unknown = JSON.parse(await res.text());
      if (isObject(parsed) && typeof parsed.message === "string") detail = parsed.message.slice(0, 300);
    } catch {
      // Body not JSON (e.g. an HTML error page): status alone has to do.
    }
    const status = res.status;
    // Primary limit: remaining 0. Secondary limit: retry-after header or the message says so.
    const rateLimited =
      res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after") || /rate limit/i.test(detail);
    let kind: GitHubErrorKind = "other";
    if (status === 429 || (status === 403 && rateLimited)) kind = "rate-limit";
    else if (status === 401 || status === 403) kind = "auth";
    else if (status === 404) kind = "not-found";
    else if (status === 422 && /fast[ -]?forward/i.test(detail)) kind = "conflict";
    return fail(`${where} → ${status}${detail ? `: ${detail}` : ""}`, status, kind);
  }

  async function readJson(where: string, res: Response): Promise<Json> {
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (e) {
      if (isAbort(e)) throw timedOut(where);
      if (e instanceof TypeError) throw fail(`${where}: network error while reading (${errorText(e)})`, 0, "network");
      throw fail(`${where} → ${res.status}: unreadable response`, res.status, "other");
    }
    if (!isObject(parsed)) throw fail(`${where} → ${res.status}: unexpected response`, res.status, "other");
    return parsed;
  }

  async function call(method: string, path: string, options?: SendOptions): Promise<{ data: Json; status: number }> {
    const res = await send(method, path, options);
    return { data: await readJson(`${method} ${path}`, res), status: res.status };
  }

  async function raw(r: RepoRef, sha: string): Promise<{ where: string; res: Response }> {
    const path = `${repoPath(r)}/git/blobs/${enc(sha)}`;
    return { where: `GET ${path}`, res: await send("GET", path, { accept: ACCEPT_RAW }) };
  }

  async function readBody<T>(where: string, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (e) {
      if (isAbort(e)) throw timedOut(where);
      throw fail(`${where}: network error while reading (${errorText(e)})`, 0, "network");
    }
  }

  function requireSha(value: unknown, where: string, status: number, what: string): string {
    if (typeof value !== "string" || value === "") throw fail(`${where} → ${status}: response without ${what}`, status, "other");
    return value;
  }

  /** The blob as UTF-8 text, byte-exact; null if it is not valid UTF-8. */
  async function rawText(r: RepoRef, blobSha: string): Promise<string | null> {
    const { where, res } = await raw(r, blobSha);
    const bytes = await readBody(where, () => res.arrayBuffer());
    try {
      // ignoreBOM keeps a byte order mark in the text; fatal refuses lossy U+FFFD replacements.
      return new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }

  return {
    async headCommit(r) {
      const refPath = `${repoPath(r)}/git/ref/heads/${branchPath(r.branch)}`;
      // Only the ref is read past the browser cache (GitHub allows max-age=60); everything
      // addressed by SHA never changes.
      const ref = await call("GET", refPath, { noStore: true });
      const refObject = ref.data.object;
      const commitSha = requireSha(isObject(refObject) ? refObject.sha : undefined, `GET ${refPath}`, ref.status, "commit SHA");
      const commitPath = `${repoPath(r)}/git/commits/${enc(commitSha)}`;
      const commit = await call("GET", commitPath);
      const commitTree = commit.data.tree;
      const treeSha = requireSha(isObject(commitTree) ? commitTree.sha : undefined, `GET ${commitPath}`, commit.status, "tree SHA");
      return { commitSha, treeSha };
    },

    async tree(r, treeSha) {
      const path = `${repoPath(r)}/git/trees/${enc(treeSha)}?recursive=1`;
      const { data, status } = await call("GET", path);
      if (data.truncated === true) {
        throw fail(`GET ${path} → ${status}: tree truncated, too many files for one request`, status, "other");
      }
      if (!Array.isArray(data.tree)) throw fail(`GET ${path} → ${status}: response without tree`, status, "other");
      const entries: TreeEntry[] = [];
      for (const e of data.tree as unknown[]) {
        if (!isObject(e) || typeof e.path !== "string" || typeof e.sha !== "string") continue;
        if (e.type !== "blob" && e.type !== "tree") continue; // "commit" = submodule
        const entry: TreeEntry = { path: e.path, sha: e.sha, type: e.type };
        if (typeof e.size === "number") entry.size = e.size;
        entries.push(entry);
      }
      return entries;
    },

    async texts(r, commitSha, paths) {
      const result = new Map<string, string>();
      const unique = [...new Set(paths)];
      for (let start = 0; start < unique.length; start += TEXTS_PER_QUERY) {
        const chunk = unique.slice(start, start + TEXTS_PER_QUERY);
        // Paths travel only as variables, never inside the query text.
        const variables: Record<string, string> = { owner: r.owner, name: r.repo };
        const declarations = ["$owner: String!", "$name: String!"];
        const fields: string[] = [];
        chunk.forEach((p, i) => {
          variables[`e${i}`] = `${commitSha}:${p}`;
          declarations.push(`$e${i}: String!`);
          fields.push(`f${i}: object(expression: $e${i}) { ... on Blob { text byteSize isBinary isTruncated oid } }`);
        });
        const query = `query(${declarations.join(", ")}) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`;
        const where = "POST /graphql";
        const res = await send("POST", "/graphql", { body: { query, variables } });
        const data = await readJson(where, res);

        // Any GraphQL error fails the whole request: a field nulled by an error must not
        // look like a deleted file.
        if (Array.isArray(data.errors) && data.errors.length > 0) {
          throw graphqlError(where, res.status, data.errors as GraphQLError[]);
        }
        const repository = isObject(data.data) ? data.data.repository : undefined;
        if (!isObject(repository)) throw fail(`${where} → ${res.status}: response without repository`, res.status, "other");

        for (const [i, p] of chunk.entries()) {
          const obj = repository[`f${i}`];
          if (!isObject(obj) || obj.isBinary === true) continue; // missing, or not a blob, or binary
          // GraphQL text is used only if it has every byte of the blob. Otherwise (cut off,
          // missing, or lossy decoding) the REST blob is read instead.
          const exact =
            typeof obj.text === "string" &&
            obj.isTruncated !== true &&
            typeof obj.byteSize === "number" &&
            utf8.encode(obj.text).length === obj.byteSize &&
            // A lossy decode can keep the byte length (a cut-off 4-byte sequence → U+FFFD).
            // Text with U+FFFD is checked against the raw bytes instead.
            !(obj.text as string).includes("\uFFFD");
          if (exact) {
            result.set(p, obj.text as string);
          } else if (typeof obj.oid === "string") {
            const text = await rawText(r, obj.oid);
            if (text !== null) result.set(p, text); // not valid UTF-8: left out, like binary
          }
        }
      }
      return result;
    },

    async blob(r, blobSha) {
      const { where, res } = await raw(r, blobSha);
      return readBody(where, () => res.blob());
    },

    async commitFiles(r, parentSha, baseTreeSha, files, message) {
      const git = `${repoPath(r)}/git`;
      if (files.size === 0) throw fail(`commit to ${repoPath(r)}: no files to commit`, 0, "other");
      // Contents go inline into the tree: 3 requests however many files, and no burst of
      // blob creations for GitHub's secondary limits.
      const tree = [...files].map(([path, content]) => ({ path, mode: FILE_MODE, type: "blob" as const, content }));
      const newTree = await call("POST", `${git}/trees`, { body: { base_tree: baseTreeSha, tree } });
      const treeSha = requireSha(newTree.data.sha, `POST ${git}/trees`, newTree.status, "tree SHA");
      await verifyTree(`POST ${git}/trees`, newTree, files);
      // No author/committer: GitHub records the token's user.
      const commit = await call("POST", `${git}/commits`, { body: { message, tree: treeSha, parents: [parentSha] } });
      const commitSha = requireSha(commit.data.sha, `POST ${git}/commits`, commit.status, "commit SHA");
      // 422 "Update is not a fast forward" → kind "conflict" (see httpError).
      await call("PATCH", `${git}/refs/heads/${branchPath(r.branch)}`, { body: { sha: commitSha, force: false } });
      return commitSha;
    },
  };

  /**
   * Checks that the new tree holds exactly the committed bytes before anything points to it:
   * each committed path listed in the response must carry the blob SHA of its content. The
   * listing may be cut off (truncated) or leave out nested paths; a path not listed is not
   * checked.
   */
  async function verifyTree(where: string, newTree: { data: Json; status: number }, files: Map<string, string>) {
    const listed = new Map<string, string>();
    if (Array.isArray(newTree.data.tree)) {
      for (const e of newTree.data.tree as unknown[]) {
        if (isObject(e) && e.type === "blob" && typeof e.path === "string" && typeof e.sha === "string") listed.set(e.path, e.sha);
      }
    }
    for (const [path, content] of files) {
      const sha = listed.get(path);
      if (sha === undefined) continue;
      if (sha !== (await gitBlobSha(content))) {
        throw fail(`${where} → ${newTree.status}: tree holds other content for ${path}`, newTree.status, "other");
      }
    }
  }

  function graphqlError(where: string, status: number, errors: GraphQLError[]): GitHubError {
    const types = errors.map((e) => (typeof e.type === "string" ? e.type : ""));
    let kind: GitHubErrorKind = "other";
    if (types.includes("RATE_LIMITED")) kind = "rate-limit";
    else if (types.includes("FORBIDDEN")) kind = "auth";
    else if (types.includes("NOT_FOUND")) kind = "not-found";
    const first = errors[0];
    const detail = first && typeof first.message === "string" ? first.message.slice(0, 300) : "GraphQL error";
    return fail(`${where} → ${status}: ${types[0] ? `${types[0]}: ` : ""}${detail}`, status, kind);
  }
}

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A read cut off by the request's signal (the timeout). */
function isAbort(e: unknown): boolean {
  return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
}

/** Only the error name: a message from fetch could carry request details. */
function errorText(e: unknown): string {
  return e instanceof Error ? e.name : typeof e;
}
