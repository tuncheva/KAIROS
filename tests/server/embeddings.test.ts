import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Embeddings on Gemini, the default provider (ADR-0015).
 *
 * gemini-embedding-2 answers 3072 dimensions unless asked, and the columns are
 * halfvec(2048): every vector was refused, and semantic search switched itself
 * off without an error. It also takes no `task_type`, so a question and a
 * passage were embedded alike.
 */
const settings = vi.hoisted(() => ({}) as Record<string, string | undefined>);
vi.mock("~/env", () => ({ env: settings }));

const { embedTexts, isEmbeddingConfigured } = await import("~/server/llm/core/embeddings");

const GEMINI = {
  LLM_PROVIDER: "gemini",
  LLM_API_KEY_GEMINI: "AIza-test-key",
  LLM_EMBEDDING_MODEL: "gemini-embedding-2",
  LLM_EMBEDDING_DIMS: "2048",
  LLM_EMBEDDING_INPUT_TYPE: "prefix",
};

function vectors(width: number, count: number): Response {
  return new Response(
    JSON.stringify({
      data: Array.from({ length: count }, (_, index) => ({
        index,
        embedding: Array.from({ length: width }, (_, i) => (i + 1) / width),
      })),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

let width = 2048;
const fetchMock = vi.fn((_url: string, init: RequestInit) => {
  const body = JSON.parse(init.body as string) as { input: string[] };
  return Promise.resolve(vectors(width, body.input.length));
});

function sent(call = 0): { url: string; body: Record<string, unknown> } {
  const [url, init] = fetchMock.mock.calls[call]!;
  return { url, body: JSON.parse(init.body as string) as Record<string, unknown> };
}

beforeEach(() => {
  for (const key of Object.keys(settings)) delete settings[key];
  Object.assign(settings, GEMINI);
  width = 2048;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("embeddings on gemini-embedding-2", () => {
  it("goes to the chat's Gemini endpoint and asks for the columns' width", async () => {
    await embedTexts(["Бюджет"], "query");

    const { url, body } = sent();
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/embeddings");
    expect(body).toMatchObject({ model: "gemini-embedding-2", dimensions: 2048 });
  });

  it("tells a question from a passage with Google's task prefixes", async () => {
    await embedTexts(["Кой е бюджетът?"], "query");
    await embedTexts(["Бюджетът е 12 000 лв.", "Срокът е петък."], "passage");

    expect(sent(0).body.input).toEqual(["task: search result | query: Кой е бюджетът?"]);
    expect(sent(1).body.input).toEqual([
      "title: none | text: Бюджетът е 12 000 лв.",
      "title: none | text: Срокът е петък.",
    ]);
    // Not NVIDIA's field: a strict endpoint may refuse an unknown one.
    expect(sent(0).body).not.toHaveProperty("input_type");
  });

  it("cuts a full-width vector to the columns when the endpoint ignored the width", async () => {
    width = 3072;

    const result = await embedTexts(["Бюджет"], "query");

    expect(result?.[0]).toHaveLength(2048);
    expect(result?.[0]?.[0]).toBeCloseTo(1 / 3072);
  });

  it("still refuses a wrong width from a model whose vectors cannot be cut", async () => {
    settings.LLM_EMBEDDING_MODEL = "some-embedder";
    width = 3072;

    expect(await embedTexts(["Бюджет"], "query")).toBeNull();
  });

  it("sends the input_type field instead when told to", async () => {
    settings.LLM_EMBEDDING_INPUT_TYPE = "true";

    await embedTexts(["Кой е бюджетът?"], "query");

    expect(sent().body).toMatchObject({ input: ["Кой е бюджетът?"], input_type: "query" });
  });

  it("does not count an example key as configured", () => {
    settings.LLM_API_KEY_GEMINI = "";
    settings.LLM_EMBEDDING_API_KEY = "your-api-key";

    expect(isEmbeddingConfigured()).toBe(false);
  });

  /**
   * The columns are halfvec(2048). Another width passed the client's check
   * and then failed in Postgres on every search and every write.
   */
  it.each(["1024", "768", "3072"])("turns embeddings off at LLM_EMBEDDING_DIMS=%s", async (dims) => {
    settings.LLM_EMBEDDING_DIMS = dims;

    expect(isEmbeddingConfigured()).toBe(false);
    expect(await embedTexts(["Бюджет"], "query")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
