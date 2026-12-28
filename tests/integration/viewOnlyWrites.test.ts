import { beforeAll, afterAll, expect, it } from "vitest";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";

import { assertProjectAccess } from "~/server/api/authz";
import type { TRPCContext } from "~/server/api/trpc";
import * as schema from "~/server/db/schema";
import { flagsForRole } from "~/lib/permissions";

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
 * The coarse `assertProjectAccess(…, "write")` follows the member's flags.
 *
 * It guards writes that have no flag of their own: a document added to a
 * project, the AI task planner's comments and dependencies, undoing an applied
 * plan. It used to accept any member of the organization, so the view-only
 * `mentor` and `guest` templates — read-only everywhere else on the server —
 * could write through those paths.
 */

let h: Harness;
let orgId: number;
let projectId: number;
const people: Record<string, string> = {};

function ctxFor(userId: string): TRPCContext {
  return {
    db: h.db,
    session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
    headers: new Headers(),
  } as unknown as TRPCContext;
}

async function canWrite(userId: string, project = projectId): Promise<boolean> {
  return assertProjectAccess(ctxFor(userId), project, "write").then(
    () => true,
    (err: unknown) => {
      if (err instanceof TRPCError && err.code === "FORBIDDEN") return false;
      throw err;
    },
  );
}

async function canRead(userId: string, project = projectId): Promise<boolean> {
  return assertProjectAccess(ctxFor(userId), project, "read").then(
    () => true,
    () => false,
  );
}

beforeAll(async () => {
  h = await createHarness("viewonly");

  for (const name of ["admin", "member", "mentor", "guest", "outsideWriter", "outsideReader"]) {
    people[name] = (await makeUser(h.db, { name })).id;
  }

  orgId = (await makeOrganization(h.db, people.admin!)).id;
  await addMember(h.db, orgId, people.admin!, "admin");
  await addMember(h.db, orgId, people.member!, "member");
  await addMember(h.db, orgId, people.mentor!, "mentor");
  await addMember(h.db, orgId, people.guest!, "guest");

  projectId = (await makeProject(h.db, people.admin!, orgId)).id;
  await h.db.insert(schema.projectCollaborators).values([
    { projectId, collaboratorId: people.outsideWriter!, permission: "write" },
    { projectId, collaboratorId: people.outsideReader!, permission: "read" },
  ]);
}, 180_000);

afterAll(async () => {
  await h?.cleanup();
});

describeIntegration("coarse project write access", () => {
  it("refuses the view-only templates, mentor and guest", async () => {
    await expect(canWrite(people.mentor!)).resolves.toBe(false);
    await expect(canWrite(people.guest!)).resolves.toBe(false);
  });

  it("still lets them read", async () => {
    await expect(canRead(people.mentor!)).resolves.toBe(true);
    await expect(canRead(people.guest!)).resolves.toBe(true);
  });

  it("lets admins, contributors and write collaborators write", async () => {
    await expect(canWrite(people.admin!)).resolves.toBe(true);
    await expect(canWrite(people.member!)).resolves.toBe(true);
    await expect(canWrite(people.outsideWriter!)).resolves.toBe(true);
    await expect(canWrite(people.outsideReader!)).resolves.toBe(false);
  });

  it("tells the project page the same thing", async () => {
    const asMentor = await h.caller(people.mentor!).project.getById({ id: projectId });
    const asMember = await h.caller(people.member!).project.getById({ id: projectId });
    expect(asMentor.userHasWriteAccess).toBe(false);
    expect(asMember.userHasWriteAccess).toBe(true);
  });

  it("follows the columns, not the role name", async () => {
    // A mentor an admin ticked into editing projects writes; a member whose
    // content flags were all revoked reads only — owner of the project or not.
    const promoted = await makeUser(h.db);
    await addMember(h.db, orgId, promoted.id, "mentor", { canEditProjects: true });
    await expect(canWrite(promoted.id)).resolves.toBe(true);

    const demoted = await makeUser(h.db);
    await addMember(h.db, orgId, demoted.id, "member");
    const own = await makeProject(h.db, demoted.id, orgId);
    await expect(canWrite(demoted.id, own.id)).resolves.toBe(true);

    await h.db
      .update(schema.organizationMembers)
      .set({ role: "mentor", ...flagsForRole("mentor") })
      .where(
        and(
          eq(schema.organizationMembers.organizationId, orgId),
          eq(schema.organizationMembers.userId, demoted.id),
        ),
      );
    await expect(canWrite(demoted.id, own.id)).resolves.toBe(false);
    await expect(canRead(demoted.id, own.id)).resolves.toBe(true);
  });

  it("leaves personal projects to their owner and write collaborators", async () => {
    const owner = await makeUser(h.db);
    const personal = await makeProject(h.db, owner.id, null);
    await h.db.insert(schema.projectCollaborators).values({
      projectId: personal.id,
      collaboratorId: people.outsideReader!,
      permission: "read",
    });

    await expect(canWrite(owner.id, personal.id)).resolves.toBe(true);
    await expect(canWrite(people.outsideReader!, personal.id)).resolves.toBe(false);
    await expect(canRead(people.outsideReader!, personal.id)).resolves.toBe(true);
  });
});
