import { describe, expect, test } from "bun:test";
import { layoutTranscript } from "@/tui/chat/layout";
import { plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";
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
    const model = toolCardModel(todoCall({ items }), { expanded: false });
    expect(model.title).toBe("Todo");
    expect(model.summary.map((line) => line.text)).toEqual(["1/3 done"]);
    expect(model.summary[0]?.tone).toBe("muted");
  });
  test("AC-19 empty list is cleared", () => {
    expect(summary({ items: [] })).toEqual(["cleared"]);
  });
  test("AC-20 title", () => {
    expect(toolTitle("nax-todo__todo")).toBe("Todo");
  });
  test("AC-21 truncated input is updated", () => {
    expect(summary({ truncated: true, preview: "..." })).toEqual(["updated"]);
  });

  test("AC-11 draws the Todo title exactly once", () => {
    const entry = todoCall({
      items: [
        { text: "a", status: "completed" },
        { text: "b", status: "pending" },
        { text: "c", status: "pending" },
      ],
    });
    const rows = layoutTranscript([entry], {
      width: 80,
      theme: resolveChatTheme({ env: {}, colorLevel: 3 }),
      expanded: false,
    }).map(plainText);
    expect(rows.join("\n").match(/Todo/g)).toHaveLength(1);
  });
});
