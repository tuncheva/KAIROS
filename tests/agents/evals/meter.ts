/**
 * Counting model calls and tokens per turn.
 *
 * The tool loop reports its own usage, but a turn also makes calls the loop
 * never sees: the JSON repair prompt, each specialist's draft and its repairs.
 * Every completion, streamed or not, logs one `completion` line from the
 * model client with its purpose, the model that served it and its tokens. The
 * live eval routes those lines here (see the logger mock in
 * `compare.live.test.ts`), and `AsyncLocalStorage` attributes each one to the
 * turn it belongs to, so concurrent cases do not count each other's calls.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export interface MeterReading {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  /** Calls by purpose label, e.g. `a1.loop`, `a2.draft`, `jsonRepair`. */
  byPurpose: Record<string, number>;
  /** Every model name the provider reported serving, deduplicated. */
  servedModels: string[];
}

const storage = new AsyncLocalStorage<MeterReading>();

export function emptyReading(): MeterReading {
  return {
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    byPurpose: {},
    servedModels: [],
  };
}

const num = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;

/** Feed one log line. Anything but a completion, or outside a metered turn, is ignored. */
export function recordLogLine(
  message: string,
  context: Record<string, unknown> | undefined,
): void {
  if (message !== "completion" && message !== "completion (stream)") return;
  const reading = storage.getStore();
  if (!reading || !context) return;
  reading.calls += 1;
  reading.promptTokens += num(context.promptTokens);
  reading.completionTokens += num(context.completionTokens);
  // The tool loop numbers its steps (`a1.draft#2`); one label per purpose.
  const purpose =
    typeof context.purpose === "string"
      ? context.purpose.replace(/#\d+$/, "")
      : "unspecified";
  reading.byPurpose[purpose] = (reading.byPurpose[purpose] ?? 0) + 1;
  if (
    typeof context.model === "string" &&
    !reading.servedModels.includes(context.model)
  ) {
    reading.servedModels.push(context.model);
  }
}

/**
 * Run `fn` and count the completions it makes. Never throws: a failure comes
 * back as `error`, with whatever was counted before it.
 */
export async function metered<T>(
  fn: () => Promise<T>,
): Promise<
  | { result: T; meter: MeterReading; error?: undefined }
  | { result: undefined; meter: MeterReading; error: string }
> {
  const reading = emptyReading();
  try {
    const result = await storage.run(reading, fn);
    return { result, meter: reading };
  } catch (err) {
    return {
      result: undefined,
      meter: reading,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
