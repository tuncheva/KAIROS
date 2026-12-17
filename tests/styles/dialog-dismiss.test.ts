import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

/**
 * docs/theme.md §6: a dialog closes with the shared X icon button,
 * `ModalDismiss` in `ui/Modal`, and carries no `ESC` text label. Escape still
 * closes it from the keyboard.
 *
 * Eleven dialogs each carried their own icon close button before the shared
 * control existed. That is the drift this sweep stops: a primitive that exists
 * in `ui/Modal` being re-implemented locally, or the retired `ESC` label
 * coming back.
 *
 * Scope is anything modal — `role="dialog"`, `aria-modal`, or a consumer of
 * `useModalBehavior` / `MODAL_SHELL`. A non-modal rail, panel or inline peek is
 * not a dialog and keeps its icon close control.
 */

const componentsDir = path.resolve(__dirname, "../../src/components");

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.isFile() && p.endsWith(".tsx") ? [p] : [];
  });
}

const files = walk(componentsDir).map((p) => ({
  path: path.relative(componentsDir, p).split(path.sep).join("/"),
  source: fs.readFileSync(p, "utf-8"),
}));

const isModal = (src: string) =>
  src.includes('role="dialog"') ||
  src.includes("aria-modal") ||
  src.includes("useModalBehavior") ||
  src.includes("MODAL_SHELL");

describe("dialogs dismiss with the shared X control", () => {
  it("finds the dialogs it is meant to be checking", () => {
    // Guards against the walk silently matching nothing and the suite passing
    // for the wrong reason.
    expect(files.filter((f) => isModal(f.source)).length).toBeGreaterThan(5);
  });

  it.each(files.filter((f) => isModal(f.source)))(
    "$path closes through ModalDismiss, not its own icon button",
    ({ source }) => {
      const lines = source.split("\n");
      const offenders = lines.flatMap((line, i) => {
        if (!line.includes("aria-label") || !/close/i.test(line)) return [];
        const context = lines.slice(Math.max(0, i - 6), i + 4).join("\n");
        return /<X\b/.test(context) ? [i + 1] : [];
      });
      expect(offenders).toEqual([]);
    },
  );

  it("draws the close X in exactly one place", () => {
    const modal = files.find((f) => f.path === "ui/Modal.tsx")!;
    const dismiss = modal.source.slice(modal.source.indexOf("export function ModalDismiss"));
    expect(dismiss.slice(0, dismiss.indexOf("\n}\n"))).toMatch(/<X\b/);
  });

  it("shows no ESC text label on any close control", () => {
    const withEscLabel = files.filter(
      (f) => /^\s*(ESC|esc|Esc)\s*$/m.test(f.source) || /<kbd[^>]*>\s*esc\s*<\/kbd>/i.test(f.source),
    );
    expect(withEscLabel.map((f) => f.path)).toEqual([]);
  });
});
