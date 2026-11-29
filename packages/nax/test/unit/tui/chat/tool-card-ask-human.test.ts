import { describe, expect, test } from "bun:test";
import { ASK_PREVIEW_LINES, toolCardModel, toolTitle } from "@/tui/chat/tool-card";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

function asked(preview: string, expanded = false): ReturnType<typeof toolCardModel> {
  const entry: ToolEntry = {
    kind: "tool",
    turnId: "history-1",
    callId: "call-1",
    name: "ask_human",
    input: {},
    startedAt: "2026-10-01T00:00:00.000Z",
    endedAt: "2026-10-01T00:00:00.000Z",
    status: "ok",
    preview,
    children: [],
  };
  return toolCardModel(entry, { expanded });
}

describe("replayed ask_human tool cards", () => {
  test("AC-1 titles the card Asked", () => {
    expect(toolTitle("ask_human")).toBe("Asked");
  });

  test("AC-2 shows every answer in order with muted tone", () => {
    const model = asked("Who should draft the spec? -> This chat\nWho should review it? -> acp:codex");
    expect(model.summary).toEqual([
      { text: "Who should draft the spec? -> This chat", tone: "muted" },
      { text: "Who should review it? -> acp:codex", tone: "muted" },
    ]);
  });

  test("AC-3 collapsed preview shows four lines and counts the rest", () => {
    const model = asked("one\ntwo\nthree\nfour\nfive\nsix");
    expect(ASK_PREVIEW_LINES).toBe(4);
    expect(model.summary.map(({ text }) => text)).toEqual(["one", "two", "three", "four"]);
    expect(model.hiddenLines).toBe(2);
  });

  test("AC-4 expanded preview shows all lines without a hidden count", () => {
    const model = asked("one\ntwo\nthree\nfour\nfive\nsix", true);
    expect(model.summary.map(({ text }) => text)).toEqual(["one", "two", "three", "four", "five", "six"]);
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-5 whitespace-only preview says Done", () => {
    expect(asked(" \n  \t").summary).toEqual([{ text: "Done", tone: "muted" }]);
  });

  test("AC-6 leaves other tool summaries as their first preview line", () => {
    const entry: ToolEntry = {
      kind: "tool",
      turnId: "history-1",
      callId: "call-1",
      name: "nax-memory__search",
      input: {},
      startedAt: "2026-10-01T00:00:00.000Z",
      endedAt: "2026-10-01T00:00:00.000Z",
      status: "ok",
      preview: "Found 3 memories\nsecond line",
      children: [],
    };
    expect(toolCardModel(entry, { expanded: false }).summary).toEqual([{ text: "Found 3 memories", tone: "muted" }]);
  });

  test("AC-7 empty result says Done", () => {
    expect(asked("").summary).toEqual([{ text: "Done", tone: "muted" }]);
  });
});
