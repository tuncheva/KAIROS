import { describe, expect, it, vi } from "vitest";
import type * as NextIntl from "next-intl";

// The test setup mocks next-intl; this file needs the real formatter.
const { createTranslator } = await vi.importActual<typeof NextIntl>("next-intl");

import bg from "~/i18n/messages/bg.json";
import en from "~/i18n/messages/en.json";

/**
 * Counts were pasted into fixed plurals, so one reminder read "1 часа",
 * "1 дни" or "1 hour(s)". These messages now choose the form by the count.
 */
describe("plural messages", () => {
  const tBg = createTranslator({ locale: "bg", messages: bg });
  const tEn = createTranslator({ locale: "en", messages: en });

  it("uses the singular for one and the plural otherwise in Bulgarian", () => {
    expect(tBg("publish.countdown.hours", { count: 1 })).toBe("След 1 час");
    expect(tBg("publish.countdown.days", { count: 3 })).toBe("След 3 дни");
    expect(tBg("settings.workspace.members.bulkInviteSent", { count: 1 })).toBe("Изпратена е 1 покана");
  });

  it("drops the (s) in English", () => {
    expect(tEn("publish.countdown.hours", { count: 1 })).toBe("In 1 hour");
    expect(tEn("publish.countdown.days", { count: 2 })).toBe("In 2 days");
  });
});
