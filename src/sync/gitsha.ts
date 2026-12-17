/** Git object hashes, shared by the GitHub client and the sync engine. */

const utf8 = new TextEncoder();

/** Git's blob SHA of a text: SHA-1 of "blob <byte length>\0" and its UTF-8 bytes. */
export async function gitBlobSha(text: string): Promise<string> {
  const body = utf8.encode(text);
  const header = utf8.encode(`blob ${body.length}\0`);
  const bytes = new Uint8Array(header.length + body.length);
  bytes.set(header);
  bytes.set(body, header.length);
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
