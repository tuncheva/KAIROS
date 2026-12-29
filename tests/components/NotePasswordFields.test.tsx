import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { NOTE_PASSWORD_MESSAGE, NOTE_PASSWORD_MIN_LENGTH } from "~/lib/notePassword";

/**
 * The fields that set a note password say the rule before it is broken —
 * "at least four digits", from `NOTE_PASSWORD_MIN_LENGTH` — and a refusal
 * from the server is said in the user's language, not as the router's
 * English sentence.
 */

let onError: ((err: unknown) => void) | undefined;
const mutate = vi.fn();
const noop = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    note: {
      resetPasswordWithPin: {
        useMutation: (opts: { onError?: (err: unknown) => void }) => {
          onError = opts.onError;
          return { mutate, isPending: false };
        },
      },
    },
  },
}));

const { DialogPasswordField } = await import("~/components/notes/notesDialog");
const { RecoverClient } = await import("~/app/(app)/notes/[noteId]/recover/RecoverClient");
const { act } = await import("@testing-library/react");

function refusal(code: string, message: string, zodError: unknown = null) {
  return Object.assign(new Error(message), { data: { code, zodError } });
}

beforeEach(() => {
  mutate.mockReset();
  onError = undefined;
});

describe("DialogPasswordField", () => {
  it("shows the minimum length on a field that sets a password", () => {
    render(<DialogPasswordField id="p" label="New password" value="" onChange={noop} numeric />);
    expect(screen.getByText(`Numbers only, at least ${NOTE_PASSWORD_MIN_LENGTH}.`)).toBeTruthy();
  });

  it("leaves it off a confirm field and a field that checks a password", () => {
    const { container } = render(
      <>
        <DialogPasswordField id="c" label="Confirm" value="" onChange={noop} numeric hint={false} />
        <DialogPasswordField id="u" label="Password" value="" onChange={noop} />
      </>,
    );
    expect(container.textContent).not.toContain("at least");
  });
});

describe("RecoverClient", () => {
  function fill(password: string, confirm = password, pin = "1234") {
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: password } });
    fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: confirm } });
    fireEvent.change(screen.getByLabelText("Reset PIN"), { target: { value: pin } });
    fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
  }

  it("shows the rule under the new password", () => {
    render(<RecoverClient noteId="7" />);
    expect(screen.getByText(`Numbers only, at least ${NOTE_PASSWORD_MIN_LENGTH}.`)).toBeTruthy();
  });

  it("refuses a short password before sending it", () => {
    render(<RecoverClient noteId="7" />);
    fill("123");
    expect(mutate).not.toHaveBeenCalled();
    expect(screen.getByText("The password must be at least 4 digits.")).toBeTruthy();
  });

  it("says the server's refusals in its own words", () => {
    render(<RecoverClient noteId="7" />);
    fill("123456");
    expect(mutate).toHaveBeenCalledOnce();

    act(() => onError?.(refusal("UNAUTHORIZED", "Incorrect reset PIN")));
    expect(screen.getByText("Incorrect reset PIN.")).toBeTruthy();

    act(() =>
      onError?.(
        refusal("BAD_REQUEST", "[...]", {
          formErrors: [],
          fieldErrors: { newPassword: [NOTE_PASSWORD_MESSAGE] },
        }),
      ),
    );
    expect(screen.getByText("The password must be at least 4 digits.")).toBeTruthy();
    expect(screen.queryByText(NOTE_PASSWORD_MESSAGE)).toBeNull();

    act(() => onError?.(refusal("INTERNAL_SERVER_ERROR", "connect ECONNREFUSED")));
    expect(screen.getByText("The password wasn't reset. Please try again.")).toBeTruthy();
    expect(screen.queryByText(/ECONNREFUSED/)).toBeNull();
  });
});
