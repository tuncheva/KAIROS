/**
 * Revocable JWT sessions.
 *
 * A JWT session lives in the cookie, so on its own nothing server-side can end
 * it: a stolen token stayed valid for its whole lifetime even after the owner
 * reset their password. Each token now records the account's `sessionVersion`
 * at sign-in, and the `jwt` callback refuses one whose version no longer
 * matches the row. Raising the version signs the account out everywhere.
 *
 * The check would be a database read on every authenticated request, so the
 * version is cached per process for `CACHE_MS`. A bump clears this process's
 * entry at once; other instances notice within `CACHE_MS`.
 */

import { eq, sql } from "drizzle-orm";

import { db as defaultDb } from "~/server/db";
import { users } from "~/server/db/schema";

export const SESSION_VERSION_CACHE_MS = 30_000;

type Db = typeof defaultDb;

const cache = new Map<string, { version: number | null; at: number }>();

/** The account's current version, or null when the account no longer exists. */
export async function currentSessionVersion(
  userId: string,
  now = Date.now(),
  db: Db = defaultDb,
): Promise<number | null> {
  const hit = cache.get(userId);
  if (hit && now - hit.at < SESSION_VERSION_CACHE_MS) return hit.version;

  const row = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { sessionVersion: true },
  });
  const version = row ? row.sessionVersion : null;
  cache.set(userId, { version, at: now });
  return version;
}

/** Whether a token issued under `tokenVersion` (absent on older tokens: 0) is still good. */
export async function sessionVersionIsCurrent(
  userId: string,
  tokenVersion: unknown,
  now = Date.now(),
  db: Db = defaultDb,
): Promise<boolean> {
  const current = await currentSessionVersion(userId, now, db);
  if (current === null) return false;
  const issued = typeof tokenVersion === "number" ? tokenVersion : 0;
  return issued === current;
}

/** End every session of the account, including the caller's own. */
export async function bumpSessionVersion(db: Db, userId: string): Promise<void> {
  await db
    .update(users)
    .set({ sessionVersion: sql`${users.sessionVersion} + 1` })
    .where(eq(users.id, userId));
  cache.delete(userId);
}

/** Drop a cached entry, e.g. after the account was deleted. */
export function forgetSessionVersion(userId: string): void {
  cache.delete(userId);
}
