/**
 * API keys and webhooks.
 *
 * Its own router rather than a corner of `agent`, for the same reason billing is:
 * these are account-level integration concerns and the assistant is merely one
 * thing a key can reach.
 *
 * Everything here is gated on `entitlements.apiAccess`, checked per procedure
 * rather than once at the router. A single guard at the top reads as tidier and
 * fails open the moment somebody adds a procedure below it.
 */

import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { UTApi } from "uploadthing/server";

import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { entitlementsFor } from "~/server/billing/entitlements";
import {
  calendarConnections,
  documents,
  externalEvents,
  webhookDeliveries,
  webhooks,
} from "~/server/db/schema";
import { isGoogleCalendarConfigured } from "~/server/calendar/google";
import { syncConnection } from "~/server/calendar/sync";
import { assertProjectAccess } from "~/server/api/authz";
import {
  MAX_DOCUMENT_BYTES,
  ingestDocument,
  isSupportedDocumentType,
} from "~/server/llm/documents/ingest";
import {
  deletableUploadKey,
  parseUploadThingUrl,
  verifiedStorageKey,
} from "~/server/llm/documents/storage";
import { verifyUploadReceipt } from "~/server/llm/documents/uploadReceipt";
import { isEmbeddingConfigured } from "~/server/llm/core/embeddings";
import { isLlmConfigured, reasoningEffortSupported } from "~/server/llm/core/modelClient";
import { createLogger } from "~/server/logger";
import {
  listApiKeys,
  mintApiKey,
  revokeApiKey,
} from "~/server/api/apiKeys";
import {
  generateWebhookSecret,
  isAllowedWebhookUrl,
} from "~/server/api/webhooks";

const log = createLogger("api.integration");

/** How many live keys and webhooks one account may hold. */
const MAX_KEYS = 10;
const MAX_WEBHOOKS = 5;

// Both assertions became async when entitlements started reading the database.
// The `await` at each of the fourteen call sites is load-bearing: without it the
// promise is truthy, the `throw` happens off the request's own stack, and the
// gate passes every caller while logging an unhandled rejection. Kept as
// functions rather than folded into a procedure builder because several
// procedures check ownership first and would otherwise report "Pro feature" for
// a resource that is not the caller's.
async function assertDocuments(
  ctx: Parameters<typeof entitlementsFor>[0],
): Promise<void> {
  if (!(await entitlementsFor(ctx)).documents) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Document search is a Pro feature.",
    });
  }
}

async function assertApiAccess(
  ctx: Parameters<typeof entitlementsFor>[0],
): Promise<void> {
  if (!(await entitlementsFor(ctx)).apiAccess) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "API access is a Pro feature.",
    });
  }
}

export const integrationRouter = createTRPCRouter({
  // ---- API keys -----------------------------------------------------------

  keys: protectedProcedure.query(async ({ ctx }) => {
    await assertApiAccess(ctx);
    return listApiKeys(ctx.session.user.id);
  }),

  /**
   * Mint a key.
   *
   * The response carries the plaintext, and it is the only time it ever will —
   * nothing stores it and nothing can recover it. The client must show it once
   * and say so.
   */
  createKey: protectedProcedure
    .input(z.object({ label: z.string().trim().min(1).max(80) }))
    .mutation(async ({ ctx, input }) => {
      await assertApiAccess(ctx);

      const existing = await listApiKeys(ctx.session.user.id);
      // Revoked keys are kept for the audit trail, so the cap counts live ones.
      const live = existing.filter((k) => !k.revokedAt).length;

      if (live >= MAX_KEYS) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `You can have ${String(MAX_KEYS)} active keys. Revoke one to create another.`,
        });
      }

      const minted = await mintApiKey({
        userId: ctx.session.user.id,
        label: input.label,
      });

      return {
        id: minted.id,
        prefix: minted.prefix,
        /** Shown once. Never retrievable again. */
        plaintext: minted.plaintext,
      };
    }),

  revokeKey: protectedProcedure
    .input(z.object({ keyId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      await assertApiAccess(ctx);

      const revoked = await revokeApiKey({
        userId: ctx.session.user.id,
        keyId: input.keyId,
      });

      if (!revoked) {
        // Covers "not yours", "does not exist" and "already revoked" alike. The
        // distinctions are only useful to someone probing for key ids.
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "No active key with that id.",
        });
      }

      return { ok: true };
    }),

  // ---- Webhooks -----------------------------------------------------------

  webhooks: protectedProcedure.query(async ({ ctx }) => {
    await assertApiAccess(ctx);

    return ctx.db
      .select({
        id: webhooks.id,
        url: webhooks.url,
        events: webhooks.events,
        enabled: webhooks.enabled,
        failureCount: webhooks.failureCount,
        createdAt: webhooks.createdAt,
      })
      .from(webhooks)
      .where(eq(webhooks.userId, ctx.session.user.id))
      .orderBy(webhooks.id);
  }),

  createWebhook: protectedProcedure
    .input(
      z.object({
        url: z.string().url().max(2000),
        /** Event names, or empty for everything. */
        events: z.array(z.string().max(64)).max(20).default([]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertApiAccess(ctx);

      // Validated here as well as at delivery time. Refusing at registration is
      // what makes the rule visible to the user; the delivery-time check is what
      // makes it hold for rows that predate a tightening of the rule.
      if (!isAllowedWebhookUrl(input.url)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "That URL cannot be used. Webhooks must be HTTPS and must not point at a private or internal address.",
        });
      }

      const [{ count } = { count: 0 }] = await ctx.db
        .select({ count: sql<number>`count(*)`.mapWith(Number) })
        .from(webhooks)
        .where(eq(webhooks.userId, ctx.session.user.id));

      if (count >= MAX_WEBHOOKS) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `You can have ${String(MAX_WEBHOOKS)} webhooks. Delete one to add another.`,
        });
      }

      const secret = generateWebhookSecret();

      const [row] = await ctx.db
        .insert(webhooks)
        .values({
          userId: ctx.session.user.id,
          url: input.url,
          secret,
          events: input.events.join(","),
        })
        .returning({ id: webhooks.id });

      return {
        id: row?.id ?? null,
        /** Shown once — the receiver needs it to verify signatures. */
        secret,
      };
    }),

  updateWebhook: protectedProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        events: z.array(z.string().max(64)).max(20).optional(),
        enabled: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertApiAccess(ctx);

      const updated = await ctx.db
        .update(webhooks)
        .set({
          ...(input.events !== undefined
            ? { events: input.events.join(",") }
            : {}),
          // Re-enabling clears the failure count. The user has presumably fixed
          // the endpoint, and holding nine strikes against it would disable it
          // again on the next hiccup.
          ...(input.enabled !== undefined
            ? { enabled: input.enabled, ...(input.enabled ? { failureCount: 0 } : {}) }
            : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(webhooks.id, input.id),
            eq(webhooks.userId, ctx.session.user.id),
          ),
        )
        .returning({ id: webhooks.id });

      if (!updated.length) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Webhook not found." });
      }

      return { ok: true };
    }),

  deleteWebhook: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      await assertApiAccess(ctx);

      await ctx.db
        .delete(webhooks)
        .where(
          and(
            eq(webhooks.id, input.id),
            eq(webhooks.userId, ctx.session.user.id),
          ),
        );

      return { ok: true };
    }),

  // ---- Calendar -----------------------------------------------------------

  /**
   * The caller's calendar connection, if any.
   *
   * Never returns a token, encrypted or otherwise. What the UI needs is whether a
   * calendar is attached, which account, when it last synced and whether it is
   * currently failing — and a token in a tRPC response would end up in a browser
   * cache and a network log for no reason.
   */
  calendar: protectedProcedure.query(async ({ ctx }) => {
    const [row] = await ctx.db
      .select({
        id: calendarConnections.id,
        provider: calendarConnections.provider,
        accountEmail: calendarConnections.accountEmail,
        lastSyncedAt: calendarConnections.lastSyncedAt,
        lastError: calendarConnections.lastError,
        failureCount: calendarConnections.failureCount,
        createdAt: calendarConnections.createdAt,
      })
      .from(calendarConnections)
      .where(eq(calendarConnections.userId, ctx.session.user.id))
      .limit(1);

    const [{ count } = { count: 0 }] = row
      ? await ctx.db
          .select({ count: sql<number>`count(*)`.mapWith(Number) })
          .from(externalEvents)
          .where(eq(externalEvents.connectionId, row.id))
      : [{ count: 0 }];

    return {
      connection: row ?? null,
      eventCount: count,
      // Reported separately rather than as one `available` boolean. The two
      // reasons a Connect button would dead-end are not interchangeable: a Free
      // plan is an upgrade prompt, a missing client id is a deployment gap the
      // user can do nothing about, and collapsing them means the UI has to guess.
      entitled: (await entitlementsFor(ctx)).calendarSync,
      configured: isGoogleCalendarConfigured(),
    };
  }),

  /** Pull now, rather than waiting for the next sweep. */
  syncCalendar: protectedProcedure.mutation(async ({ ctx }) => {
    const [row] = await ctx.db
      .select({ id: calendarConnections.id })
      .from(calendarConnections)
      .where(eq(calendarConnections.userId, ctx.session.user.id))
      .limit(1);

    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "No calendar is connected.",
      });
    }

    return syncConnection(row.id);
  }),

  /**
   * Disconnect.
   *
   * Deletes the connection, which cascades to the imported events — the right
   * behaviour, because those rows are a shadow of a calendar we can no longer
   * read and would otherwise sit there going stale forever.
   *
   * It does *not* revoke the grant at Google. That needs a separate call and can
   * fail independently, and a disconnect that appeared to fail because revocation
   * timed out would leave the user unsure what state they are in. The tokens are
   * destroyed here, so the practical effect is the same.
   */
  disconnectCalendar: protectedProcedure.mutation(async ({ ctx }) => {
    await ctx.db
      .delete(calendarConnections)
      .where(eq(calendarConnections.userId, ctx.session.user.id));

    return { ok: true };
  }),

  // ---- Documents ----------------------------------------------------------

  documents: protectedProcedure.query(async ({ ctx }) => {
    await assertDocuments(ctx);

    return ctx.db
      .select({
        id: documents.id,
        filename: documents.filename,
        projectId: documents.projectId,
        status: documents.status,
        error: documents.error,
        pageCount: documents.pageCount,
        chunkCount: documents.chunkCount,
        truncated: documents.truncated,
        sizeBytes: documents.sizeBytes,
        createdAt: documents.createdAt,
      })
      .from(documents)
      .where(eq(documents.userId, ctx.session.user.id))
      .orderBy(desc(documents.createdAt));
  }),

  /**
   * Whether this server can run the AI at all.
   *
   * Without a key the chat looked ready — input, example questions, a request
   * counter — and the first message came back "temporarily unavailable", an
   * outage that would never end. The chat reads this to say plainly that the
   * assistant is not set up, and to keep the input closed. Booleans only:
   * which provider, model or variable is missing is for the server log.
   *
   * Here rather than on the agent router because `embeddingsConfigured` is
   * what decides whether documents are searchable by meaning or by words only.
   */
  aiStatus: protectedProcedure.query(() => ({
    llmConfigured: isLlmConfigured(),
    embeddingsConfigured: isEmbeddingConfigured(),
    // Whether the primary model has a dial for how hard it thinks; the
    // composer hides its effort menu when it does not.
    reasoningEffort: reasoningEffortSupported(),
  })),

  /**
   * Register an uploaded file and index it.
   *
   * Two steps rather than one because the bytes are already at the upload
   * provider by the time this is called — the client uploads directly, and this
   * records what arrived and turns it into passages.
   *
   * Indexing runs inline. It is bounded (see the caps in `ingest.ts`) and this
   * way the user learns immediately whether their file is searchable, rather than
   * watching a `pending` row and wondering. A job queue is the right answer at a
   * scale this product is not at.
   */
  addDocument: protectedProcedure
    .input(
      z
        .object({
          filename: z.string().trim().min(1).max(256),
          /**
           * The upload callback's signed receipt (`uploadReceipt.ts`). When it
           * is present the URL, size and type come from it, not from the fields
           * below, and the file is removed from storage with the document.
           */
          receipt: z.string().max(4096).optional(),
          /**
           * Without a receipt: an UploadThing file URL, nothing else. Such a
           * document is indexed but its file is never deleted from storage,
           * because nothing proves it is the caller's.
           */
          storageKey: z.string().url().max(2000).optional(),
          mimeType: z.string().max(128),
          sizeBytes: z.number().int().positive().max(MAX_DOCUMENT_BYTES),
          projectId: z.number().int().positive().nullable().default(null),
        })
        .refine((v) => v.receipt !== undefined || v.storageKey !== undefined, {
          message: "Either receipt or storageKey is required.",
        }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertDocuments(ctx);

      // Where the bytes are, decided before anything is written or fetched.
      let storageKey: string;
      let mimeType = input.mimeType;
      let sizeBytes = input.sizeBytes;
      if (input.receipt !== undefined) {
        const upload = verifyUploadReceipt(input.receipt, ctx.session.user.id);
        const file = upload ? parseUploadThingUrl(upload.url) : null;
        if (!upload || !file || file.key !== upload.key) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This upload could not be verified. Upload the file again.",
          });
        }
        storageKey = verifiedStorageKey(file);
        mimeType = upload.type || input.mimeType;
        sizeBytes = upload.size;
        if (sizeBytes > MAX_DOCUMENT_BYTES) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This file is too large to index.",
          });
        }
      } else {
        const file = parseUploadThingUrl(input.storageKey!);
        if (!file) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Only files uploaded through KAIROS can be indexed.",
          });
        }
        storageKey = file.href;
      }

      if (!isSupportedDocumentType(mimeType)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only PDF and plain-text files can be indexed.",
        });
      }

      // A document attached to a project is visible to everyone who can see that
      // project, so the caller must be able to write to it — read access would
      // let someone add a document to a project they can only look at.
      if (input.projectId !== null) {
        await assertProjectAccess(ctx, input.projectId, "write");
      }

      const [row] = await ctx.db
        .insert(documents)
        .values({
          userId: ctx.session.user.id,
          projectId: input.projectId,
          filename: input.filename,
          storageKey,
          mimeType,
          sizeBytes,
        })
        .returning({ id: documents.id });

      if (!row) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      }

      const result = await ingestDocument(row.id);

      return { id: row.id, ...result };
    }),

  /** Re-index a document — for a `failed` row whose cause has been fixed. */
  reindexDocument: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      await assertDocuments(ctx);

      const [owned] = await ctx.db
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            eq(documents.id, input.id),
            eq(documents.userId, ctx.session.user.id),
          ),
        )
        .limit(1);

      if (!owned) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Document not found." });
      }

      return ingestDocument(input.id);
    }),

  deleteDocument: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      await assertDocuments(ctx);

      // Fetch the storageKey before deleting so we can remove the file from
      // the upload provider. Ownership is checked here rather than in a
      // separate query — a missing row means either not found or not theirs.
      const [doc] = await ctx.db
        .select({ storageKey: documents.storageKey })
        .from(documents)
        .where(
          and(
            eq(documents.id, input.id),
            eq(documents.userId, ctx.session.user.id),
          ),
        )
        .limit(1);

      if (!doc) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Document not found." });
      }

      // Delete the row — chunks cascade via FK.
      await ctx.db
        .delete(documents)
        .where(
          and(
            eq(documents.id, input.id),
            eq(documents.userId, ctx.session.user.id),
          ),
        );

      // Remove the file from UploadThing — only when a receipt proved at
      // registration that this user uploaded it. A bare URL may name anyone's
      // file (an avatar, an attachment), and the management API deletes with
      // the app's own credentials. Best-effort: a failure does not undo the row
      // deletion, and an orphaned object is a storage cost, not a leak.
      const fileKey = deletableUploadKey(doc.storageKey);
      if (fileKey) {
        try {
          await new UTApi().deleteFiles([fileKey]);
        } catch (err) {
          log.warn("document file was not removed from storage", {
            documentId: input.id,
            err,
          });
        }
      }

      return { ok: true };
    }),

  /**
   * Recent delivery attempts for one webhook.
   *
   * The reason the deliveries table is not optional: without this the only answer
   * to "why did my endpoint not fire?" lives in server logs the user cannot read.
   */
  webhookDeliveries: protectedProcedure
    .input(
      z.object({
        webhookId: z.number().int().positive(),
        limit: z.number().int().min(1).max(100).default(25),
      }),
    )
    .query(async ({ ctx, input }) => {
      await assertApiAccess(ctx);

      // Ownership through the parent row, so a delivery log cannot be read by id
      // alone.
      const [owned] = await ctx.db
        .select({ id: webhooks.id })
        .from(webhooks)
        .where(
          and(
            eq(webhooks.id, input.webhookId),
            eq(webhooks.userId, ctx.session.user.id),
          ),
        )
        .limit(1);

      if (!owned) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Webhook not found." });
      }

      return ctx.db
        .select({
          id: webhookDeliveries.id,
          event: webhookDeliveries.event,
          statusCode: webhookDeliveries.statusCode,
          attempts: webhookDeliveries.attempts,
          ok: webhookDeliveries.ok,
          detail: webhookDeliveries.detail,
          createdAt: webhookDeliveries.createdAt,
        })
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.webhookId, input.webhookId))
        .orderBy(desc(webhookDeliveries.createdAt))
        .limit(input.limit);
    }),
});
