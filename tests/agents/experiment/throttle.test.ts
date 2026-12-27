/**
 * The client-side limits (spec §13.1, §11.1): the minute window holds back the
 * call over RPM or TPM, the daily count survives a restart and stops the run
 * at 95 % of RPD, and the day turns at midnight Pacific time.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { estimateTokens, nextPacificMidnight, pacificDay, Throttle } from "./throttle";

/** A clock that only moves when the throttle sleeps. */
function fakeClock(start = Date.UTC(2027, 0, 10, 12, 0, 0)) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: (ms: number) => {
      sleeps.push(ms);
      t += ms;
      return Promise.resolve();
    },
    advance: (ms: number) => {
      t += ms;
    },
    sleeps,
  };
}

describe("Throttle", () => {
  it("lets 15 calls through at 15 RPM and makes the 16th wait for the window", async () => {
    const clock = fakeClock();
    const th = new Throttle({ model: "m", rpm: 15, tpm: 1_000_000, rpd: null, now: clock.now, sleep: clock.sleep });
    for (let i = 0; i < 15; i++) {
      expect(await th.acquire(10)).toBe(0);
      clock.advance(1000);
    }
    const waited = await th.acquire(10);
    // The first call left the window 60 s after it was made; 15 s have passed.
    expect(waited).toBe(45_000);
    expect(clock.sleeps).toEqual([45_000]);
  });

  it("holds a call that would exceed TPM, but lets an oversized call go alone", async () => {
    const clock = fakeClock();
    const th = new Throttle({ model: "m", rpm: 100, tpm: 1000, rpd: null, now: clock.now, sleep: clock.sleep });
    expect(await th.acquire(800)).toBe(0);
    clock.advance(10_000);
    expect(await th.acquire(300)).toBe(50_000);
    clock.advance(60_000);
    expect(await th.acquire(5000)).toBe(0);
  });

  it("stops at 95 % of RPD and keeps the count across a restart", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "throttle-"));
    const quotaFile = path.join(dir, "quota.json");
    const clock = fakeClock();
    const opts = { model: "m", rpm: 10, tpm: 1e6, rpd: 20, quotaFile, now: clock.now, sleep: clock.sleep };

    const first = new Throttle(opts);
    for (let i = 0; i < 18; i++) first.countCall();
    expect(first.dailyLimitReached()).toBe(false);

    const second = new Throttle(opts);
    expect(second.usedToday()).toBe(18);
    second.countCall();
    expect(second.dailyLimitReached()).toBe(true);

    // Another model's count is its own.
    expect(new Throttle({ ...opts, model: "other" }).usedToday()).toBe(0);

    // The next Pacific day starts from zero.
    clock.advance(24 * 3600_000);
    expect(new Throttle(opts).usedToday()).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("never stops without a daily limit", () => {
    const th = new Throttle({ model: "m", rpm: 1, tpm: 1, rpd: null });
    for (let i = 0; i < 100; i++) th.countCall();
    expect(th.dailyLimitReached()).toBe(false);
  });

  it("backs off by Retry-After, else 60 s doubling to 15 min", () => {
    expect(Throttle.backoffMs(1, "30")).toBe(30_000);
    expect(Throttle.backoffMs(1)).toBe(60_000);
    expect(Throttle.backoffMs(2)).toBe(120_000);
    expect(Throttle.backoffMs(10)).toBe(15 * 60_000);
    expect(Throttle.backoffMs(1, "99999")).toBe(15 * 60_000);
  });
});

describe("Pacific day", () => {
  it("turns at midnight in Los Angeles, not UTC", () => {
    // 07:59 UTC on 10 Jan is 23:59 on 9 Jan in Los Angeles (UTC−8).
    expect(pacificDay(Date.UTC(2027, 0, 10, 7, 59))).toBe("2027-01-09");
    expect(pacificDay(Date.UTC(2027, 0, 10, 8, 0))).toBe("2027-01-10");
    expect(nextPacificMidnight(Date.UTC(2027, 0, 10, 12, 0))).toBe("2027-01-11T08:00:00.000Z");
  });

  it("estimates four bytes a token", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("абв")).toBe(2);
  });
});
