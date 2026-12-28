/**
 * A note's text as a version: its sha256, computed the same way in Node and
 * in Postgres, so "is this still the text I read / wrote?" can be asked inside
 * the very UPDATE that depends on the answer.
 *
 * Used twice: an edit drafted from one version of a note applies only while
 * the note still has that text, and undo writes the old text back only while
 * the note still has the text the edit wrote.
 */

import "server-only";

import crypto from "node:crypto";
import { sql } from "drizzle-orm";

import { stickyNotes } from "~/server/db/schema";

export function noteContentHash(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * The same hash computed by Postgres, as a WHERE condition, so the check and the
 * write are one statement: a note edited between the read and the UPDATE keeps
 * the edit, and the update matches nothing.
 */
export function noteContentHashIs(hash: string) {
  return sql`encode(sha256(convert_to(${stickyNotes.content}, 'UTF8')), 'hex') = ${hash}`;
}
