import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";

/**
 * An optional string where a blank value means "unset" rather than "set to
 * nothing".
 *
 * `z.string().optional()` accepts `""`, so `STRIPE_PRICE_TEAM_ANNUAL=` — a
 * declared-but-empty line, which is how half of `.env` files record "we haven't
 * filled this in yet" — parsed as a present value. Downstream that is worse than
 * being unset: `priceIdFor` returned `""`, `isPlanPurchasable` saw a non-null
 * value and rendered a buy button, and checkout then failed at Stripe.
 *
 * Collapsing to `undefined` rather than rejecting, because these variables are
 * optional by design — the billing surface is built to degrade to "unavailable",
 * and a blank line should not be the one thing that stops the app booting.
 */
const blankAsUnset = () =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().min(1).optional(),
  );

/**
 * The example secrets `.env.example` used to ship. They are in a public
 * repository and long enough for the 32-character floor, so a copied example
 * file booted with a session secret anyone could use to forge sign-ins, and a
 * ws secret that opens the internal routes. `pnpm bootstrap` generates real ones.
 */
const EXAMPLE_SECRETS = [/^your-secret-key-here/, /^change-me-to-a-random-string/];

/** A shared secret: at least 32 characters, and not a published example value. */
const secret = () =>
  z
    .string()
    .min(32)
    .refine((value) => !EXAMPLE_SECRETS.some((re) => re.test(value)), {
      message: "is the public example value from .env.example; generate one with `pnpm bootstrap`",
    });

export const env = createEnv({

  server: {
    // ---------------------------------------------------------------------
    // Required. These were all `.optional()`, which defeated the point of
    // validating: a deploy missing its auth secret or database URL booted
    // successfully and failed later in confusing ways — the DB layer silently
    // substituted a hardcoded localhost connection string. Fail fast instead.
    //
    // Set SKIP_ENV_VALIDATION=1 for lint/typecheck/CI steps that don't need a
    // real environment.
    // ---------------------------------------------------------------------

    // 32-char floor mirrors the check ws-server already enforced on its own
    // secret; a short secret weakens JWT and cookie signing.
    AUTH_SECRET: secret(),

    /**
     * Public origin Auth.js builds the OAuth redirect_uri and cookies from, e.g.
     * `https://kairos.example.com`. Unset in production it defaults to
     * NEXT_PUBLIC_APP_URL (see `~/server/auth/publicOrigin`); unset in
     * development it is taken from each request.
     */
    AUTH_URL: z.string().url().optional(),
    DATABASE_URL: z.string().url(),
    WS_SECRET: secret(),

    // ---------------------------------------------------------------------
    // Optional: these features degrade cleanly when unset.
    // ---------------------------------------------------------------------

    /**
     * Migration connection (drizzle.config.ts, the db scripts), for a pooled
     * DATABASE_URL that cannot run DDL. A local database needs none. Declared
     * so a copied `<ref>` placeholder fails here instead of in a migration.
     */
    DATABASE_DIRECT_URL: z.string().url().optional(),
    /**
     * UploadThing, read by the library itself: project and chat attachments.
     * Unset, an upload fails when it is attempted; nothing else needs it.
     */
    UPLOADTHING_TOKEN: blankAsUnset(),

    AUTH_DISCORD_ID: z.string().optional(),
    AUTH_DISCORD_SECRET: z.string().optional(),
    AUTH_GOOGLE_ID: z.string().optional(),
    AUTH_GOOGLE_SECRET: z.string().optional(),
    AUTH_MICROSOFT_ID: z.string().optional(),
    AUTH_MICROSOFT_SECRET: z.string().optional(),

    // LLM Agent System (any OpenAI-compatible /chat/completions endpoint).
    //
    // Optional so the app still boots with the AI disabled. Without a key (or
    // with the example one) every agent call fails, the chat says the assistant
    // is not set up (`integration.aiStatus`), and the server log names the
    // missing variable.
    /**
     * Named provider preset from `src/server/llm/core/providers.ts`, supplying
     * the base URL, model chain and which key variable to read. Lets one `.env`
     * hold every machine's provider at once and switch with a single line.
     * Unset = configure LLM_BASE_URL / LLM_MODEL directly.
     *
     * Not an enum here on purpose: the preset table is the single source of
     * truth for the valid names, and duplicating it would let the two drift.
     */
    LLM_PROVIDER: z.string().optional(),
    /** Overrides the preset's base URL when set. */
    LLM_BASE_URL: z.string().url().optional(),
    /** Shared key, used when the selected provider has no key of its own. */
    LLM_API_KEY: z.string().optional(),
    // Per-provider keys, read as LLM_API_KEY_<PROVIDER> in preference to the
    // shared one. Declared so both machines' keys can sit in one .env without
    // either being the "current" value that a switch has to overwrite.
    LLM_API_KEY_GEMINI: z.string().optional(),
    LLM_API_KEY_SCALEWAY: z.string().optional(),
    LLM_API_KEY_VELOCITY: z.string().optional(),
    LLM_API_KEY_DEEPSEEK: z.string().optional(),
    /**
     * Second provider, tried after every primary model has failed — a separate
     * failure domain, unlike LLM_FALLBACK_MODEL on the same gateway. A preset
     * name from providers.ts; the LLM_BACKUP_* variables below override it.
     * Off unless it resolves to a base URL, a key and a model.
     */
    LLM_BACKUP_PROVIDER: z.string().optional(),
    LLM_BACKUP_BASE_URL: z.string().url().optional(),
    /** Never falls back to LLM_API_KEY: that key belongs to the primary host. */
    LLM_BACKUP_API_KEY: z.string().optional(),
    LLM_BACKUP_MODEL: z.string().optional(),
    LLM_BACKUP_MODEL_FAST: z.string().optional(),
    /** Overrides the preset's primary model — and, with it, its fallback. */
    LLM_MODEL: z.string().optional(),
    /** Only tried when the primary model fails retriably. Empty = no fallback. */
    LLM_FALLBACK_MODEL: z.string().optional(),
    /**
     * Cheap model for short, mechanical work — conversation titles, rolling
     * summaries, JSON repair. Unset falls back to LLM_MODEL, so tiering is an
     * optimisation rather than a requirement.
     */
    LLM_MODEL_FAST: z.string().optional(),
    LLM_EMBEDDING_MODEL: z.string().optional(),
    LLM_EMBEDDING_DIMS: z.string().optional(),
    /**
     * How a text says whether it is a question or a passage: "prefix" puts
     * Google's task prefixes in the text (gemini-embedding-2), "true" sends an
     * `input_type` field (NVIDIA/Cohere-style models), "false" neither.
     */
    LLM_EMBEDDING_INPUT_TYPE: z.enum(["true", "false", "prefix"]).optional(),
    /**
     * Optional dedicated embedding endpoint. When set, embedding calls go here
     * instead of the main LLM base URL — use when the chat provider does not
     * serve embeddings (e.g. Velocity for chat, OpenAI for text-embedding-3-small).
     */
    LLM_EMBEDDING_BASE_URL: z.string().url().optional(),
    /** API key for the embedding endpoint. Falls back to the main LLM key. */
    LLM_EMBEDDING_API_KEY: z.string().optional(),
    /**
     * Chain-of-thought budget for the strong tier, on models that expose one —
     * either as a `reasoning_effort` chat-template flag or as a top-level
     * `reasoning_effort` field. Reasoning is emitted before the first visible
     * character, so this is the main dial on how long a turn looks like it is
     * doing nothing. Unset = "medium".
     *
     * Not every model offers every rung: Kimi K3's ladder is low/high/max, and a
     * value it does not support resolves downwards to one it does. "max" is here
     * because K3 accepts it, and it is almost never what you want — it is that
     * model's *default*, which is precisely the latency this dial exists to cut.
     */
    LLM_REASONING_EFFORT: z.enum(["low", "medium", "high", "max"]).optional(),
    /** AI requests per user per rolling 24h window. */
    AI_RATE_LIMIT: z.coerce.number().int().positive().default(50),
    /**
     * Scheduled (proactive) AI runs per user per rolling 24h window. Kept
     * separate from AI_RATE_LIMIT so a daily brief can never consume budget the
     * user was going to spend on their own questions.
     */
    AI_SYSTEM_RATE_LIMIT: z.coerce.number().int().positive().default(20),

    // Email (Resend)
    RESEND_API_KEY: z.string().optional(),
    RESEND_FROM_EMAIL: z.string().optional(),

    WS_INTERNAL_URL: z.string().optional(),

    /**
     * Redis, for cross-instance rate-limit windows and socket fan-out.
     *
     * Unset the app runs single-instance with in-process fallbacks, which is the
     * default and fine for development. Set, it also needs the optional `redis`
     * and `@socket.io/redis-adapter` packages present.
     */
    REDIS_NATIVE_URL: z.string().optional(),

    /**
     * Web Push (VAPID). Unset, push is off and notifications stay in-app only.
     * Generate a pair with `pnpm dlx web-push generate-vapid-keys`; the public
     * half is `NEXT_PUBLIC_VAPID_PUBLIC_KEY`. The subject must be `mailto:` or a
     * real `https:` URL — Apple answers a localhost subject with 403 BadJwtToken.
     */
    VAPID_PRIVATE_KEY: blankAsUnset(),
    VAPID_SUBJECT: blankAsUnset(),

    /**
     * silent | error | warn | info | debug. Unset: debug in dev, info in prod.
     *
     * Declared here for validation and discoverability, but `~/server/logger`
     * deliberately reads `process.env.LOG_LEVEL` directly rather than importing
     * this module: it is not marked `server-only` and must stay usable from any
     * runtime, and a server-scoped `env` read from a client bundle throws.
     */
    LOG_LEVEL: z.enum(["silent", "error", "warn", "info", "debug"]).optional(),

    /** Any non-empty value sends CSP as report-only instead of enforcing it. */
    CSP_REPORT_ONLY: z.string().optional(),

    /**
     * Stripe.
     *
     * All optional, and the whole billing surface degrades to "unavailable"
     * rather than failing at boot when they are unset. That is not politeness —
     * it is what keeps the app runnable in development and CI without a Stripe
     * account, and what makes `isBillingConfigured()` a real question with a
     * real answer rather than an assertion that always holds.
     *
     * The consequence is that a *production* deploy missing these will run with
     * checkout disabled instead of crashing. `~/server/billing/stripe` logs a
     * warning at first use for exactly that reason.
     */
    STRIPE_SECRET_KEY: blankAsUnset(),
    /**
     * The signing secret for the webhook endpoint, from the Stripe dashboard.
     *
     * Without it the webhook route rejects every delivery. That is deliberate
     * and must never become a bypass: the route mutates subscription state
     * purely on the strength of its payload, so an unverified POST to it is a
     * free Pro subscription for anyone who can reach the URL.
     */
    STRIPE_WEBHOOK_SECRET: blankAsUnset(),

    // Price IDs, one per (plan × interval). Server-side so a test-mode id can
    // never be inlined into a client bundle and charge a real customer nothing.
    //
    // `blankAsUnset` rather than a bare optional string — see its docblock. A
    // declared-but-empty line used to render a buy button that could not check
    // out.
    STRIPE_PRICE_PRO_MONTHLY: blankAsUnset(),
    STRIPE_PRICE_PRO_ANNUAL: blankAsUnset(),
    STRIPE_PRICE_TEAM_MONTHLY: blankAsUnset(),
    STRIPE_PRICE_TEAM_ANNUAL: blankAsUnset(),

    /**
     * Whether checkout asks Stripe to calculate VAT.
     *
     * Off by default, and the default is the awkward one: selling without it
     * takes the VAT out of margin on every euro-priced subscription, so this
     * wants to be `true` in production. It defaults to `false` anyway because
     * Stripe **rejects the checkout session outright** when `automatic_tax` is
     * on and Stripe Tax is not yet active on the account — and "nobody can buy
     * anything" is a worse first day than "the tax is wrong".
     *
     * Turn it on once Stripe Tax reports `active` with an origin registration,
     * which is a dashboard step this code cannot perform or detect cheaply. The
     * checkout mutation logs a warning while it is off, so the reminder lives
     * somewhere other than a comment.
     */
    STRIPE_AUTOMATIC_TAX: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),

    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
  },

  client: {
    NEXT_PUBLIC_WS_URL: z.string().optional(),
    // Declared here rather than under `server`: the NEXT_PUBLIC_ prefix means
    // Next inlines it into the client bundle, so validating it as a server-only
    // variable was checking it in the wrong scope. Client vars stay readable on
    // the server, so existing server-side reads are unaffected.
    NEXT_PUBLIC_APP_URL: z.string().url().optional(),
    NEXT_PUBLIC_VAPID_PUBLIC_KEY: blankAsUnset(),
  },


  runtimeEnv: {
    AUTH_SECRET: process.env.AUTH_SECRET,
    AUTH_URL: process.env.AUTH_URL,
    AUTH_DISCORD_ID: process.env.AUTH_DISCORD_ID,
    AUTH_DISCORD_SECRET: process.env.AUTH_DISCORD_SECRET,
    AUTH_GOOGLE_ID: process.env.AUTH_GOOGLE_ID,
    AUTH_GOOGLE_SECRET: process.env.AUTH_GOOGLE_SECRET,
    AUTH_MICROSOFT_ID: process.env.AUTH_MICROSOFT_ID,
    AUTH_MICROSOFT_SECRET: process.env.AUTH_MICROSOFT_SECRET,
    DATABASE_URL: process.env.DATABASE_URL,
    DATABASE_DIRECT_URL: process.env.DATABASE_DIRECT_URL,
    UPLOADTHING_TOKEN: process.env.UPLOADTHING_TOKEN,

    LLM_PROVIDER: process.env.LLM_PROVIDER,
    LLM_BASE_URL: process.env.LLM_BASE_URL,
    LLM_API_KEY: process.env.LLM_API_KEY,
    LLM_API_KEY_GEMINI: process.env.LLM_API_KEY_GEMINI,
    LLM_API_KEY_SCALEWAY: process.env.LLM_API_KEY_SCALEWAY,
    LLM_API_KEY_VELOCITY: process.env.LLM_API_KEY_VELOCITY,
    LLM_API_KEY_DEEPSEEK: process.env.LLM_API_KEY_DEEPSEEK,
    LLM_BACKUP_PROVIDER: process.env.LLM_BACKUP_PROVIDER,
    LLM_BACKUP_BASE_URL: process.env.LLM_BACKUP_BASE_URL,
    LLM_BACKUP_API_KEY: process.env.LLM_BACKUP_API_KEY,
    LLM_BACKUP_MODEL: process.env.LLM_BACKUP_MODEL,
    LLM_BACKUP_MODEL_FAST: process.env.LLM_BACKUP_MODEL_FAST,
    LLM_MODEL: process.env.LLM_MODEL,
    LLM_FALLBACK_MODEL: process.env.LLM_FALLBACK_MODEL,
    LLM_MODEL_FAST: process.env.LLM_MODEL_FAST,
    LLM_EMBEDDING_MODEL: process.env.LLM_EMBEDDING_MODEL,
    LLM_EMBEDDING_DIMS: process.env.LLM_EMBEDDING_DIMS,
    LLM_EMBEDDING_INPUT_TYPE: process.env.LLM_EMBEDDING_INPUT_TYPE,
    LLM_EMBEDDING_BASE_URL: process.env.LLM_EMBEDDING_BASE_URL,
    LLM_EMBEDDING_API_KEY: process.env.LLM_EMBEDDING_API_KEY,
    LLM_REASONING_EFFORT: process.env.LLM_REASONING_EFFORT,
    AI_RATE_LIMIT: process.env.AI_RATE_LIMIT,
    AI_SYSTEM_RATE_LIMIT: process.env.AI_SYSTEM_RATE_LIMIT,

    RESEND_API_KEY: process.env.RESEND_API_KEY,
    RESEND_FROM_EMAIL: process.env.RESEND_FROM_EMAIL,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,

    NODE_ENV: process.env.NODE_ENV,
    NEXT_PUBLIC_WS_URL: process.env.NEXT_PUBLIC_WS_URL,
    WS_SECRET: process.env.WS_SECRET,
    WS_INTERNAL_URL: process.env.WS_INTERNAL_URL,
    REDIS_NATIVE_URL: process.env.REDIS_NATIVE_URL,
    VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: process.env.VAPID_SUBJECT,
    NEXT_PUBLIC_VAPID_PUBLIC_KEY: process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY,
    LOG_LEVEL: process.env.LOG_LEVEL,
    CSP_REPORT_ONLY: process.env.CSP_REPORT_ONLY,

    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
    STRIPE_PRICE_PRO_MONTHLY: process.env.STRIPE_PRICE_PRO_MONTHLY,
    STRIPE_PRICE_PRO_ANNUAL: process.env.STRIPE_PRICE_PRO_ANNUAL,
    STRIPE_PRICE_TEAM_MONTHLY: process.env.STRIPE_PRICE_TEAM_MONTHLY,
    STRIPE_PRICE_TEAM_ANNUAL: process.env.STRIPE_PRICE_TEAM_ANNUAL,
    STRIPE_AUTOMATIC_TAX: process.env.STRIPE_AUTOMATIC_TAX,
  },

  skipValidation: !!process.env.SKIP_ENV_VALIDATION,
  emptyStringAsUndefined: true,
});
