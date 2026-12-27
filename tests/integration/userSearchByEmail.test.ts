import { beforeAll, afterAll, expect, it } from "vitest";
import { TRPCError } from "@trpc/server";

import * as schema from "~/server/db/schema";
import { consumeLookupBudget, LOOKUPS_PER_INVITER_PER_DAY } from "~/server/orgs/invitePolicy";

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
 * `user.searchByEmail` behind the note-sharing and new-chat dialogs.
 *
 * It returned the id, name and picture of any account to any signed-in user,
 * regardless of "let people find me by email". It may now show only someone
 * who allowed it or already works with the caller, and it is budgeted.
 */

let h: Harness;

beforeAll(async () => {
  h = await createHarness("usersearch");
}, 120_000);

afterAll(async () => {
  await h?.cleanup();
});

describeIntegration("user.searchByEmail", () => {
  it("hides an account that is not discoverable and shares nothing with the caller", async () => {
    const caller = await makeUser(h.db);
    const stranger = await makeUser(h.db);

    await expect(
      h.caller(caller.id).user.searchByEmail({ email: stranger.email }),
    ).resolves.toBeNull();
  });

  it("shows an account whose holder turned on discovery by email", async () => {
    const caller = await makeUser(h.db);
    const open = await makeUser(h.db, { discoverableByEmail: true });

    await expect(
      h.caller(caller.id).user.searchByEmail({ email: open.email.toUpperCase() }),
    ).resolves.toMatchObject({ id: open.id });
  });

  it("shows a member of an organization the caller belongs to", async () => {
    const caller = await makeUser(h.db);
    const colleague = await makeUser(h.db);
    const org = await makeOrganization(h.db, caller.id);
    await addMember(h.db, org.id, caller.id, "admin");
    await addMember(h.db, org.id, colleague.id, "member");

    await expect(
      h.caller(caller.id).user.searchByEmail({ email: colleague.email }),
    ).resolves.toMatchObject({ id: colleague.id });
  });

  it("shows a collaborator on a project the caller owns", async () => {
    const caller = await makeUser(h.db);
    const collaborator = await makeUser(h.db);
    const project = await makeProject(h.db, caller.id, null);
    await h.db.insert(schema.projectCollaborators).values({
      projectId: project.id,
      collaboratorId: collaborator.id,
      permission: "read",
    });

    await expect(
      h.caller(collaborator.id).user.searchByEmail({ email: caller.email }),
    ).resolves.toMatchObject({ id: caller.id });
  });

  it("spends the invite dialog's daily lookup budget, and refuses once it is gone", async () => {
    const caller = await makeUser(h.db);
    const target = await makeUser(h.db, { discoverableByEmail: true });
    const search = () => h.caller(caller.id).user.searchByEmail({ email: target.email });

    await search();
    // The rest of the day's budget, spent directly rather than through 199
    // procedure calls.
    for (let i = 1; i < LOOKUPS_PER_INVITER_PER_DAY; i++) await consumeLookupBudget(caller.id);

    const err: unknown = await search().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TRPCError);
    expect((err as TRPCError).code).toBe("TOO_MANY_REQUESTS");
  });
});
