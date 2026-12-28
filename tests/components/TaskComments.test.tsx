import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

/**
 * The comment list and box inside the task drawer. The procedures are covered
 * by tests/integration/taskComments.test.ts; this checks what a person sees
 * and that the box posts the trimmed text without saving the task.
 */

const addMutate = vi.fn();
const deleteMutate = vi.fn();
let comments: unknown[] = [];

vi.mock("~/hooks/useDateFormat", () => ({
  useDateFormat: () => ({ formatDate: () => "27 Dec" }),
}));

vi.mock("~/trpc/react", () => {
  const invalidate = (): unknown =>
    new Proxy(() => Promise.resolve(), {
      get: () => invalidate(),
      apply: () => Promise.resolve(),
    });
  return {
    api: {
      useUtils: () => new Proxy({}, { get: () => invalidate() }),
      task: {
        listComments: {
          useQuery: () => ({ data: comments, isLoading: false }),
        },
        addComment: {
          useMutation: () => ({ mutate: addMutate, isPending: false }),
        },
        deleteComment: {
          useMutation: () => ({ mutate: deleteMutate, isPending: false }),
        },
      },
    },
  };
});

const { TaskComments } = await import("~/components/projects/TaskComments");

beforeEach(() => {
  addMutate.mockReset();
  deleteMutate.mockReset();
  comments = [];
});

describe("TaskComments", () => {
  it("says there are no comments yet", () => {
    render(<TaskComments taskId={7} />);
    expect(screen.getByText("No comments yet.")).toBeTruthy();
  });

  it("lists comments with their authors, and a delete control only where allowed", () => {
    comments = [
      {
        id: 1,
        content: "Written by the agent",
        createdAt: new Date(),
        author: { id: "a", name: "Desi", image: null },
        canDelete: false,
      },
      {
        id: 2,
        content: "Mine",
        createdAt: new Date(),
        author: { id: "b", name: "Ivan", image: null },
        canDelete: true,
      },
    ];
    render(<TaskComments taskId={7} />);

    expect(screen.getByText("Written by the agent")).toBeTruthy();
    expect(screen.getByText("Desi")).toBeTruthy();
    const deletes = screen.getAllByRole("button", { name: "Delete" });
    expect(deletes).toHaveLength(1);
    fireEvent.click(deletes[0]!);
    expect(deleteMutate).toHaveBeenCalledWith({ commentId: 2 });
  });

  it("posts the trimmed text, and not an empty one", () => {
    render(<TaskComments taskId={7} />);
    const box = screen.getByLabelText("Comments");
    const post = screen.getByRole("button", { name: "Post" });

    fireEvent.change(box, { target: { value: "   " } });
    expect((post as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(box, { target: { value: "  Looks good  " } });
    fireEvent.click(post);
    expect(addMutate).toHaveBeenCalledWith({
      taskId: 7,
      content: "Looks good",
    });
  });

  it("posts on ⌘/Ctrl + Enter without letting the drawer's shortcut save the task", () => {
    const drawerShortcut = vi.fn();
    window.addEventListener("keydown", drawerShortcut);
    render(<TaskComments taskId={7} />);
    const box = screen.getByLabelText("Comments");

    fireEvent.change(box, { target: { value: "Quick note" } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });

    expect(addMutate).toHaveBeenCalledWith({
      taskId: 7,
      content: "Quick note",
    });
    expect(drawerShortcut).not.toHaveBeenCalled();
    window.removeEventListener("keydown", drawerShortcut);
  });
});
