import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PresenceAudience } from "../../ws-server/audience";
import {
  resetPresence,
  snapshotFor,
  trackConnect,
  trackDisconnect,
  type PresenceServer,
} from "../../ws-server/presence";

/**
 * ws-server presence goes only to the people allowed to see it.
 *
 * It used to be `io.emit` — every connected socket heard every arrival and
 * departure, and `presence:query` listed every online user on the platform,
 * whatever they had set "show that I'm online" to.
 */

interface Frame {
  rooms: string[];
  event: string;
  payload: unknown;
}

function fakeServer(): PresenceServer & { frames: Frame[] } {
  const frames: Frame[] = [];
  return {
    frames,
    to: ((rooms: string | string[]) => ({
      emit: (event: string, payload: unknown) => {
        frames.push({ rooms: ([] as string[]).concat(rooms), event, payload });
        return true;
      },
    })) as unknown as PresenceServer["to"],
  };
}

/** Alice works with Bob; Carol works with nobody; Dave hides his status. */
const audience: PresenceAudience = {
  watchersOf: (userId) =>
    Promise.resolve(
      ({ alice: ["bob"], bob: ["alice"], carol: [], dave: [] } as Record<string, string[]>)[
        userId
      ] ?? [],
    ),
  visibleTo: (viewerId, candidates) =>
    Promise.resolve(
      candidates.filter(
        (id) => id === viewerId || (viewerId === "alice" && id === "bob") || (viewerId === "bob" && id === "alice"),
      ),
    ),
};

beforeEach(() => {
  resetPresence();
});

afterEach(() => {
  vi.useRealTimers();
  resetPresence();
});

describe("ws-server presence", () => {
  it("announces an arrival only in the private rooms of its watchers", async () => {
    const io = fakeServer();
    await trackConnect(io, "alice", audience);

    expect(io.frames).toEqual([
      { rooms: ["user:bob"], event: "presence:update", payload: { userId: "alice", online: true } },
    ]);
  });

  it("sends nothing for a user nobody may see", async () => {
    const io = fakeServer();
    await trackConnect(io, "carol", audience);
    await trackConnect(io, "dave", audience);

    expect(io.frames).toEqual([]);
  });

  it("tells the same watchers about the departure, after the grace period", async () => {
    vi.useFakeTimers();
    const io = fakeServer();
    await trackConnect(io, "alice", audience);
    io.frames.length = 0;

    trackDisconnect(io, "alice");
    expect(io.frames).toEqual([]);
    await vi.advanceTimersByTimeAsync(3_500);

    expect(io.frames).toEqual([
      { rooms: ["user:bob"], event: "presence:update", payload: { userId: "alice", online: false } },
    ]);
  });

  it("answers a snapshot with only the online users the viewer may see", async () => {
    const io = fakeServer();
    for (const id of ["alice", "bob", "carol", "dave"]) await trackConnect(io, id, audience);

    await expect(snapshotFor("alice", audience)).resolves.toEqual(["alice", "bob"]);
    await expect(snapshotFor("carol", audience)).resolves.toEqual(["carol"]);
  });

  it("fails closed when the audience cannot be looked up", async () => {
    const io = fakeServer();
    const broken: PresenceAudience = {
      watchersOf: () => Promise.reject(new Error("db down")),
      visibleTo: () => Promise.reject(new Error("db down")),
    };

    await trackConnect(io, "alice", broken);
    expect(io.frames).toEqual([]);
    await expect(snapshotFor("alice", broken)).resolves.toEqual([]);
  });
});
