"use client";

import { useCallback } from "react";
import { useTranslations } from "next-intl";

import { regionLabel as englishRegionLabel } from "./feedData";

/**
 * A region as the reader's language spells it ("Варна", not "Varna").
 *
 * The region values are the `region` enum; their names live under `regions`
 * in the message files. A value with no message (a region added to the enum
 * before its translation) falls back to the English name rather than to a
 * missing-message key on screen.
 */
export function useRegionLabel(): (value: string) => string {
  const t = useTranslations("regions");
  return useCallback(
    (value: string) => (t.has(value) ? t(value) : englishRegionLabel(value)),
    [t],
  );
}
