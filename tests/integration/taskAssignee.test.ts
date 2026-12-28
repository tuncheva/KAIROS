import { beforeAll, afterAll, expect, it } from "vitest";

import * as schema from "~/server/db/schema";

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
 * Who a task can be assigned to.
 *
 * The server stored any user id it was given — a stranger could be assigned a
 * task and got a notification with its title — while the picker offered only
 * the owner and the collaborators, so in an organisation nobody else could be
 * picked. One rule now serves both.
 */
describeIntegration("task assignee", () => {
  let h: Harness;
  let adminId: string;
  let colleagueId: string;
  let outsiderId: string;
  let guestId: string;
  let mentorId: string;
  let orgProjectId: number;
  let personalProjectId: number;

  beforeAll(async () => {
    h = await createHarness("taskassignee");

    adminId = (await makeUser(h.db, { name: "Admin" })).id;
    colleagueId = (await makeUser(h.db, { name: "Colleague" })).id;
    outsiderId = (await makeUser(h.db, { name: "Outsider" })).id;
    guestId = (await makeUser(h.db, { name: "Guest collaborator" })).id;
    mentorId = (await makeUser(h.db, { name: "Mentor" })).id;

    const org = await makeOrganization(h.db, adminId);
    await addMember(h.db, org.id, adminId, "admin");
    await addMember(h.db, org.id, colleagueId, "worker");
    await addMember(h.db, org.id, mentorId, "mentor");

    orgProjectId = (await makeProject(h.db, adminId, org.id)).id;
    personalProjectId = (await makeProject(h.db, adminId, null)).id;
    await h.db.insert(schema.projectCollaborators).values({
      projectId: personalProjectId,
      collaboratorId: guestId,
      permission: "write",
    });
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("assigns a task to a member of the project's organisation", async () => {
    const task = await h.caller(adminId).task.create({
      projectId: orgProjectId,
      title: "For a colleague",
      priority: "medium",
      assignedToId: colleagueId,
    });
    expect(task?.assignedToId).toBe(colleagueId);
  });

  it("refuses someone outside the project on create", async () => {
    await expect(
      h.caller(adminId).task.create({
        projectId: orgProjectId,
        title: "For a stranger",
        priority: "medium",
        assignedToId: outsiderId,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("refuses someone outside the project on update, and still allows unassigning", async () => {
    const { id } = await makeTask(h.db, orgProjectId, adminId);
    await expect(
      h.caller(adminId).task.update({ taskId: id, assignedToId: outsiderId }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await h.caller(adminId).task.update({ taskId: id, assignedToId: colleagueId });
    await h.caller(adminId).task.update({ taskId: id, assignedToId: null });
  });

  it("offers the same people in the picker", async () => {
    const org = await h.caller(adminId).project.getById({ id: orgProjectId });
    expect(org.assignees.map((p) => p.id).sort()).toEqual(
      [adminId, colleagueId, mentorId].sort(),
    );

    const personal = await h.caller(adminId).project.getById({ id: personalProjectId });
    expect(personal.assignees.map((p) => p.id).sort()).toEqual([adminId, guestId].sort());
  });

  it("tells the panel what the caller may do with tasks", async () => {
    // A view-only mentor has project write access (every member does) but
    // neither task flag; the panel hid nothing on that basis.
    const mentor = await h.caller(mentorId).project.getById({ id: orgProjectId });
    expect(mentor.userHasWriteAccess).toBe(true);
    expect(mentor.userCanEditTasks).toBe(false);
    expect(mentor.userCanCreateTasks).toBe(false);

    const admin = await h.caller(adminId).project.getById({ id: orgProjectId });
    expect(admin.userCanEditTasks).toBe(true);
    expect(admin.userCanCreateTasks).toBe(true);
  });
});
