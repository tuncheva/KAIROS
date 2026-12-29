import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import fs from "fs";
import path from "path";

/**
 * The undo button under an applied plan. Its refusals and its "could not put
 * back" lines came from the server as English sentences and were rendered as
 * they were; they are worded here now, from codes and counts.
 */

let mutation: {
  mutate: ReturnType<typeof vi.fn>;
  isPending: boolean;
  error: unknown;
};
let onSuccess: ((res: unknown) => void) | undefined;

vi.mock("~/trpc/react", () => ({
  api: {
    agent: {
      undoAvailability: {
        useQuery: () => ({
          data: { available: true, expiresAt: new Date(Date.now() + 60_000).toISOString() },
        }),
      },
      undoApply: {
        useMutation: (opts: { onSuccess?: (res: unknown) => void }) => {
          onSuccess = opts.onSuccess;
          return mutation;
        },
      },
    },
  },
}));

const { UndoApplyButton, notReversedKey } = await import("~/components/projects/UndoApplyButton");
const { act } = await import("@testing-library/react");

/** What a `TRPCClientError` from `appError` looks like in the browser. */
function refusal(appCode: string | null, code: string, message: string) {
  return Object.assign(new Error(message), { data: { code, appCode } });
}

beforeEach(() => {
  mutation = { mutate: vi.fn(), isPending: false, error: null };
  onSuccess = undefined;
});

describe("UndoApplyButton", () => {
  it("says a refusal from its code, not the server's English", () => {
    mutation.error = refusal(
      "UNDO_WINDOW_PASSED",
      "BAD_REQUEST",
      "That change is older than the undo window. Edit or delete the tasks directly instead.",
    );
    render(<UndoApplyButton draftId="d1" kind="tasks" />);
    expect(screen.getByRole("alert").textContent).toBe(
      "The undo window has passed. Edit or delete the changes directly.",
    );
  });

  it("falls back on the generic line for a refusal it has no code for", () => {
    mutation.error = refusal(null, "INTERNAL_SERVER_ERROR", "connect ECONNREFUSED 10.0.0.3:5432");
    render(<UndoApplyButton draftId="d1" kind="tasks" />);
    const alert = screen.getByRole("alert").textContent ?? "";
    expect(alert).toBe("That didn't work. Please try again.");
    expect(alert).not.toContain("ECONNREFUSED");
  });

  it("words what could not be put back from the items, with plurals", () => {
    const { container } = render(<UndoApplyButton draftId="d1" kind="notes" />);
    act(() => {
      onSuccess?.({
        undone: { tasksDeleted: 0, notesDeleted: 1, tasksRestored: 0, notesRestored: 2 },
        notReversed: ["2 notes were changed after the plan was applied, so I left them as they are."],
        notReversedItems: [
          { reason: "changedSince", noun: "notes", count: 2 },
          { reason: "locked", noun: "notes", count: 1 },
        ],
      });
    });
    const text = container.textContent ?? "";
    expect(text).toContain("Partly undone");
    expect(text).toContain(
      "2 notes were changed after the plan was applied, so they were left as they are.",
    );
    expect(text).toContain("1 note was locked with a password after the change");
    // Not the server's sentence.
    expect(text).not.toContain("so I left them");
  });

  it("has a line for every item the server can send, and none for one it cannot", () => {
    for (const reason of ["changedSince", "truncated", "noHistory", "deleted"] as const) {
      expect(notReversedKey({ reason, noun: "tasks", count: 1 })).toBeTruthy();
      expect(notReversedKey({ reason, noun: "notes", count: 1 })).toBeTruthy();
    }
    expect(notReversedKey({ reason: "locked", noun: "notes", count: 1 })).toBeTruthy();
    expect(notReversedKey({ reason: "locked", noun: "tasks", count: 1 })).toBeNull();
  });
});

describe("the chat's plan buttons", () => {
  it("never put the server's err.message in a bubble", () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, "../../src/components/projects/ProjectIntelligenceChat.tsx"),
      "utf-8",
    );
    // The doc comment that explains the change mentions it once, in backticks.
    const uses = source.match(/[^`]err\.message/g) ?? [];
    expect(uses).toEqual([]);
    expect(source).toContain("agentActionErrorKey(err)");
  });
});
