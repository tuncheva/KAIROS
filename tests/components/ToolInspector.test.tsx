import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { ToolInspector } from "~/components/agents/ToolInspector";
import type { AgentSummary } from "~/components/agents/types";

/**
 * The inspector used to end in a disabled "Add your own tool — coming soon"
 * button: a feature on show that does not exist. It is gone.
 */
describe("ToolInspector", () => {
  it("shows no control for custom tools", () => {
    const agent = { id: "workspace_concierge", tools: [], operations: [] } as unknown as AgentSummary;
    render(<ToolInspector agent={agent} used={[]} canAddCustomTools />);

    expect(screen.queryByText("Add your own tool")).toBeNull();
    expect(screen.queryByText(/Coming soon/)).toBeNull();
  });
});
