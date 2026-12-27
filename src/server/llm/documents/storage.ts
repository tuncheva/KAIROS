/**
 * Where a document's bytes live, and what the server will do with that place.
 *
 * `documents.storage_key` used to be whatever URL the client sent. Indexing
 * fetched it from the server, following redirects, and deleting the document
 * removed "its" file from UploadThing by the key in the path. That made the
 * column two primitives at once: fetch anything the server can reach (with the
 * answer readable afterwards through document search), and delete anyone's
 * upload (an avatar's or an attachment's URL is visible to other users).
 *
 * Three shapes now:
 *
 * - `ut+https://<app>.ufs.sh/f/<key>` — an upload the server itself saw
 *   complete for this user, proven by an upload receipt (`uploadReceipt.ts`).
 *   Fetched, and removed from UploadThing when the document is deleted.
 * - A bare UploadThing file URL — registered without a receipt. Fetched,
 *   because the host is UploadThing's and the file is public anyway, but never
 *   deleted from UploadThing: nothing proves the file is the caller's.
 * - Anything else — seeded `demo:` rows, or a row from before this check —
 *   never fetched.
 */

/** Marks a storage key whose upload was verified by a receipt. */
const VERIFIED_PREFIX = "ut+";

/**
 * UploadThing's file hosts: `utfs.io` (`/f/<key>`, `/a/<app>/<key>`) and the
 * per-app `<app>.ufs.sh` (`/f/<key>`) that v7 hands out as `ufsUrl`.
 */
function isUploadThingHost(hostname: string): boolean {
  return hostname === "utfs.io" || /^[a-z0-9-]+\.ufs\.sh$/.test(hostname);
}

/** File keys are opaque ids, optionally with the original name: no slashes, no `..`. */
const FILE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

export interface UploadThingFile {
  /** Normalised URL, safe to fetch. */
  href: string;
  /** UploadThing's file key, what its API deletes by. */
  key: string;
}

/**
 * An UploadThing file URL, or null for anything else.
 *
 * Strict on purpose: https only, no credentials, no port, one of UploadThing's
 * hosts, and a path that names exactly one file. Everything the server fetches
 * for a document passes through here, so this is the allowlist.
 */
export function parseUploadThingUrl(raw: string): UploadThingFile | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password || url.port) return null;
  if (!isUploadThingHost(url.hostname)) return null;

  const parts = url.pathname.split("/").filter(Boolean);
  let encodedKey: string | undefined;
  if (parts.length === 2 && parts[0] === "f") {
    encodedKey = parts[1];
  } else if (url.hostname === "utfs.io" && parts.length === 3 && parts[0] === "a") {
    encodedKey = parts[2];
  }
  if (!encodedKey) return null;

  let key: string;
  try {
    key = decodeURIComponent(encodedKey);
  } catch {
    return null;
  }
  if (!FILE_KEY.test(key) || key.includes("..")) return null;

  url.search = "";
  url.hash = "";
  return { href: url.toString(), key };
}

/** The storage key for an upload a receipt has verified. */
export function verifiedStorageKey(file: UploadThingFile): string {
  return `${VERIFIED_PREFIX}${file.href}`;
}

function verifiedFile(storageKey: string): UploadThingFile | null {
  if (!storageKey.startsWith(VERIFIED_PREFIX)) return null;
  return parseUploadThingUrl(storageKey.slice(VERIFIED_PREFIX.length));
}

/** The URL to read a document from, or null when the server must not fetch it. */
export function fetchableUrl(storageKey: string): string | null {
  return (verifiedFile(storageKey) ?? parseUploadThingUrl(storageKey))?.href ?? null;
}

/**
 * The UploadThing key to delete along with a document, or null.
 *
 * Only for verified uploads. A bare URL may name someone else's file, and
 * deleting it would be acting on their data with the app's own credentials.
 */
export function deletableUploadKey(storageKey: string): string | null {
  return verifiedFile(storageKey)?.key ?? null;
}
