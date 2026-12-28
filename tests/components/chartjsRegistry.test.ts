import { Chart } from "chart.js";
import { describe, expect, it } from "vitest";

import { ensureChartJsRegistered } from "~/components/charts/chartjs";

describe("ensureChartJsRegistered", () => {
  it("registers the controllers the evaluation charts draw with", () => {
    ensureChartJsRegistered();
    expect(() => Chart.registry.getController("bar")).not.toThrow();
    expect(() => Chart.registry.getController("doughnut")).not.toThrow();
  });
});
