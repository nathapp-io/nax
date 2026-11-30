/**
 * Picker detail column (chat UI audit item 13): every row's detail starts in the same column,
 * the widest label's, so the model picker's `recent · effort high` reads as one column.
 */

import { describe, expect, test } from "bun:test";
import { type PickerEntry, type PickerModel, pickerLayout } from "@/tui/chat/Picker";
import { plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";

const theme = resolveChatTheme({ env: {}, colorLevel: 0 });

function modelOf(entries: readonly PickerEntry[]): PickerModel {
  return { kind: "model", title: "Switch model", entries };
}

/** The entry rows only: the frame's rule, title and filter row come first, the closing rule last. */
function entryRows(model: PickerModel, width = 120): readonly string[] {
  const lines = pickerLayout(model, { width, theme, budget: 20 }).lines.map(plainText);
  return lines.slice(3, -1);
}

describe("picker detail column", () => {
  test("starts every row's detail in the column after the widest label", () => {
    const rows = entryRows(
      modelOf([
        { value: "a", label: "opencode-go/deepseek-v4.1-flash", detail: "recent · effort high", current: true },
        { value: "b", label: "minimax/M3", detail: "effort default" },
        { value: "c", label: "openai-codex/gpt-6.1-sol", detail: "recent · effort high" },
      ]),
    );
    const starts = rows.map((row) => row.search(/recent|effort/));
    expect(new Set(starts).size).toBe(1);
    expect(rows[1]).toContain("minimax/M3                       effort default");
  });

  test("keeps the current marker after the detail", () => {
    const rows = entryRows(modelOf([{ value: "a", label: "a", detail: "effort high", current: true }]));
    expect(rows[0]?.trimEnd().endsWith("effort high  (current)")).toBe(true);
  });

  test("does not pad a row without a detail", () => {
    const rows = entryRows(
      modelOf([
        { value: "a", label: "a-long-label", detail: "effort high" },
        { value: "b", label: "b" },
      ]),
    );
    expect(rows[1]?.trimEnd().endsWith("b")).toBe(true);
    expect(rows[1]).toBe(rows[1]?.trimEnd());
  });

  test("never pads a label past half the width, so a long label cannot push details off", () => {
    const long = "x".repeat(70);
    const rows = entryRows(
      modelOf([
        { value: "a", label: long, detail: "effort high" },
        { value: "b", label: "short", detail: "effort low" },
      ]),
      80,
    );
    expect(rows[1]?.indexOf("effort low")).toBeLessThanOrEqual(2 + 40 + 2);
  });

  test("pads only to the widest label drawn, not one scrolled out of the window", () => {
    const entries: PickerEntry[] = [
      ...Array.from({ length: 8 }, (_unused, at) => ({ value: `m${at}`, label: `p/m${at}`, detail: "effort high" })),
      { value: "long", label: "p/a-much-longer-model-name", detail: "effort high" },
    ];
    const lines = pickerLayout(modelOf(entries), { width: 120, theme, budget: 20 }).lines.map(plainText);
    expect(lines.find((line) => line.includes("p/m0"))).toContain("p/m0  effort high");
  });
});
