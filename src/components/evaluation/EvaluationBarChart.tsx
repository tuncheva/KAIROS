"use client";

import { useEffect, useRef } from "react";
import { Chart, type ChartConfiguration } from "chart.js";

import { ensureChartJsRegistered } from "~/components/charts/chartjs";
import {
  resolveCssVarToRgba,
  useThemeColorTick,
} from "~/components/charts/themeColors";

/**
 * A bar chart for the evaluation page, drawn with Chart.js.
 *
 * Each series keeps the colour of the system it stands for — the multi-agent
 * system purple, the single agent sky — so a filter or a missing model never
 * repaints the other one. The two brand hues pass the colour-vision and contrast
 * checks on both the light and the dark surface. The page renders the same
 * numbers as a table next to the chart, so nothing is read from colour alone.
 *
 * A `null` value is "not measured": Chart.js leaves the bar out, and the tooltip
 * of the neighbouring bars still reads. Rates are drawn on a fixed 0–100 % axis,
 * so a small difference is not blown up into a large one.
 */

export type SeriesKey = "mas" | "single" | "cases";

export interface BarSeries {
  key: SeriesKey;
  label: string;
  values: (number | null)[];
}

const SERIES_COLOR: Record<SeriesKey, { cssVar: string; fallback: string }> = {
  mas: { cssVar: "--brand-purple", fallback: "rgba(168, 85, 247, 0.9)" },
  single: { cssVar: "--brand-sky", fallback: "rgba(39, 111, 191, 0.9)" },
  cases: { cssVar: "--brand-purple", fallback: "rgba(168, 85, 247, 0.9)" },
};

export function EvaluationBarChart({
  labels,
  series,
  percent,
  ariaLabel,
  locale,
}: {
  labels: string[];
  series: BarSeries[];
  /** Values are rates in [0, 1], shown as percentages on a 0–100 % axis. */
  percent: boolean;
  ariaLabel: string;
  locale: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tick = useThemeColorTick();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    ensureChartJsRegistered();

    const ink =
      resolveCssVarToRgba("--fg-secondary", 1) ?? "rgba(100, 116, 139, 1)";
    const grid =
      resolveCssVarToRgba("--border-light", 0.6) ?? "rgba(148, 163, 184, 0.3)";
    const surface =
      resolveCssVarToRgba("--bg-primary", 1) ?? "rgba(255, 255, 255, 1)";
    const format = new Intl.NumberFormat(locale, {
      style: percent ? "percent" : "decimal",
      maximumFractionDigits: 1,
    });

    const config: ChartConfiguration<"bar", (number | null)[], string> = {
      type: "bar",
      data: {
        labels,
        datasets: series.map((s) => {
          const color =
            resolveCssVarToRgba(SERIES_COLOR[s.key].cssVar, 0.9) ??
            SERIES_COLOR[s.key].fallback;
          return {
            label: s.label,
            data: s.values,
            backgroundColor: color,
            hoverBackgroundColor: color,
            // A 2px surface gap between neighbouring bars.
            borderColor: surface,
            borderWidth: { top: 0, right: 2, bottom: 0, left: 2 },
            borderRadius: { topLeft: 4, topRight: 4 },
            borderSkipped: "bottom",
            maxBarThickness: 28,
          };
        }),
      },
      options: {
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: series.length > 1,
            position: "top",
            align: "start",
            labels: { color: ink, boxWidth: 12, boxHeight: 12 },
          },
          tooltip: {
            callbacks: {
              label: (item) => {
                const value = item.raw as number | null;
                return `${item.dataset.label ?? ""}: ${value === null ? "—" : format.format(value)}`;
              },
            },
          },
        },
        scales: {
          x: { ticks: { color: ink }, grid: { display: false } },
          y: {
            beginAtZero: true,
            ...(percent ? { max: 1 } : {}),
            ticks: {
              color: ink,
              callback: (value) => format.format(Number(value)),
              ...(percent ? { stepSize: 0.25 } : { precision: 0 }),
            },
            grid: { color: grid },
            border: { display: false },
          },
        },
      },
    };

    const chart = new Chart(canvas, config);
    return () => chart.destroy();
  }, [labels, series, percent, locale, tick]);

  return (
    <div className="relative h-[280px] w-full">
      <canvas ref={canvasRef} role="img" aria-label={ariaLabel} />
    </div>
  );
}
