/**
 * Embed every task, note and document chunk that has no embedding yet.
 *
 * Usage:
 *   pnpm db:embed              fill the rows that have no vector
 *   pnpm db:embed -- --reset   clear every vector first, then fill them all
 *
 * The scheduled tick does the same work 256 rows at a time; this drains the
 * whole backlog in one go — after first configuring `LLM_EMBEDDING_MODEL`, or
 * after changing it. A change of model is noticed on its own: the model that
 * wrote the vectors is recorded (`ai_embedding_state`), and vectors of another
 * model are cleared before the first fill. `--reset` clears them regardless.
 *
 * Safe to interrupt and re-run without `--reset`: it only ever fills NULLs.
 * Stops at the first failed request — usually a rate limit — and says so; run
 * it again later (without `--reset`, or it starts over).
 *
 * Runs with the `react-server` export condition so the app's `server-only`
 * modules resolve to their no-op build outside Next.js.
 */

import { clearEmbeddings, embedPending } from "../src/server/llm/core/embedPending";
import { isEmbeddingConfigured } from "../src/server/llm/core/embeddings";

const ROWS_PER_ROUND = 512;

async function main(): Promise<void> {
  const total = { tasks: 0, notes: 0, chunks: 0 };

  if (process.argv.includes("--reset")) {
    // Clearing with nothing to refill them would switch semantic search off.
    if (!isEmbeddingConfigured()) {
      console.error("LLM_EMBEDDING_MODEL is not set (or no base URL / key resolves). Nothing cleared.");
      process.exitCode = 1;
      return;
    }
    const cleared = await clearEmbeddings();
    console.log(`cleared tasks ${cleared.tasks}  notes ${cleared.notes}  chunks ${cleared.chunks}`);
  }

  for (;;) {
    const report = await embedPending({ maxRows: ROWS_PER_ROUND });

    if (report.skipped === "not-configured") {
      console.error("LLM_EMBEDDING_MODEL is not set (or no base URL / key resolves). Nothing to do.");
      process.exitCode = 1;
      return;
    }

    total.tasks += report.tasks;
    total.notes += report.notes;
    total.chunks += report.chunks;
    console.log(`round   tasks +${report.tasks}  notes +${report.notes}  chunks +${report.chunks}`);

    if (report.stoppedEarly) {
      console.error("An embedding request failed; stopping. Re-run later to continue.");
      process.exitCode = 1;
      break;
    }
    if (report.tasks + report.notes + report.chunks === 0) break;
  }

  console.log(`total   tasks ${total.tasks}  notes ${total.notes}  chunks ${total.chunks}`);
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  // The postgres client holds the event loop open.
  .finally(() => process.exit());
