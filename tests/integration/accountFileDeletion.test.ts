import { beforeAll, afterAll, it, expect, vi } from "vitest";

const deleteFiles = vi.hoisted(() => vi.fn(async (_keys: string[]) => ({ success: true })));
vi.mock("uploadthing/server", () => ({
  UTApi: class {
    deleteFiles = deleteFiles;
  },
}));

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";
import { documents } from "~/server/db/schema";
import { recordUpload } from "~/server/storage/userFiles";

/**
 * Closing an account removes the user's files from UploadThing, not just the
 * rows that point at them: every recorded upload (avatar, chat attachment,
 * document) and every receipted document — and nobody else's.
 */
describeIntegration("account deletion removes stored files", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness("accountfiles");
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("deletes the user's uploads and receipted documents, and only theirs", async () => {
    const user = await makeUser(h.db);
    const other = await makeUser(h.db);

    await recordUpload(h.db, { userId: user.id, fileKey: "avatar-key", route: "imageUploader" });
    await recordUpload(h.db, { userId: user.id, fileKey: "chat-pdf-key", route: "chatAttachment" });
    await recordUpload(h.db, { userId: other.id, fileKey: "someone-elses-key", route: "imageUploader" });
    await h.db.insert(documents).values([
      {
        userId: user.id,
        filename: "brief.pdf",
        storageKey: "ut+https://app42.ufs.sh/f/receipted-doc-key",
        mimeType: "application/pdf",
        sizeBytes: 10,
      },
      {
        // No receipt: nothing proves this file is theirs, so it is left alone.
        userId: user.id,
        filename: "linked.pdf",
        storageKey: "https://app42.ufs.sh/f/unproven-key",
        mimeType: "application/pdf",
        sizeBytes: 10,
      },
    ]);

    await h.caller(user.id).settings.deleteAllData();

    const deleted = deleteFiles.mock.calls.flatMap(([keys]) => keys);
    expect(deleted.sort()).toEqual(["avatar-key", "chat-pdf-key", "receipted-doc-key"]);
  });
});
