import { beforeAll, afterAll, it, expect } from "vitest";
import { eq, inArray } from "drizzle-orm";

import { createHarness, describeIntegration, makeProject, makeUser, type Harness } from "./harness";
import type { TRPCContext } from "~/server/api/trpc";
import { agentTaskPlannerApplies, agentTaskPlannerDrafts, tasks } from "~/server/db/schema";
import { a2TaskPlanner } from "~/server/llm/orchestrator/a2TaskPlanner";
import { computePlanHash, mintConfirmationToken } from "~/server/llm/orchestrator/shared";
import { TaskPlanDraftSchema } from "~/server/llm/schemas/a2TaskPlannerSchemas";

/**
 * An apply that fails half way leaves nothing behind, and the plan can still be
 * confirmed and applied afterwards — also once its first token has run out.
 */
describeIntegration("a failed apply leaves no half plan", () => {
  let h: Harness;
  let userId: string;

  const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  const ctxWith = (db: unknown) =>
    ({
      db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  /** A db whose transactions throw on the second insert into `tasks`. */
  function failingSecondTaskInsert() {
    let taskInserts = 0;
    const wrapTx = (tx: Harness["db"]) =>
      new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === "insert") {
            return (table: unknown) => {
              if (table === tasks && ++taskInserts === 2) throw new Error("simulated failure");
              return target.insert(table as typeof tasks);
            };
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
    return new Proxy(h.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (fn: (tx: Harness["db"]) => Promise<unknown>) =>
            target.transaction((tx) => fn(wrapTx(tx as unknown as Harness["db"])));
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
  }

  async function makeDraft(projectId: number, titles: string[]) {
    const parsed = TaskPlanDraftSchema.parse({
      agentId: "task_planner",
      scope: { projectId },
      creates: titles.map((title, i) => ({ title, clientRequestId: `atomic-${uniq()}-${i}` })),
    });
    const { planHash: _ignored, ...unhashed } = parsed;
    const planHash = computePlanHash(unhashed);
    const draftId = `a2_atomic_${uniq()}`;
    await h.db.insert(agentTaskPlannerDrafts).values({
      id: draftId,
      userId,
      projectId,
      message: "create two",
      planJson: JSON.stringify({ ...parsed, planHash }),
      planHash,
      status: "draft",
    });
    return { draftId, planHash };
  }

  beforeAll(async () => {
    h = await createHarness("applyatomic");
    userId = (await makeUser(h.db)).id;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("writes nothing when the second operation fails, then applies on retry", async () => {
    const projectId = (await makeProject(h.db, userId, null)).id;
    const titles = [`First ${uniq()}`, `Second ${uniq()}`];
    const { draftId } = await makeDraft(projectId, titles);

    const { confirmationToken } = await a2TaskPlanner.taskPlannerConfirm({ ctx: ctxWith(h.db), draftId });
    await expect(
      a2TaskPlanner.taskPlannerApply({ ctx: ctxWith(failingSecondTaskInsert()), draftId, confirmationToken }),
    ).rejects.toThrow("simulated failure");

    expect(await h.db.select().from(tasks).where(inArray(tasks.title, titles))).toHaveLength(0);
    expect(
      await h.db.select().from(agentTaskPlannerApplies).where(eq(agentTaskPlannerApplies.draftId, draftId)),
    ).toHaveLength(0);
    const [draft] = await h.db.select().from(agentTaskPlannerDrafts).where(eq(agentTaskPlannerDrafts.id, draftId));
    expect(draft?.status).toBe("confirmed");

    // Confirm is not refused for a confirmed draft, and the retry applies it whole.
    const again = await a2TaskPlanner.taskPlannerConfirm({ ctx: ctxWith(h.db), draftId });
    await a2TaskPlanner.taskPlannerApply({ ctx: ctxWith(h.db), draftId, confirmationToken: again.confirmationToken });
    expect(await h.db.select().from(tasks).where(inArray(tasks.title, titles))).toHaveLength(2);
  });

  it("mints a fresh token when a confirmed draft's token has run out", async () => {
    const projectId = (await makeProject(h.db, userId, null)).id;
    const titles = [`Late ${uniq()}`];
    const { draftId, planHash } = await makeDraft(projectId, titles);
    const expired = mintConfirmationToken({ userId, draftId, planHash, expiresAt: Date.now() - 1_000 });
    await h.db
      .update(agentTaskPlannerDrafts)
      .set({ status: "confirmed", confirmationToken: expired, confirmedAt: new Date() })
      .where(eq(agentTaskPlannerDrafts.id, draftId));

    const { confirmationToken } = await a2TaskPlanner.taskPlannerConfirm({ ctx: ctxWith(h.db), draftId });
    expect(confirmationToken).not.toBe(expired);
    await a2TaskPlanner.taskPlannerApply({ ctx: ctxWith(h.db), draftId, confirmationToken });
    expect(await h.db.select().from(tasks).where(inArray(tasks.title, titles))).toHaveLength(1);
  });
});
