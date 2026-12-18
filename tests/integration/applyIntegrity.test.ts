import { afterAll, beforeAll, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";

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
import {
  agentEventsPublisherApplies,
  agentEventsPublisherDrafts,
  agentNotesVaultApplies,
  agentNotesVaultDrafts,
  agentOrgAdminApplies,
  agentOrgAdminDrafts,
  agentProjectManagerApplies,
  agentProjectManagerDrafts,
  agentTaskPlannerApplies,
  agentTaskPlannerDrafts,
  eventRsvps,
  events,
  organizationInvites,
  organizationMembers,
  projects,
  stickyNotes,
  tasks,
} from "~/server/db/schema";
import { a2TaskPlanner } from "~/server/llm/orchestrator/a2TaskPlanner";
import { a3NotesVault } from "~/server/llm/orchestrator/a3NotesVault";
import { a4EventsPublisher } from "~/server/llm/orchestrator/a4EventsPublisher";
import { a5OrgAdmin } from "~/server/llm/orchestrator/a5OrgAdmin";
import { a6ProjectManager } from "~/server/llm/orchestrator/a6ProjectManager";
import {
  computePlanHash,
  mintConfirmationToken,
} from "~/server/llm/orchestrator/shared";
import { TaskPlanDraftSchema } from "~/server/llm/schemas/a2TaskPlannerSchemas";
import { NotesVaultDraftSchema } from "~/server/llm/schemas/a3NotesVaultSchemas";
import { EventsPublisherDraftSchema } from "~/server/llm/schemas/a4EventsPublisherSchemas";
import { OrgAdminDraftSchema } from "~/server/llm/schemas/a5OrgAdminSchemas";
import { ProjectManagerDraftSchema } from "~/server/llm/schemas/a6ProjectManagerSchemas";
import {
  undoEventApply,
  undoNoteApply,
  undoOrgApply,
  undoProjectApply,
  undoTaskApply,
} from "~/server/llm/undo";

/**
 * WP4: applying a plan is all-or-nothing and happens once, and undo never
 * overwrites a colleague's later change — for every agent that writes (A2–A6).
 *
 * For each agent:
 * - **double apply**: Apply pressed twice gives the same answer twice and
 *   writes once (one apply row, one created row);
 * - **failure mid-apply**: a failure at the last step (the apply row, after
 *   every operation has run) leaves nothing written and the draft confirmable
 *   again. The failure is a trigger in the scratch schema, so no code is mocked;
 * - **undo after a colleague's change**: the changed row is left as it is and
 *   reported; the rest is undone; a second undo is refused.
 *
 * No model: each draft is written as the confirm step leaves it (status
 * `confirmed`, a minted token), then applied through the agent's own apply.
 *
 * The harness has one connection, so two applies run one after the other here,
 * not at once. The row lock that orders them in production is not exercised;
 * what is checked is the outcome it guarantees.
 */
describeIntegration("apply integrity (WP4)", () => {
  let h: Harness;
  let userId: string;
  let colleagueId: string;

  const ctxFor = (id: string) =>
    ({
      db: h.db,
      session: { user: { id }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  let seq = 0;

  /**
   * Persist `plan` as a confirmed draft in `table`, as the confirm step leaves
   * it, and return its id and token.
   */
  async function confirmedDraft(
    table:
      | typeof agentTaskPlannerDrafts
      | typeof agentNotesVaultDrafts
      | typeof agentEventsPublisherDrafts
      | typeof agentOrgAdminDrafts
      | typeof agentProjectManagerDrafts,
    plan: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) {
    const { planHash: _ignored, ...unhashed } = plan;
    const planHash = computePlanHash(unhashed);
    const draftId = `integrity_${String(seq++)}_${String(Date.now())}`;
    const confirmationToken = mintConfirmationToken({
      userId,
      draftId,
      planHash,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });
    await h.db.insert(table as typeof agentProjectManagerDrafts).values({
      id: draftId,
      userId,
      message: "integrity",
      planJson: JSON.stringify({ ...plan, planHash }),
      planHash,
      status: "confirmed",
      confirmationToken,
      confirmedAt: new Date(),
      ...extra,
    });
    return { draftId, confirmationToken };
  }

  async function draftStatus(
    table: typeof agentProjectManagerDrafts,
    draftId: string,
  ) {
    const [row] = await h.db
      .select({ status: table.status })
      .from(table)
      .where(eq(table.id, draftId));
    return row?.status;
  }

  async function applyRows(
    table: typeof agentProjectManagerApplies,
    draftId: string,
  ) {
    return h.db
      .select({ id: table.id })
      .from(table)
      .where(eq(table.draftId, draftId));
  }

  /** Make every insert into `table` fail, run `fn`, then remove the failure. */
  async function withFailingInsert(table: string, fn: () => Promise<unknown>) {
    await h.db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION wp4_fail() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'injected failure'; END $$ LANGUAGE plpgsql`),
    );
    await h.db.execute(
      sql.raw(
        `CREATE TRIGGER wp4_fail BEFORE INSERT ON "${table}" FOR EACH ROW EXECUTE FUNCTION wp4_fail()`,
      ),
    );
    try {
      await expect(fn()).rejects.toThrow();
    } finally {
      await h.db.execute(sql.raw(`DROP TRIGGER wp4_fail ON "${table}"`));
    }
  }

  beforeAll(async () => {
    h = await createHarness("integrity");
    userId = (await makeUser(h.db, { name: "Owner" })).id;
    colleagueId = (await makeUser(h.db, { name: "Colleague" })).id;
  }, 180_000);

  afterAll(async () => {
    await h.cleanup();
  });

  // -------------------------------------------------------------------------
  // A6 — projects
  // -------------------------------------------------------------------------

  async function a6Plan(projectId: number, newTitle: string) {
    return ProjectManagerDraftSchema.parse({
      summary: "integrity",
      creates: [{ title: newTitle, rationale: "test" }],
      updates: [
        {
          projectId,
          projectTitle: "Existing",
          patch: { title: `${newTitle} renamed` },
          rationale: "test",
        },
      ],
    });
  }

  const applyA6 = (draftId: string, confirmationToken: string) =>
    a6ProjectManager.projectManagerApply({
      ctx: ctxFor(userId),
      draftId,
      confirmationToken,
    });

  const projectsTitled = (title: string) =>
    h.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.title, title));

  it("A6: a second apply returns the first result and writes nothing", async () => {
    const existing = await makeProject(h.db, userId, null);
    const { draftId, confirmationToken } = await confirmedDraft(
      agentProjectManagerDrafts,
      await a6Plan(existing.id, "a6-double"),
    );

    const [first, second] = await Promise.all([
      applyA6(draftId, confirmationToken),
      applyA6(draftId, confirmationToken),
    ]);
    expect(second).toEqual(first);
    expect(first.results.created).toBe(1);
    expect(await projectsTitled("a6-double")).toHaveLength(1);
    expect(await applyRows(agentProjectManagerApplies, draftId)).toHaveLength(
      1,
    );
  });

  it("A6: a failure mid-apply writes nothing and leaves the draft confirmable", async () => {
    const existing = await makeProject(h.db, userId, null);
    const { draftId, confirmationToken } = await confirmedDraft(
      agentProjectManagerDrafts,
      await a6Plan(existing.id, "a6-fail"),
    );

    await withFailingInsert("agent_project_manager_applies", () =>
      applyA6(draftId, confirmationToken),
    );
    expect(await projectsTitled("a6-fail")).toHaveLength(0);
    expect(await projectsTitled("a6-fail renamed")).toHaveLength(0);
    expect(await draftStatus(agentProjectManagerDrafts, draftId)).toBe(
      "confirmed",
    );

    const retried = await applyA6(draftId, confirmationToken);
    expect(retried.results.created).toBe(1);
    expect(await projectsTitled("a6-fail renamed")).toHaveLength(1);
  });

  it("A6: undo restores, deletes what it created, and happens once", async () => {
    const existing = await makeProject(h.db, userId, null);
    const [{ title: originalTitle } = { title: "" }] = await h.db
      .select({ title: projects.title })
      .from(projects)
      .where(eq(projects.id, existing.id));
    const { draftId, confirmationToken } = await confirmedDraft(
      agentProjectManagerDrafts,
      await a6Plan(existing.id, "a6-undo"),
    );
    await applyA6(draftId, confirmationToken);

    const undone = await undoProjectApply(ctxFor(userId), userId, draftId);
    expect(undone.undone).toEqual({ removed: 1, restored: 1 });
    expect(undone.notReversed).toEqual([]);
    expect(await projectsTitled("a6-undo")).toHaveLength(0);
    expect(await projectsTitled(originalTitle)).toHaveLength(1);

    await expect(
      undoProjectApply(ctxFor(userId), userId, draftId),
    ).rejects.toThrow(/already undone/);
  });

  it("A6: undo leaves a project a colleague changed after the apply", async () => {
    const existing = await makeProject(h.db, userId, null);
    const { draftId, confirmationToken } = await confirmedDraft(
      agentProjectManagerDrafts,
      await a6Plan(existing.id, "a6-colleague"),
    );
    await applyA6(draftId, confirmationToken);

    // Someone edits the renamed project after the apply.
    await h.db
      .update(projects)
      .set({ description: "edited by a colleague" })
      .where(eq(projects.id, existing.id));

    const undone = await undoProjectApply(ctxFor(userId), userId, draftId);
    expect(undone.undone).toEqual({ removed: 1, restored: 0 });
    expect(undone.notReversed.join(" ")).toMatch(
      /changed by someone after this plan/,
    );
    const [row] = await h.db
      .select({ title: projects.title, description: projects.description })
      .from(projects)
      .where(eq(projects.id, existing.id));
    expect(row).toEqual({
      title: "a6-colleague renamed",
      description: "edited by a colleague",
    });
  });

  // -------------------------------------------------------------------------
  // A5 — organization
  // -------------------------------------------------------------------------

  async function orgWithMember() {
    const org = await makeOrganization(h.db, userId);
    await addMember(h.db, org.id, userId, "admin");
    const member = await makeUser(h.db, { name: "Member" });
    await addMember(h.db, org.id, member.id, "member");
    return { orgId: org.id, memberId: member.id };
  }

  function a5Plan(orgId: number, memberId: string, email: string) {
    return OrgAdminDraftSchema.parse({
      summary: "integrity",
      roleChanges: [
        {
          organizationId: orgId,
          targetUserId: memberId,
          targetName: "Member",
          newRole: "mentor",
          rationale: "test",
        },
      ],
      invites: [
        { organizationId: orgId, email, role: "member", rationale: "test" },
      ],
    });
  }

  const applyA5 = (draftId: string, confirmationToken: string) =>
    a5OrgAdmin.orgAdminApply({
      ctx: ctxFor(userId),
      draftId,
      confirmationToken,
    });

  async function memberRole(orgId: number, memberId: string) {
    const [row] = await h.db
      .select({
        role: organizationMembers.role,
        canAddMembers: organizationMembers.canAddMembers,
      })
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, orgId),
          eq(organizationMembers.userId, memberId),
        ),
      );
    return row;
  }

  const invitesTo = (email: string) =>
    h.db
      .select({ status: organizationInvites.status })
      .from(organizationInvites)
      .where(eq(organizationInvites.email, email));

  it("A5: a second apply returns the first result and writes nothing", async () => {
    const { orgId, memberId } = await orgWithMember();
    const { draftId, confirmationToken } = await confirmedDraft(
      agentOrgAdminDrafts,
      a5Plan(orgId, memberId, "a5-double@example.test"),
    );

    const first = await applyA5(draftId, confirmationToken);
    const second = await applyA5(draftId, confirmationToken);
    expect(second).toEqual(first);
    expect(first.results.invitesSent).toBe(1);
    expect(await invitesTo("a5-double@example.test")).toHaveLength(1);
    expect(
      await applyRows(agentOrgAdminApplies as never, draftId),
    ).toHaveLength(1);
  });

  it("A5: a failure mid-apply writes nothing and leaves the draft confirmable", async () => {
    const { orgId, memberId } = await orgWithMember();
    const { draftId, confirmationToken } = await confirmedDraft(
      agentOrgAdminDrafts,
      a5Plan(orgId, memberId, "a5-fail@example.test"),
    );

    await withFailingInsert("agent_org_admin_applies", () =>
      applyA5(draftId, confirmationToken),
    );
    expect((await memberRole(orgId, memberId))?.role).toBe("member");
    expect(await invitesTo("a5-fail@example.test")).toHaveLength(0);
    expect(await draftStatus(agentOrgAdminDrafts as never, draftId)).toBe(
      "confirmed",
    );
  });

  it("A5: undo puts the role back, cancels the invite, and happens once", async () => {
    const { orgId, memberId } = await orgWithMember();
    const { draftId, confirmationToken } = await confirmedDraft(
      agentOrgAdminDrafts,
      a5Plan(orgId, memberId, "a5-undo@example.test"),
    );
    await applyA5(draftId, confirmationToken);
    expect((await memberRole(orgId, memberId))?.role).toBe("mentor");

    const undone = await undoOrgApply(ctxFor(userId), userId, draftId);
    expect(undone.undone).toEqual({ removed: 1, restored: 1 });
    expect((await memberRole(orgId, memberId))?.role).toBe("member");
    expect(await invitesTo("a5-undo@example.test")).toEqual([
      { status: "cancelled" },
    ]);

    await expect(undoOrgApply(ctxFor(userId), userId, draftId)).rejects.toThrow(
      /already undone/,
    );
  });

  it("A5: undo leaves a membership a colleague changed after the apply", async () => {
    const { orgId, memberId } = await orgWithMember();
    const { draftId, confirmationToken } = await confirmedDraft(
      agentOrgAdminDrafts,
      a5Plan(orgId, memberId, "a5-colleague@example.test"),
    );
    await applyA5(draftId, confirmationToken);

    // Another admin grants the member a permission after the apply.
    await h.db
      .update(organizationMembers)
      .set({ canAddMembers: true })
      .where(
        and(
          eq(organizationMembers.organizationId, orgId),
          eq(organizationMembers.userId, memberId),
        ),
      );

    const undone = await undoOrgApply(ctxFor(userId), userId, draftId);
    expect(undone.undone).toEqual({ removed: 1, restored: 0 });
    expect(undone.notReversed.join(" ")).toMatch(
      /changed by someone after this plan/,
    );
    expect(await memberRole(orgId, memberId)).toEqual({
      role: "mentor",
      canAddMembers: true,
    });
  });

  it("A5: a removal is reported as not undoable", async () => {
    const { orgId, memberId } = await orgWithMember();
    const { draftId, confirmationToken } = await confirmedDraft(
      agentOrgAdminDrafts,
      OrgAdminDraftSchema.parse({
        summary: "integrity",
        removals: [
          {
            organizationId: orgId,
            targetUserId: memberId,
            targetName: "Member",
            rationale: "test",
          },
        ],
      }),
    );
    await applyA5(draftId, confirmationToken);

    const undone = await undoOrgApply(ctxFor(userId), userId, draftId);
    expect(undone.undone).toEqual({ removed: 0, restored: 0 });
    expect(undone.notReversed.join(" ")).toMatch(/removal can't be undone/);
    expect(await memberRole(orgId, memberId)).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // A4 — events
  // -------------------------------------------------------------------------

  async function makeEvent(title: string) {
    const [row] = await h.db
      .insert(events)
      .values({
        title,
        description: "original",
        eventDate: new Date("2027-03-01T18:00:00.000Z"),
        region: "sofia",
        createdById: userId,
        enableRsvp: true,
      })
      .returning({ id: events.id });
    return row!.id;
  }

  function a4Plan(eventId: number, title: string) {
    return EventsPublisherDraftSchema.parse({
      agentId: "events_publisher",
      summary: "integrity",
      creates: [
        {
          title,
          description: "created by the plan",
          eventDate: "2027-04-01T18:00:00.000Z",
          region: "sofia",
          enableRsvp: true,
          clientRequestId: `${title}-create`,
        },
      ],
      updates: [{ eventId, patch: { title: `${title} updated` } }],
    });
  }

  const applyA4 = (draftId: string, confirmationToken: string) =>
    a4EventsPublisher.eventsPublisherApply({
      ctx: ctxFor(userId),
      draftId,
      confirmationToken,
    });

  const eventsTitled = (title: string) =>
    h.db.select({ id: events.id }).from(events).where(eq(events.title, title));

  it("A4: a second apply returns the first result and writes nothing", async () => {
    const eventId = await makeEvent("a4-double existing");
    const { draftId, confirmationToken } = await confirmedDraft(
      agentEventsPublisherDrafts,
      a4Plan(eventId, "a4-double"),
    );

    const first = await applyA4(draftId, confirmationToken);
    const second = await applyA4(draftId, confirmationToken);
    expect(second).toEqual(first);
    expect(await eventsTitled("a4-double")).toHaveLength(1);
    expect(
      await applyRows(agentEventsPublisherApplies as never, draftId),
    ).toHaveLength(1);
  });

  it("A4: a failure mid-apply writes nothing and leaves the draft confirmable", async () => {
    const eventId = await makeEvent("a4-fail existing");
    const { draftId, confirmationToken } = await confirmedDraft(
      agentEventsPublisherDrafts,
      a4Plan(eventId, "a4-fail"),
    );

    await withFailingInsert("agent_events_publisher_applies", () =>
      applyA4(draftId, confirmationToken),
    );
    expect(await eventsTitled("a4-fail")).toHaveLength(0);
    expect(await eventsTitled("a4-fail existing")).toHaveLength(1);
    expect(
      await draftStatus(agentEventsPublisherDrafts as never, draftId),
    ).toBe("confirmed");
  });

  it("A4: undo keeps an event others replied to and one a colleague changed", async () => {
    const eventId = await makeEvent("a4-colleague existing");
    const { draftId, confirmationToken } = await confirmedDraft(
      agentEventsPublisherDrafts,
      a4Plan(eventId, "a4-colleague"),
    );
    const applied = await applyA4(draftId, confirmationToken);
    const createdId = applied.results.createdEventIds[0]!;

    // A guest answers the new event; the host edits the old one by hand.
    await h.db
      .insert(eventRsvps)
      .values({ eventId: createdId, userId: colleagueId, status: "going" });
    await h.db
      .update(events)
      .set({ description: "edited by hand" })
      .where(eq(events.id, eventId));

    const undone = await undoEventApply(ctxFor(userId), userId, draftId);
    expect(undone.undone).toEqual({ removed: 0, restored: 0 });
    const notes = undone.notReversed.join(" ");
    expect(notes).toMatch(/replies or comments from others/);
    expect(notes).toMatch(/changed by someone after this plan/);
    expect(await eventsTitled("a4-colleague")).toHaveLength(1);
    expect(await eventsTitled("a4-colleague updated")).toHaveLength(1);
  });

  it("A4: undo deletes the new event, restores the old one, and happens once", async () => {
    const eventId = await makeEvent("a4-undo existing");
    const { draftId, confirmationToken } = await confirmedDraft(
      agentEventsPublisherDrafts,
      a4Plan(eventId, "a4-undo"),
    );
    await applyA4(draftId, confirmationToken);

    const undone = await undoEventApply(ctxFor(userId), userId, draftId);
    expect(undone.undone).toEqual({ removed: 1, restored: 1 });
    expect(await eventsTitled("a4-undo")).toHaveLength(0);
    expect(await eventsTitled("a4-undo existing")).toHaveLength(1);
    await expect(
      undoEventApply(ctxFor(userId), userId, draftId),
    ).rejects.toThrow(/already undone/);
  });

  // -------------------------------------------------------------------------
  // A3 — notes
  // -------------------------------------------------------------------------

  async function makeNote(content: string) {
    const [row] = await h.db
      .insert(stickyNotes)
      .values({ content, createdById: userId, shareStatus: "private" })
      .returning({ id: stickyNotes.id });
    return row!.id;
  }

  function a3Plan(noteId: number, label: string) {
    return NotesVaultDraftSchema.parse({
      agentId: "notes_vault",
      summary: "integrity",
      operations: [
        { type: "create", content: `${label} created` },
        {
          type: "update",
          noteId,
          nextContent: `${label} updated`,
          requiresUnlocked: false,
        },
      ],
    });
  }

  const applyA3 = (draftId: string, confirmationToken: string) =>
    a3NotesVault.notesVaultApply({
      ctx: ctxFor(userId),
      draftId,
      confirmationToken,
    });

  const notesWith = (content: string) =>
    h.db
      .select({ id: stickyNotes.id })
      .from(stickyNotes)
      .where(eq(stickyNotes.content, content));

  it("A3: a second apply returns the first result and writes nothing", async () => {
    const noteId = await makeNote("a3-double original");
    const { draftId, confirmationToken } = await confirmedDraft(
      agentNotesVaultDrafts,
      a3Plan(noteId, "a3-double"),
    );

    const first = await applyA3(draftId, confirmationToken);
    const second = await applyA3(draftId, confirmationToken);
    expect(second).toEqual(first);
    expect(await notesWith("a3-double created")).toHaveLength(1);
    expect(
      await applyRows(agentNotesVaultApplies as never, draftId),
    ).toHaveLength(1);
  });

  it("A3: a failure mid-apply writes nothing and leaves the draft confirmable", async () => {
    const noteId = await makeNote("a3-fail original");
    const { draftId, confirmationToken } = await confirmedDraft(
      agentNotesVaultDrafts,
      a3Plan(noteId, "a3-fail"),
    );

    await withFailingInsert("agent_notes_vault_applies", () =>
      applyA3(draftId, confirmationToken),
    );
    expect(await notesWith("a3-fail created")).toHaveLength(0);
    expect(await notesWith("a3-fail original")).toHaveLength(1);
    expect(await draftStatus(agentNotesVaultDrafts as never, draftId)).toBe(
      "confirmed",
    );
  });

  it("A3: undo leaves a note changed after the apply and deletes the new one", async () => {
    const noteId = await makeNote("a3-colleague original");
    const { draftId, confirmationToken } = await confirmedDraft(
      agentNotesVaultDrafts,
      a3Plan(noteId, "a3-colleague"),
    );
    await applyA3(draftId, confirmationToken);
    await h.db
      .update(stickyNotes)
      .set({ content: "edited in another tab" })
      .where(eq(stickyNotes.id, noteId));

    const undone = await undoNoteApply(ctxFor(userId), userId, draftId);
    expect(undone.undone).toEqual({ removed: 1, restored: 0 });
    expect(undone.notReversed.join(" ")).toMatch(
      /changed by someone after this plan/,
    );
    expect(await notesWith("edited in another tab")).toHaveLength(1);
    expect(await notesWith("a3-colleague created")).toHaveLength(0);
    await expect(
      undoNoteApply(ctxFor(userId), userId, draftId),
    ).rejects.toThrow(/already undone/);
  });

  // -------------------------------------------------------------------------
  // A2 — tasks
  // -------------------------------------------------------------------------

  function a2Plan(projectId: number, taskId: number, label: string) {
    return TaskPlanDraftSchema.parse({
      agentId: "task_planner",
      scope: { projectId },
      creates: [
        {
          title: `${label} created`,
          priority: "medium",
          clientRequestId: `${label}-0001`,
        },
      ],
      updates: [{ taskId, patch: { title: `${label} updated` } }],
    });
  }

  const applyA2 = (draftId: string, confirmationToken: string) =>
    a2TaskPlanner.taskPlannerApply({
      ctx: ctxFor(userId),
      draftId,
      confirmationToken,
    });

  const tasksTitled = (title: string) =>
    h.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.title, title));

  async function projectWithTask() {
    const project = await makeProject(h.db, userId, null);
    const task = await makeTask(h.db, project.id, userId);
    return { projectId: project.id, taskId: task.id };
  }

  it("A2: a second apply returns the first result and writes nothing", async () => {
    const { projectId, taskId } = await projectWithTask();
    const { draftId, confirmationToken } = await confirmedDraft(
      agentTaskPlannerDrafts,
      a2Plan(projectId, taskId, "a2-double"),
      { projectId },
    );

    const first = await applyA2(draftId, confirmationToken);
    const second = await applyA2(draftId, confirmationToken);
    expect(second).toEqual(first);
    expect(await tasksTitled("a2-double created")).toHaveLength(1);
    expect(
      await applyRows(agentTaskPlannerApplies as never, draftId),
    ).toHaveLength(1);
  });

  it("A2: a failure mid-apply writes nothing and leaves the draft confirmable", async () => {
    const { projectId, taskId } = await projectWithTask();
    const { draftId, confirmationToken } = await confirmedDraft(
      agentTaskPlannerDrafts,
      a2Plan(projectId, taskId, "a2-fail"),
      { projectId },
    );

    await withFailingInsert("agent_task_planner_applies", () =>
      applyA2(draftId, confirmationToken),
    );
    expect(await tasksTitled("a2-fail created")).toHaveLength(0);
    expect(await tasksTitled("a2-fail updated")).toHaveLength(0);
    expect(await draftStatus(agentTaskPlannerDrafts as never, draftId)).toBe(
      "confirmed",
    );
  });

  it("A2: undo leaves a task a colleague changed and deletes the new one", async () => {
    const { projectId, taskId } = await projectWithTask();
    const { draftId, confirmationToken } = await confirmedDraft(
      agentTaskPlannerDrafts,
      a2Plan(projectId, taskId, "a2-colleague"),
      { projectId },
    );
    await applyA2(draftId, confirmationToken);
    await h.db
      .update(tasks)
      .set({ priority: "high" })
      .where(eq(tasks.id, taskId));

    const undone = await undoTaskApply(ctxFor(userId), userId, draftId);
    expect(undone.undone).toEqual({ removed: 1, restored: 0 });
    expect(undone.notReversed.join(" ")).toMatch(
      /changed by someone after this plan/,
    );
    expect(await tasksTitled("a2-colleague updated")).toHaveLength(1);
    expect(await tasksTitled("a2-colleague created")).toHaveLength(0);
    await expect(
      undoTaskApply(ctxFor(userId), userId, draftId),
    ).rejects.toThrow(/already undone/);
  });
});
