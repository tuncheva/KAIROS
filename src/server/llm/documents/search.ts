/**
 * `searchDocuments` — the agent's read tool over uploaded documents.
 *
 * **This function is the vector seam.** Everything else about documents — upload,
 * extraction, chunking, storage, the tool definition the model sees, the citation
 * shape — is unchanged by how retrieval works. Adding embeddings means adding a
 * column, a second index and a branch here; it means touching nothing else. That
 * is why full text was a defensible first step rather than a shortcut to regret.
 *
 * What full text costs, stated plainly so nobody has to discover it: it matches
 * words. "How do I cancel" will not find "termination clause". With an embedding
 * provider configured (`LLM_EMBEDDING_MODEL`), a vector arm runs alongside and
 * the two rankings are fused; without one, search is keyword-only and the tool
 * description tells the model so.
 *
 * Scope is the other half. A chunk is visible if the caller owns the document, or
 * if the document is attached to a project the caller can see — the same
 * `visibleProjectsWhere` predicate the rest of the agent layer uses, so documents
 * do not become the one place org scoping is reimplemented slightly differently.
 */

import "server-only";

import { z } from "zod";
import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";
import { documentChunks, documents, projects } from "~/server/db/schema";
import {
  loadVisibleScope,
  requireUser,
  visibleProjectsWhere,
} from "~/server/llm/tools/a1/scope";
import type { A1Tool } from "~/server/llm/tools/a1/types";
import {
  embedText,
  isEmbeddingConfigured,
  serializeEmbedding,
} from "~/server/llm/core/embeddings";
import { ensureEmbeddingFingerprint } from "~/server/llm/core/embeddingFingerprint";
import { fuseRankings } from "~/server/llm/core/rankFusion";
import { createLogger } from "~/server/logger";

const log = createLogger("llm.documents.search");

/** Passages returned per query. Enough to answer, few enough to read. */
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;

/**
 * Characters of passage text handed to the model, for all hits together.
 *
 * Each hit is its whole chunk (~1 000–1 400 characters, see chunker.ts). A
 * cut at 700 per chunk hid ~40 % of what was indexed — the search found the
 * right passage and the model was handed the part without the answer. The
 * budget is shared instead: five whole chunks, about 2 000 tokens.
 */
const PASSAGE_BUDGET_CHARS = 7_500;

/**
 * Words that carry no meaning for a keyword search: question words and
 * prepositions, Bulgarian and English. Letter-only words of one or two
 * characters ("е", "на", "от", "и") are dropped by length.
 */
const STOP_WORDS = new Set([
  "какво",
  "какви",
  "каква",
  "какъв",
  "колко",
  "кой",
  "коя",
  "кое",
  "кои",
  "кога",
  "къде",
  "как",
  "защо",
  "дали",
  "ли",
  "има",
  "при",
  "над",
  "под",
  "във",
  "със",
  "към",
  "след",
  "преди",
  "между",
  "чрез",
  "без",
  "това",
  "the",
  "and",
  "for",
  "what",
  "which",
  "who",
  "how",
  "when",
  "where",
  "why",
  "with",
  "from",
  "are",
  "was",
  "does",
]);

/** Letters kept of a longer word: Bulgarian endings differ, the stem does not. */
const STEM_CHARS = 5;
const MAX_TERMS = 12;

/**
 * The keyword arm's `to_tsquery`: any meaningful word, each as a prefix.
 *
 * `plainto_tsquery` required every word in its exact form, so a question in
 * natural Bulgarian ("Колко души е журито на състезанието?") found nothing —
 * "е" and "на" had to be in the passage, and "състезанието" did not match
 * "състезание". Now the words are ORed, a longer word matches by its first
 * five letters, and `ts_rank_cd` still puts the passage with most of them
 * first. Null when nothing meaningful is left.
 *
 * Terms are letters and digits only, so the result is always valid syntax.
 */
export function keywordQuery(query: string): string | null {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = new Set<string>();
  for (const word of words) {
    if (STOP_WORDS.has(word)) continue;
    const digits = /^\p{N}+$/u.test(word);
    if (!digits && word.length <= 2) continue;
    terms.add(digits ? word : `${word.slice(0, STEM_CHARS)}:*`);
    if (terms.size >= MAX_TERMS) break;
  }
  return terms.size ? [...terms].join(" | ") : null;
}

export interface DocumentHit {
  documentId: number;
  filename: string;
  /** Page the passage starts on, when known — the citation. */
  page: number | null;
  ordinal: number;
  snippet: string;
}

export interface SearchDocumentsInput {
  query: string;
  limit?: number;
}

export interface SearchDocumentsOutput {
  hits: DocumentHit[];
  /**
   * Said out loud to the model, because it changes how an empty result should be
   * reported. "Nothing matched those words" is a different answer from "you have
   * no documents", and only one of them should prompt rephrasing.
   */
  note: string;
}

export async function searchDocuments(
  ctx: TRPCContext,
  input: SearchDocumentsInput,
): Promise<SearchDocumentsOutput> {
  const userId = requireUser(ctx);
  const query = input.query.trim();

  if (query.length < 2) {
    return { hits: [], note: "The query was too short to search." };
  }

  const scope = await loadVisibleScope(ctx, userId);
  const visible = await ctx.db
    .select({ id: projects.id })
    .from(projects)
    .where(visibleProjectsWhere(scope));
  const projectIds = visible.map((p) => p.id);

  const limit = Math.min(input.limit ?? DEFAULT_LIMIT, MAX_LIMIT);

  // A chunk is visible if the caller owns its document, or if the document is
  // attached to a project they can see. `isNull` is excluded on purpose: an
  // unscoped document belongs to its owner alone, and treating null as
  // "everyone" would leak every personal upload.
  const visibleChunk = and(
    // Only documents that finished indexing. A `pending` row has no chunks,
    // but a `failed` one may have stale chunks from an earlier attempt.
    eq(documents.status, "ready"),
    or(
      eq(documents.userId, userId),
      projectIds.length
        ? and(
            inArray(documents.projectId, projectIds),
            sql`${documents.projectId} IS NOT NULL`,
          )
        : sql`false`,
    ),
  );

  const chunkColumns = {
    id: documentChunks.id,
    documentId: documentChunks.documentId,
    filename: documents.filename,
    page: documentChunks.page,
    ordinal: documentChunks.ordinal,
    content: documentChunks.content,
  };

  // Vectors of another model would be compared as if they were this one's.
  await ensureEmbeddingFingerprint(ctx.db);
  const queryEmbedding = await embedText(query, "query");
  const embeddingLiteral = queryEmbedding ? serializeEmbedding(queryEmbedding) : null;
  const tsQuery = keywordQuery(query);

  // Both arms run and are fused (see ~/server/llm/core/rankFusion.ts): chunks
  // still waiting for an embedding stay findable by their words, and a literal
  // term — a clause number, an invoice id — still finds the passage containing it.
  const [vectorRows, keywordRows] = await Promise.all([
    embeddingLiteral
      ? ctx.db
          .select(chunkColumns)
          .from(documentChunks)
          .innerJoin(documents, eq(documentChunks.documentId, documents.id))
          .where(and(visibleChunk, sql`"document_chunks"."embedding" IS NOT NULL`))
          .orderBy(sql`"document_chunks"."embedding" <=> ${embeddingLiteral}::halfvec`)
          .limit(limit)
          // A failing vector arm (a vector of another width than the column,
          // say) used to reject the whole search; the words still answer.
          .catch((err: unknown) => {
            log.warn("vector search failed; keyword results only", { err });
            return [];
          })
      : Promise.resolve([]),
    !tsQuery
      ? Promise.resolve([])
      : ctx.db
          .select(chunkColumns)
          .from(documentChunks)
          .innerJoin(documents, eq(documentChunks.documentId, documents.id))
          .where(
            and(
              visibleChunk,
              sql`to_tsvector('simple', ${documentChunks.content}) @@ to_tsquery('simple', ${tsQuery})`,
            ),
          )
          .orderBy(
            // `ts_rank_cd` weights by how close the matched terms are to each other,
            // which is a better proxy for "this passage is about the query" than plain
            // term frequency.
            desc(
              sql`ts_rank_cd(to_tsvector('simple', ${documentChunks.content}), to_tsquery('simple', ${tsQuery}))`,
            ),
          )
          .limit(limit),
  ]);

  const rows = fuseRankings([keywordRows, vectorRows], (r) => r.id, limit);

  if (!rows.length) {
    // Distinguishing "no documents" from "no match" is what stops the model
    // telling a user to rephrase when the real problem is an empty library.
    const [{ count } = { count: 0 }] = await ctx.db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(documents)
      .where(and(eq(documents.userId, userId), eq(documents.status, "ready")));

    return {
      hits: [],
      note:
        count === 0
          ? "This user has no indexed documents. Say so rather than suggesting different wording."
          : isEmbeddingConfigured()
            ? "No passage matched. Suggest the user describe what they are looking for differently."
            : "No passage matched those words. Search matches wording, not meaning, so suggest the user try the terms the document itself would use.",
    };
  }

  let budget = PASSAGE_BUDGET_CHARS;
  const hits: DocumentHit[] = [];
  for (const r of rows) {
    if (budget <= 0) break;
    const snippet = r.content.slice(0, budget);
    budget -= snippet.length;
    hits.push({
      documentId: r.documentId,
      filename: r.filename,
      page: r.page,
      ordinal: r.ordinal,
      snippet,
    });
  }

  return {
    hits,
    note: "Cite the filename, and the page where one is given.",
  };
}

export const searchDocumentsTool: A1Tool<
  "searchDocuments",
  SearchDocumentsInput,
  SearchDocumentsOutput
> = {
  name: "searchDocuments",
  // `describe` is resolved through a getter rather than inline, because
  // `isEmbeddingConfigured()` reads the validated server env. Called while this
  // module's top-level bindings are being initialised it ran at *import* time,
  // so merely importing the A1 tool registry required a server environment —
  // which broke every client-side and test consumer of the registry — and froze
  // the wording at process start. Now it is read the first time the schema is
  // actually built.
  get inputSchema() {
    return z
      .object({
        query: z
          .string()
          .min(2)
          .max(200)
          .describe(
            isEmbeddingConfigured()
              ? "Describe what you are looking for in your own words — the query is matched semantically, so natural phrasing works better than exact keywords."
              : "Key words likely to appear in the document, without question words or prepositions. This is a keyword search, not a semantic one: any word matches by its beginning, so use the terms the document itself would use.",
          ),
        limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
      })
      .strict();
  },
  outputSchema: z.custom<SearchDocumentsOutput>(),

  async execute(ctx, input) {
    return searchDocuments(ctx, input);
  },
};
