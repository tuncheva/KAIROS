import { beforeAll, afterAll, it, expect } from "vitest";
import { eq } from "drizzle-orm";

import {
  addMember,
  createHarness,
  describeIntegration,
  makeOrganization,
  makeProject,
  makeTask,
  makeUser,
  type Harness,
} from "./harness";
import type { TRPCContext } from "~/server/api/trpc";
import { agentTaskPlannerApplies, agentTaskPlannerDrafts, taskActivityLog, tasks } from "~/server/db/schema";
import { a2TaskPlanner } from "~/server/llm/orchestrator/a2TaskPlanner";
import { computePlanHash } from "~/server/llm/orchestrator/shared";
import { TaskPlanDraftSchema } from "~/server/llm/schemas/a2TaskPlannerSchemas";

/**
 * The receipt counts what changed, not what the plan asked for.
 *
 * A plan names tasks by id, and an id can point anywhere — at a task in
 * another project, or at one deleted since the draft. Every statement is
 * scoped to the plan's project, so such a task is never touched; what this
 * covers is that it is not *reported* as touched either, nor given an activity
 * entry in this user's name.
 */
describeIntegration("task planner apply reports only real changes", () => {
  let h: Harness;
  let userId: string;
  let projectId: number;
  /** A task in another organization's project. */
  let elsewhere: { id: number };

  const ctx = () =>
    ({
      db: h.db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  async function apply(plan: Record<string, unknown>) {
    const parsed = TaskPlanDraftSchema.parse({ agentId: "task_planner", scope: { projectId }, ...plan });
    const { planHash: _ignored, ...unhashed } = parsed;
    const planHash = computePlanHash(unhashed);
    const draftId = `a2_res_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    await h.db.insert(agentTaskPlannerDrafts).values({
      id: draftId,
      userId,
      projectId,
      message: "plan",
      planJson: JSON.stringify({ ...parsed, planHash }),
      planHash,
      status: "draft",
    });
    const { confirmationToken } = await a2TaskPlanner.taskPlannerConfirm({ ctx: ctx(), draftId });
    const res = await a2TaskPlanner.taskPlannerApply({ ctx: ctx(), draftId, confirmationToken });
    const [row] = await h.db
      .select({ resultJson: agentTaskPlannerApplies.resultJson })
      .from(agentTaskPlannerApplies)
      .where(eq(agentTaskPlannerApplies.draftId, draftId));
    return { ...res, stored: JSON.parse(row!.resultJson) as { refused?: unknown[] } };
  }

  async function activityFor(taskId: number) {
    return h.db.select().from(taskActivityLog).where(eq(taskActivityLog.taskId, taskId));
  }

  beforeAll(async () => {
    h = await createHarness("a2results");
    userId = (await makeUser(h.db)).id;
    const otherOwner = (await makeUser(h.db)).id;
    const org = await makeOrganization(h.db, userId);
    await addMember(h.db, org.id, userId, "admin");
    projectId = (await makeProject(h.db, userId, org.id)).id;
    const otherProject = (await makeProject(h.db, otherOwner, null)).id;
    elsewhere = await makeTask(h.db, otherProject, otherOwner);
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("does not count or log an edit to a task outside the plan's project", async () => {
    const res = await apply({
      updates: [{ taskId: elsewhere.id, patch: { title: "Hijacked" } }],
      statusChanges: [{ taskId: elsewhere.id, status: "completed" }],
      deletes: [{ taskId: elsewhere.id, reason: "Cleanup", dangerous: true }],
    });

    expect(res.results).toMatchObject({ updatedTaskIds: [], statusChangedTaskIds: [], deletedTaskIds: [] });
    expect(res.stored.refused).toHaveLength(3);
    expect(await activityFor(elsewhere.id)).toHaveLength(0);
    const [row] = await h.db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, elsewhere.id));
    expect(row?.title).not.toBe("Hijacked");
  });

  it("finishes the plan when a task it names no longer exists", async () => {
    const real = await makeTask(h.db, projectId, userId);
    const gone = await makeTask(h.db, projectId, userId);
    await h.db.delete(tasks).where(eq(tasks.id, gone.id));

    // The activity entry for the missing task used to fail on its foreign key
    // half way through, leaving the rest of the plan unapplied.
    const res = await apply({
      updates: [
        { taskId: gone.id, patch: { title: "Never" } },
        { taskId: real.id, patch: { title: "Renamed" } },
      ],
    });

    expect(res.results.updatedTaskIds).toEqual([real.id]);
    expect(await activityFor(real.id)).toHaveLength(1);
  });
});
