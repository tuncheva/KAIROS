/**
 * Which language-model providers this installation sends data to, and which
 * models it asks for — read from the same configuration the model client uses.
 *
 * The provider is an environment setting (`LLM_PROVIDER` and the variables in
 * `~/server/llm/core/providers`), not a constant, so the privacy policy and the
 * About page cannot name it in prose and stay right. They name what this
 * function resolves instead: a different `.env` gets a different, still
 * accurate, page.
 *
 * Providers are recognised by host rather than by preset name, so a preset that
 * is renamed, added or removed does not change what the pages say about the host
 * a request actually goes to. An unknown host is named as itself.
 */

import { resolveLlmConfig, type LlmEnvSource } from "~/server/llm/core/providers";

export interface AiProcessor {
  /** The company that runs the endpoint, or the bare host when unknown. */
  name: string;
  /** The product the requests go to, when known. */
  service: string | null;
  host: string;
  /**
   * False only where the provider says it processes the requests inside the
   * European Economic Area. Unknown counts as "may leave", which is the claim
   * that cannot be wrong.
   */
  mayLeaveEea: boolean;
  /** The provider's own terms for this API, when known. */
  termsUrl: string | null;
}

/**
 * The hosts the presets point at. Locations and terms are the providers' own
 * statements, as collected in the provider research under docs/ (checked
 * 2026-12-26). Scaleway is the one that states EU-only processing (Paris);
 * anything not established there is left null or counted as "may leave".
 */
const KNOWN_HOSTS: Record<string, Omit<AiProcessor, "host">> = {
  "generativelanguage.googleapis.com": {
    name: "Google",
    service: "Gemini API",
    mayLeaveEea: true,
    termsUrl: "https://ai.google.dev/gemini-api/terms",
  },
  "api.scaleway.ai": {
    name: "Scaleway",
    service: "Generative APIs",
    mayLeaveEea: false,
    termsUrl: "https://www.scaleway.com/en/docs/generative-apis/reference-content/data-privacy/",
  },
  "integrate.api.nvidia.com": {
    name: "NVIDIA",
    service: "NIM",
    mayLeaveEea: true,
    termsUrl: null,
  },
  "api.deepseek.com": {
    name: "DeepSeek",
    service: "DeepSeek API",
    mayLeaveEea: true,
    termsUrl: null,
  },
  "chat.velocity.online": {
    name: "Velocity",
    service: null,
    mayLeaveEea: true,
    termsUrl: null,
  },
};

/** The processor behind a base URL, or null for an empty or malformed one. */
export function aiProcessorForUrl(url: string | null | undefined): AiProcessor | null {
  if (!url) return null;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host) return null;
  const known = KNOWN_HOSTS[host];
  return known
    ? { host, ...known }
    : { host, name: host, service: null, mayLeaveEea: true, termsUrl: null };
}

export interface AiSetup {
  /** The primary lane: who answers chat turns, with which models. */
  chat: { processor: AiProcessor; models: string[]; fastModel: string | null } | null;
  /** The second provider, tried only after every primary model failed. */
  backup: { processor: AiProcessor; models: string[] } | null;
  /** Who computes the embeddings for semantic search, with which model. */
  embeddings: { processor: AiProcessor; model: string } | null;
  /**
   * The configuration could not be resolved (an unknown preset name). The
   * model client fails the same way, so no request leaves; the pages say the
   * provider could not be determined rather than guess.
   */
  unreadable: boolean;
}

function text(source: LlmEnvSource, key: string): string | undefined {
  const raw = source[key];
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/**
 * Resolve the providers from an environment. A lane counts only with both a
 * base URL and a key, which is when the model client would send anything.
 */
export function aiSetupFromEnv(source: LlmEnvSource): AiSetup {
  let resolved: ReturnType<typeof resolveLlmConfig>;
  try {
    resolved = resolveLlmConfig(source);
  } catch {
    return { chat: null, backup: null, embeddings: null, unreadable: true };
  }

  const chatProcessor =
    resolved.baseUrl && resolved.apiKey ? aiProcessorForUrl(resolved.baseUrl) : null;
  const chat =
    chatProcessor && resolved.models.length > 0
      ? { processor: chatProcessor, models: resolved.models, fastModel: resolved.fastModel }
      : null;

  const backupProcessor = resolved.backup ? aiProcessorForUrl(resolved.backup.baseUrl) : null;
  const backup =
    resolved.backup && backupProcessor
      ? { processor: backupProcessor, models: resolved.backup.models }
      : null;

  // Mirrors `getEmbeddingConfig` in ~/server/llm/core/embeddings: off without a
  // model, and on the chat endpoint unless a dedicated one is set.
  const embeddingModel = text(source, "LLM_EMBEDDING_MODEL");
  const embeddingUrl = text(source, "LLM_EMBEDDING_BASE_URL") ?? resolved.baseUrl;
  const embeddingKey = text(source, "LLM_EMBEDDING_API_KEY") ?? resolved.apiKey;
  const embeddingProcessor =
    embeddingModel && embeddingKey ? aiProcessorForUrl(embeddingUrl) : null;
  const embeddings =
    embeddingModel && embeddingProcessor
      ? { processor: embeddingProcessor, model: embeddingModel }
      : null;

  return { chat, backup, embeddings, unreadable: false };
}

/** The providers of this deployment. */
export function currentAiSetup(): AiSetup {
  return aiSetupFromEnv(process.env as LlmEnvSource);
}

/** Every distinct processor in a setup, chat first. */
export function aiProcessors(setup: AiSetup): AiProcessor[] {
  const seen = new Map<string, AiProcessor>();
  for (const p of [setup.chat?.processor, setup.backup?.processor, setup.embeddings?.processor]) {
    if (p && !seen.has(p.host)) seen.set(p.host, p);
  }
  return [...seen.values()];
}
