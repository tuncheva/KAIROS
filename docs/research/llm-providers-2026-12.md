# LLM providers — after the NVIDIA removal, Gemini first (December 2026)

Builds on [`llm-free-provider-research-2026-10-09.md`](../llm-free-provider-research-2026-10-09.md) and [`llm-provider-research-2026-08-21.md`](../llm-provider-research-2026-08-21.md) and does not repeat them. Two things changed the question since October: [ADR-0015](../decisions/ADR-0015-personal-data-and-llm-providers.md) removes the NVIDIA preset entirely, and the only LLM host reachable from the cloud development environment is `*.googleapis.com`.

Every claim links to the page it came from, checked 2026-12-26. Google's pages were read through search excerpts restricted to `ai.google.dev`, because the page itself could not be fetched from this environment. **Unverified** means the owning provider does not publish the figure, so it comes from a secondary source or a forum post. No request was sent to any provider: there is no key in this environment.

## TL;DR

| Lane | Pick | Why |
| --- | --- | --- |
| **Dev, primary** | **Gemini API free tier, `gemini-3.5-flash-lite`** (fallback and fast `gemini-3.1-flash-lite`; the preset in `providers.ts`) | The only reachable host. Bulgarian is on Google's official language list. Tools, streaming and embeddings on one key. For EEA developers the free quota runs under the paid data terms (no training). Flash-Lite is the only Gemini text model with a free quota reported large enough for the agent loop (15 RPM / 500 RPD, **unverified**). $0.30 / $2.50 when paid, no announced shutdown. |
| **Done in code, probe pending** | Thought signatures, system messages | Gemini 3 and 4 return a `thought_signature` with each tool call and reject the next request with **400** if it is not sent back; the client now keeps and returns it. Multiple `system` messages are reported to be collapsed by the OpenAI layer (**unverified**); for Gemini the client now sends one. Both still need `pnpm llm:probe` with a real key. |
| **Defence / demo** | Same project, **paid tier** with a project spend cap | Google's terms allow only paid services for an app made available to users in the EEA. Tier 1 needs a billing account and a $5 prepayment and caps spend at $250/month. A demo costs well under $3. |
| **Backup (other provider)** | **Scaleway Generative APIs, `gpt-oss-120b`** (needs host approval) | EU (Paris), zero data retention by default, Scaleway acts as data processor. €0.15 / €0.60. Same model family as the `gpt-oss-20b` baseline. A free alternative for development on seeded data: OpenRouter `z-ai/glm-5.3:free`, if the owner accepts it under ADR-0015 (some free-model providers may train on prompts). |
| **Embeddings** | **`gemini-embedding-2`**, 2048 dimensions | Same key. 128–3072 dimensions, so 2048 keeps the `halfvec(2048)` columns. Needs `dimensions` and task prefixes in `embeddings.ts`, and a full re-embed. |

Retired or not viable for the loop: NVIDIA NIM (ADR-0015), GitHub Models (retired 2026-07-30), Hugging Face (no free credits), Groq (8K TPM), SambaNova (20 requests/day), Cerebras (30-day trial), Cloudflare (10k neurons/day), Together (no free tier), DeepSeek first-party (PRC storage; the preset's `deepseek-chat` id was retired).

## What changed since 2026-10-09

- **Gemini Flash price doubling confirmed.** `gemini-3.8-flash` is $0.75 / $3.75 through 2026-12-31 and **$1.50 / $7.50 from 2027-01-01**. The same applies to 3.6 and 3.7 Flash ([model page](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash), [pricing](https://ai.google.dev/gemini-api/docs/pricing), [3.6](https://ai.google.dev/gemini-api/docs/models/gemini-3.6-flash)).
- **`gemini-3.1-flash-lite` has a shutdown date.** Earliest 2027-05-07, replacement `gemini-3.5-flash-lite` ([deprecations](https://ai.google.dev/gemini-api/docs/deprecations)). The current preset uses it as both fallback and fast model.
- **A Gemini 4 generation shipped.** `gemini-4-hydrogen` (2026-11-12) and `gemini-helium` (2026-12-18) are free on the free tier and $1.50 / $7.50 paid. `gemini-4-neon` ($3 / $15) and `gemini-4-carbon` ($4 / $20) are paid only. `gemini-4-argon` is deprecated: since 2026-12-15 existing projects are routed to Carbon and new projects cannot call it ([pricing](https://ai.google.dev/gemini-api/docs/pricing), [deprecations](https://ai.google.dev/gemini-api/docs/deprecations)). Forum posts say Helium replaces Hydrogen (**unverified**).
- **Caching changes on 2027-01-12.** Gemini 4 cache writes cost 1.25× the base input rate; implicit caching gets a minimum 5-minute TTL; explicit caching is not available on Gemini 4 ([caching](https://ai.google.dev/gemini-api/docs/generate-content/caching), [ZDR](https://ai.google.dev/gemini-api/docs/zdr)).
- **`gemini-embedding-2` is GA** (2026-04-22). `gemini-embedding-001` shuts down 2028-05-14. Their vector spaces are incompatible ([embeddings](https://ai.google.dev/gemini-api/docs/embeddings), [deprecations](https://ai.google.dev/gemini-api/docs/deprecations)).
- **Free-tier Gemini numbers surfaced (secondary).** Readings from 2026-09-02 and 2026-10-21 show Flash at **5 RPM / 20 RPD** and Flash-Lite at **15 RPM / 500 RPD** ([aifreeapi](https://www.aifreeapi.com/en/posts/gemini-api-rate-limits-per-tier), [imisofts](https://imisofts.com/blog/gemini-api-free-tier-limits/)). Google still publishes none ([rate limits](https://ai.google.dev/gemini-api/docs/rate-limits)).
- **Gemini paid tiers are prepaid and capped.** Tier 1 = linked billing account + $5 prepayment, $250/month cap, project-level caps available ([billing](https://ai.google.dev/gemini-api/docs/billing)).
- **DeepSeek retired `deepseek-chat` / `deepseek-reasoner`** (announced for 2026-07-24). Current ids are `deepseek-flash` and `deepseek-v4-pro` ([V4 news](https://api-docs.deepseek.com/news/news260424/), [API](https://api-docs.deepseek.com/api/create-chat-completion/)).
- **Groq's page now shows 10 RPM / 100 RPD / 8K TPM / 200K TPD** for gpt-oss and qwen3.8-27b (a mirror still shows 30 RPM / 1K RPD) ([rate limits](https://console.groq.com/docs/rate-limits)).
- **Cerebras** says it has no free tier that renews: $5 for 30 days, card required ([rate limits](https://inference-docs.cerebras.ai/support/rate-limits)).
- **OpenRouter** added a free `z-ai/glm-5.3:free` with 1M context ([model](https://openrouter.ai/z-ai/glm-5.3:free)). Limits unchanged: 20 RPM, 50 RPD, 1,000 RPD after $10 ([FAQ](https://openrouter.ai/docs/faq)).
- **Together** is prepaid, with a $15 minimum first purchase since October 2026 ([changelog](https://docs.together.ai/docs/changelog)).
- **New: BgGPT 4** (INSAIT, 2026-12-21). Bulgarian-first `BgGPT-4-Q3.8-27B` and `BgGPT-4-G4-31B`, Apache 2.0, 262K context. A free OpenAI-compatible API at `https://api.bggpt.ai/v1` "for testing, pilot projects and light workloads", key on request ([release](https://models.bggpt.ai/blog/bggpt-4-release-en/), [docs](https://models.bggpt.ai/docs/)).
- **New in this doc: Scaleway Generative APIs** as the EU-hosted lane ([privacy](https://www.scaleway.com/en/docs/generative-apis/reference-content/data-privacy/)).

## Status in the code

What the research said Gemini needs, and where it stands. "Probe" means it is
implemented but has not run against the live endpoint: there is no key in the
development environment.

1. **Thought signatures** — kept from `tool_calls[i].extra_content.google.thought_signature` and sent back ([thought signatures](https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures), [forum](https://discuss.ai.google.dev/t/openai-api-compatibility-broken-due-to-thought-signature-on-gemini-3-pro-preview/109823)). Probe.
2. **System messages** — for `gemini-*` the leading system messages are sent as one, and a later one (the page, the reply language) as a user turn marked as a system instruction ([forum](https://discuss.ai.google.dev/t/multiple-system-prompt-messages-not-supported-by-gemini-openai-compatibility/86097)). Probe.
3. **Reasoning effort** — each Gemini model has its own ladder in `modelClient.ts`; a value it does not offer resolves to the nearest cheaper rung ([3.8](https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.8), [3.5 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite)).
4. **Temperature** — not sent for Gemini 3 and later, which keep their default of 1.0 ([Gemini 3 guide](https://ai.google.dev/gemini-api/docs/gemini-3)).
5. **Embeddings** — `gemini-embedding-2` with `dimensions: 2048` and Google's task prefixes instead of `input_type` ([embeddings](https://ai.google.dev/gemini-api/docs/embeddings)). The model that wrote the vectors is recorded (`ai_embedding_state`), and a change of model clears and refills them. Whether the OpenAI layer honours `dimensions` is unverified; a wider Matryoshka vector is cut to 2048.
6. **Last tool-loop call** — the tools stay declared with `tool_choice: "none"`, so the history's tool calls never travel in a request without tools. Probe.
7. **`json_object`** — still the JSON mode the specialists use. Vertex documents it ([Vertex OpenAI](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/overview)); for the Developer API it is **unverified**. `pnpm llm:probe` and `pnpm eval:experiment -- probe` test it; a fallback to `json_schema` is to be added only if the probe fails.
8. **Quota** — a chain that runs out on 429 is reported as a spent quota (`AI_QUOTA`), not as an outage.
9. **Cache accounting** — `readUsage` reads only DeepSeek's `prompt_cache_hit_tokens`; Gemini's `prompt_tokens_details.cached_tokens` is not read yet.

## EEA and the free tier

No decision is made in the code; this is what the terms say ([terms](https://ai.google.dev/gemini-api/terms)):

- For users in the EEA, Switzerland and the UK the paid data terms apply to the unpaid quota too, so prompts are not used for training.
- But "You may use only Paid Services when making API Clients available to users in the European Economic Area". Development and the diploma defence on seeded data can use the free tier; a deployment with real users in the EEA needs the paid tier (Tier 1: billing account, $5 prepayment, $250/month cap — [billing](https://ai.google.dev/gemini-api/docs/billing)).
- The same note is in `.env.example`, beside `LLM_API_KEY_GEMINI`.

## Comparison

"Turns/day" uses the 2026-08-21 profile: ~38k input + ~4k output tokens over ~4 requests. KAIROS's daily limit counts each request, not each turn.

| Provider / model | Paid $/M in / out | Free limits | Turns/day free | Bulgarian | Trains on free input? | EEA | Reachable here |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Gemini `gemini-3.5-flash-lite`** | 0.30 / 2.50 | 15 RPM / 500 RPD (**unverified**) | ~125 | Official list | No for EEA users | Paid tier required once EEA users exist | **Yes** |
| Gemini `gemini-3.1-flash-lite` | 0.25 / 1.50 | 15 RPM / 250K TPM / 500 RPD (**unverified**) | ~125 | Official list | No for EEA users | as above; shutdown ≥ 2027-05-07 | Yes |
| Gemini `gemini-3.8-flash` | 0.75 / 3.75 → **1.50 / 7.50** on 2027-01-01 | 5 RPM / 20 RPD (**unverified**) | ~5 | Official list | No for EEA users | as above | Yes |
| Gemini `gemini-helium` | 1.50 / 7.50 | **Unverified** | ? | Official list | No for EEA users | as above; 8 days old | Yes |
| Gemini `gemma-4-31b-it` | free only | 30 RPM / 14.4K RPD / 16K TPM (forum) | few | "140+ languages" | No for EEA users | no paid lane | Yes |
| Scaleway `gpt-oss-120b` | €0.15 / €0.60 | 1M tokens once | ~24 total | Clean in the 2026-08 probe | No (ZDR) | **EU, Paris** | No |
| OpenRouter `z-ai/glm-5.3:free` | — | 20 RPM / 50 RPD; 1,000 RPD after $10 | ~12 / ~250 | Not probed | Per provider | EU routing is Business/Enterprise only (2026-10-09 doc) | No |
| BgGPT 4 API | free | Sent with the key | ? | Bulgarian-first | **Unverified** | Bulgaria (INSAIT GPUs) | No |
| DeepInfra (V4.1 Flash / Gemma 4 26B) | 0.098 / 0.294 promo; 0.07 / 0.34 | — | — | Not probed | No (zero retention, 2026-08) | US | No |
| Mistral Medium 3.5 | 1.5 / 7.5 | Not published | ? | Not listed | Opt-out | EU | No |
| Groq | 0.80 / 4.00 (qwen3.8-27b, 2026-10) | 8K TPM, 200K TPD | ~5 | — | No retention by default | — | No |
| SambaNova | — | 20 RPM / 20 RPD | ~5 | — | — | — | No |
| NVIDIA NIM | — | ~40 RPM (secondary) | hundreds | gpt-oss-20b probed | **Yes** | **Removed by ADR-0015** | No |

## 1. Gemini API — the primary

- **Models and prices** ([pricing](https://ai.google.dev/gemini-api/docs/pricing)): free tier covers 3.8/3.7/3.6 Flash, 3.5 and 3.1 Flash-Lite, Gemma 4, `gemini-4-hydrogen` and `gemini-helium`. Neon and Carbon are paid only. `gemini-3.5-flash-lite` has a 1,048,576-token context and 65,536 output tokens, and thinks at `minimal` by default ([model](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite)).
- **Bulgarian:** listed among the languages all Gemini models understand and answer in ([Google Cloud](https://cloud.google.com/vertex-ai/generative-ai/docs/models)). No public Bulgarian benchmark for Gemini was found. The in-repo probe and the A1 eval remain the deciding test.
- **OpenAI compatibility** ([openai](https://ai.google.dev/gemini-api/docs/openai)): base URL `https://generativelanguage.googleapis.com/v1beta/openai/`, `tools`, `tool_choice: "auto"`, streaming. `reasoning_effort` maps onto thinking levels and cannot be combined with `thinking_level`. Long decode is not available on this endpoint ([long decode](https://ai.google.dev/gemini-api/docs/generate-content/long-decode)). Google's Vertex documentation maps `json_object` to `application/json` and supports non-recursive `json_schema` ([Vertex OpenAI](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/overview)); for the Developer API this is **unverified**.
- **Limits:** per project, RPD resets at midnight Pacific ([rate limits](https://ai.google.dev/gemini-api/docs/rate-limits)). Free numbers are only secondary (above). Read them in AI Studio before planning the bake-off.
- **Data** ([terms](https://ai.google.dev/gemini-api/terms)): for EEA, Swiss and UK users the paid data terms apply to unpaid quota too, so prompts are not used for training. But "You may use only Paid Services when making API Clients available to users in the European Economic Area". Paid use is processed under Google's Data Processing Addendum. Abuse-monitoring logs are kept 55 days ([abuse monitoring](https://ai.google.dev/gemini-api/docs/usage-policies), [logs](https://ai.google.dev/gemini-api/docs/logs-policy)). Zero data retention needs Vertex AI or an approved exception ([ZDR](https://ai.google.dev/gemini-api/docs/zdr)). Bulgaria is a supported region ([regions](https://ai.google.dev/gemini-api/docs/available-regions)).
- **Billing:** Tier 1 needs a billing account and a $5 prepayment, caps spend at $250/month and supports project caps ([billing](https://ai.google.dev/gemini-api/docs/billing)).

## 2. Embeddings — `gemini-embedding-2`

- Free on the free tier; $0.20 per M text tokens paid. 8,192 input tokens. 128–3072 dimensions (768/1536/3072 recommended; shorter vectors are normalised automatically). Task instructions go in the text, not in `task_type` ([embeddings](https://ai.google.dev/gemini-api/docs/embeddings), [model](https://ai.google.dev/gemini-api/docs/models/gemini-embedding-2)).
- Callable through `client.embeddings.create` on the OpenAI endpoint ([openai](https://ai.google.dev/gemini-api/docs/openai)). Whether `dimensions` and array input are honoured there is **unverified**.
- EU alternative: Scaleway `qwen3-embedding-8b`, Matryoshka 32–4096 dimensions, €0.10 per M ([models](https://www.scaleway.com/en/docs/generative-apis/reference-content/supported-models/)).

## 3. Scaleway Generative APIs — the EU backup

- `https://api.scaleway.ai/v1`, Bearer key ([chat API](https://www.scaleway.com/en/docs/generative-apis/api-cli/using-chat-api/)). `gpt-oss-120b` supports structured output, function calling and parallel tool calls, with reasoning effort low/medium/high ([models](https://www.scaleway.com/en/docs/generative-apis/reference-content/supported-models/)). `tool_choice` takes none/auto/required ([reference](https://www.scaleway.com/en/developers/api/generative-apis/chat-completions)). Scaleway recommends the Responses API for gpt-oss-120b tool calling ([compatibility](https://www.scaleway.com/en/docs/managed-inference/reference-content/openai-compatibility/)), so chat-completions tool calling needs a probe.
- Prices: gpt-oss-120b €0.15 / €0.60, gemma-4-26b-a4b-it €0.25 / €0.50, qwen3.6-35b-a3b €0.25 / €1.50 ([pricing](https://www.scaleway.com/en/pricing/model-as-a-service/)). 1M free tokens ([FAQ](https://www.scaleway.com/en/docs/generative-apis/faq/)). 300 RPM / 200k TPM for gpt-oss-120b with a validated payment method ([quotas](https://www.scaleway.com/en/docs/organizations-and-projects/additional-content/organization-quotas/)).
- Data: zero retention by default, no training, Scaleway is the data processor, hosted in Paris. Requests that error or look abusive can be kept up to two weeks ([privacy](https://www.scaleway.com/en/docs/generative-apis/reference-content/data-privacy/)).

## 4. Others, briefly

- **OpenRouter:** 20 RPM; 50 RPD, or 1,000 RPD once $10 of credits were bought; failed calls count ([FAQ](https://openrouter.ai/docs/faq)). The most-used free models are Nemotron variants, the family that code-switched in the 2026-08 Bulgarian probe ([free models](https://openrouter.ai/collections/free-models)).
- **BgGPT 4:** see "What changed". Tool support through the API, limits and data terms are not published; limits come with the key ([terms](https://bggpt.ai/terms)). Worth a Bulgarian probe for the thesis even if it never becomes a lane.
- **Mistral:** Free mode has the lowest, unpublished limits; tiers rise with billing ([help](https://help.mistral.ai/en/articles/698531-why-am-i-hitting-api-rate-limits-and-how-do-i-increase-them)). Training opt-out exists ([help](https://help.mistral.ai/en/articles/455207-can-i-opt-out-of-my-input-or-output-data-being-used-for-training)). Medium 3.5 is $1.5 / $7.5 ([news](https://mistral.ai/news/vibe-remote-agents-mistral-medium-3-5/)).
- **DeepSeek:** $0.15 / $0.60 off-peak cache-miss ([pricing](https://api-docs.deepseek.com/quick_start/pricing/)); still ruled out by PRC storage (2026-08-21 doc).
- **SambaNova:** 20 RPM / 20 RPD / 200K TPD free ([rate limits](https://docs.sambanova.ai/docs/en/models/rate-limits)).
- **Cloudflare:** 10,000 neurons/day; some models now Workers Paid only ([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), [changelog](https://developers.cloudflare.com/changelog/product/workers-ai/)).
- **Hugging Face:** free users get no credits; PRO $2/month ([pricing](https://huggingface.co/docs/inference-providers/pricing.md)).
- **GitHub Models:** fully retired 2026-07-30 ([docs](https://docs.github.com/en/github-models)).
- **Vertex AI:** EU regions and ZDR, under `*.googleapis.com`, but its OpenAI endpoint takes a one-hour OAuth token rather than an API key ([auth](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/auth-and-credentials)). A launch option only with a token-refresh change in the client.

## Cost at launch

Assumptions: a typical turn of 38,000 input + 4,100 output tokens, no caching, one fast call per turn (2,000 + 300 tokens), 5 turns per active user per working day, 22 working days.

| Scenario | Turns/month | `gemini-3.5-flash-lite` | `gemini-helium` | Scaleway `gpt-oss-120b` |
| --- | --- | --- | --- | --- |
| Pilot, 30 active users | 3,300 | ~$76 | ~$294 | ~€29 |
| Launch, 200 active users | 22,000 | ~$506 | ~$1,960 | ~€190 |
| One heavy Pro user (200 counted requests/day × 30, no fast calls) | ~1,500 | ~$33 | ~$132 | ~€12 |

The harness plan measured ~8,600 tokens per turn ([harness plan](../agents/harness-plan-2026-11-09.md)); if that holds, divide by 4–5. The launch scenario exceeds Tier 1's $250 cap.

## Next steps (need a key)

1. `pnpm llm:probe` with a real Gemini key on `gemini-3.5-flash-lite` and `gemini-helium`: tool calls with thought signatures, one system message, `tool_choice: "none"`, `json_object`, embeddings at 2048.
2. Read the real free limits in AI Studio for both models.
3. Run the A1 eval (n ≥ 3) on both and compare with the `gpt-oss-20b` 72.7 % baseline, particularly `tasks.bulgarian`.
4. Decide ADR-0016 (budget) and whether to approve `api.scaleway.ai` for the backup lane.

## Sources

Checked 2026-12-26. The status section was written on 2026-12-28 against the code.

- Gemini API: [pricing](https://ai.google.dev/gemini-api/docs/pricing) · [3.8 Flash](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash) · [what's new 3.8](https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.8) · [3.6 Flash](https://ai.google.dev/gemini-api/docs/models/gemini-3.6-flash) · [3.5 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite) · [3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite) · [deprecations](https://ai.google.dev/gemini-api/docs/deprecations) · [choosing a model](https://ai.google.dev/gemini-api/docs/choosing-a-model) · [plans](https://ai.google.dev/gemini-api/docs/google-ai-plans) · [tokens](https://ai.google.dev/gemini-api/docs/tokens) · [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits) · [billing](https://ai.google.dev/gemini-api/docs/billing) · [OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai) · [thought signatures](https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures) · [function calling](https://ai.google.dev/gemini-api/docs/function-calling) · [Gemini 3 guide](https://ai.google.dev/gemini-api/docs/gemini-3) · [troubleshooting](https://ai.google.dev/gemini-api/docs/troubleshooting) · [long decode](https://ai.google.dev/gemini-api/docs/generate-content/long-decode) · [caching](https://ai.google.dev/gemini-api/docs/generate-content/caching) · [embeddings](https://ai.google.dev/gemini-api/docs/embeddings) · [Embedding 2](https://ai.google.dev/gemini-api/docs/models/gemini-embedding-2) · [terms](https://ai.google.dev/gemini-api/terms) · [abuse monitoring](https://ai.google.dev/gemini-api/docs/usage-policies) · [logs](https://ai.google.dev/gemini-api/docs/logs-policy) · [ZDR](https://ai.google.dev/gemini-api/docs/zdr) · [regions](https://ai.google.dev/gemini-api/docs/available-regions) · [Gemma on Gemini API](https://ai.google.dev/gemma/docs/core/gemma_on_gemini_api)
- Google Cloud: [language support](https://cloud.google.com/vertex-ai/generative-ai/docs/models) · [Vertex OpenAI overview](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/overview) · [Vertex auth](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/auth-and-credentials)
- Forums and secondary (unverified figures): [thought signature in `extra_content`](https://discuss.ai.google.dev/t/openai-api-compatibility-broken-due-to-thought-signature-on-gemini-3-pro-preview/109823) · [multiple system messages](https://discuss.ai.google.dev/t/multiple-system-prompt-messages-not-supported-by-gemini-openai-compatibility/86097) · [3.1 Flash-Lite free quota](https://discuss.ai.google.dev/t/gemini-3-1-flash-lite-free-tier-stable-api-and-quota-enforcement-clarification/211324) · [Gemma limits](https://discuss.ai.google.dev/t/gemma-token-limits-change/174816) · [task_type via OpenAI](https://discuss.ai.google.dev/t/use-task-type-when-generating-embeddings-with-openai-library/74906) · [aifreeapi](https://www.aifreeapi.com/en/posts/gemini-api-rate-limits-per-tier) · [imisofts](https://imisofts.com/blog/gemini-api-free-tier-limits/) · [NVIDIA free tier](https://klymentiev.com/blog/nvidia-nim-free-credits)
- Scaleway: [FAQ](https://www.scaleway.com/en/docs/generative-apis/faq/) · [pricing](https://www.scaleway.com/en/pricing/model-as-a-service/) · [supported models](https://www.scaleway.com/en/docs/generative-apis/reference-content/supported-models/) · [chat API](https://www.scaleway.com/en/docs/generative-apis/api-cli/using-chat-api/) · [chat reference](https://www.scaleway.com/en/developers/api/generative-apis/chat-completions) · [OpenAI compatibility](https://www.scaleway.com/en/docs/managed-inference/reference-content/openai-compatibility/) · [privacy](https://www.scaleway.com/en/docs/generative-apis/reference-content/data-privacy/) · [quotas](https://www.scaleway.com/en/docs/organizations-and-projects/additional-content/organization-quotas/)
- BgGPT: [release](https://models.bggpt.ai/blog/bggpt-4-release-en/) · [API docs](https://models.bggpt.ai/docs/) · [terms](https://bggpt.ai/terms)
- OpenRouter: [FAQ](https://openrouter.ai/docs/faq) · [free models](https://openrouter.ai/collections/free-models) · [GLM 5.3 free](https://openrouter.ai/z-ai/glm-5.3:free)
- [Groq rate limits](https://console.groq.com/docs/rate-limits) · [Groq changelog](https://console.groq.com/docs/changelog) · [Cerebras rate limits](https://inference-docs.cerebras.ai/support/rate-limits) · [SambaNova rate limits](https://docs.sambanova.ai/docs/en/models/rate-limits) · [Together changelog](https://docs.together.ai/docs/changelog) · [Together Kimi K3](https://www.together.ai/models/kimi-k3) · [DeepInfra V4.1 Flash](https://deepinfra.com/blog/deepseek-v4-1-flash-pricing-guide) · [DeepInfra Gemma 4](https://deepinfra.com/blog/gemma-4-pricing-benchmarks-cost-scenarios) · [Cloudflare pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) · [Cloudflare changelog](https://developers.cloudflare.com/changelog/product/workers-ai/) · [HF pricing](https://huggingface.co/docs/inference-providers/pricing.md) · [GitHub Models](https://docs.github.com/en/github-models)
- Mistral: [rate limits](https://help.mistral.ai/en/articles/698531-why-am-i-hitting-api-rate-limits-and-how-do-i-increase-them) · [training opt-out](https://help.mistral.ai/en/articles/455207-can-i-opt-out-of-my-input-or-output-data-being-used-for-training) · [Medium 3.5](https://mistral.ai/news/vibe-remote-agents-mistral-medium-3-5/)
- DeepSeek: [pricing](https://api-docs.deepseek.com/quick_start/pricing/) · [V4 news](https://api-docs.deepseek.com/news/news260424/) · [API reference](https://api-docs.deepseek.com/api/create-chat-completion/)
