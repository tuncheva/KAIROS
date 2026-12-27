import { beforeAll, afterAll, it, expect } from "vitest";
import { eq } from "drizzle-orm";

import { createHarness, describeIntegration, makeProject, makeTask, makeUser, type Harness } from "./harness";
import type { TRPCContext } from "~/server/api/trpc";
import {
  agentProjectManagerApplies,
  agentProjectManagerDrafts,
  agentTaskPlannerApplies,
  agentTaskPlannerDrafts,
  projects,
  taskComments,
} from "~/server/db/schema";
import { a2TaskPlanner } from "~/server/llm/orchestrator/a2TaskPlanner";
import { a6ProjectManager } from "~/server/llm/orchestrator/a6ProjectManager";
import { computePlanHash } from "~/server/llm/orchestrator/shared";
import { TaskPlanDraftSchema } from "~/server/llm/schemas/a2TaskPlannerSchemas";
import { ProjectManagerDraftSchema } from "~/server/llm/schemas/a6ProjectManagerSchemas";

/**
 * A confirmed plan is applied once, however many times "Apply" arrives.
 *
 * Two requests with the same token — two tabs, a retry, auto-apply racing the
 * button — used to both pass the "confirmed" check and both write. Each case
 * sends two at once and counts what landed.
 */
describeIntegration("a confirmed plan applies once", () => {
  let h: Harness;
  let userId: string;

  const ctx = () =>
    ({
      db: h.db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  function settle<T>(outcomes: PromiseSettledResult<T>[]) {
    return {
      applied: outcomes.filter((o) => o.status === "fulfilled").length,
      refused: outcomes.filter((o) => o.status === "rejected").length,
    };
  }

  beforeAll(async () => {
    h = await createHarness("applyonce");
    userId = (await makeUser(h.db)).id;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("creates a project once from two applies of the same plan", async () => {
    const title = `Once ${uniq()}`;
    const parsed = ProjectManagerDraftSchema.parse({
      summary: "New project.",
      creates: [{ title, rationale: "Asked for it." }],
    });
    const { planHash: _ignored, ...unhashed } = parsed;
    const planHash = computePlanHash(unhashed);
    const draftId = `a6_once_${uniq()}`;
    await h.db.insert(agentProjectManagerDrafts).values({
      id: draftId,
      userId,
      message: "create",
      planJson: JSON.stringify({ ...parsed, planHash }),
      planHash,
      status: "draft",
    });
    const { confirmationToken } = await a6ProjectManager.projectManagerConfirm({ ctx: ctx(), draftId });

    const outcomes = await Promise.allSettled([
      a6ProjectManager.projectManagerApply({ ctx: ctx(), draftId, confirmationToken }),
      a6ProjectManager.projectManagerApply({ ctx: ctx(), draftId, confirmationToken }),
    ]);

    expect(settle(outcomes)).toEqual({ applied: 1, refused: 1 });
    expect(await h.db.select().from(projects).where(eq(projects.title, title))).toHaveLength(1);
    expect(
      await h.db.select().from(agentProjectManagerApplies).where(eq(agentProjectManagerApplies.draftId, draftId)),
    ).toHaveLength(1);
  });

  it("adds a comment once from two applies of the same task plan", async () => {
    const projectId = (await makeProject(h.db, userId, null)).id;
    const task = await makeTask(h.db, projectId, userId);
    const parsed = TaskPlanDraftSchema.parse({
      agentId: "task_planner",
      scope: { projectId },
      comments: [{ taskId: task.id, content: "Only once, please." }],
    });
    const { planHash: _ignored, ...unhashed } = parsed;
    const planHash = computePlanHash(unhashed);
    const draftId = `a2_once_${uniq()}`;
    await h.db.insert(agentTaskPlannerDrafts).values({
      id: draftId,
      userId,
      projectId,
      message: "comment",
      planJson: JSON.stringify({ ...parsed, planHash }),
      planHash,
      status: "draft",
    });
    const { confirmationToken } = await a2TaskPlanner.taskPlannerConfirm({ ctx: ctx(), draftId });

    const outcomes = await Promise.allSettled([
      a2TaskPlanner.taskPlannerApply({ ctx: ctx(), draftId, confirmationToken }),
      a2TaskPlanner.taskPlannerApply({ ctx: ctx(), draftId, confirmationToken }),
    ]);

    expect(settle(outcomes)).toEqual({ applied: 1, refused: 1 });
    expect(await h.db.select().from(taskComments).where(eq(taskComments.taskId, task.id))).toHaveLength(1);
    expect(
      await h.db.select().from(agentTaskPlannerApplies).where(eq(agentTaskPlannerApplies.draftId, draftId)),
    ).toHaveLength(1);
  });
});
