import { describe, expect, it } from "vitest";

import { MAX_ARGON2_CONCURRENCY, argon2Active, withArgon2Slot } from "~/server/security/argon2Gate";

describe("argon2 concurrency gate", () => {
  it("never runs more than the cap at once, and runs every job", async () => {
    let running = 0;
    let peak = 0;
    const release: (() => void)[] = [];

    const jobs = Array.from({ length: 10 }, (_, i) =>
      withArgon2Slot(async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise<void>((resolve) => release.push(resolve));
        running--;
        return i;
      }),
    );

    // Let the first batch start, then release jobs one by one.
    for (let n = 0; n < 10; n++) {
      await new Promise((r) => setTimeout(r, 0));
      expect(running).toBeLessThanOrEqual(MAX_ARGON2_CONCURRENCY);
      release.shift()?.();
    }

    await expect(Promise.all(jobs)).resolves.toEqual([...Array(10).keys()]);
    expect(peak).toBe(MAX_ARGON2_CONCURRENCY);
    expect(argon2Active()).toBe(0);
  });

  it("frees the slot when a job throws", async () => {
    await expect(
      withArgon2Slot(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(argon2Active()).toBe(0);
  });
});
