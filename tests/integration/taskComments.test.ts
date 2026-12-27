import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";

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
 * Comments on a task, for people.
 *
 * `task_comments` was written by the task planner agent and read by the
 * concierge's tool, but no procedure let a person read or write one, so what an
 * agent said on a task was invisible to the people on it.
 */
describeIntegration("task comments", () => {
  let h: Harness;
  let ownerId: string;
  let memberId: string;
  let outsiderId: string;
  let readerId: string;
  let projectId: number;
  let taskId: number;

  beforeAll(async () => {
    h = await createHarness("taskcomments");

    ownerId = (await makeUser(h.db, { name: "Owner" })).id;
    memberId = (await makeUser(h.db, { name: "Member" })).id;
    outsiderId = (await makeUser(h.db, { name: "Outsider" })).id;
    readerId = (await makeUser(h.db, { name: "Reader" })).id;

    const org = await makeOrganization(h.db, ownerId);
    await addMember(h.db, org.id, ownerId, "admin");
    await addMember(h.db, org.id, memberId, "worker");

    projectId = (await makeProject(h.db, ownerId, org.id)).id;
    await h.db.insert(schema.projectCollaborators).values({
      projectId,
      collaboratorId: readerId,
      permission: "read",
    });

    taskId = (await makeTask(h.db, projectId, ownerId)).id;
    await h.db
      .update(schema.tasks)
      .set({ assignedToId: memberId })
      .where(eq(schema.tasks.id, taskId));
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  describe("posting", () => {
    it("lets a project member comment, and logs it in the task's history", async () => {
      const comment = await h
        .caller(ownerId)
        .task.addComment({ taskId, content: "  First pass done  " });
      expect(comment.id).toBeGreaterThan(0);

      const [row] = await h.db
        .select()
        .from(schema.taskComments)
        .where(eq(schema.taskComments.id, comment.id));
      expect(row?.content).toBe("First pass done");
      expect(row?.createdById).toBe(ownerId);

      const history = await h.caller(ownerId).task.getActivityLog({ taskId });
      expect(history.map((r) => r.action)).toContain("comment_added");
    });

    it("tells the assignee", async () => {
      const notices = await h.db
        .select()
        .from(schema.notifications)
        .where(
          and(
            eq(schema.notifications.userId, memberId),
            eq(schema.notifications.type, "comment"),
          ),
        );
      expect(notices).toHaveLength(1);
      expect(notices[0]?.message).toContain("First pass done");
    });

    it("refuses someone outside the project", async () => {
      await expect(
        h.caller(outsiderId).task.addComment({ taskId, content: "Hello" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("refuses a read-only collaborator", async () => {
      await expect(
        h.caller(readerId).task.addComment({ taskId, content: "Hello" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("refuses an empty comment", async () => {
      await expect(
        h.caller(ownerId).task.addComment({ taskId, content: "   " }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
  });

  describe("reading", () => {
    it("shows the comments, including one an agent wrote, oldest first", async () => {
      // What the task planner writes on apply: a plain row in task_comments.
      await h.db
        .insert(schema.taskComments)
        .values({
          taskId,
          content: "Written by the agent",
          createdById: memberId,
        });

      const list = await h.caller(readerId).task.listComments({ taskId });
      expect(list.map((c) => c.content)).toEqual([
        "First pass done",
        "Written by the agent",
      ]);
      expect(list[0]?.author?.name).toBe("Owner");
    });

    it("refuses someone outside the project", async () => {
      await expect(
        h.caller(outsiderId).task.listComments({ taskId }),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    });

    it("says who may delete each comment", async () => {
      const asMember = await h.caller(memberId).task.listComments({ taskId });
      expect(asMember.map((c) => c.canDelete)).toEqual([false, true]);

      const asOwner = await h.caller(ownerId).task.listComments({ taskId });
      expect(asOwner.map((c) => c.canDelete)).toEqual([true, true]);
    });
  });

  describe("deleting", () => {
    it("refuses someone who neither wrote it nor owns the project", async () => {
      const [mine] = await h.caller(memberId).task.listComments({ taskId });
      await expect(
        h.caller(memberId).task.deleteComment({ commentId: mine!.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("lets the author delete their own, and the owner any", async () => {
      const list = await h.caller(memberId).task.listComments({ taskId });
      await h.caller(memberId).task.deleteComment({ commentId: list[1]!.id });
      await h.caller(ownerId).task.deleteComment({ commentId: list[0]!.id });

      expect(await h.caller(ownerId).task.listComments({ taskId })).toEqual([]);
    });
  });
});
