/**
 * The figures (spec §12.2, §11.1): every figure is a PNG of 1600 × 1000 px,
 * also when a measurement is missing.
 */

import { describe, expect, it } from "vitest";

import { blankMeasurements } from "~/lib/evaluation/summary";

import { HEIGHT, renderFigures, SCALE, WIDTH } from "./charts";
import { CASES, MANIFEST, records } from "./fixtures/syntheticRun";
import { buildSummary } from "./report";

/** Width and height from the IHDR chunk. */
function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

describe("renderFigures", () => {
  const summary = buildSummary({
    manifest: { ...MANIFEST, models: ["model-a"] },
    records: records(),
    cases: CASES,
    thresholdPp: 10,
    bootstrap: { resamples: 200, seed: 1 },
    generatedAt: "x",
  });

  it("draws the five figures as PNGs at device pixel ratio 2", () => {
    const figures = renderFigures(summary);
    expect(figures.map((f) => f.file)).toEqual(["fig-m1.png", "fig-m2.png", "fig-latency.png", "fig-category.png", "fig-language.png"]);
    for (const f of figures) {
      expect([...f.png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(pngSize(f.png)).toEqual({ width: WIDTH * SCALE, height: HEIGHT * SCALE });
      expect(f.caption.length).toBeGreaterThan(10);
    }
  }, 30_000);

  it("still draws when every measurement is blank", () => {
    for (const f of renderFigures(blankMeasurements(summary))) {
      expect(pngSize(f.png)).toEqual({ width: 1600, height: 1000 });
    }
  }, 30_000);
});
