import { beforeAll, afterAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";

import { clearEmbeddings } from "~/server/llm/core/embedPending";

import {
  createHarness,
  describeIntegration,
  makeProject,
  makeTask,
  makeUser,
  type Harness,
} from "./harness";

let h: Harness;

beforeAll(async () => {
  h = await createHarness("embedding-reset");
}, 180_000);

afterAll(async () => {
  await h?.cleanup();
});

const VECTOR = `[${Array.from({ length: 2048 }, () => "0.01").join(",")}]`;

describeIntegration("pnpm db:embed -- --reset", () => {
  /**
   * After a change of embedding model, the old vectors would be ranked
   * against queries from the new one: wrong results, no error.
   */
  it("clears every stored vector, so the sweep embeds every row again", async () => {
    const user = await makeUser(h.db);
    const project = await makeProject(h.db, user.id, null);
    const embedded = await makeTask(h.db, project.id, user.id);
    await makeTask(h.db, project.id, user.id);
    await h.db.execute(
      sql`UPDATE "tasks" SET "embedding" = ${VECTOR}::halfvec WHERE "id" = ${embedded.id}`,
    );

    const cleared = await clearEmbeddings();

    expect(cleared).toEqual({ tasks: 1, notes: 0, chunks: 0 });
    const left = await h.db.execute(
      sql`SELECT count(*)::int AS n FROM "tasks" WHERE "embedding" IS NOT NULL`,
    );
    expect(left[0]).toEqual({ n: 0 });
  });
});
