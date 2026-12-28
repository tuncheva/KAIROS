/**
 * Client-side limits for one model (spec §13.1): requests and input tokens per
 * minute, and requests per day.
 *
 * Gemini's free tier counts RPM, TPM (input) and RPD per project, and resets
 * the day at midnight Pacific time. The minute limits are a sliding window over
 * the calls of the last 60 s; a call waits until it fits, and the wait is
 * returned so it can be taken out of the measured latency (M3). The day count
 * lives in `quota.json` in the run folder, keyed by Pacific date and model, so
 * it survives a restart and `--resume` the next day starts from zero.
 *
 * Time here is the real clock: the experiment fakes `Date` for the fixture, so
 * this module reads `performance.timeOrigin + performance.now()`.
 */

import fs from "node:fs";

export interface ThrottleOptions {
  model: string;
  rpm: number;
  /** Input tokens per minute; estimated from the request size. */
  tpm: number;
  /** Requests per day; null = no daily limit (dry runs, probes). */
  rpd: number | null;
  /** Share of `rpd` at which the run stops, leaving room for probes. Default 0.95. */
  stopAt?: number;
  /** `quota.json` of the run folder; absent = in memory only. */
  quotaFile?: string;
  /** Injected for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface QuotaFile {
  /** Pacific date → model → calls. */
  days: Record<string, Record<string, number>>;
}

const WINDOW_MS = 60_000;

export function realNow(): number {
  return performance.timeOrigin + performance.now();
}

/** The date in Pacific time, when Gemini's daily quota resets. */
export function pacificDay(epochMs: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(epochMs));
}

/** The next Pacific midnight after `epochMs`, as an ISO string (for the resume message). */
export function nextPacificMidnight(epochMs: number): string {
  const today = pacificDay(epochMs);
  let t = epochMs;
  // Step forward in hours until the Pacific date changes, then back to the minute.
  while (pacificDay(t) === today) t += 60 * 60 * 1000;
  t -= 60 * 60 * 1000;
  while (pacificDay(t) === today) t += 60 * 1000;
  return new Date(t).toISOString();
}

/** A rough input-token count for TPM: four bytes a token. */
export function estimateTokens(body: string): number {
  return Math.ceil(Buffer.byteLength(body, "utf8") / 4);
}

export class Throttle {
  private readonly window: Array<{ at: number; tokens: number }> = [];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private quota: QuotaFile = { days: {} };

  constructor(private readonly opts: ThrottleOptions) {
    this.now = opts.now ?? realNow;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    if (opts.quotaFile && fs.existsSync(opts.quotaFile)) {
      this.quota = JSON.parse(fs.readFileSync(opts.quotaFile, "utf8")) as QuotaFile;
    }
  }

  /** Wait until a call of `tokens` input tokens fits the minute limits. Returns the wait in ms. */
  async acquire(tokens: number): Promise<number> {
    let waited = 0;
    for (;;) {
      const now = this.now();
      while (this.window.length > 0 && now - this.window[0]!.at >= WINDOW_MS) this.window.shift();
      const used = this.window.reduce((s, w) => s + w.tokens, 0);
      const fitsRequests = this.window.length < this.opts.rpm;
      // A call larger than the whole budget still goes, alone in its window.
      const fitsTokens = used + tokens <= this.opts.tpm || this.window.length === 0;
      if (fitsRequests && fitsTokens) {
        this.window.push({ at: now, tokens });
        return waited;
      }
      const oldest = this.window[0]!;
      const delay = Math.max(1, oldest.at + WINDOW_MS - now);
      await this.sleep(delay);
      waited += delay;
    }
  }

  /** Count one call against today's quota and persist it. */
  countCall(): void {
    const day = pacificDay(this.now());
    const models = (this.quota.days[day] ??= {});
    models[this.opts.model] = (models[this.opts.model] ?? 0) + 1;
    if (this.opts.quotaFile) {
      fs.writeFileSync(this.opts.quotaFile, `${JSON.stringify(this.quota, null, 2)}\n`);
    }
  }

  /** Calls counted today for this model. */
  usedToday(): number {
    return this.quota.days[pacificDay(this.now())]?.[this.opts.model] ?? 0;
  }

  /** True once today's calls reach `stopAt` of the daily limit: the run stops cleanly (exit 75). */
  dailyLimitReached(): boolean {
    if (this.opts.rpd === null) return false;
    return this.usedToday() >= Math.floor(this.opts.rpd * (this.opts.stopAt ?? 0.95));
  }

  /** The waits a backed-off retry would take: Retry-After or 60 s, doubling to 15 min. */
  static backoffMs(attempt: number, retryAfter?: string): number {
    const header = retryAfter ? Number(retryAfter) : NaN;
    if (Number.isFinite(header) && header > 0) return Math.min(header * 1000, 15 * 60_000);
    return Math.min(60_000 * 2 ** Math.max(0, attempt - 1), 15 * 60_000);
  }
}
