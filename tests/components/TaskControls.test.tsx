import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";

/**
 * What a view-only member sees on a project's tasks.
 *
 * The panel painted every edit control on project write access, which every
 * organisation member has — a mentor marked "view only" saw "New task",
 * "Edit task" and "Mark as done", and each press came back refused. The
 * controls now follow the flags the task mutations check, as the server
 * reports them.
 */

const deleteMutate = vi.fn();
const discardMutate = vi.fn();

const USER = "user-me";

/** Rewritten per test — this is the whole subject of the file. */
let caps: Record<string, unknown> = {};

const TASK = {
  id: 42,
  title: "Book the venue",
  description: "",
  status: "pending",
  priority: "medium",
  dueDate: null,
  completedAt: null,
  completionNote: null,
  orderIndex: 0,
  createdAt: new Date("2026-02-01"),
  lastEditedAt: null,
  assignedTo: null,
  createdBy: null,
  completedBy: null,
  lastEditedBy: null,
};

vi.mock("~/trpc/react", () => {
  const query = (get: () => unknown) => ({
    useQuery: () => ({
      data: get(),
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    }),
  });
  const invalidate = (): unknown =>
    new Proxy(() => Promise.resolve(), {
      get: () => invalidate(),
      apply: () => Promise.resolve(),
    });
  const noop = {
    useMutation: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  };

  return {
    api: {
      useUtils: () => new Proxy({}, { get: () => invalidate() }),
      project: {
        getById: query(() => ({ ...caps, id: 7, title: "P", tasks: [TASK], collaborators: [], assignees: [] })),
      },
      task: {
        getByProject: query(() => [TASK]),
        getProjectActivity: query(() => []),
        getActivityLog: query(() => []),
        delete: { useMutation: () => ({ mutate: deleteMutate, isPending: false }) },
        adminDiscard: {
          useMutation: () => ({ mutate: discardMutate, isPending: false }),
        },
        create: noop,
        update: noop,
        updateStatus: noop,
        setCompletionNote: noop,
      },
      organization: { getMembers: query(() => []) },
      settings: { get: query(() => null) },
      agent: { generateTaskDrafts: noop, extractTasksFromPdf: noop },
    },
  };
});

const { ProjectTasksPanel } = await import(
  "~/components/projects/ProjectTasksPanel"
);


const MENTOR = {
  createdById: "someone-else",
  userHasWriteAccess: true,
  userCanDeleteTasks: false,
  userCanDiscardTasks: false,
  userCanEditTasks: false,
  userCanCreateTasks: false,
};

describe("task controls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows a view-only member no edit controls", () => {
    caps = MENTOR;
    render(<ProjectTasksPanel projectId={7} userId={USER} />);

    expect(screen.queryByRole("button", { name: "New task" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit task" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add subtask" })).toBeNull();
    expect(screen.getByRole("button", { name: "Mark as done" })).toBeDisabled();
  });

  it("shows them to a member who may create and edit tasks", () => {
    caps = { ...MENTOR, userCanEditTasks: true, userCanCreateTasks: true };
    render(<ProjectTasksPanel projectId={7} userId={USER} />);

    expect(screen.getByRole("button", { name: "New task" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit task" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add subtask" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mark as done" })).not.toBeDisabled();
  });

  it("lets someone who may edit but not create still edit", () => {
    caps = { ...MENTOR, userCanEditTasks: true };
    render(<ProjectTasksPanel projectId={7} userId={USER} />);

    expect(screen.queryByRole("button", { name: "New task" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit task" })).toBeTruthy();
  });
});
