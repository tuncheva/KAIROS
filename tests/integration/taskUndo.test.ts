import { beforeAll, afterAll, it, expect } from "vitest";
import { and, eq, inArray } from "drizzle-orm";

import {
  addMember,
  createHarness,
  describeIntegration,
  makeOrganization,
  makeProject,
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
  tasks,
} from "~/server/db/schema";
import { a2TaskPlanner } from "~/server/llm/orchestrator/a2TaskPlanner";
import { computePlanHash } from "~/server/llm/orchestrator/shared";
import { TaskPlanDraftSchema } from "~/server/llm/schemas/a2TaskPlannerSchemas";

/**
 * Undo writes to a project again, so it is authorized again — against the
 * caller's rights now, not the ones they had when the plan was applied.
 *
 * Each case applies a real plan as a contributing member, changes what that
 * member may do, and then asks to undo. No model: drafts are stored as the
 * draft step leaves them and go through the real confirm and apply.
 */
describeIntegration("undoing a task plan is re-authorized", () => {
  let h: Harness;
  let ownerId: string;
  let memberId: string;
  let orgId: number;
  let projectA: number;
  let projectB: number;

  const ctx = (userId: string) =>
    ({
      db: h.db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  /** Store a draft for `memberId`, then confirm and apply it the way the chat does. */
  async function apply(
    plan: Record<string, unknown>,
    where: { projectId: number } | { orgId: number },
  ) {
    const parsed = TaskPlanDraftSchema.parse({
      agentId: "task_planner",
      scope: "projectId" in where ? { projectId: where.projectId } : { orgId: where.orgId, crossProject: true },
      ...plan,
    });
    const { planHash: _ignored, ...unhashed } = parsed;
    const planHash = computePlanHash(unhashed);
    const draftId = `a2_undo_${uniq()}`;
    await h.db.insert(agentTaskPlannerDrafts).values({
      id: draftId,
      userId: memberId,
      projectId: "projectId" in where ? where.projectId : null,
      orgId: "orgId" in where ? where.orgId : null,
      message: "plan",
      planJson: JSON.stringify({ ...parsed, planHash }),
      planHash,
      status: "draft",
    });
    const { confirmationToken } = await a2TaskPlanner.taskPlannerConfirm({ ctx: ctx(memberId), draftId });
    const res = await a2TaskPlanner.taskPlannerApply({ ctx: ctx(memberId), draftId, confirmationToken });
    return { draftId, results: res.results };
  }

  const create = (title: string, projectId?: number) => ({
    title,
    priority: "medium",
    clientRequestId: `undo-${uniq()}`,
    ...(projectId ? { projectId } : {}),
  });

  async function setMemberFlags(flags: Partial<typeof organizationMembers.$inferInsert>) {
    await h.db
      .update(organizationMembers)
      .set(flags)
      .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, memberId)));
  }

  async function taskExists(id: number) {
    const [row] = await h.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, id));
    return Boolean(row);
  }

  const undo = (draftId: string) => h.caller(memberId).agent.undoApply({ draftId, kind: "tasks" });

  beforeAll(async () => {
    h = await createHarness("taskundo");
    // Pro carries the undo entitlement.
    ownerId = (await makeUser(h.db, { name: "Owner", plan: "pro" })).id;
    memberId = (await makeUser(h.db, { name: "Member", plan: "pro" })).id;
    orgId = (await makeOrganization(h.db, ownerId)).id;
    await addMember(h.db, orgId, ownerId, "admin");
    await addMember(h.db, orgId, memberId, "member");
    projectA = (await makeProject(h.db, ownerId, orgId)).id;
    projectB = (await makeProject(h.db, ownerId, orgId)).id;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("lets a contributing member undo their own plan", async () => {
    await setMemberFlags(flagsForRole("member"));
    const { draftId, results } = await apply({ creates: [create("kept-rights")] }, { projectId: projectA });
    const [id] = results.createdTaskIds;

    const res = await undo(draftId);
    expect(res.undone.tasksDeleted).toBe(1);
    expect(await taskExists(id!)).toBe(false);
  });

  it("refuses a member who has become read-only since the apply", async () => {
    await setMemberFlags(flagsForRole("member"));
    const { draftId, results } = await apply({ creates: [create("then-mentor")] }, { projectId: projectA });

    // Still a member of the organization, so the coarse "write" check passes.
    await setMemberFlags({ role: "mentor", ...flagsForRole("mentor") });
    await expect(undo(draftId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await taskExists(results.createdTaskIds[0]!)).toBe(true);
  });

  it("needs edit rights to write an edit back", async () => {
    await setMemberFlags(flagsForRole("member"));
    const [task] = await h.db
      .insert(tasks)
      .values({ title: "Original", description: "", projectId: projectA, createdById: ownerId, priority: "medium", status: "pending" })
      .returning({ id: tasks.id });
    const { draftId } = await apply(
      { updates: [{ taskId: task!.id, patch: { title: "Edited by plan" } }] },
      { projectId: projectA },
    );

    await setMemberFlags({ canEditProjects: false });
    await expect(undo(draftId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const [row] = await h.db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, task!.id));
    expect(row?.title).toBe("Edited by plan");
  });

  it("re-authorizes a cross-project plan project by project", async () => {
    await setMemberFlags(flagsForRole("member"));
    const { draftId, results } = await apply(
      { creates: [create("cross-a", projectA), create("cross-b", projectB)] },
      { orgId },
    );
    expect(results.createdTaskIds).toHaveLength(2);

    // Removed from the organization: nothing of it is theirs to change now.
    await h.db
      .delete(organizationMembers)
      .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, memberId)));
    try {
      await expect(undo(draftId)).rejects.toMatchObject({ code: "FORBIDDEN" });
      for (const id of results.createdTaskIds) expect(await taskExists(id)).toBe(true);
    } finally {
      await addMember(h.db, orgId, memberId, "member");
    }
  });

  it("undoes a plan once, not twice", async () => {
    await setMemberFlags(flagsForRole("member"));
    const { draftId } = await apply({ creates: [create("once")] }, { projectId: projectA });

    // Two at the same moment — a double click, a second tab.
    const outcomes = await Promise.allSettled([undo(draftId), undo(draftId)]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((o) => o.status === "rejected")).toMatchObject({
      reason: { code: "CONFLICT" },
    });
    await expect(undo(draftId)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      h.caller(memberId).agent.undoAvailability({ draftId }),
    ).resolves.toMatchObject({ available: false });
  });

  it("keeps an edit somebody made after the plan", async () => {
    await setMemberFlags(flagsForRole("member"));
    const [edited, untouched] = await h.db
      .insert(tasks)
      .values([
        { title: "Edited later", description: "", projectId: projectA, createdById: ownerId, priority: "medium", status: "pending" },
        { title: "Left alone", description: "", projectId: projectA, createdById: ownerId, priority: "medium", status: "pending" },
      ])
      .returning({ id: tasks.id });
    const { draftId, results } = await apply(
      {
        creates: [create("created then edited")],
        updates: [
          { taskId: edited!.id, patch: { priority: "high" } },
          { taskId: untouched!.id, patch: { priority: "high" } },
        ],
      },
      { projectId: projectA },
    );

    // The owner works on two of the rows through the ordinary task screen.
    await h.caller(ownerId).task.update({ taskId: edited!.id, title: "The owner's title" });
    await h.caller(ownerId).task.update({ taskId: results.createdTaskIds[0]!, description: "Notes from the owner" });

    const res = await undo(draftId);
    expect(res.undone).toMatchObject({ tasksDeleted: 0, tasksRestored: 1 });
    expect(res.notReversed.join(" ")).toMatch(/2 tasks were changed after the plan/);
    expect(res.notReversedItems).toContainEqual({ reason: "changedSince", noun: "tasks", count: 2 });

    const rows = await h.db
      .select({ id: tasks.id, title: tasks.title, priority: tasks.priority })
      .from(tasks)
      .where(inArray(tasks.id, [edited!.id, untouched!.id, results.createdTaskIds[0]!]));
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(edited!.id)).toMatchObject({ title: "The owner's title", priority: "high" });
    expect(byId.get(untouched!.id)).toMatchObject({ priority: "medium" });
    expect(byId.has(results.createdTaskIds[0]!)).toBe(true);
  });

  it("takes back the comments and dependencies the plan added", async () => {
    await setMemberFlags(flagsForRole("member"));
    const [a, b] = await h.db
      .insert(tasks)
      .values([
        { title: "Blocked", description: "", projectId: projectA, createdById: ownerId, priority: "medium", status: "pending" },
        { title: "Blocking", description: "", projectId: projectA, createdById: ownerId, priority: "medium", status: "pending" },
      ])
      .returning({ id: tasks.id });
    const { draftId } = await apply(
      {
        comments: [{ taskId: a!.id, content: "Waiting on the API." }],
        dependencies: [{ blockedTaskId: a!.id, blockingTaskId: b!.id }],
      },
      { projectId: projectA },
    );

    const res = await undo(draftId);
    expect(res.undone).toMatchObject({ commentsDeleted: 1, dependenciesRemoved: 1 });
    expect(await h.db.select().from(taskComments).where(eq(taskComments.taskId, a!.id))).toHaveLength(0);
    expect(
      await h.db.select().from(taskDependencies).where(eq(taskDependencies.blockedTaskId, a!.id)),
    ).toHaveLength(0);
  });

  it("restores edits made by a plan across projects", async () => {
    await setMemberFlags(flagsForRole("member"));
    const [inA] = await h.db
      .insert(tasks)
      .values({ title: "In A", description: "", projectId: projectA, createdById: ownerId, priority: "low", status: "pending" })
      .returning({ id: tasks.id });
    const [inB] = await h.db
      .insert(tasks)
      .values({ title: "In B", description: "", projectId: projectB, createdById: ownerId, priority: "low", status: "pending" })
      .returning({ id: tasks.id });
    const { draftId } = await apply(
      {
        updates: [
          { taskId: inA!.id, projectId: projectA, patch: { priority: "high" } },
          { taskId: inB!.id, projectId: projectB, patch: { priority: "high" } },
        ],
      },
      { orgId },
    );

    // Used to be "edited before change history was kept": no image was stored.
    const res = await undo(draftId);
    expect(res.undone.tasksRestored).toBe(2);
    expect(res.notReversed).toEqual([]);
    const rows = await h.db
      .select({ priority: tasks.priority })
      .from(tasks)
      .where(inArray(tasks.id, [inA!.id, inB!.id]));
    expect(rows.map((r) => r.priority)).toEqual(["low", "low"]);
  });

  it("never removes a task somebody else created", async () => {
    await setMemberFlags(flagsForRole("member"));
    // The owner's task, carrying the request id the plan is about to reuse: the
    // apply finds it, creates nothing and records it as "created".
    const requestId = `undo-shared-${uniq()}`;
    const [theirs] = await h.db
      .insert(tasks)
      .values({
        title: "Owner's task",
        description: "",
        projectId: projectA,
        createdById: ownerId,
        priority: "medium",
        status: "pending",
        clientRequestId: requestId,
      })
      .returning({ id: tasks.id });
    const { draftId, results } = await apply(
      { creates: [{ title: "Duplicate", priority: "medium", clientRequestId: requestId }] },
      { projectId: projectA },
    );
    expect(results.createdTaskIds).toEqual([theirs!.id]);

    const res = await undo(draftId);
    expect(res.undone.tasksDeleted).toBe(0);
    expect(await taskExists(theirs!.id)).toBe(true);
  });
});
