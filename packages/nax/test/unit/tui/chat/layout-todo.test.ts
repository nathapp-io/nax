import { describe, expect, test } from "bun:test";
import type { TodoItem } from "@nathapp/nax-agent";
import { TODO_PANEL_MAX_ROWS, todoPanelLines } from "@/tui/chat/layout-todo";

const UNICODE = { done: "✓", active: "▸", pending: "○", more: "…" };
const ASCII = { done: "+", active: ">", pending: "-", more: "..." };

function ten(overrides: (i: number) => TodoItem["status"]): TodoItem[] {
  return Array.from({ length: 10 }, (_, i) => ({ text: `i${i}`, status: overrides(i) }));
}
const opts = (maxRows: number, width = 80) => ({ maxRows, width, glyphs: UNICODE });

describe("todoPanelLines", () => {
  test("AC-1 no list gives no rows", () => {
    expect(todoPanelLines(undefined, opts(6))).toEqual([]);
  });
  test("AC-2 header and one row per item", () => {
    const list: TodoItem[] = [
      { text: "a", status: "completed" },
      { text: "b", status: "in_progress" },
      { text: "c", status: "pending" },
    ];
    expect(todoPanelLines(list, opts(6))).toEqual(["Todo 1/3", " ✓ a", " ▸ b", " ○ c"]);
  });
  test("AC-3 all completed collapses to one row", () => {
    const list: TodoItem[] = [
      { text: "a", status: "completed" },
      { text: "b", status: "completed" },
    ];
    expect(todoPanelLines(list, opts(6))).toEqual(["Todo 2/2 done"]);
  });
  test("AC-4 window centres on the in-progress item", () => {
    const list = ten((i) => (i === 2 ? "in_progress" : "pending"));
    expect(todoPanelLines(list, opts(6))).toEqual(["Todo 0/10", " ○ i1", " ▸ i2", " ○ i3", " ○ i4", "… 6 more"]);
  });
  test("AC-5 window clamps at the end", () => {
    const list = ten((i) => (i === 9 ? "in_progress" : "pending"));
    expect(todoPanelLines(list, opts(6))).toEqual(["Todo 0/10", " ○ i6", " ○ i7", " ○ i8", " ▸ i9", "… 6 more"]);
  });
  test("AC-6 focus falls to the first non-completed item", () => {
    const list = ten((i) => (i < 5 ? "completed" : "pending"));
    expect(todoPanelLines(list, opts(6))).toEqual(["Todo 5/10", " ✓ i4", " ○ i5", " ○ i6", " ○ i7", "… 6 more"]);
  });
  test("AC-7 never more than the cap", () => {
    const list = ten(() => "pending");
    expect(todoPanelLines(list, opts(20)).length).toBeLessThanOrEqual(TODO_PANEL_MAX_ROWS);
    expect(TODO_PANEL_MAX_ROWS).toBe(6);
  });
  test("AC-8 maxRows 1 is the header", () => {
    expect(
      todoPanelLines(
        ten(() => "pending"),
        opts(1),
      ),
    ).toEqual(["Todo 0/10"]);
  });
  test("AC-9 maxRows 2 is header and more", () => {
    expect(
      todoPanelLines(
        ten(() => "pending"),
        opts(2),
      ),
    ).toEqual(["Todo 0/10", "… 10 more"]);
  });
  test("AC-10 ASCII glyphs", () => {
    const list: TodoItem[] = [{ text: "a", status: "in_progress" }];
    expect(todoPanelLines(list, { maxRows: 6, width: 80, glyphs: ASCII })).toEqual(["Todo 0/1", " > a"]);
  });
  test("AC-11 rows clip to the width", () => {
    const list: TodoItem[] = [{ text: "x".repeat(100), status: "pending" }];
    const rows = todoPanelLines(list, opts(6, 40));
    expect(rows.length).toBe(2);
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(40);
  });
  test("clips wide characters by display width without splitting them", () => {
    const list: TodoItem[] = [{ text: "漢字😀".repeat(20), status: "pending" }];
    for (const row of todoPanelLines(list, opts(6, 21))) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(21);
    expect(todoPanelLines(list, opts(6, 21))[1]).not.toContain("\ufffd");
  });
  test("B2: control characters and tabs are sanitized", () => {
    const list: TodoItem[] = [{ text: "a\u001b[?1049lb\tc\u0007", status: "pending" }];
    const row = todoPanelLines(list, opts(6, 40))[1] ?? "";
    expect(row).not.toContain("\u001b");
    expect(row).not.toContain("\t");
    expect(row).not.toContain("\u0007");
    expect(Bun.stringWidth(row)).toBeLessThanOrEqual(40);
  });
});
