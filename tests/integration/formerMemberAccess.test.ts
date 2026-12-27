import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { TRPCError } from "@trpc/server";
import type postgres from "postgres";

import { assertProjectAccess } from "~/server/api/authz";
import type { TRPCContext } from "~/server/api/trpc";

import { projectJoinRoute } from "../../ws-server/projectAccess";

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

/**
 * Someone removed from an organization keeps nothing in it through having
 * created a project there; an explicit collaborator grant is separate and stays.
 *
 * Before, every check compared `projects.createdById` with the caller and
 * stopped there, so a former member still read the project's tasks and history,
 * discarded tasks, rewrote completion notes, added collaborators (a second
 * account, say) and received the project's live events.
 */

let h: Harness;
let sql: postgres.Sql;

let adminId: string;
let formerId: string;
let outsiderId: string;
let friendEmail: string;
let orgId: number;
/** Created by the member who is then removed. */
let projectId: number;
let taskId: number;
/** The admin's project, where the removed member is an explicit collaborator. */
let sharedProjectId: number;

function ctxFor(userId: string): TRPCContext {
  return {
    db: h.db,
    session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
    headers: new Headers(),
  } as unknown as TRPCContext;
}

async function expectForbidden(promise: Promise<unknown>) {
  const err: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TRPCError);
  expect((err as TRPCError).code).toBe("FORBIDDEN");
}

beforeAll(async () => {
  h = await createHarness("formermember");
  sql = (h.db as unknown as { $client: postgres.Sql }).$client;

  const admin = await makeUser(h.db, { name: "Admin" });
  const former = await makeUser(h.db, { name: "Former member" });
  const outsider = await makeUser(h.db, { name: "Outsider" });
  const friend = await makeUser(h.db, { name: "Friend" });
  adminId = admin.id;
  formerId = former.id;
  outsiderId = outsider.id;
  friendEmail = friend.email;

  const org = await makeOrganization(h.db, adminId);
  orgId = org.id;
  await addMember(h.db, orgId, adminId, "admin");
  await addMember(h.db, orgId, formerId, "member", { canDeleteTasks: true });

  projectId = (await makeProject(h.db, formerId, orgId)).id;
  taskId = (await makeTask(h.db, projectId, formerId)).id;

  sharedProjectId = (await makeProject(h.db, adminId, orgId)).id;
  await h.caller(adminId).project.addCollaborator({
    projectId: sharedProjectId,
    email: former.email,
    permission: "read",
  });

  // While still a member, the creator has the project (the positive case).
  await expect(assertProjectAccess(ctxFor(formerId), projectId, "write")).resolves.toMatchObject({
    id: projectId,
  });
  await expect(projectJoinRoute(sql, formerId, String(projectId))).resolves.not.toBeNull();

  await h.caller(adminId).organization.removeMember({ organizationId: orgId, userId: formerId });
}, 180_000);

afterAll(async () => {
  await h?.cleanup();
});

describeIntegration("a member removed from the organization", () => {
  describe("loses the projects they created there", () => {
    it("is refused by assertProjectAccess, for reading and writing", async () => {
      await expectForbidden(assertProjectAccess(ctxFor(formerId), projectId, "read"));
      await expectForbidden(assertProjectAccess(ctxFor(formerId), projectId, "write"));
    });

    it("cannot open the project, its tasks or its history", async () => {
      const caller = h.caller(formerId);
      await expectForbidden(caller.project.getById({ id: projectId }));
      await expectForbidden(caller.task.getByProject({ projectId }));
      await expectForbidden(caller.task.getProjectActivity({ projectId }));
      await expectForbidden(caller.task.getActivityLog({ taskId }));
    });

    it("cannot use the owner's overrides on its tasks", async () => {
      const caller = h.caller(formerId);
      await expectForbidden(caller.task.adminDiscard({ taskId }));
      await expectForbidden(caller.task.setCompletionNote({ taskId, completionNote: "still mine" }));
    });

    it("cannot add, change or remove collaborators", async () => {
      const caller = h.caller(formerId);
      await expectForbidden(
        caller.project.addCollaborator({ projectId, email: friendEmail, permission: "write" }),
      );
      await expectForbidden(
        caller.project.updateCollaboratorPermission({ projectId, collaboratorId: outsiderId, permission: "write" }),
      );
      await expectForbidden(caller.project.removeCollaborator({ projectId, collaboratorId: outsiderId }));
    });

    it("cannot archive or delete the project", async () => {
      const caller = h.caller(formerId);
      await expectForbidden(caller.project.archiveProject({ projectId }));
      await expectForbidden(caller.project.delete({ id: projectId }));
    });

    it("no longer joins the project's live room", async () => {
      await expect(projectJoinRoute(sql, formerId, String(projectId))).resolves.toBeNull();
    });
  });

  describe("keeps what was granted explicitly", () => {
    it("still reads a project they were added to as a collaborator", async () => {
      await expect(
        assertProjectAccess(ctxFor(formerId), sharedProjectId, "read"),
      ).resolves.toMatchObject({ id: sharedProjectId });
      await expect(
        h.caller(formerId).project.getById({ id: sharedProjectId }),
      ).resolves.toMatchObject({ id: sharedProjectId, userHasWriteAccess: false });
      await expect(projectJoinRoute(sql, formerId, String(sharedProjectId))).resolves.toBe(
        "collaborator",
      );
    });
  });

  describe("leaves everyone else as they were", () => {
    it("lets the remaining admin keep working in the project", async () => {
      await expect(
        h.caller(adminId).project.getById({ id: projectId }),
      ).resolves.toMatchObject({ id: projectId, userCanDiscardTasks: true });
      await expect(projectJoinRoute(sql, adminId, String(projectId))).resolves.not.toBeNull();
    });

    it("keeps a personal project its creator's", async () => {
      const personal = await makeProject(h.db, formerId, null);
      await expect(
        assertProjectAccess(ctxFor(formerId), personal.id, "write"),
      ).resolves.toMatchObject({ id: personal.id });
      await expect(projectJoinRoute(sql, formerId, String(personal.id))).resolves.toBe("owner");
      await expect(projectJoinRoute(sql, outsiderId, String(personal.id))).resolves.toBeNull();
    });
  });
});
