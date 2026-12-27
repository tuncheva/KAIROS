/**
 * A server with no model key.
 *
 * The chat used to look ready — input, example questions, a request counter —
 * and the first message came back "temporarily unavailable, try again in a few
 * minutes", an outage that would never end. It now says the assistant is not
 * set up, and keeps the composer closed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/** What `integration.aiStatus` returns; null = still loading. */
const status: { data: unknown } = { data: null };

vi.mock("~/trpc/react", () => {
  const query = (data: () => unknown) => ({
    useQuery: () => ({ data: data(), isLoading: false, error: null, refetch: vi.fn() }),
    useMutation: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(async () => ({})), isPending: false }),
  });
  const invalidate = (): unknown =>
    new Proxy(() => Promise.resolve(), { get: () => invalidate(), apply: () => Promise.resolve() });

  return {
    api: new Proxy(
      {},
      {
        get: (_t, ns) => {
          if (ns === "useUtils") return () => new Proxy({}, { get: () => invalidate() });
          return new Proxy(
            {},
            {
              get: (_t2, proc) =>
                query(() => (ns === "integration" && proc === "aiStatus" ? status.data : null)),
            },
          );
        },
      },
    ),
  };
});

const { ProjectIntelligenceChat } = await import(
  "~/components/projects/ProjectIntelligenceChat"
);

const fetchMock = vi.fn(() => new Promise<Response>(() => undefined));

describe("the chat on a server with no model configured", () => {
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    status.data = null;
  });

  it("says the assistant is not set up and sends nothing", async () => {
    status.data = { llmConfigured: false, embeddingsConfigured: false };
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "The AI assistant is not set up on this server yet.",
    );
    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    expect(input).toBeDisabled();
    expect(screen.getByText("Send")).toBeDisabled();

    // The example questions would send at a click.
    await user.click(screen.getByText("What’s the status of my projects?"));
    await user.click(screen.getByText("Show me overdue tasks"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("works as before while the status is unknown", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "здравей");
    await user.click(screen.getByText("Send"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
