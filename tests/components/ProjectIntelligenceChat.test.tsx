import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectIntelligenceChat } from "~/components/projects/ProjectIntelligenceChat";
import type { TrailEvent } from "~/components/chat/trail";

/**
 * The global next-intl mock (tests/setup.tsx) resolves keys against the real
 * en.json, so `t("emptyTitle")` renders the English copy rather than the key
 * string. The tests below assert against that English copy.
 */

/**
 * Build a fake SSE response for `POST /api/ai/chat`.
 *
 * `events: null` leaves the stream open forever, which is how the in-flight
 * (thinking) state is exercised.
 */
function mockAgentStream(events: Array<[string, unknown]> | null) {
  return vi.fn().mockImplementation(() => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (events === null) return; // never closes
        const encoder = new TextEncoder();
        for (const [event, data] of events) {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        }
        controller.close();
      },
    });
    return Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );
  });
}

/** The trail as the panel last saw it. */
function latestTrail(
  onTrail: ReturnType<typeof vi.fn<(events: TrailEvent[]) => void>>,
): TrailEvent[] {
  return onTrail.mock.calls[onTrail.mock.calls.length - 1]![0];
}

describe("ProjectIntelligenceChat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: a turn that never completes, so nothing races the assertions.
    vi.stubGlobal("fetch", mockAgentStream(null));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /* ---- Basic rendering ---- */

  it("renders without crashing", () => {
    render(<ProjectIntelligenceChat />);
    expect(
      screen.getByText("Ask a question about your workspace or projects."),
    ).toBeInTheDocument();
  });

  it("renders with a projectId prop", () => {
    render(<ProjectIntelligenceChat projectId={1} />);
    expect(
      screen.getByText("Ask a question about your workspace or projects."),
    ).toBeInTheDocument();
  });

  it("renders the message input", () => {
    render(<ProjectIntelligenceChat />);
    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    expect(input).toBeInTheDocument();
  });

  it("renders the send button", () => {
    render(<ProjectIntelligenceChat />);
    const sendBtn = screen.getByText("Send");
    expect(sendBtn).toBeInTheDocument();
  });

  it("send button is disabled when input is empty", () => {
    render(<ProjectIntelligenceChat />);
    const sendBtn = screen.getByText("Send");
    expect(sendBtn).toBeDisabled();
  });

  /* ---- Text input & sending ---- */

  it("enables send button when text is typed", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "Hello");

    const sendBtn = screen.getByText("Send");
    expect(sendBtn).not.toBeDisabled();
  });

  it("clears input after sending", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "Hello");
    await user.click(screen.getByText("Send"));

    expect(input).toHaveValue("");
  });

  it("shows user message after sending", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "Hello");
    await user.click(screen.getByText("Send"));

    expect(screen.getByText("Hello")).toBeInTheDocument();
  });

  /* ---- Routing ---- */

  /**
   * Greetings used to be answered locally from a random pick of four English
   * strings, and any message containing "note" or "event" was routed straight to
   * a write agent on a substring match. Every message now goes to the server,
   * where A1 decides — which is what makes routing work in Bulgarian too.
   */
  it("sends greetings to the server rather than answering locally", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "hi");
    await user.click(screen.getByText("Send"));

    expect(screen.getByText("hi")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(
      "/api/ai/chat",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("sends messages mentioning notes or events through the same endpoint", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "what events are coming up?");
    await user.click(screen.getByText("Send"));

    expect(fetch).toHaveBeenCalledTimes(1);
    const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({
      message: "what events are coming up?",
    });
  });

  it("renders the answer from a completed turn", async () => {
    vi.stubGlobal(
      "fetch",
      mockAgentStream([
        ["start", { conversationId: "conv_1" }],
        [
          "result",
          {
            draftId: "draft_1",
            conversationId: "conv_1",
            latencyMs: 10,
            a1: {
              intent: { type: "answer" },
              answer: { summary: "Theatre is on track.", details: ["10 tasks"] },
            },
          },
        ],
      ]),
    );

    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "status?");
    await user.click(screen.getByText("Send"));

    expect(await screen.findByText(/Theatre is on track/)).toBeInTheDocument();
  });

  /* ---- Streamed answer (G-1) ---- */

  /**
   * The server streams the answer as `answer_delta` frames while A1 is still
   * writing the rest of its object; the widget ignored them, so the user
   * watched dots for the whole turn and the text landed in one piece.
   */
  it("shows the answer as it streams, then the validated result", async () => {
    const encoder = new TextEncoder();
    let push!: (event: string, data: unknown) => void;
    let end!: () => void;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            push = (event, data) =>
              controller.enqueue(
                encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              );
            end = () => controller.close();
          },
        });
        return Promise.resolve(
          new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
        );
      }),
    );

    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);
    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "status?");
    await user.click(screen.getByText("Send"));

    push("start", { conversationId: "conv_1" });
    push("answer_delta", { text: "Theatre is " });
    push("answer_delta", { text: "on track" });

    expect(await screen.findByText("Theatre is on track")).toBeInTheDocument();
    expect(screen.queryByTestId("thinking-indicator")).not.toBeInTheDocument();
    // Still the same turn: nothing new can be sent until the result is in.
    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "next");
    expect(screen.getByText("Send")).toBeDisabled();

    push("result", {
      draftId: "draft_1",
      conversationId: "conv_1",
      latencyMs: 10,
      a1: {
        intent: { type: "answer" },
        answer: { summary: "Theatre is on track.", details: ["10 tasks"] },
      },
    });
    end();

    expect(await screen.findByText(/Theatre is on track\./)).toBeInTheDocument();
    expect(screen.queryByText("Theatre is on track")).not.toBeInTheDocument();
    expect(screen.getByText("Send")).not.toBeDisabled();
  });

  /* ---- Failures ---- */

  /**
   * The bubble used to read "Something went wrong: LLM request failed (400):
   * [{"error":…}]" — the server's English log message. Codes are translated;
   * text the server sends is never shown.
   */
  it("translates an error code instead of showing the server's text", async () => {
    vi.stubGlobal(
      "fetch",
      mockAgentStream([
        ["start", { conversationId: "conv_1" }],
        ["error", { code: "AI_BAD_REQUEST", message: "LLM request failed (400): API key not valid" }],
      ]),
    );
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);
    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "status?");
    await user.click(screen.getByText("Send"));

    expect(
      await screen.findByText("The assistant could not process this request. Try rephrasing it."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/API key not valid/)).not.toBeInTheDocument();
  });

  it("shows a generic line for an error without a code", async () => {
    vi.stubGlobal(
      "fetch",
      mockAgentStream([["error", { message: "connection to 10.0.0.4:5432 refused" }]]),
    );
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);
    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "status?");
    await user.click(screen.getByText("Send"));

    expect(await screen.findByText("Something went wrong. Please try again.")).toBeInTheDocument();
    expect(screen.queryByText(/10\.0\.0\.4/)).not.toBeInTheDocument();
  });

  it("translates a refusal that comes before the stream", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "message is too long", code: "MESSAGE_TOO_LONG" }), {
          status: 413,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);
    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "status?");
    await user.click(screen.getByText("Send"));

    expect(
      await screen.findByText("Your message is too long. Shorten it and send it again."),
    ).toBeInTheDocument();
    expect(screen.queryByText("message is too long")).not.toBeInTheDocument();
  });

  it("names the sub-agent that failed, without its raw error", async () => {
    vi.stubGlobal(
      "fetch",
      mockAgentStream([
        [
          "result",
          {
            draftId: "draft_1",
            conversationId: "conv_1",
            latencyMs: 10,
            a1: { intent: { type: "answer" }, answer: { summary: "Here is what I found." } },
            plans: [],
            handoffErrors: [
              { agent: "task_planner", code: "AI_UNAVAILABLE" },
              "Invalid A2 plan JSON: Exhausted repair attempts",
            ],
          },
        ],
      ]),
    );
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);
    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "plan it");
    await user.click(screen.getByText("Send"));

    expect(await screen.findByText(/could not finish: The AI assistant is temporarily unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/A specialist agent could not finish: Something went wrong/)).toBeInTheDocument();
    expect(screen.queryByText(/Exhausted repair attempts/)).not.toBeInTheDocument();
  });

  /* ---- Thinking indicator ---- */

  it("shows thinking dots for non-greeting non-task messages", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "What is my project status?");
    await user.click(screen.getByText("Send"));

    // Thinking dots should appear
    const thinkingIndicator = screen.getByTestId("thinking-indicator");
    expect(thinkingIndicator).toBeInTheDocument();
    expect(thinkingIndicator.className).toContain("kairos-thinking-dots");
  });

  /* ---- Static UI ---- */

  it("renders the disclaimer text", () => {
    render(<ProjectIntelligenceChat />);
    expect(
      screen.getByText(
        "AI-powered workspace assistant. Verify critical decisions independently.",
      ),
    ).toBeInTheDocument();
  });

  it("input has proper styling classes", () => {
    render(<ProjectIntelligenceChat />);
    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    expect(input.className).toContain("bg-transparent");
  });

  it("form has border-top styling", () => {
    render(<ProjectIntelligenceChat />);
    const form = document.querySelector("form");
    expect(form).toBeInTheDocument();
    expect(form?.className).toContain("border-t");
  });

  /* ---- Message alignment & classes ---- */

  it("message bubbles have correct alignment", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "hi");
    await user.click(screen.getByText("Send"));

    // User message should be right-aligned
    const userMsg = screen.getByText("hi").closest(".kairos-msg-enter");
    expect(userMsg?.className).toContain("justify-end");

    // Agent message should be left-aligned
    const agentMessages = document.querySelectorAll(
      ".kairos-msg-enter.flex.justify-start",
    );
    expect(agentMessages.length).toBeGreaterThan(0);
  });

  it("agent messages use kairos-chat-response class", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "hi");
    await user.click(screen.getByText("Send"));

    const agentBubbles = document.querySelectorAll(".kairos-chat-response");
    expect(agentBubbles.length).toBeGreaterThan(0);
  });

  it("user messages use whitespace-pre-wrap class", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "User msg");
    await user.click(screen.getByText("Send"));

    const userBubble = screen.getByText("User msg");
    expect(userBubble.className).toContain("whitespace-pre-wrap");
  });

  it("messages have click-to-copy functionality", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "Copy me");
    await user.click(screen.getByText("Send"));

    const copyButton = screen.getByText("Copy me").closest("button");
    expect(copyButton).toBeInTheDocument();
    expect(copyButton).toHaveAttribute("title", "Click to copy");
  });

  /* ---- Suggested questions ---- */

  it("renders suggested questions in empty state", () => {
    render(<ProjectIntelligenceChat />);
    expect(screen.getByText(/status of my projects/)).toBeInTheDocument();
    expect(screen.getByText("Show me overdue tasks")).toBeInTheDocument();
    expect(screen.getByText("What are the biggest risks?")).toBeInTheDocument();
    expect(screen.getByText(/Summarize this week/)).toBeInTheDocument();
  });

  /* ---- Header ---- */

  it("renders header with KAIROS AI title", () => {
    render(<ProjectIntelligenceChat />);
    expect(screen.getByText("KAIROS AI")).toBeInTheDocument();
    expect(screen.getByText("Mentor · Workspace Concierge")).toBeInTheDocument();
  });

  it("info button toggles info panel", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);

    const infoBtn = screen.getByText("Info");
    expect(infoBtn).toBeInTheDocument();

    await user.click(infoBtn);
    expect(screen.getByText("Hide")).toBeInTheDocument();
    expect(screen.getByText(/Project-scoped AI assistant/)).toBeInTheDocument();
    expect(screen.getByText(/Capabilities: workspace Q&A/)).toBeInTheDocument();
  });

  /* ---- Delete chat & start over ---- */

  /**
   * The control is opt-in. Every other mount of this chat — the compact floating
   * widget, the project panels — should look exactly as it did, because a
   * destructive one-click control does not belong on a 340px quick-ask surface.
   */
  it("hides the start-over control unless asked for", () => {
    render(<ProjectIntelligenceChat />);
    expect(screen.queryByTestId("new-chat")).not.toBeInTheDocument();
  });

  it("offers start-over but disables it on an empty thread", () => {
    render(<ProjectIntelligenceChat showNewChat />);
    expect(screen.getByTestId("new-chat")).toBeDisabled();
  });

  it("confirms before deleting, and clears the thread once confirmed", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat showNewChat />);

    await user.type(
      screen.getByPlaceholderText(/Message KAIROS AI/),
      "how are my projects?",
    );
    await user.click(screen.getByText("Send"));
    expect(screen.getByText("how are my projects?")).toBeInTheDocument();

    // Nothing is deleted on the first click: this cannot be undone.
    await user.click(screen.getByTestId("new-chat"));
    expect(screen.getByText("Delete this chat?")).toBeInTheDocument();
    expect(screen.getByText("how are my projects?")).toBeInTheDocument();

    await user.click(screen.getByTestId("new-chat-confirm"));

    // Back to the empty state, dialog gone, and the message with it.
    expect(
      await screen.findByText("Ask a question about your workspace or projects."),
    ).toBeInTheDocument();
    expect(screen.queryByText("how are my projects?")).not.toBeInTheDocument();
    expect(screen.queryByText("Delete this chat?")).not.toBeInTheDocument();
  });

  it("keeps the thread when the confirmation is cancelled", async () => {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat showNewChat />);

    await user.type(
      screen.getByPlaceholderText(/Message KAIROS AI/),
      "keep this",
    );
    await user.click(screen.getByText("Send"));

    await user.click(screen.getByTestId("new-chat"));
    await user.click(screen.getByText("Cancel"));

    expect(screen.queryByText("Delete this chat?")).not.toBeInTheDocument();
    expect(screen.getByText("keep this")).toBeInTheDocument();
  });

  /**
   * The next turn must open a new conversation. If the deleted id were still in
   * the ref, the server would be asked to continue a thread that no longer
   * exists — the visible chat would be empty while the model replayed history
   * the user believed they had thrown away.
   */
  it("does not send the deleted conversation id on the next turn", async () => {
    vi.stubGlobal(
      "fetch",
      mockAgentStream([
        ["start", { conversationId: "conv_1" }],
        [
          "result",
          {
            draftId: "draft_1",
            conversationId: "conv_1",
            latencyMs: 10,
            a1: { intent: { type: "answer" }, answer: { summary: "All good." } },
          },
        ],
      ]),
    );

    const user = userEvent.setup();
    render(<ProjectIntelligenceChat showNewChat />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "first");
    await user.click(screen.getByText("Send"));
    expect(await screen.findByText("All good.")).toBeInTheDocument();

    await user.click(screen.getByTestId("new-chat"));
    await user.click(screen.getByTestId("new-chat-confirm"));
    await screen.findByText("Ask a question about your workspace or projects.");

    await user.type(
      screen.getByPlaceholderText(/Message KAIROS AI/),
      "second",
    );
    await user.click(screen.getByText("Send"));

    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock
      .calls as Array<[string, RequestInit]>;
    const last = JSON.parse(calls[calls.length - 1]![1].body as string) as {
      message: string;
      conversationId?: string;
    };
    expect(last.message).toBe("second");
    expect(last.conversationId).toBeUndefined();
  });

  /* ---- Session trail ---- */

  /**
   * The trail is the audit surface for the *thread*, not for the last message.
   * It used to be wiped on every send, so asking a follow-up destroyed the
   * evidence for the answer the user was still reading.
   */
  it("keeps earlier turns in the trail when a new turn starts", async () => {
    vi.stubGlobal(
      "fetch",
      mockAgentStream([
        ["tool_call", { name: "listProjects" }],
        [
          "result",
          {
            conversationId: "conv_1",
            latencyMs: 10,
            a1: { intent: { type: "answer" }, answer: { summary: "Answered." } },
          },
        ],
      ]),
    );

    const onTrail = vi.fn<(events: TrailEvent[]) => void>();
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat onTrail={onTrail} />);

    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "first");
    await user.click(screen.getByText("Send"));
    await screen.findByText("Answered.");

    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "second");
    await user.click(screen.getByText("Send"));
    await vi.waitFor(() => {
      const latest = latestTrail(onTrail);
      expect(latest.some((e) => e.turnIndex === 2)).toBe(true);
    });

    const trail = latestTrail(onTrail);

    // Turn 1 survived in full: its start, its lookup and its answer.
    const first = trail.filter((e) => e.turnIndex === 1);
    expect(first.map((e) => e.kind)).toEqual(["start", "tool", "done"]);
    expect(first.every((e) => e.turnPrompt === "first")).toBe(true);

    // And turn 2 is a group of its own rather than an append to turn 1.
    const second = trail.filter((e) => e.turnIndex === 2);
    expect(second.length).toBeGreaterThan(0);
    expect(second.every((e) => e.turnPrompt === "second")).toBe(true);

    // Ids stay unique across the session, since the list is keyed by them.
    expect(new Set(trail.map((e) => e.id)).size).toBe(trail.length);
  });

  it("clears the trail when the thread is thrown away", async () => {
    vi.stubGlobal(
      "fetch",
      mockAgentStream([
        ["tool_call", { name: "listProjects" }],
        [
          "result",
          {
            conversationId: "conv_1",
            latencyMs: 10,
            a1: { intent: { type: "answer" }, answer: { summary: "Answered." } },
          },
        ],
      ]),
    );

    const onTrail = vi.fn<(events: TrailEvent[]) => void>();
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat showNewChat onTrail={onTrail} />);

    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "first");
    await user.click(screen.getByText("Send"));
    await screen.findByText("Answered.");

    await user.click(screen.getByTestId("new-chat"));
    await user.click(screen.getByTestId("new-chat-confirm"));

    await vi.waitFor(() => {
      expect(latestTrail(onTrail)).toHaveLength(0);
    });
  });
  /* ---- A5 org-admin plans ---- */

  /**
   * These cover the gap that let an org plan render as an event plan.
   *
   * `buildPlanMessage` branched on "tasks" and "notes" and then fell through to
   * `plan.plan as EventsDraftResponse["plan"]`, so a `kind: "org"` plan — which
   * the router has been able to produce all along — was read through the event
   * plan's field names. Every assertion below fails against that version.
   */
  function orgTurn(plan: Record<string, unknown>) {
    return mockAgentStream([
      ["start", { conversationId: "conv_org" }],
      [
        "result",
        {
          draftId: "draft_org",
          conversationId: "conv_org",
          latencyMs: 10,
          a1: {
            intent: { type: "handoff" },
            handoff: { targetAgent: "org_admin", userIntent: "make Ivan an admin" },
          },
          plan: { kind: "org", draftId: "draft_org", plan },
          plans: [{ kind: "org", draftId: "draft_org", plan }],
          handoffErrors: [],
        },
      ],
    ]);
  }

  async function sendOrgMessage() {
    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);
    const input = screen.getByPlaceholderText(/Message KAIROS AI/);
    await user.type(input, "make Ivan an admin");
    await user.click(screen.getByText("Send"));
    return user;
  }

  it("renders an org plan as org changes, not as an event plan", async () => {
    vi.stubGlobal(
      "fetch",
      orgTurn({
        summary: "Promoting Ivan to admin.",
        roleChanges: [
          {
            organizationId: 1,
            targetUserId: "u_ivan",
            targetName: "Ivan Petrov",
            currentRole: "member",
            newRole: "admin",
            rationale: "He runs the theatre programme.",
          },
        ],
        permissionChanges: [],
        removals: [],
        invites: [],
        warnings: [],
        questions: [],
      }),
    );

    await sendOrgMessage();

    // The person, the transition and the reason all reach the screen.
    expect(await screen.findByText("Ivan Petrov")).toBeInTheDocument();
    expect(screen.getByText("member → admin")).toBeInTheDocument();
    expect(
      screen.getByText("He runs the theatre programme."),
    ).toBeInTheDocument();
    expect(screen.getByText("Role change")).toBeInTheDocument();
    expect(screen.getByText(/Promoting Ivan to admin/)).toBeInTheDocument();

    // And the event plan's vocabulary does not.
    expect(screen.queryByText("Confirm Event Plan")).not.toBeInTheDocument();
    expect(screen.queryByText("Apply Event Plan")).not.toBeInTheDocument();
  });

  it("shows A5 warnings above the change list", async () => {
    vi.stubGlobal(
      "fetch",
      orgTurn({
        summary: "Demoting the last admin.",
        roleChanges: [
          {
            organizationId: 1,
            targetUserId: "u_t",
            targetName: "Teodora",
            currentRole: "admin",
            newRole: "member",
            rationale: "Requested.",
          },
        ],
        permissionChanges: [],
        removals: [],
        invites: [],
        warnings: ["This removes the last admin from the organization."],
        questions: [],
      }),
    );

    await sendOrgMessage();

    expect(
      await screen.findByText(
        "This removes the last admin from the organization.",
      ),
    ).toBeInTheDocument();
  });

  it("asks A5's questions instead of offering a confirm", async () => {
    vi.stubGlobal(
      "fetch",
      orgTurn({
        summary: "Need to know which Ivan.",
        roleChanges: [],
        permissionChanges: [],
        removals: [],
        invites: [],
        warnings: [],
        questions: ["There are two members named Ivan — which one?"],
      }),
    );

    await sendOrgMessage();

    expect(
      await screen.findByText(/There are two members named Ivan/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Confirm org changes")).not.toBeInTheDocument();
  });

  it("keeps org changes two-step: confirm first, then apply", async () => {
    vi.stubGlobal(
      "fetch",
      orgTurn({
        summary: "Removing a member.",
        roleChanges: [],
        permissionChanges: [],
        removals: [
          {
            organizationId: 1,
            targetUserId: "u_x",
            targetName: "Georgi",
            rationale: "Left the company.",
          },
        ],
        invites: [],
        warnings: [],
        questions: [],
      }),
    );

    const user = await sendOrgMessage();

    // Step one is a confirm, never a one-click apply: an org write is not
    // something to execute off the first button the user sees.
    const confirm = await screen.findByText("Confirm org changes");
    expect(screen.queryByText("Apply org changes")).not.toBeInTheDocument();

    await user.click(confirm);

    expect(await screen.findByText("Apply org changes")).toBeInTheDocument();
  });

  /* ---- Phase 5: small plans that saved on their own ---- */

  it("shows a receipt instead of the confirm card for an auto-applied plan", async () => {
    const plan = {
      agentId: "task_planner",
      scope: { projectId: 1 },
      summary: "Added the release checklist.",
      creates: [{ title: "Release checklist", priority: "medium", clientRequestId: "c1-request" }],
      updates: [],
      statusChanges: [],
      deletes: [],
      comments: [],
      dependencies: [],
      risks: [],
      questionsForUser: [],
    };
    vi.stubGlobal(
      "fetch",
      mockAgentStream([
        ["start", { conversationId: "conv_auto" }],
        [
          "result",
          {
            draftId: "draft_auto",
            conversationId: "conv_auto",
            latencyMs: 10,
            a1: {
              intent: { type: "handoff" },
              handoff: { targetAgent: "task_planner", userIntent: "add a release checklist" },
            },
            plan: { kind: "tasks", draftId: "draft_auto", plan, autoApplied: { changed: 1 } },
            plans: [{ kind: "tasks", draftId: "draft_auto", plan, autoApplied: { changed: 1 } }],
            handoffErrors: [],
          },
        ],
      ]),
    );

    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);
    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "add a release checklist");
    await user.click(screen.getByText("Send"));

    expect(await screen.findByText(/Odysseus saved 1 change without asking/)).toBeInTheDocument();
    expect(screen.getByText(/Added the release checklist/)).toBeInTheDocument();
    expect(screen.queryByText("Confirm Task Plan")).not.toBeInTheDocument();
  });

  /* ---- Several plans in one turn ---- */

  it("gives every plan of a turn its own message, and says which handoff failed", async () => {
    const taskPlan = {
      agentId: "task_planner",
      scope: { projectId: 1 },
      summary: "Added the release checklist.",
      creates: [{ title: "Release checklist", priority: "medium", clientRequestId: "c1-request" }],
      updates: [],
      statusChanges: [],
      deletes: [],
      comments: [],
      dependencies: [],
      risks: [],
      questionsForUser: [],
    };
    const orgPlan = {
      summary: "Promoting Ivan to admin.",
      roleChanges: [
        {
          organizationId: 1,
          targetUserId: "u_ivan",
          targetName: "Ivan Petrov",
          currentRole: "member",
          newRole: "admin",
          rationale: "He runs the theatre programme.",
        },
      ],
      permissionChanges: [],
      removals: [],
      invites: [],
      warnings: [],
      questions: [],
    };
    const plans = [
      { kind: "org", draftId: "draft_org", plan: orgPlan },
      // Applied on its own: before, a second plan had no receipt and no Undo.
      { kind: "tasks", draftId: "draft_auto", plan: taskPlan, autoApplied: { changed: 1 } },
    ];
    vi.stubGlobal(
      "fetch",
      mockAgentStream([
        ["start", { conversationId: "conv_multi" }],
        [
          "result",
          {
            draftId: "draft_a1",
            conversationId: "conv_multi",
            latencyMs: 10,
            a1: {
              intent: { type: "handoff" },
              handoffs: [
                { targetAgent: "org_admin", userIntent: "make Ivan an admin" },
                { targetAgent: "task_planner", userIntent: "add a release checklist" },
                { targetAgent: "events_publisher", userIntent: "schedule the kickoff" },
              ],
            },
            plan: plans[0],
            plans,
            handoffErrors: [{ agent: "events_publisher", code: "AI_UNAVAILABLE" }],
          },
        ],
      ]),
    );

    const user = userEvent.setup();
    render(<ProjectIntelligenceChat />);
    await user.type(screen.getByPlaceholderText(/Message KAIROS AI/), "three things");
    await user.click(screen.getByText("Send"));

    // The first plan, as before.
    expect(await screen.findByText("Ivan Petrov")).toBeInTheDocument();
    expect(screen.getByText("Confirm org changes")).toBeInTheDocument();
    // The second one, with its receipt and its Undo.
    expect(screen.getByText(/saved 1 change without asking/)).toBeInTheDocument();
    expect(screen.getByText(/Added the release checklist/)).toBeInTheDocument();
    // And the third, which failed beside two that worked.
    expect(screen.getByText(/could not finish: The AI assistant is temporarily unavailable/)).toBeInTheDocument();
  });
});

