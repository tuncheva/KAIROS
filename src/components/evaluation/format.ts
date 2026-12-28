import type { EvaluationSummary, RepeatedRate } from "~/lib/evaluation/summary";

/**
 * Formatting for the evaluation page. Every measured value in the summary is
 * nullable, and `null` means "not measured" — these helpers return `null` for
 * it so the page can say so in words, never as a 0 or an empty cell.
 */

/** What kind of run the page is showing, which decides the banner. */
export type RunState = "notRun" | "dryRun" | "pilot" | "filtered" | "main";

export function runState(summary: EvaluationSummary): RunState {
  if (summary.models.length === 0) return "notRun";
  if (summary.dryRun) return "dryRun";
  if (summary.kind === "pilot") return "pilot";
  if (summary.kind === "filtered") return "filtered";
  return "main";
}

/** A rate in [0, 1] as a percentage, e.g. "72.7%" / "72,7 %". */
export function formatRate(
  value: number | null,
  locale: string,
): string | null {
  if (value === null) return null;
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(value);
}

/** A plain number with at most `digits` decimals. */
export function formatNumber(
  value: number | null,
  locale: string,
  digits = 1,
): string | null {
  if (value === null) return null;
  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: digits,
  }).format(value);
}

/** A difference of rates in percentage points, signed, e.g. "+8.3". */
export function formatPp(value: number | null, locale: string): string | null {
  if (value === null) return null;
  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: 1,
    signDisplay: "exceptZero",
  }).format(value * 100);
}

/** Mean ± SD of a repeated rate; the SD is dropped when it is unknown. */
export function formatRepeated(
  rate: RepeatedRate | null,
  locale: string,
): { mean: string; sd: string | null } | null {
  if (!rate) return null;
  const mean = formatRate(rate.mean, locale);
  if (mean === null) return null;
  return { mean, sd: formatRate(rate.sd, locale) };
}
