/**
 * The figures of the report (spec §12.2): PNG, drawn in Node with chart.js on
 * @napi-rs/canvas. 800 × 500 logical px at device pixel ratio 2 (1600 × 1000),
 * white background, Liberation Serif (metric-compatible with Times New Roman;
 * DejaVu Serif as a fallback, `EXP_CHART_FONT` to override), Bulgarian labels,
 * percentages on the axes. No title in the picture: the thesis puts
 * „Фиг. 2.N. …“ under the figure.
 *
 * Colours follow the entity, the same in every figure: the multi-agent system
 * is slot 1 (blue), the single agent slot 2 (orange); the two languages are
 * slots 3 and 7 (aqua, violet), so a language is never read as a system. Both
 * pairs pass the dataviz validator (CVD ΔE 26.6 and 27.0, normal-vision 35.2
 * and 33.7); orange and aqua sit under 3:1 on white, so every bar carries its
 * value as a direct label and the report has the same numbers in tables.
 */

import fs from "node:fs";

import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import { BasicPlatform, Chart, registerables, type ChartConfiguration, type Plugin } from "chart.js";

import type { EvaluationSummary, RepeatedRate } from "~/lib/evaluation/summary";

Chart.register(...registerables);

export const WIDTH = 800;
export const HEIGHT = 500;
export const SCALE = 2;

const COLOR = {
  mas: "#257de0",
  single: "#f47230",
  bg: "#00b894",
  en: "#6a4ce2",
  text: "#191919",
  muted: "#666666",
  grid: "#e6e6e6",
};

const SYSTEM_LABEL = { mas: "Мултиагентна система", single: "Единичен агент" } as const;
const FONT_CANDIDATES = [
  "/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
];

let fontFamily: string | null = null;

/** Register the serif once; the family name chart.js should ask for. */
function ensureFont(): string {
  if (fontFamily) return fontFamily;
  const candidates = [process.env.EXP_CHART_FONT, ...FONT_CANDIDATES].filter((f): f is string => Boolean(f));
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const key = GlobalFonts.registerFromPath(file, "KairosChartSerif");
    if (key) {
      fontFamily = "KairosChartSerif";
      return fontFamily;
    }
  }
  fontFamily = "serif";
  return fontFamily;
}

const pctLabel = (v: number) => `${(v * 100).toFixed(1).replace(".", ",")} %`;
const secLabel = (v: number) => `${v.toFixed(1).replace(".", ",")} s`;

/** Fill the canvas white before anything is drawn (chart.js leaves it transparent). */
const whiteBackground: Plugin = {
  id: "whiteBackground",
  beforeDraw(chart) {
    const { ctx } = chart;
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, chart.width, chart.height);
    ctx.restore();
  },
};

/** ± SD whiskers, from `errors[datasetIndex][index]` (chart.js has no error bars). */
function errorBars(errors: Array<Array<number | null>>): Plugin {
  return {
    id: "errorBars",
    afterDatasetsDraw(chart) {
      const { ctx } = chart;
      const y = chart.scales.y!;
      ctx.save();
      ctx.strokeStyle = COLOR.text;
      ctx.lineWidth = 1.5;
      chart.data.datasets.forEach((ds, di) => {
        const meta = chart.getDatasetMeta(di);
        meta.data.forEach((bar, i) => {
          const value = ds.data[i] as number | null;
          const err = errors[di]?.[i];
          if (value === null || value === undefined || err === null || err === undefined || err === 0) return;
          const x = bar.x;
          const top = y.getPixelForValue(Math.min(1, value + err));
          const bottom = y.getPixelForValue(Math.max(0, value - err));
          ctx.beginPath();
          ctx.moveTo(x, top);
          ctx.lineTo(x, bottom);
          ctx.moveTo(x - 5, top);
          ctx.lineTo(x + 5, top);
          ctx.moveTo(x - 5, bottom);
          ctx.lineTo(x + 5, bottom);
          ctx.stroke();
        });
      });
      ctx.restore();
    },
  };
}

/** The value of each bar, in text ink, past its end (and past its whisker, when there is one). */
function valueLabels(format: (v: number) => string, horizontal = false, errors?: Array<Array<number | null>>): Plugin {
  return {
    id: "valueLabels",
    afterDatasetsDraw(chart) {
      const { ctx } = chart;
      ctx.save();
      ctx.fillStyle = COLOR.text;
      ctx.font = `12px ${ensureFont()}`;
      chart.data.datasets.forEach((ds, di) => {
        if ((ds as { type?: string }).type === "line") return;
        chart.getDatasetMeta(di).data.forEach((bar, i) => {
          const value = ds.data[i] as number | null;
          if (value === null || value === undefined) return;
          if (horizontal) {
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText(format(value), bar.x + 4, bar.y);
          } else {
            ctx.textAlign = "center";
            ctx.textBaseline = "bottom";
            const err = errors?.[di]?.[i] ?? 0;
            const top = err ? chart.scales.y!.getPixelForValue(Math.min(1, value + err)) : bar.y;
            ctx.fillText(format(value), bar.x, top - 4);
          }
        });
      });
      ctx.restore();
    },
  };
}

function render(config: ChartConfiguration): Buffer {
  const family = ensureFont();
  Chart.defaults.font.family = family;
  Chart.defaults.font.size = 14;
  Chart.defaults.color = COLOR.text;
  const canvas = createCanvas(WIDTH * SCALE, HEIGHT * SCALE);
  const ctx = canvas.getContext("2d");
  const chart = new Chart(ctx as unknown as CanvasRenderingContext2D, {
    ...config,
    // No DOM, even when a test environment provides a `window`.
    platform: BasicPlatform,
    options: {
      ...config.options,
      responsive: false,
      animation: false,
      devicePixelRatio: SCALE,
    },
    plugins: [whiteBackground, ...(config.plugins ?? [])],
  });
  // With responsive off, chart.js takes the canvas size as CSS size; tell it the logical one.
  chart.resize(WIDTH, HEIGHT);
  chart.draw();
  const png = canvas.toBuffer("image/png");
  chart.destroy();
  return png;
}

const BAR = { maxBarThickness: 24, borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: "bottom" as const };
const BAR_H = { maxBarThickness: 14, borderRadius: { topRight: 4, bottomRight: 4 }, borderSkipped: "left" as const };

function percentAxis(title: string) {
  return {
    min: 0,
    max: 1,
    title: { display: true, text: title, color: COLOR.muted },
    ticks: { color: COLOR.muted, callback: (v: number | string) => `${Math.round(Number(v) * 100)} %` },
    grid: { color: COLOR.grid },
    border: { display: false },
  };
}

const categoryAxis = { ticks: { color: COLOR.text }, grid: { display: false } };
const legend = { display: true, position: "top" as const, labels: { color: COLOR.text, boxWidth: 14, boxHeight: 14 } };

export interface Figure {
  file: string;
  /** What the figure shows, for the thesis caption. */
  caption: string;
  png: Buffer;
}

const meanOf = (r: RepeatedRate | null) => r?.mean ?? null;
const sdOf = (r: RepeatedRate | null) => r?.sd ?? null;

export function renderFigures(s: EvaluationSummary): Figure[] {
  const models = s.models.map((m) => m.model);
  const figures: Figure[] = [];

  // 1. M1 by system and model, ± SD.
  const m1Errors = (["mas", "single"] as const).map((sys) => s.models.map((m) => sdOf(m.systems[sys].m1)));
  figures.push({
    file: "fig-m1.png",
    caption: "M1 (правилен инструмент) по система и модел, средно ± SD по повторенията",
    png: render({
      type: "bar",
      data: {
        labels: models,
        datasets: (["mas", "single"] as const).map((sys) => ({
          label: SYSTEM_LABEL[sys],
          data: s.models.map((m) => meanOf(m.systems[sys].m1)),
          backgroundColor: COLOR[sys],
          ...BAR,
        })),
      },
      options: { plugins: { legend }, scales: { x: categoryAxis, y: percentAxis("Дял на заявките") } },
      plugins: [errorBars(m1Errors), valueLabels(pctLabel, false, m1Errors)],
    }),
  });

  // 2. M2 and M2′ by system and model.
  const m2Errors = (["mas", "single"] as const).map((sys) => s.models.flatMap((m) => [sdOf(m.systems[sys].m2), sdOf(m.systems[sys].m2After)]));
  const m2Labels = s.models.flatMap((m) => [`${m.model} · M2`, `${m.model} · M2′`]);
  figures.push({
    file: "fig-m2.png",
    caption: "M2 (валиден изход от първия опит) и M2′ (валиден след поправка) по система и модел",
    png: render({
      type: "bar",
      data: {
        labels: m2Labels,
        datasets: (["mas", "single"] as const).map((sys) => ({
          label: SYSTEM_LABEL[sys],
          data: s.models.flatMap((m) => [meanOf(m.systems[sys].m2), meanOf(m.systems[sys].m2After)]),
          backgroundColor: COLOR[sys],
          ...BAR,
        })),
      },
      options: { plugins: { legend }, scales: { x: categoryAxis, y: percentAxis("Дял на заявките") } },
      plugins: [errorBars(m2Errors), valueLabels(pctLabel, false, m2Errors)],
    }),
  });

  // 3. Latency: median (bar) and p90 (marker).
  const maxP90 = Math.max(1, ...s.models.flatMap((m) => [m.systems.mas.m3.p90S ?? 0, m.systems.single.m3.p90S ?? 0]));
  figures.push({
    file: "fig-latency.png",
    caption: "Време за отговор: медиана (стълб) и 90-и перцентил (маркер), в секунди, без чакането в throttle-а",
    png: render({
      type: "bar",
      data: {
        labels: models,
        datasets: [
          ...(["mas", "single"] as const).map((sys) => ({
            label: `${SYSTEM_LABEL[sys]} — медиана`,
            data: s.models.map((m) => m.systems[sys].m3.medianS),
            backgroundColor: COLOR[sys],
            ...BAR,
          })),
          ...(["mas", "single"] as const).map((sys) => ({
            type: "line" as const,
            label: `${SYSTEM_LABEL[sys]} — p90`,
            data: s.models.map((m) => m.systems[sys].m3.p90S),
            showLine: false,
            pointStyle: "rectRot" as const,
            pointRadius: 7,
            pointBackgroundColor: "#ffffff",
            pointBorderColor: COLOR[sys],
            pointBorderWidth: 2,
            borderColor: COLOR[sys],
          })),
        ],
      },
      options: {
        plugins: { legend: { ...legend, labels: { ...legend.labels, usePointStyle: true } } },
        scales: {
          x: categoryAxis,
          y: {
            min: 0,
            max: Math.ceil(maxP90 * 1.15),
            title: { display: true, text: "Секунди", color: COLOR.muted },
            ticks: { color: COLOR.muted, callback: (v: number | string) => String(v).replace(".", ",") },
            grid: { color: COLOR.grid },
            border: { display: false },
          },
        },
      },
      plugins: [valueLabels(secLabel), alignMarkers()],
    } as ChartConfiguration),
  });

  // 4. M1 by category, main model, horizontal.
  const main = s.models[0];
  if (main) {
    figures.push({
      file: "fig-category.png",
      caption: `M1 по категория на случаите (${main.model}), мултиагентна система и единичен агент; описателно`,
      png: render({
        type: "bar",
        data: {
          labels: main.byCategory.map((c) => CATEGORY_LABEL[c.category] ?? c.category),
          datasets: (["mas", "single"] as const).map((sys) => ({
            label: SYSTEM_LABEL[sys],
            data: main.byCategory.map((c) => c[sys]),
            backgroundColor: COLOR[sys],
            ...BAR_H,
          })),
        },
        options: {
          indexAxis: "y",
          // Room for the value label of a full bar.
          layout: { padding: { right: 64 } },
          plugins: { legend },
          scales: { x: percentAxis("Дял на заявките"), y: categoryAxis },
        },
        plugins: [valueLabels(pctLabel, true)],
      }),
    });
  }

  // 5. M1 bg vs en, by system and model.
  const langErrors = (["bg", "en"] as const).map((lang) => s.models.flatMap((m) => (["mas", "single"] as const).map((sys) => sdOf(m.byLanguage[sys][lang].m1))));
  const langLabels = s.models.flatMap((m) => (["mas", "single"] as const).map((sys) => `${m.model} · ${sys === "mas" ? "MAS" : "ЕА"}`));
  figures.push({
    file: "fig-language.png",
    caption: "M1 на български и на английски по система и модел (MAS — мултиагентна система, ЕА — единичен агент), средно ± SD",
    png: render({
      type: "bar",
      data: {
        labels: langLabels,
        datasets: (["bg", "en"] as const).map((lang) => ({
          label: lang === "bg" ? "Български" : "Английски",
          data: s.models.flatMap((m) => (["mas", "single"] as const).map((sys) => meanOf(m.byLanguage[sys][lang].m1))),
          backgroundColor: COLOR[lang],
          ...BAR,
        })),
      },
      options: { plugins: { legend }, scales: { x: categoryAxis, y: percentAxis("Дял на заявките") } },
      plugins: [errorBars(langErrors), valueLabels(pctLabel, false, langErrors)],
    }),
  });

  return figures;
}

/** Move each p90 marker over the bar of its own system (dataset 0 = MAS, 1 = single). */
function alignMarkers(): Plugin {
  return {
    id: "alignMarkers",
    afterDatasetsUpdate(chart) {
      const bars = [chart.getDatasetMeta(0), chart.getDatasetMeta(1)];
      [2, 3].forEach((di, k) => {
        const meta = chart.getDatasetMeta(di);
        meta.data.forEach((point, i) => {
          const bar = bars[k]?.data[i];
          if (bar) (point as unknown as { x: number }).x = bar.x;
        });
      });
    },
  };
}

const CATEGORY_LABEL: Record<string, string> = {
  read: "Четене",
  tasks: "Задачи",
  notes: "Бележки",
  events: "Събития",
  org: "Организация",
  projects: "Проекти",
  multi: "Няколко домейна",
  clarify: "Уточнение",
  refusal: "Отказ",
  assistant: "Асистент",
};

export function writeFigures(dir: string, s: EvaluationSummary): Figure[] {
  const figures = renderFigures(s);
  for (const f of figures) fs.writeFileSync(`${dir}/${f.file}`, f.png);
  return figures;
}
