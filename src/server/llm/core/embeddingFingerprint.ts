/**
 * Keep the stored vectors and the configured embedding model in step.
 *
 * Vectors from two models, or one model at two widths, are not comparable,
 * and a `halfvec(2048)` column does not say which model wrote it. A change of
 * `LLM_EMBEDDING_MODEL` used to leave every old vector in place: new queries
 * were compared against them, and results were noise until someone ran
 * `pnpm db:embed -- --reset` by hand.
 *
 * Now the model is recorded as `model@dims` in `ai_embedding_state`. The first
 * time a process embeds or searches, it compares: when the record is missing
 * or different, every vector is cleared (search falls back to keywords) and
 * the sweep refills them with the configured model. Checked once per process —
 * the configuration comes from the environment and cannot change under it.
 */

import "server-only";

import { eq, sql } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";
import { aiEmbeddingState } from "~/server/db/schema";
import { createLogger } from "~/server/logger";

import { embeddingFingerprint } from "./embeddings";

/** The app's database or a transaction; whichever the caller holds. */
type Database = TRPCContext["db"];

const log = createLogger("llm.embeddingFingerprint");

const KEY = "vectors";

let checked: Promise<void> | null = null;

/** Clear the vectors if they were written by another model. Once per process. */
export function ensureEmbeddingFingerprint(database: Database): Promise<void> {
  checked ??= check(database).catch((err: unknown) => {
    // Not fatal: search still has its keyword arm. Try again next time.
    checked = null;
    log.warn("could not check the embedding model's fingerprint", { err });
  });
  return checked;
}

/** For tests: forget that this process already checked. */
export function resetEmbeddingFingerprintCheck(): void {
  checked = null;
}

/** Set every stored vector to NULL; the sweep refills them. Rows cleared, by kind. */
export async function clearEmbeddingsIn(
  database: Database,
): Promise<{ tasks: number; notes: number; chunks: number }> {
  const cleared = async (table: "tasks" | "sticky_notes" | "document_chunks") =>
    (
      await database.execute(
        sql`UPDATE ${sql.identifier(table)} SET "embedding" = NULL WHERE "embedding" IS NOT NULL`,
      )
    ).count;

  const report = {
    tasks: await cleared("tasks"),
    notes: await cleared("sticky_notes"),
    chunks: await cleared("document_chunks"),
  };
  log.info("cleared embeddings", report);
  return report;
}

async function check(database: Database): Promise<void> {
  const current = embeddingFingerprint();
  if (!current) return;

  const [row] = await database
    .select({ fingerprint: aiEmbeddingState.fingerprint })
    .from(aiEmbeddingState)
    .where(eq(aiEmbeddingState.key, KEY))
    .limit(1);
  if (row?.fingerprint === current) return;

  const cleared = await clearEmbeddingsIn(database);
  await database
    .insert(aiEmbeddingState)
    .values({ key: KEY, fingerprint: current })
    .onConflictDoUpdate({
      target: aiEmbeddingState.key,
      set: { fingerprint: current, updatedAt: sql`CURRENT_TIMESTAMP` },
    });
  log.warn("embedding model changed; cleared the vectors for the sweep to refill", {
    from: row?.fingerprint ?? null,
    to: current,
    ...cleared,
  });
}
