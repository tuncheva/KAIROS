import { describe, it, expect, vi } from "vitest";
import { render } from "@testing-library/react";

/**
 * Where the top bar sits.
 *
 * On a phone the notes and chat surfaces pad their column below the fixed
 * phone bar and scroll nothing themselves. A sticky offset there was added on
 * top of that padding: the bar slid a second bar-height down, over the list
 * header, and left an empty band above itself. Those surfaces ask for an
 * unpinned bar; every other page keeps the sticky one.
 */

vi.mock("~/components/layout/UserDisplay", () => ({ UserDisplay: () => null }));
vi.mock("~/components/layout/SearchTrigger", () => ({ SearchTrigger: () => null }));
vi.mock("~/components/notifications/NotificationSystem", () => ({
  NotificationSystem: () => null,
}));
vi.mock("~/components/orgs/WorkspaceMenu", () => ({ WorkspaceMenu: () => null }));

import { TopBar } from "~/components/layout/TopBar";

describe("TopBar", () => {
  it("sticks under the phone bar by default", () => {
    const { container } = render(<TopBar />);
    const header = container.querySelector("header")!;
    expect(header.className).toContain("sticky");
    expect(header.className).toContain("top-[calc(var(--kairos-topbar-h)+var(--kairos-safe-top))]");
  });

  it("takes no sticky offset when unpinned", () => {
    const { container } = render(<TopBar pinned={false} />);
    const header = container.querySelector("header")!;
    expect(header.className).not.toContain("sticky");
    expect(header.className).not.toContain("--kairos-topbar-h");
  });
});

describe("full-height surfaces", () => {
  it("render an unpinned top bar", async () => {
    const { readFileSync } = await import("node:fs");
    const files = [
      "src/app/(app)/notes/(workspace)/layout.tsx",
      "src/app/(app)/chat/page.tsx",
      "src/app/(app)/chat/loading.tsx",
      "src/app/(app)/chat/ai/page.tsx",
      "src/app/(app)/chat/ai/loading.tsx",
      "src/app/(app)/chat/[conversationId]/page.tsx",
      "src/app/(app)/chat/[conversationId]/loading.tsx",
    ];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source, file).toContain("h-[100dvh]");
      expect(source, file).toContain("<TopBar pinned={false} />");
    }
  });
});
