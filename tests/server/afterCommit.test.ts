import { describe, expect, it, vi } from "vitest";

import {
  afterCommit,
  collectAfterCommit,
  flushAfterCommit,
  outsideTransaction,
} from "~/server/db/afterCommit";

/**
 * Socket frames and pushes for an agent's apply wait for its transaction
 * (`planGateway.ts`): sent from inside it, they would announce rows a rollback
 * then removes. Outside a transaction nothing changes for the routers.
 */
describe("afterCommit", () => {
  it("runs at once when no transaction is open", () => {
    const effect = vi.fn();
    afterCommit(effect);
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it("holds effects queued inside a scope until they are flushed", async () => {
    const effect = vi.fn();
    const { value, effects } = await collectAfterCommit("root-db", async () => {
      afterCommit(effect);
      await Promise.resolve();
      afterCommit(effect);
      return 42;
    });

    expect(value).toBe(42);
    expect(effect).not.toHaveBeenCalled();
    flushAfterCommit(effects);
    expect(effect).toHaveBeenCalledTimes(2);
  });

  it("drops them when the scope throws, as a rollback does", async () => {
    const effect = vi.fn();
    await expect(
      collectAfterCommit("root-db", async () => {
        afterCommit(effect);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(effect).not.toHaveBeenCalled();
  });

  it("gives effects the handle the transaction was opened from", async () => {
    await collectAfterCommit("root-db", async () => {
      expect(outsideTransaction("tx")).toBe("root-db");
    });
    expect(outsideTransaction("tx")).toBe("tx");
  });

  it("keeps running the queue when one effect throws", async () => {
    const after = vi.fn();
    const { effects } = await collectAfterCommit(null, async () => {
      afterCommit(() => {
        throw new Error("socket down");
      });
      afterCommit(after);
    });
    flushAfterCommit(effects);
    expect(after).toHaveBeenCalledTimes(1);
  });
});
