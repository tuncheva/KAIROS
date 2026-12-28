import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { renderHook } from "@testing-library/react";

import bg from "~/i18n/messages/bg.json";
import en from "~/i18n/messages/en.json";
import { regionEnum } from "~/server/db/schemas/enums";
import { useRegionLabel } from "~/components/publish/useRegionLabel";

/**
 * Regions were English labels in four hand-written lists, so the Bulgarian
 * interface showed "Sofia, Plovdiv, Varna" on the feed, the event page and the
 * event forms. Their names now come from the message files.
 */
describe("region names", () => {
  it("has a Bulgarian and an English name for every region", () => {
    for (const region of regionEnum.enumValues) {
      expect(bg.regions[region], region).toMatch(/^[А-Яа-я ]+$/);
      expect(en.regions[region], region).toMatch(/^[A-Za-z ]+$/);
    }
  });

  it("translates through the hook and falls back for an unknown value", () => {
    const { result } = renderHook(() => useRegionLabel());
    expect(result.current("stara_zagora")).toBe("Stara Zagora");
    expect(result.current("atlantis")).toBe("atlantis");
  });

  it("is used wherever a region is shown", () => {
    const root = path.resolve(__dirname, "../..");
    for (const file of [
      "src/components/events/CreateEventForm.tsx",
      "src/components/events/EditEventForm.tsx",
      "src/components/calendar/CalendarDrawer.tsx",
      "src/components/publish/PublishRail.tsx",
    ]) {
      const source = fs.readFileSync(path.join(root, file), "utf8");
      expect(source, file).not.toMatch(/\{r\.label\}|label=\{option\.label\}/);
      expect(source, file).toContain("useRegionLabel()");
    }
  });
});
