/**
 * The composer's effort menu on a model with no dial for it.
 *
 * The choice was sent nowhere — the model client maps effort only for models
 * that take it — so the menu promised something the server could not do.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";

/** What `integration.aiStatus` returns; null = still loading. */
const status: { data: unknown } = { data: null };

vi.mock("~/trpc/react", () => ({
  api: new Proxy(
    {},
    {
      get: (_t, ns) =>
        new Proxy(
          {},
          {
            get: (_t2, proc) => ({
              useQuery: () => ({
                data: ns === "integration" && proc === "aiStatus" ? status.data : null,
                isLoading: false,
                error: null,
              }),
            }),
          },
        ),
    },
  ),
}));

const { EffortMenu, AUTO_EFFORT } = await import("~/components/chat/EffortMenu");

afterEach(() => {
  status.data = null;
});

describe("EffortMenu", () => {
  it("is not offered when the model has no effort dial", () => {
    status.data = { llmConfigured: true, embeddingsConfigured: true, reasoningEffort: false };

    const { container } = render(<EffortMenu selected={AUTO_EFFORT} onSelect={vi.fn()} />);

    expect(container).toBeEmptyDOMElement();
  });

  it("is offered when the model has one", () => {
    status.data = { llmConfigured: true, embeddingsConfigured: true, reasoningEffort: true };

    render(<EffortMenu selected={AUTO_EFFORT} onSelect={vi.fn()} />);

    expect(screen.getByRole("button")).toBeInTheDocument();
  });

  it("is offered while the status is unknown", () => {
    render(<EffortMenu selected={AUTO_EFFORT} onSelect={vi.fn()} />);

    expect(screen.getByRole("button")).toBeInTheDocument();
  });
});
