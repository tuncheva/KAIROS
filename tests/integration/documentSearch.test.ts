import { beforeAll, afterAll, beforeEach, expect, it, vi } from "vitest";

import type { TRPCContext } from "~/server/api/trpc";
import type * as Embeddings from "~/server/llm/core/embeddings";
import { documentChunks, documents } from "~/server/db/schema";

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";

/**
 * `searchDocuments` against real Postgres full text, with the demo brief's
 * two chunks ("Задание и правила — Фестивал на науката 2027.pdf").
 *
 * Without embeddings — no key, which is the state of a fresh install — the
 * keyword arm is the only search, and it required every word in its exact
 * form: a question in natural Bulgarian found nothing. When a passage was
 * found, the model saw only its first 700 characters.
 */

const queryVector = vi.hoisted(() => ({ value: null as number[] | null }));
vi.mock("~/server/llm/core/embeddings", async (importOriginal) => ({
  ...(await importOriginal<typeof Embeddings>()),
  embedText: vi.fn(async () => queryVector.value),
  isEmbeddingConfigured: () => queryVector.value !== null,
}));

const { searchDocuments, keywordQuery } = await import("~/server/llm/documents/search");

const FILLER =
  "Фестивалът на науката се провежда в двора на училището и в трите физически кабинета. " +
  "Всеки клас подготвя щанд с опит, плакат и кратко обяснение за посетителите. ";

/** Each fact sits past the 700th character, as in the demo document. */
const CHUNK_BUDGET = `${FILLER.repeat(8).slice(0, 760)} Всеки разход над 300 лв. се одобрява предварително от ръководителя на проекта.`;
const CHUNK_ROBOTS = `${FILLER.repeat(8).slice(0, 760)} 7. Състезание по роботика: журито е от трима души, всеки отбор има 3 минути. 8. Безопасност: при лошо време програмата се мести във физкултурния салон.`;

let h: Harness;
let ctx: TRPCContext;

beforeAll(async () => {
  h = await createHarness("document-search");
  const user = await makeUser(h.db);
  const [doc] = await h.db
    .insert(documents)
    .values({
      userId: user.id,
      filename: "Задание и правила — Фестивал на науката 2027.pdf",
      storageKey: "test",
      mimeType: "application/pdf",
      sizeBytes: 1000,
      status: "ready",
    })
    .returning({ id: documents.id });
  await h.db.insert(documentChunks).values([
    { documentId: doc!.id, userId: user.id, ordinal: 0, content: CHUNK_BUDGET, page: 1 },
    { documentId: doc!.id, userId: user.id, ordinal: 1, content: CHUNK_ROBOTS, page: 2 },
  ]);
  ctx = {
    db: h.db,
    session: { user: { id: user.id }, expires: "2099-01-01T00:00:00.000Z" },
    headers: new Headers(),
  } as unknown as TRPCContext;
}, 180_000);

afterAll(async () => {
  await h?.cleanup();
});

beforeEach(() => {
  queryVector.value = null;
});

describeIntegration("searchDocuments", () => {
  it.each([
    ["Колко души е журито на състезанието?", 1],
    ["Какво става при лошо време?", 1],
    ["Кой одобрява разходите над 300 лв?", 0],
    ["регистрацията на роботите", 1],
  ])("finds the passage for a natural question: %s", async (query, ordinal) => {
    const { hits } = await searchDocuments(ctx, { query });

    expect(hits[0]?.ordinal).toBe(ordinal);
  });

  it("hands the model the whole passage, not its first 700 characters", async () => {
    const { hits } = await searchDocuments(ctx, { query: "журито" });

    expect(hits[0]?.snippet).toBe(CHUNK_ROBOTS);
    expect(hits[0]?.snippet).toContain("журито е от трима души");
  });

  it("still answers by words when the vector search fails", async () => {
    // A vector of another width than the column: Postgres refuses the
    // comparison, which used to reject the whole search.
    queryVector.value = [0.1, 0.2, 0.3];

    const { hits } = await searchDocuments(ctx, { query: "лошо време" });

    expect(hits[0]?.ordinal).toBe(1);
  });
});

describeIntegration("keywordQuery", () => {
  it("keeps meaningful words as prefixes and numbers as they are", () => {
    expect(keywordQuery("Колко души е журито на състезанието?")).toBe(
      "души:* | журит:* | състе:*",
    );
    expect(keywordQuery("разход над 300 лв")).toBe("разхо:* | 300");
    expect(keywordQuery("на е и")).toBeNull();
  });
});
