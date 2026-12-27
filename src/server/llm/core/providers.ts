/**
 * Provider presets — one env var to switch which endpoint serves the agents.
 *
 * The endpoint was always env-driven, but every switch meant rewriting four
 * variables by hand and remembering which model ids that particular gateway
 * namespaces how. That is a per-machine detail: one checkout runs against an
 * office gateway, another against the Gemini API, and neither wants the
 * other's values in its `.env`.
 *
 * So both live there at once. `LLM_PROVIDER` picks one; each preset carries the
 * base URL, the model chain and the *name* of the key variable it reads, so the
 * keys sit side by side under distinct names and only the selected one is used.
 *
 * Precedence, highest first:
 *
 * 1. Explicit `LLM_BASE_URL` / `LLM_MODEL` / `LLM_FALLBACK_MODEL` /
 *    `LLM_MODEL_FAST` — a set value always wins, so a one-off experiment needs
 *    no preset and an unlisted provider needs no code change.
 * 2. The `LLM_PROVIDER` preset.
 * 3. Nothing. With `LLM_PROVIDER` unset this module is a pass-through and the
 *    raw variables behave exactly as they did before it existed.
 *
 * Keys follow the same shape: `LLM_API_KEY_<PROVIDER>` if set, else the shared
 * `LLM_API_KEY`.
 *
 * **Backup provider.** `LLM_BACKUP_PROVIDER` names a second preset that the
 * model client tries once every primary model has failed. It exists because a
 * fallback *model* on the same gateway shares that gateway's outages: on
 * 2026-10-11 NVIDIA's NIM listed eight candidate models and only one of them
 * served. A second provider is a separate failure domain. It is off by
 * default: until a second host is set up, the fallback is the preset's second
 * model on the same provider. `LLM_BACKUP_BASE_URL` /
 * `LLM_BACKUP_API_KEY` / `LLM_BACKUP_MODEL` / `LLM_BACKUP_MODEL_FAST` override
 * it the same way the primary variables do. The backup never borrows the shared
 * `LLM_API_KEY`: that key belongs to the primary, and sending it to a second
 * host would leak it for a guaranteed 401.
 *
 * Pure and dependency-free on purpose — `~/env` is server-only, and
 * `scripts/llm-probe.ts` has to resolve identically from raw `process.env` or it
 * verifies a configuration the app never sends.
 */

export const LLM_PROVIDERS = ["gemini", "scaleway", "velocity", "deepseek"] as const;

export type LlmProvider = (typeof LLM_PROVIDERS)[number];

interface ProviderPreset {
  /** No trailing slash; `/chat/completions` is appended by the caller. */
  baseUrl: string;
  model: string;
  /** Tried only when `model` fails retriably. Omit for no fallback. */
  fallbackModel?: string;
  /** Cheap tier for titles, summaries and JSON repair. */
  fastModel?: string;
  /** Env var holding this provider's key, checked before `LLM_API_KEY`. */
  keyVar: string;
}

/**
 * Model ids are namespaced per gateway — the same weights are
 * `deepseek-ai/deepseek-v4-flash` on NIM and `deepseek/deepseek-v4-flash` on
 * Velocity — which is most of what made switching by hand error-prone.
 *
 * There is no NVIDIA preset (ADR-0015): the NIM trial terms forbid personal
 * data and permit training on inputs, and every prompt carries workspace data.
 * `LLM_PROVIDER=nvidia` is refused with that reason rather than served.
 *
 * Gemini is the default (docs/research/llm-providers-2026-12.md).
 * `gemini-3.5-flash-lite` leads: $0.30 / $2.50 per million tokens and no
 * announced shutdown, where `gemini-3.8-flash`, the previous choice, doubles to
 * $1.50 / $7.50 on 2027-01-01 and gets about 20 free requests a day.
 * `gemini-3.1-flash-lite` is the fallback and the fast tier: its free quota is
 * separate (quotas are per model), and its earliest shutdown is 2027-05-07 —
 * replace it before then. The ids are unverified until `pnpm llm:probe` passes
 * with a real key.
 *
 * Scaleway (Paris; zero data retention, a data processor under GDPR) is the
 * backup provider's preset. Its host has to be allowed first, and its tool
 * calling through chat completions needs `pnpm llm:probe -- --backup`.
 */
const PRESETS: Record<LlmProvider, ProviderPreset> = {
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-3.5-flash-lite",
    fallbackModel: "gemini-3.1-flash-lite",
    fastModel: "gemini-3.1-flash-lite",
    keyVar: "LLM_API_KEY_GEMINI",
  },
  scaleway: {
    baseUrl: "https://api.scaleway.ai/v1",
    model: "gpt-oss-120b",
    fastModel: "gpt-oss-120b",
    keyVar: "LLM_API_KEY_SCALEWAY",
  },
  velocity: {
    baseUrl: "https://chat.velocity.online/api/v1",
    model: "deepseek/deepseek-v4-flash",
    fastModel: "deepseek/deepseek-v4-flash",
    keyVar: "LLM_API_KEY_VELOCITY",
  },
  deepseek: {
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    keyVar: "LLM_API_KEY_DEEPSEEK",
  },
};

/** Presets that were taken out, and why — said when one is still named. */
const REMOVED_PROVIDERS: Record<string, string> = {
  nvidia:
    "The NVIDIA preset was removed (ADR-0015): its terms forbid personal data and permit training on inputs.",
};

/** The variables this module reads. Satisfied by both `~/env` and `process.env`. */
export interface LlmEnvSource {
  LLM_PROVIDER?: string | undefined;
  LLM_BASE_URL?: string | undefined;
  LLM_API_KEY?: string | undefined;
  LLM_MODEL?: string | undefined;
  LLM_FALLBACK_MODEL?: string | undefined;
  LLM_MODEL_FAST?: string | undefined;
  /** Per-provider keys are read by name, so the shape stays open. */
  [key: string]: unknown;
}

/** One endpoint plus the models to try on it, in order. */
export interface ResolvedLlmLane {
  /** Which preset applied, or null when configured by raw variables alone. */
  provider: LlmProvider | null;
  /** Trailing slashes stripped. Empty string when unconfigured. */
  baseUrl: string;
  apiKey: string;
  /** Primary then fallback, empties dropped. */
  models: string[];
  /** Cheap tier, or null to reuse `models`. */
  fastModel: string | null;
}

export interface ResolvedLlmConfig extends ResolvedLlmLane {
  /** Second provider, tried after every primary model. Null when not fully configured. */
  backup: ResolvedLlmLane | null;
}

/** A trimmed non-empty string, or undefined — `LLM_FALLBACK_MODEL=` means "none". */
function value(source: LlmEnvSource, key: string): string | undefined {
  const raw = source[key];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * The example keys of `.env.example` and the docs.
 *
 * A copied example used to count as configured: `isLlmConfigured()` said yes,
 * every call went out with `nvapi-your-key-here`, failed with a 401 and read
 * as "temporarily unavailable" — and the embedding sweep repeated it every
 * five minutes. A placeholder is treated as no key at all.
 */
const PLACEHOLDER_KEY = /your[-_]?(?:api[-_]?)?key|key[-_]?here|^(?:sk|nvapi)-your|^change[-_]?me|^<[^>]*>$|^\.\.\.$/i;

export function isPlaceholderKey(key: string): boolean {
  return PLACEHOLDER_KEY.test(key.trim());
}

/** A key variable's value, or undefined when it is empty or an example. */
function keyValue(source: LlmEnvSource, key: string): string | undefined {
  const raw = value(source, key);
  return raw && !isPlaceholderKey(raw) ? raw : undefined;
}

/** The named preset, or null for unset. An unknown name throws rather than silently falling back. */
function selectPreset(
  source: LlmEnvSource,
  variable = "LLM_PROVIDER",
): ProviderPreset | null {
  const name = value(source, variable)?.toLowerCase();
  if (!name) return null;
  const preset = Object.hasOwn(PRESETS, name) ? PRESETS[name as LlmProvider] : undefined;
  if (!preset) {
    const removed = Object.hasOwn(REMOVED_PROVIDERS, name) ? REMOVED_PROVIDERS[name] : undefined;
    throw new Error(
      `${variable}="${name}" is not a known provider. ${removed ? `${removed} ` : ""}` +
        `Use one of ${LLM_PROVIDERS.join(", ")}, ` +
        "or unset it and set the base URL / model variables directly.",
    );
  }
  return preset;
}

/**
 * The backup lane, or null unless it has a base URL, a key and a model.
 *
 * Half-configured is treated as off rather than as an error: the backup is an
 * extra, and a missing key there must never stop the primary from serving.
 */
function resolveBackup(source: LlmEnvSource): ResolvedLlmLane | null {
  const preset = selectPreset(source, "LLM_BACKUP_PROVIDER");
  const baseUrl = value(source, "LLM_BACKUP_BASE_URL") ?? preset?.baseUrl;
  const apiKey =
    keyValue(source, "LLM_BACKUP_API_KEY") ??
    (preset ? keyValue(source, preset.keyVar) : undefined);
  const model = value(source, "LLM_BACKUP_MODEL") ?? preset?.model;
  if (!baseUrl || !apiKey || !model) return null;

  const fallback = value(source, "LLM_BACKUP_MODEL") ? undefined : preset?.fallbackModel;
  return {
    provider: preset
      ? (value(source, "LLM_BACKUP_PROVIDER")!.toLowerCase() as LlmProvider)
      : null,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    models: [model, fallback].filter((m): m is string => typeof m === "string"),
    fastModel: value(source, "LLM_BACKUP_MODEL_FAST") ?? preset?.fastModel ?? null,
  };
}

/** Resolve the effective endpoint, key and model chain. See the module comment for precedence. */
export function resolveLlmConfig(source: LlmEnvSource): ResolvedLlmConfig {
  const preset = selectPreset(source);
  const provider =
    (value(source, "LLM_PROVIDER")?.toLowerCase() as LlmProvider | undefined) ?? null;

  const baseUrl = value(source, "LLM_BASE_URL") ?? preset?.baseUrl ?? "";
  const apiKey =
    (preset ? keyValue(source, preset.keyVar) : undefined) ??
    keyValue(source, "LLM_API_KEY") ??
    "";

  const model = value(source, "LLM_MODEL") ?? preset?.model;
  // An explicit LLM_MODEL replaces the preset's chain entirely: pairing a
  // hand-picked primary with a preset fallback it was never tested against is a
  // worse default than no fallback at all.
  const fallback = value(source, "LLM_FALLBACK_MODEL")
    ?? (value(source, "LLM_MODEL") ? undefined : preset?.fallbackModel);

  return {
    provider: preset ? provider : null,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    models: [model, fallback].filter((m): m is string => typeof m === "string"),
    fastModel: value(source, "LLM_MODEL_FAST") ?? preset?.fastModel ?? null,
    backup: resolveBackup(source),
  };
}
