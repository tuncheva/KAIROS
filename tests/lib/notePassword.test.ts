import { describe, expect, it } from "vitest";

import { NOTE_PASSWORD_PATTERN, toNotePassword } from "~/lib/notePassword";

describe("note passwords", () => {
  it("accepts digits only", () => {
    expect(NOTE_PASSWORD_PATTERN.test("0042")).toBe(true);
    expect(NOTE_PASSWORD_PATTERN.test("12a4")).toBe(false);
    expect(NOTE_PASSWORD_PATTERN.test("12 34")).toBe(false);
    expect(NOTE_PASSWORD_PATTERN.test("")).toBe(false);
  });

  it("needs at least four digits", () => {
    expect(NOTE_PASSWORD_PATTERN.test("123")).toBe(false);
    expect(NOTE_PASSWORD_PATTERN.test("1")).toBe(false);
    expect(NOTE_PASSWORD_PATTERN.test("1234")).toBe(true);
    expect(NOTE_PASSWORD_PATTERN.test("123456")).toBe(true);
  });

  it("rejects non-ASCII digits the field would never produce", () => {
    // `\d` in a non-unicode regex is [0-9], so Arabic-Indic digits stay out.
    expect(NOTE_PASSWORD_PATTERN.test("١٢٣٤")).toBe(false);
  });

  it("drops everything but digits as the field is typed or pasted into", () => {
    expect(toNotePassword("12a3-4 5")).toBe("12345");
    expect(toNotePassword("pass")).toBe("");
    expect(toNotePassword("007")).toBe("007");
  });
});

describe("a refused new note password", () => {
  it("is recognised from the Zod error the router sends", async () => {
    const { NOTE_PASSWORD_MESSAGE, isNotePasswordRefusal } = await import("~/lib/notePassword");
    const zodRefusal = Object.assign(new Error("[...]"), {
      data: {
        code: "BAD_REQUEST",
        zodError: { formErrors: [], fieldErrors: { newPassword: [NOTE_PASSWORD_MESSAGE] } },
      },
    });
    expect(isNotePasswordRefusal(zodRefusal)).toBe(true);
    expect(isNotePasswordRefusal(new Error(`[{"message":"${NOTE_PASSWORD_MESSAGE}"}]`))).toBe(true);
    expect(
      isNotePasswordRefusal(
        Object.assign(new Error("Incorrect reset PIN"), { data: { code: "UNAUTHORIZED", zodError: null } }),
      ),
    ).toBe(false);
    expect(isNotePasswordRefusal(null)).toBe(false);
  });
});
