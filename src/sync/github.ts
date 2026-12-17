/**
 * Minimal GitHub client for the vault repo, built on fetch alone.
 *
 * REST (https://api.github.com, API version 2022-11-28) for refs, trees, blobs and commits;
 * GraphQL for reading many note texts at once. Every failure is a GitHubError whose message
 * names method, path and status but never the token.
 */

export type RepoRef = { owner: string; repo: string; branch: string };
export type TreeEntry = { path: string; sha: string; type: "blob" | "tree"; size?: number };
export type GitHubErrorKind = "auth" | "not-found" | "conflict" | "rate-limit" | "network" | "other";

export class GitHubError extends Error {
  readonly status: number;
  readonly kind: GitHubErrorKind;

  /** `status` is the HTTP status, 0 when no response arrived. */
  constructor(message: string, status: number, kind: GitHubErrorKind) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    this.kind = kind;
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
  /** One commit on top of `parentSha` that replaces the given files; moves the branch without force. Returns the new commit SHA. */
  commitFiles(r: RepoRef, parentSha: string, baseTreeSha: string, files: Map<string, string>, message: string): Promise<string>;
}

const API = "https://api.github.com";
const API_VERSION = "2022-11-28";
const ACCEPT_JSON = "application/vnd.github+json";
const ACCEPT_RAW = "application/vnd.github.raw";
/** Paths per GraphQL request. */
const TEXTS_PER_QUERY = 50;
/** File mode of a regular, non-executable file. */
const FILE_MODE = "100644";

const enc = encodeURIComponent;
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

  async function send(method: string, path: string, body?: unknown, accept = ACCEPT_JSON): Promise<Response> {
    const where = `${method} ${path}`;
    const headers: Record<string, string> = {
      Accept: accept,
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": API_VERSION,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await doFetch(API + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        // The app keeps its own copy; a cached branch head would be stale.
        cache: "no-store",
      });
    } catch (e) {
      // fetch rejects (TypeError, or AbortError/TimeoutError) only when no response arrived.
      throw fail(`${where}: network error (${errorText(e)})`, 0, "network");
    }
    if (!res.ok) throw await httpError(where, res);
    return res;
  }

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
      if (e instanceof TypeError) throw fail(`${where}: network error while reading (${errorText(e)})`, 0, "network");
      throw fail(`${where} → ${res.status}: unreadable response`, res.status, "other");
    }
    if (!isObject(parsed)) throw fail(`${where} → ${res.status}: unexpected response`, res.status, "other");
    return parsed;
  }

  async function call(method: string, path: string, body?: unknown): Promise<Json> {
    return readJson(`${method} ${path}`, await send(method, path, body));
  }

  async function raw(r: RepoRef, sha: string): Promise<{ where: string; res: Response }> {
    const path = `${repoPath(r)}/git/blobs/${enc(sha)}`;
    return { where: `GET ${path}`, res: await send("GET", path, undefined, ACCEPT_RAW) };
  }

  async function readBody<T>(where: string, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (e) {
      throw fail(`${where}: network error while reading (${errorText(e)})`, 0, "network");
    }
  }

  function requireSha(value: unknown, where: string, what: string): string {
    if (typeof value !== "string" || value === "") throw fail(`${where}: response without ${what}`, 200, "other");
    return value;
  }

  async function rawText(r: RepoRef, blobSha: string): Promise<string> {
    const { where, res } = await raw(r, blobSha);
    const bytes = await readBody(where, () => res.arrayBuffer());
    // ignoreBOM keeps a byte order mark in the text, so writing it back preserves it.
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  }

  return {
    async headCommit(r) {
      const refPath = `${repoPath(r)}/git/ref/heads/${branchPath(r.branch)}`;
      const ref = await call("GET", refPath);
      const commitSha = requireSha(isObject(ref.object) ? ref.object.sha : undefined, `GET ${refPath}`, "commit SHA");
      const commitPath = `${repoPath(r)}/git/commits/${enc(commitSha)}`;
      const commit = await call("GET", commitPath);
      const treeSha = requireSha(isObject(commit.tree) ? commit.tree.sha : undefined, `GET ${commitPath}`, "tree SHA");
      return { commitSha, treeSha };
    },

    async tree(r, treeSha) {
      const path = `${repoPath(r)}/git/trees/${enc(treeSha)}?recursive=1`;
      const data = await call("GET", path);
      if (data.truncated === true) {
        throw fail(`GET ${path} → 200: tree truncated, too many files for one request`, 200, "other");
      }
      if (!Array.isArray(data.tree)) throw fail(`GET ${path} → 200: response without tree`, 200, "other");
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
          fields.push(`f${i}: object(expression: $e${i}) { ... on Blob { text isBinary isTruncated oid } }`);
        });
        const query = `query(${declarations.join(", ")}) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`;
        const where = "POST /graphql";
        const res = await send("POST", "/graphql", { query, variables });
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
          if (typeof obj.text === "string" && obj.isTruncated !== true) {
            result.set(p, obj.text);
          } else if (typeof obj.oid === "string") {
            // GraphQL cuts large texts; the REST blob has every byte.
            result.set(p, await rawText(r, obj.oid));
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
      const tree: Array<{ path: string; mode: string; type: "blob"; sha: string }> = [];
      // One after the other: GitHub throttles bursts of content-creating requests.
      for (const [path, content] of files) {
        const blob = await call("POST", `${git}/blobs`, { content, encoding: "utf-8" });
        tree.push({ path, mode: FILE_MODE, type: "blob", sha: requireSha(blob.sha, `POST ${git}/blobs`, "blob SHA") });
      }
      const newTree = await call("POST", `${git}/trees`, { base_tree: baseTreeSha, tree });
      const treeSha = requireSha(newTree.sha, `POST ${git}/trees`, "tree SHA");
      // No author/committer: GitHub records the token's user.
      const commit = await call("POST", `${git}/commits`, { message, tree: treeSha, parents: [parentSha] });
      const commitSha = requireSha(commit.sha, `POST ${git}/commits`, "commit SHA");
      // 422 "Update is not a fast forward" → kind "conflict" (see httpError).
      await call("PATCH", `${git}/refs/heads/${branchPath(r.branch)}`, { sha: commitSha, force: false });
      return commitSha;
    },
  };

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

/** Only the error name: a message from fetch could carry request details. */
function errorText(e: unknown): string {
  return e instanceof Error ? e.name : typeof e;
}
