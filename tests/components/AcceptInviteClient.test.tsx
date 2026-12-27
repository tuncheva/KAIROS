import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

/**
 * A mangled invite link fails input validation, and the error's message is
 * then zod's issue list as JSON. The page used to print it as is.
 */

let peekError: { message: string; data: { code: string } } | null = null;

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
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
      organization: {
        peekInvite: {
          useQuery: () => ({
            isLoading: false,
            isError: peekError !== null,
            error: peekError,
            data: undefined,
            refetch: vi.fn(),
          }),
        },
        acceptInviteByToken: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
        declineInvite: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
      },
    },
  };
});

const { AcceptInviteClient } = await import(
  "~/components/orgs/AcceptInviteClient"
);

const ZOD_JSON = JSON.stringify([
  {
    code: "too_small",
    minimum: 16,
    type: "string",
    message: "String must contain at least 16 character(s)",
    path: ["token"],
  },
]);

describe("AcceptInviteClient", () => {
  it("shows a translated sentence, not zod's JSON, for a malformed link", () => {
    peekError = { message: ZOD_JSON, data: { code: "BAD_REQUEST" } };
    const { container } = render(<AcceptInviteClient token="abc" />);
    expect(screen.getByText("This invitation link isn't valid.")).toBeTruthy();
    expect(container.textContent).not.toContain('"code"');
  });

  it("shows a translated sentence for any other failure", () => {
    peekError = {
      message: "Internal server error",
      data: { code: "INTERNAL_SERVER_ERROR" },
    };
    const { container } = render(
      <AcceptInviteClient token="a-long-enough-token" />,
    );
    expect(
      screen.getByText("The invitation couldn't be checked. Try again."),
    ).toBeTruthy();
    expect(container.textContent).not.toContain("Internal server error");
  });
});
