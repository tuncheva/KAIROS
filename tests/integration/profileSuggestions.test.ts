import { beforeAll, afterAll, expect, it } from "vitest";

import * as schema from "~/server/db/schema";

import {
  addMember,
  createHarness,
  describeIntegration,
  makeOrganization,
  makeUser,
  type Harness,
} from "./harness";

/**
 * `profile.getSuggestions` — "who to follow" on /publish — against a real database.
 *
 * The candidate query used to count each person's upcoming events with a raw
 * subquery inside a single-table select. Drizzle renders the columns of a
 * one-table query without their table name, so `event."createdById" = user.id`
 * came out as `"createdById" = "id"`: inside the subquery `"id"` is the event's
 * integer id, and Postgres refused the comparison. The procedure failed every
 * time there was at least one candidate — exactly when the panel had something
 * to show.
 */
describeIntegration("profile suggestions", () => {
  let h: Harness;
  let viewerId: string;
  let hostId: string;
  let colleagueId: string;
  let privateId: string;

  const inDays = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  async function makeEvent(createdById: string, eventDate: Date): Promise<number> {
    const [row] = await h.db
      .insert(schema.events)
      .values({
        title: `Event by ${createdById}`,
        description: "",
        eventDate,
        region: "sofia",
        createdById,
      })
      .returning({ id: schema.events.id });
    return row!.id;
  }

  beforeAll(async () => {
    h = await createHarness("profilesugg");

    viewerId = (await makeUser(h.db, { name: "Viewer" })).id;
    hostId = (await makeUser(h.db, { name: "Host" })).id;
    colleagueId = (await makeUser(h.db, { name: "Colleague" })).id;
    privateId = (await makeUser(h.db, { name: "No Followers", allowFollowers: false })).id;

    // Same organisation: the colleague and the private person are candidates.
    const org = await makeOrganization(h.db, viewerId);
    await addMember(h.db, org.id, viewerId, "admin");
    await addMember(h.db, org.id, colleagueId, "member");
    await addMember(h.db, org.id, privateId, "member");

    // The host runs two upcoming events and one past one; the viewer goes to one.
    const attended = await makeEvent(hostId, inDays(3));
    await makeEvent(hostId, inDays(10));
    await makeEvent(hostId, inDays(-5));
    // The colleague hosts nothing upcoming.
    await makeEvent(colleagueId, inDays(-2));

    await h.db.insert(schema.eventRsvps).values({
      eventId: attended,
      userId: viewerId,
      status: "going",
    });
  });

  afterAll(async () => {
    await h?.cleanup();
  });

  it("returns the people the viewer shares an event or an organisation with", async () => {
    const suggestions = await h.caller(viewerId).profile.getSuggestions({ limit: 5 });

    const ids = suggestions.map((s) => s.id);
    // The host of an event the viewer attends ranks first (hostedForYou × 4).
    expect(ids[0]).toBe(hostId);
    expect(ids).toContain(colleagueId);
    // Never the viewer, and never someone who has turned followers off.
    expect(ids).not.toContain(viewerId);
    expect(ids).not.toContain(privateId);

    const host = suggestions.find((s) => s.id === hostId)!;
    expect(host.reason).toEqual({ kind: "hostedForYou", count: 1 });
  });

  it("counts each person's upcoming hosted events, not other rows", async () => {
    const suggestions = await h.caller(viewerId).profile.getSuggestions({ limit: 5 });

    const byId = new Map(suggestions.map((s) => [s.id, s.upcomingHosted]));
    // Two in the future; the past one does not count.
    expect(byId.get(hostId)).toBe(2);
    expect(byId.get(colleagueId)).toBe(0);
  });

  it("leaves out people the viewer already follows", async () => {
    await h.db.insert(schema.userFollows).values({ followerId: viewerId, followingId: hostId });

    const suggestions = await h.caller(viewerId).profile.getSuggestions({ limit: 5 });
    expect(suggestions.map((s) => s.id)).not.toContain(hostId);
  });
});
