import { beforeAll, afterAll, beforeEach, it, expect, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";

// The model is the one thing not run here: it answers with whatever plan the
// test gives it, and everything after that is the real draft guard and apply.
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
  makeUser,
  type Harness,
} from "./harness";
import type { TRPCContext } from "~/server/api/trpc";
import { agentProjectManagerDrafts, projects, users } from "~/server/db/schema";
import { a6ProjectManager } from "~/server/llm/orchestrator/a6ProjectManager";
import { computePlanHash } from "~/server/llm/orchestrator/shared";
import { ProjectManagerDraftSchema } from "~/server/llm/schemas/a6ProjectManagerSchemas";

/**
 * A6 changes a project only where `project.archiveProject` and
 * `project.reopenProject` would: the project's owner, holding
 * `canEditProjects` in its organization. A rename follows the same rule —
 * no router renames a project, so the agent must not be the looser path.
 */
describeIntegration("A6 project changes follow the project router", () => {
  let h: Harness;
  let ownerId: string;
  let memberId: string;
  let orgId: number;
  /** The owner's project, in the organization the member also belongs to. */
  let theirs: number;
  /** The member's own project in the same organization. */
  let mine: number;

  const ctx = (userId: string) =>
    ({
      db: h.db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  async function applyAs(userId: string, plan: Record<string, unknown>) {
    const parsed = ProjectManagerDraftSchema.parse({ summary: "Tidy up.", ...plan });
    const { planHash: _ignored, ...unhashed } = parsed;
    const planHash = computePlanHash(unhashed);
    const draftId = `a6_apply_${uniq()}`;
    await h.db.insert(agentProjectManagerDrafts).values({
      id: draftId,
      userId,
      message: "tidy",
      planJson: JSON.stringify({ ...parsed, planHash }),
      planHash,
      status: "draft",
    });
    const { confirmationToken } = await a6ProjectManager.projectManagerConfirm({ ctx: ctx(userId), draftId });
    return a6ProjectManager.projectManagerApply({ ctx: ctx(userId), draftId, confirmationToken });
  }

  async function project(id: number) {
    const [row] = await h.db
      .select({ title: projects.title, status: projects.status })
      .from(projects)
      .where(eq(projects.id, id));
    return row!;
  }

  const update = (projectId: number, patch: Record<string, unknown>) => ({
    projectId,
    projectTitle: "Project",
    patch,
    rationale: "Asked for it.",
  });
  const archive = (projectId: number) => ({ projectId, projectTitle: "Project", rationale: "Done." });

  beforeAll(async () => {
    h = await createHarness("a6apply");
    ownerId = (await makeUser(h.db, { name: "Owner" })).id;
    memberId = (await makeUser(h.db, { name: "Member" })).id;
    orgId = (await makeOrganization(h.db, ownerId)).id;
    await addMember(h.db, orgId, ownerId, "admin");
    // The contributor template: canEditProjects, but not canDeleteTasks.
    await addMember(h.db, orgId, memberId, "member");
    // Both work in the organization: the agents read the workspace that is open.
    await h.db.update(users).set({ activeOrganizationId: orgId }).where(inArray(users.id, [ownerId, memberId]));
  }, 180_000);

  beforeEach(async () => {
    completeJson.mockReset();
    theirs = (await makeProject(h.db, ownerId, orgId)).id;
    mine = (await makeProject(h.db, memberId, orgId)).id;
  });

  afterAll(async () => {
    await h?.cleanup();
  });

  it("refuses to rename, archive or reopen somebody else's project", async () => {
    const before = await project(theirs);
    const res = await applyAs(memberId, {
      updates: [update(theirs, { title: "Renamed" }), update(theirs, { status: "archived" })],
      archives: [archive(theirs)],
    });

    expect(res.results.updated).toBe(0);
    expect(res.results.archived).toBe(0);
    expect(res.results.refused).toHaveLength(3);
    expect(res.results.refused[0]).toMatch(/only the project's owner/);
    expect(await project(theirs)).toEqual(before);
  });

  it("lets the owner archive with the flag the router asks for", async () => {
    // Archiving used to need canDeleteTasks here, unlike `project.archiveProject`.
    const res = await applyAs(memberId, { archives: [archive(mine)] });
    expect(res.results.archived).toBe(1);
    expect((await project(mine)).status).toBe("archived");

    const reopened = await applyAs(memberId, { updates: [update(mine, { status: "active" })] });
    expect(reopened.results.updated).toBe(1);
    expect((await project(mine)).status).toBe("active");
  });

  it("drafts no change to a project the user does not own", async () => {
    completeJson.mockResolvedValue({
      success: true,
      data: {
        summary: "Renaming both.",
        creates: [],
        updates: [update(theirs, { title: "Theirs renamed" }), update(mine, { title: "Mine renamed" })],
        archives: [archive(theirs)],
        warnings: [],
        questions: [],
      },
    });

    const { plan } = await a6ProjectManager.projectManagerDraft({ ctx: ctx(memberId), message: "rename both" });

    expect(plan.updates.map((op) => op.projectId)).toEqual([mine]);
    expect(plan.archives).toHaveLength(0);
    // The model is told which projects are the user's own.
    const [{ messages }] = completeJson.mock.calls[0] as [{ messages: Array<{ content: string }> }];
    expect(messages[0]!.content).toContain('"ownedByYou": false');
  });
});
