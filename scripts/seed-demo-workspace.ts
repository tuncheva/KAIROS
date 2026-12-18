/**
 * Write the demo workspace into the database named by `DATABASE_URL`.
 *
 * Usage:
 *   pnpm db:seed:demo
 *   pnpm db:embed          # then: embeddings for the tasks, notes and documents
 *
 * The workspace is the one every agent eval runs against
 * (`tests/agents/evals/data/workspace.json`), so what the agents do in the
 * demo is what the evaluation measured. Safe to run again: it replaces the
 * previous demo and nothing else. See `src/server/demo/seedDemoWorkspace.ts`.
 *
 * Environment:
 *   DEMO_PASSWORD       sign-in password for every demo member (default below)
 *   DEMO_NOTE_PASSWORD  digits that open the locked note (default 2468)
 *   DEMO_NAME           the presenter's display name
 *
 * Runs with the `react-server` export condition so the app's `server-only`
 * modules resolve to their no-op build outside Next.js.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "../src/server/db/schema";
import {
  type DemoWorkspace,
  seedDemoWorkspace,
} from "../src/server/demo/seedDemoWorkspace";

const WORKSPACE_PATH = path.resolve(
  process.cwd(),
  "tests/agents/evals/data/workspace.json",
);
const DEFAULT_PASSWORD = "kairos-demo-2026";
const DEFAULT_NOTE_PASSWORD = "2468";

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set.");
    process.exitCode = 1;
    return;
  }

  const workspace = JSON.parse(
    readFileSync(WORKSPACE_PATH, "utf8"),
  ) as DemoWorkspace;
  const password = process.env.DEMO_PASSWORD ?? DEFAULT_PASSWORD;
  const notePassword = process.env.DEMO_NOTE_PASSWORD ?? DEFAULT_NOTE_PASSWORD;

  const conn = postgres(url, { max: 1, prepare: false });
  try {
    const db = drizzle(conn, { schema }) as unknown as Parameters<
      typeof seedDemoWorkspace
    >[0];
    const result = await seedDemoWorkspace(db, workspace, {
      password,
      notePassword,
      presenterName: process.env.DEMO_NAME,
    });

    console.log(
      `Demo workspace written (organization ${result.organizationId}).`,
    );
    console.log(`  dates shifted by ${result.dayShift} days`);
    for (const [what, count] of Object.entries(result.counts)) {
      console.log(`  ${what.padEnd(14)} ${count}`);
    }
    console.log("");
    console.log(`Sign in:      ${result.loginEmail}`);
    console.log(
      `Password:     ${process.env.DEMO_PASSWORD ? "(DEMO_PASSWORD)" : DEFAULT_PASSWORD}`,
    );
    console.log(
      `Locked note:  ${process.env.DEMO_NOTE_PASSWORD ? "(DEMO_NOTE_PASSWORD)" : DEFAULT_NOTE_PASSWORD}`,
    );
    console.log(`Access code:  ${result.accessCode}`);
    console.log("");
    console.log(
      "Next: pnpm db:embed  (embeddings for semantic search; needs LLM_EMBEDDING_MODEL)",
    );
  } finally {
    await conn.end();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
