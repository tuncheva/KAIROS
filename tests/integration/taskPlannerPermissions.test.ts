import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { and, eq } from "drizzle-orm";

// The model answers with whatever plan the test gives it; nothing is sent.
const { completeJson } = vi.hoisted(() => ({ completeJson: vi.fn() }));
vi.mock("~/server/llm/core/jsonRepair", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  completeJson,
}));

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
import { flagsForRole } from "~/lib/permissions";
import type { TRPCContext } from "~/server/api/trpc";
import {
  agentTaskPlannerDrafts,
  organizationMembers,
  taskComments,
  taskDependencies,
} from "~/server/db/schema";
import { a2TaskPlanner } from "~/server/llm/orchestrator/a2TaskPlanner";
import { computePlanHash } from "~/server/llm/orchestrator/shared";
import { TaskPlanDraftSchema } from "~/server/llm/schemas/a2TaskPlannerSchemas";

/**
 * Comments and dependencies change tasks, so the task planner asks for the
 * right to edit them — not for membership, which a mentor or a guest has too.
 */
describeIntegration("task planner comments and dependencies need edit rights", () => {
  let h: Harness;
  let ownerId: string;
  let memberId: string;
  let mentorId: string;
  let orgId: number;
  let projectId: number;

  const ctx = (userId: string) =>
    ({
      db: h.db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  /** A draft stored as the draft step leaves it — e.g. one made before a demotion. */
  async function storedDraft(
    userId: string,
    plan: Record<string, unknown>,
    where: { projectId: number } | { orgId: number },
  ) {
    const parsed = TaskPlanDraftSchema.parse({
      agentId: "task_planner",
      scope: "projectId" in where ? { projectId: where.projectId } : { orgId: where.orgId },
      ...plan,
    });
    const { planHash: _ignored, ...unhashed } = parsed;
    const planHash = computePlanHash(unhashed);
    const draftId = `a2_perm_${uniq()}`;
    await h.db.insert(agentTaskPlannerDrafts).values({
      id: draftId,
      userId,
      projectId: "projectId" in where ? where.projectId : null,
      orgId: "orgId" in where ? where.orgId : null,
      message: "plan",
      planJson: JSON.stringify({ ...parsed, planHash }),
      planHash,
      status: "draft",
    });
    const { confirmationToken } = await a2TaskPlanner.taskPlannerConfirm({ ctx: ctx(userId), draftId });
    return () => a2TaskPlanner.taskPlannerApply({ ctx: ctx(userId), draftId, confirmationToken });
  }

  async function dependencyExists(blockedTaskId: number, blockingTaskId: number) {
    const rows = await h.db
      .select({ id: taskDependencies.blockedTaskId })
      .from(taskDependencies)
      .where(
        and(
          eq(taskDependencies.blockedTaskId, blockedTaskId),
          eq(taskDependencies.blockingTaskId, blockingTaskId),
        ),
      );
    return rows.length > 0;
  }

  beforeAll(async () => {
    h = await createHarness("a2perm");
    ownerId = (await makeUser(h.db, { name: "Owner" })).id;
    memberId = (await makeUser(h.db, { name: "Member" })).id;
    mentorId = (await makeUser(h.db, { name: "Mentor" })).id;
    orgId = (await makeOrganization(h.db, ownerId)).id;
    await addMember(h.db, orgId, ownerId, "admin");
    await addMember(h.db, orgId, memberId, "member");
    await addMember(h.db, orgId, mentorId, "mentor");
    projectId = (await makeProject(h.db, ownerId, orgId)).id;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("does not start a plan across the organization for a mentor", async () => {
    const a = await makeTask(h.db, projectId, ownerId);
    const b = await makeTask(h.db, projectId, ownerId);
    completeJson.mockResolvedValue({
      success: true,
      data: TaskPlanDraftSchema.omit({ scope: true }).parse({
        summary: "Linking them.",
        dependencies: [{ blockedTaskId: a.id, blockingTaskId: b.id }],
      }),
    });

    await expect(
      a2TaskPlanner.taskPlannerDraft({ ctx: ctx(mentorId), message: "link them", scope: { orgId } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses a dependency from someone who may only read the project", async () => {
    const a = await makeTask(h.db, projectId, ownerId);
    const b = await makeTask(h.db, projectId, ownerId);
    // Drafted while a member; a mentor by the time it is applied.
    await h.db
      .update(organizationMembers)
      .set({ role: "mentor", ...flagsForRole("mentor") })
      .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, memberId)));
    try {
      const apply = await storedDraft(
        memberId,
        { dependencies: [{ blockedTaskId: a.id, blockingTaskId: b.id }] },
        { orgId },
      );
      await apply();
      expect(await dependencyExists(a.id, b.id)).toBe(false);
    } finally {
      await h.db
        .update(organizationMembers)
        .set({ role: "member", ...flagsForRole("member") })
        .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, memberId)));
    }
  });

  it("adds a dependency for a member who may edit the project", async () => {
    const a = await makeTask(h.db, projectId, ownerId);
    const b = await makeTask(h.db, projectId, ownerId);
    const apply = await storedDraft(
      memberId,
      { dependencies: [{ blockedTaskId: a.id, blockingTaskId: b.id }] },
      { projectId },
    );
    await apply();
    expect(await dependencyExists(a.id, b.id)).toBe(true);
  });

  it("refuses a comment from someone who may not edit the project", async () => {
    const task = await makeTask(h.db, projectId, ownerId);
    // May create tasks here, but not edit them.
    await h.db
      .update(organizationMembers)
      .set({ canEditProjects: false })
      .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, memberId)));
    try {
      const apply = await storedDraft(
        memberId,
        { comments: [{ taskId: task.id, content: "Looks done to me." }] },
        { projectId },
      );
      await expect(apply()).rejects.toMatchObject({ code: "FORBIDDEN" });
      const rows = await h.db.select().from(taskComments).where(eq(taskComments.taskId, task.id));
      expect(rows).toHaveLength(0);
    } finally {
      await h.db
        .update(organizationMembers)
        .set({ canEditProjects: true })
        .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, memberId)));
    }
  });
});
