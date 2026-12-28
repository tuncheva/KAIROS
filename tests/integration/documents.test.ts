import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

import { documents } from "~/server/db/schema";
import { issueUploadReceipt } from "~/server/llm/documents/uploadReceipt";

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";

/**
 * Registering and deleting documents, through the real procedures.
 *
 * `storageKey` used to be any URL the client sent. The server fetched it while
 * indexing — loopback, the cloud metadata address, anything it could reach, with
 * redirects followed and the answer searchable afterwards — and deleting the
 * document removed "its" file from UploadThing by the key in the path, which is
 * how someone else's avatar or attachment could be deleted.
 */

const deleteFiles = vi.fn(async () => ({ success: true, deletedCount: 1 }));
vi.mock("uploadthing/server", () => ({
  UTApi: class {
    deleteFiles = deleteFiles;
  },
}));
// Indexing is what is under test, not embeddings.
vi.mock("~/server/llm/documents/embedChunks", () => ({
  embedDocumentChunks: vi.fn(async () => undefined),
}));

let h: Harness;
let fetchMock: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  h = await createHarness("documents");
}, 180_000);

afterAll(async () => {
  await h?.cleanup();
});

afterEach(() => {
  vi.unstubAllGlobals();
  deleteFiles.mockClear();
});

function stubStorage(text = "Бюджетът на фестивала е 12 000 лв.") {
  fetchMock = vi.fn(async () => new Response(text, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
}

async function proUser() {
  return makeUser(h.db, { plan: "pro" });
}

describeIntegration("documents: where the server may fetch from", () => {
  it.each([
    "http://127.0.0.1:3000/api/internal/ai/sweep",
    "http://169.254.169.254/latest/meta-data/",
    "https://utfs.io.evil.test/f/abc",
  ])("refuses %s before writing or fetching anything", async (storageKey) => {
    stubStorage();
    const user = await proUser();

    await expect(
      h.caller(user.id).integration.addDocument({
        filename: "brief.txt",
        storageKey,
        mimeType: "text/plain",
        sizeBytes: 10,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(fetchMock).not.toHaveBeenCalled();
    const rows = await h.db.select().from(documents).where(eq(documents.userId, user.id));
    expect(rows).toHaveLength(0);
  });

  it("indexes an UploadThing URL without following a redirect", async () => {
    stubStorage();
    const user = await proUser();

    const res = await h.caller(user.id).integration.addDocument({
      filename: "brief.txt",
      storageKey: "https://app42.ufs.sh/f/brief-key",
      mimeType: "text/plain",
      sizeBytes: 10,
    });

    expect(res.status).toBe("ready");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://app42.ufs.sh/f/brief-key",
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it("does not re-fetch a row whose key is not an UploadThing file", async () => {
    stubStorage();
    const user = await proUser();
    const [row] = await h.db
      .insert(documents)
      .values({
        userId: user.id,
        filename: "old.txt",
        storageKey: "http://127.0.0.1/old.txt",
        mimeType: "text/plain",
        sizeBytes: 10,
      })
      .returning({ id: documents.id });

    const { ingestDocument } = await import("~/server/llm/documents/ingest");
    const res = await ingestDocument(row!.id);

    expect(res.status).toBe("failed");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describeIntegration("documents: upload receipts", () => {
  const FILE = {
    key: "own-key",
    url: "https://app42.ufs.sh/f/own-key",
    size: 42,
    type: "text/plain",
  };

  it("takes the file from the receipt and deletes it from storage with the document", async () => {
    stubStorage();
    const user = await proUser();
    const caller = h.caller(user.id);

    const res = await caller.integration.addDocument({
      filename: "brief.txt",
      receipt: issueUploadReceipt(user.id, FILE),
      mimeType: "application/pdf",
      sizeBytes: 1,
    });
    expect(res.status).toBe("ready");

    const [row] = await h.db.select().from(documents).where(eq(documents.id, res.id));
    // Size and type are what the upload callback saw, not what the client claimed.
    expect(row).toMatchObject({ sizeBytes: 42, mimeType: "text/plain" });

    await caller.integration.deleteDocument({ id: res.id });
    expect(deleteFiles).toHaveBeenCalledWith(["own-key"]);
  });

  it("refuses a receipt issued to someone else", async () => {
    stubStorage();
    const owner = await proUser();
    const thief = await proUser();

    await expect(
      h.caller(thief.id).integration.addDocument({
        filename: "brief.txt",
        receipt: issueUploadReceipt(owner.id, FILE),
        mimeType: "text/plain",
        sizeBytes: 42,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never deletes from storage a file registered by URL alone", async () => {
    stubStorage();
    const user = await proUser();
    const caller = h.caller(user.id);

    // Someone else's public upload — an avatar, say — registered as "mine".
    const res = await caller.integration.addDocument({
      filename: "avatar.txt",
      storageKey: "https://utfs.io/f/someone-elses-avatar",
      mimeType: "text/plain",
      sizeBytes: 10,
    });
    await caller.integration.deleteDocument({ id: res.id });

    expect(deleteFiles).not.toHaveBeenCalled();
  });
});

describeIntegration("integration.aiStatus", () => {
  /**
   * What the chat reads to say the assistant is not set up. Two booleans and
   * nothing else: which provider or variable is missing is for the server log.
   */
  it("tells a signed-in user only what is set up, as booleans", async () => {
    const user = await makeUser(h.db);
    const status = await h.caller(user.id).integration.aiStatus();

    expect(Object.keys(status).sort()).toEqual([
      "embeddingsConfigured",
      "llmConfigured",
      "reasoningEffort",
    ]);
    expect(typeof status.llmConfigured).toBe("boolean");
    expect(typeof status.embeddingsConfigured).toBe("boolean");
    expect(typeof status.reasoningEffort).toBe("boolean");
  });
});
