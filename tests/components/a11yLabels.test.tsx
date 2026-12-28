import { describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { render, screen } from "@testing-library/react";

/**
 * Names a screen reader can read. The main "New project" button was an icon
 * with its text hidden on a phone, the event question box had only a
 * placeholder, and the avatar button and the skip link spoke English in the
 * Bulgarian interface.
 */

vi.mock("~/components/profile/ProfilePeekProvider", () => ({
  useProfilePeek: () => ({ openProfile: vi.fn() }),
}));

const root = path.resolve(__dirname, "../..");

describe("accessible names", () => {
  it("gives the avatar button a translated name", async () => {
    const { ProfileLink } = await import("~/components/profile/ProfileLink");
    render(
      <ProfileLink userId="u1" name="Ivan">
        <span>I</span>
      </ProfileLink>,
    );
    expect(
      screen.getByRole("button", { name: "View Ivan's profile" }),
    ).toBeTruthy();

    const bg = JSON.parse(
      fs.readFileSync(path.join(root, "src/i18n/messages/bg.json"), "utf8"),
    ) as {
      profile: Record<string, string>;
      a11y: Record<string, string>;
    };
    expect(bg.profile.viewProfileOf).toBe("Профил на {name}");
    expect(bg.a11y.skipToContent).toBe("Към съдържанието");
  });

  it("names the icon-only buttons and placeholder-only fields in the source", () => {
    const read = (file: string) =>
      fs.readFileSync(path.join(root, file), "utf8");
    expect(read("src/components/projects/NewProjectDrawer.tsx")).toMatch(
      /aria-label=\{t\("open"\)\}/,
    );
    expect(read("src/components/events/EventDiscussion.tsx")).toMatch(
      /aria-label=\{placeholder\}/,
    );
    expect(read("src/app/layout.tsx")).not.toContain("Skip to content");
    expect(read("src/components/profile/ProfileLink.tsx")).not.toMatch(
      /`View \$\{name\}'s profile`/,
    );
  });
});
