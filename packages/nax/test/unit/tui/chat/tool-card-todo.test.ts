import { describe, expect, test } from "bun:test";
import { toolCardModel, toolTitle } from "@/tui/chat/tool-card";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

function todoCall(input: unknown): ToolEntry {
  return {
    kind: "tool",
    turnId: "t1",
    callId: "c1",
    name: "nax-todo__todo",
    input,
    startedAt: "2026-10-01T00:00:00.000Z",
    endedAt: "2026-10-01T00:00:00.000Z",
    status: "ok",
    preview: "ok",
    children: [],
  };
}
const summary = (input: unknown) => toolCardModel(todoCall(input), { expanded: false }).summary.map((l) => l.text);

describe("todo tool card", () => {
  test("AC-18 counts completed over total", () => {
    const items = [
      { text: "a", status: "completed" },
      { text: "b", status: "pending" },
      { text: "c", status: "pending" },
    ];
    expect(summary({ items })).toEqual(["Todo · 1/3"]);
  });
  test("AC-19 empty list is cleared", () => {
    expect(summary({ items: [] })).toEqual(["Todo · cleared"]);
  });
  test("AC-20 title", () => {
    expect(toolTitle("nax-todo__todo")).toBe("Todo");
  });
  test("AC-21 truncated input is updated", () => {
    expect(summary({ truncated: true, preview: "..." })).toEqual(["Todo · updated"]);
  });
});
