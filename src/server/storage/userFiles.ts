/**
 * The files a user has in UploadThing, and removing them when the account goes.
 *
 * Closing an account used to delete the rows that pointed at files and leave
 * the files themselves — documents, the avatar, PDFs and images from the chat —
 * reachable at their public URLs. Two sources say which files are the user's,
 * and only these, because the management API deletes with the app's own
 * credentials and a key that is not provably theirs could be anyone's:
 *
 * - `user_upload` rows, written by the upload callback when UploadThing reports
 *   an upload by this user complete (every route since that table exists);
 * - documents whose storage key carries an upload receipt (`deletableUploadKey`),
 *   which covers documents uploaded before the table existed.
 */

import "server-only";

import { eq } from "drizzle-orm";
import { UTApi } from "uploadthing/server";

import type { db as Database } from "~/server/db";
import { documents, userUploads } from "~/server/db/schema";
import { deletableUploadKey } from "~/server/llm/documents/storage";
import { createLogger } from "~/server/logger";

const log = createLogger("storage.userFiles");

/** UploadThing's `deleteFiles` takes a list; keep each request modest. */
export const DELETE_BATCH_SIZE = 100;

type Db = typeof Database;

/** Record an upload the callback saw complete. A repeated key is ignored. */
export async function recordUpload(
  db: Db,
  input: { userId: string; fileKey: string; route: string },
): Promise<void> {
  await db.insert(userUploads).values(input).onConflictDoNothing();
}

/** Every file key provably the user's. Read before the rows are deleted. */
export async function collectUserFileKeys(db: Db, userId: string): Promise<string[]> {
  const [uploads, docs] = await Promise.all([
    db.select({ key: userUploads.fileKey }).from(userUploads).where(eq(userUploads.userId, userId)),
    db.select({ storageKey: documents.storageKey }).from(documents).where(eq(documents.userId, userId)),
  ]);
  const keys = new Set(uploads.map((u) => u.key));
  for (const doc of docs) {
    const key = deletableUploadKey(doc.storageKey);
    if (key) keys.add(key);
  }
  return [...keys];
}

export interface FileDeleter {
  deleteFiles: (keys: string[]) => Promise<unknown>;
}

/**
 * Delete the keys in batches, each tried twice.
 *
 * Returns the keys that could not be deleted; they are logged so they can be
 * removed by hand. Never throws: the account is already gone by the time this
 * runs, and failing the request would only tell the user it was not.
 */
export async function deleteUserFiles(
  keys: string[],
  deleter?: FileDeleter,
): Promise<string[]> {
  if (keys.length === 0) return [];
  let api: FileDeleter;
  try {
    api = deleter ?? new UTApi();
  } catch (err) {
    log.error("storage client unavailable; account files left in storage", { keys, err });
    return keys;
  }
  const failed: string[] = [];
  for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
    const batch = keys.slice(i, i + DELETE_BATCH_SIZE);
    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        await api.deleteFiles(batch);
        done = true;
      } catch (err) {
        if (attempt === 1) log.error("files were not removed from storage", { count: batch.length, err });
      }
    }
    if (!done) failed.push(...batch);
  }
  if (failed.length > 0) log.warn("account files left in storage", { keys: failed });
  return failed;
}
