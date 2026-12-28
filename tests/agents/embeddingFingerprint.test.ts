/**
 * Vectors written by another embedding model are cleared before they are
 * compared with this one's — once per process, when it first embeds or searches.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const stored: { fingerprint: string | null } = { fingerprint: null };
const upserts: string[] = [];
const clearEmbeddings = vi.fn();
const current: { value: string | null } = { value: "gemini-embedding-2@2048" };
let failSelect = false;

const fakeDb = {
  select: () => ({
    from: () => ({
      where: () => ({
        limit: () =>
          failSelect
            ? Promise.reject(new Error("db down"))
            : Promise.resolve(stored.fingerprint ? [{ fingerprint: stored.fingerprint }] : []),
      }),
    }),
  }),
  insert: () => ({
    values: (v: { fingerprint: string }) => ({
      onConflictDoUpdate: () => {
        upserts.push(v.fingerprint);
        stored.fingerprint = v.fingerprint;
        return Promise.resolve();
      },
    }),
  }),
  // The three UPDATE ... SET embedding = NULL statements.
  execute: () => {
    clearEmbeddings();
    return Promise.resolve({ count: 1 });
  },
} as never;

vi.mock("~/server/db/schema", () => ({ aiEmbeddingState: { key: "key", fingerprint: "fingerprint" } }));
vi.mock("~/server/llm/core/embeddings", () => ({ embeddingFingerprint: () => current.value }));

const { ensureEmbeddingFingerprint, resetEmbeddingFingerprintCheck } = await import(
  "~/server/llm/core/embeddingFingerprint"
);

beforeEach(() => {
  resetEmbeddingFingerprintCheck();
  clearEmbeddings.mockReset();
  upserts.length = 0;
  current.value = "gemini-embedding-2@2048";
  failSelect = false;
});

describe("embedding model fingerprint", () => {
  it("leaves the vectors alone when the model is the one that wrote them", async () => {
    stored.fingerprint = "gemini-embedding-2@2048";
    await ensureEmbeddingFingerprint(fakeDb);
    expect(clearEmbeddings).not.toHaveBeenCalled();
    expect(upserts).toEqual([]);
  });

  it("clears the vectors and records the new model when the model changed", async () => {
    stored.fingerprint = "nvidia/llama-nemotron-embed@2048";
    await ensureEmbeddingFingerprint(fakeDb);
    expect(clearEmbeddings).toHaveBeenCalledTimes(3);
    expect(upserts).toEqual(["gemini-embedding-2@2048"]);
  });

  it("clears once when nothing says which model wrote the vectors", async () => {
    stored.fingerprint = null;
    await ensureEmbeddingFingerprint(fakeDb);
    expect(clearEmbeddings).toHaveBeenCalledTimes(3);
  });

  it("checks once per process", async () => {
    stored.fingerprint = "old@2048";
    await ensureEmbeddingFingerprint(fakeDb);
    stored.fingerprint = "old@2048";
    await ensureEmbeddingFingerprint(fakeDb);
    expect(clearEmbeddings).toHaveBeenCalledTimes(3);
  });

  it("does nothing with embeddings off, and tries again after a failed check", async () => {
    current.value = null;
    await ensureEmbeddingFingerprint(fakeDb);
    expect(clearEmbeddings).not.toHaveBeenCalled();

    current.value = "gemini-embedding-2@2048";
    resetEmbeddingFingerprintCheck();
    failSelect = true;
    await expect(ensureEmbeddingFingerprint(fakeDb)).resolves.toBeUndefined();
    failSelect = false;
    stored.fingerprint = "old@2048";
    await ensureEmbeddingFingerprint(fakeDb);
    expect(clearEmbeddings).toHaveBeenCalledTimes(3);
  });
});
