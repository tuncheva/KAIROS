import { describe, expect, it, vi } from "vitest";

vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("uploadthing/server", () => ({ UTApi: class {} }));

import { DELETE_BATCH_SIZE, deleteUserFiles } from "~/server/storage/userFiles";

describe("deleteUserFiles", () => {
  it("deletes in batches and retries a failed batch once", async () => {
    const keys = Array.from({ length: DELETE_BATCH_SIZE + 5 }, (_, i) => `k${i}`);
    let calls = 0;
    const deleter = {
      deleteFiles: vi.fn(async (_keys: string[]) => {
        calls++;
        if (calls === 1) throw new Error("blip");
        return {};
      }),
    };
    await expect(deleteUserFiles(keys, deleter)).resolves.toEqual([]);
    // First batch twice (one failure, one retry), second batch once.
    expect(deleter.deleteFiles).toHaveBeenCalledTimes(3);
    expect(deleter.deleteFiles.mock.calls[2]![0]).toHaveLength(5);
  });

  it("returns the keys it could not delete, without throwing", async () => {
    const deleter = { deleteFiles: vi.fn(async () => Promise.reject(new Error("down"))) };
    await expect(deleteUserFiles(["a", "b"], deleter)).resolves.toEqual(["a", "b"]);
  });

  it("does nothing for an account with no files", async () => {
    const deleter = { deleteFiles: vi.fn() };
    await expect(deleteUserFiles([], deleter)).resolves.toEqual([]);
    expect(deleter.deleteFiles).not.toHaveBeenCalled();
  });
});
