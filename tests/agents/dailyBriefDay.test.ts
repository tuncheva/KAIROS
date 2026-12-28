import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("~/server/db", () => ({ db: {} }));

import { localDayBounds } from "~/server/llm/scheduled/dailyBrief";

/** The brief's "today" is the user's local day, not the UTC one. */
describe("localDayBounds", () => {
  it("starts today at local midnight in Sofia, winter and summer", () => {
    // 07:00 in Sofia on 15 January (UTC+2).
    const winter = localDayBounds("Europe/Sofia", new Date("2026-01-15T05:00:00Z"));
    expect(winter.startOfDay.toISOString()).toBe("2026-01-14T22:00:00.000Z");
    expect(winter.endOfDay.toISOString()).toBe("2026-01-15T22:00:00.000Z");
    expect(winter.yesterday.toISOString()).toBe("2026-01-13T22:00:00.000Z");

    // 07:00 in Sofia on 15 July (UTC+3).
    const summer = localDayBounds("Europe/Sofia", new Date("2026-07-15T04:00:00Z"));
    expect(summer.startOfDay.toISOString()).toBe("2026-07-14T21:00:00.000Z");
  });

  it("describes today, not yesterday, at 07:00 in Tokyo", () => {
    // 07:00 on 15 January in Tokyo is 22:00 UTC on the 14th.
    const { startOfDay, endOfDay } = localDayBounds("Asia/Tokyo", new Date("2026-01-14T22:00:00Z"));
    expect(startOfDay.toISOString()).toBe("2026-01-14T15:00:00.000Z");
    expect(endOfDay.toISOString()).toBe("2026-01-15T15:00:00.000Z");
  });

  it("gives a 23-hour day when the clocks go forward", () => {
    // Sofia moves to summer time on 29 March 2026.
    const { startOfDay, endOfDay } = localDayBounds("Europe/Sofia", new Date("2026-03-29T09:00:00Z"));
    expect(startOfDay.toISOString()).toBe("2026-03-28T22:00:00.000Z");
    expect(endOfDay.toISOString()).toBe("2026-03-29T21:00:00.000Z");
  });

  it("falls back to UTC for an unknown zone", () => {
    const { startOfDay } = localDayBounds("Not/AZone", new Date("2026-01-15T05:00:00Z"));
    expect(startOfDay.toISOString()).toBe("2026-01-15T00:00:00.000Z");
  });
});
