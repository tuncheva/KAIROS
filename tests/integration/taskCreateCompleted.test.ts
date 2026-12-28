import { beforeAll, afterAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import * as schema from "~/server/db/schema";

import {
  addMember,
  createHarness,
  describeIntegration,
  makeOrganization,
  makeProject,
  makeUser,
  type Harness,
} from "./harness";

/**
 * A task created straight into "Done".
 *
 * The new-task dialog offers every status, but only `task.updateStatus` stamped
 * who finished a task and when. Created as completed, a task had neither, and
 * /progress credits a finish to `coalesce(completedById, lastEditedById)` — so
 * it belonged to nobody and counted nowhere.
 */
describeIntegration("task created as completed", () => {
  let h: Harness;
  let adminId: string;
  let projectId: number;

  beforeAll(async () => {
    h = await createHarness("taskcreatedone");

    adminId = (await makeUser(h.db, { name: "Admin" })).id;
    const org = await makeOrganization(h.db, adminId);
    await addMember(h.db, org.id, adminId, "admin");
    await h.db
      .update(schema.users)
      .set({ activeOrganizationId: org.id, usageMode: "organization" })
      .where(eq(schema.users.id, adminId));

    projectId = (await makeProject(h.db, adminId, org.id)).id;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("stamps who finished it and when", async () => {
    const before = Date.now();
    const task = await h.caller(adminId).task.create({
      projectId,
      title: "Already done",
      priority: "medium",
      status: "completed",
    });

    expect(task?.completedById).toBe(adminId);
    expect(task?.completedAt).toBeInstanceOf(Date);
    expect(task!.completedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("leaves an open task without a finish", async () => {
    const task = await h.caller(adminId).task.create({
      projectId,
      title: "Still open",
      priority: "low",
    });
    expect(task?.completedAt).toBeNull();
    expect(task?.completedById).toBeNull();
  });

  it("counts on the creator's progress record", async () => {
    const record = await h.caller(adminId).progress.getRecord({});
    expect(record.allTimeCompleted).toBe(1);
    expect(record.entries.map((e) => e.title)).toContain("Already done");
  });
});
