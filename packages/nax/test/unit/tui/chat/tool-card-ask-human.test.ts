import { describe, expect, test } from "bun:test";
import { ASK_PREVIEW_LINES, TOOL_ARG_LIMIT, toolCardModel, toolTitle } from "@/tui/chat/tool-card";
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

describe("Asked card argument (chat-transcript-honesty US-003)", () => {
  /** The card of one finished ask_human call, collapsed unless `expanded`. */
  function askedWith(input: unknown, expanded = false): ReturnType<typeof toolCardModel> {
    const entry: ToolEntry = {
      kind: "tool",
      turnId: "history-1",
      callId: "call-1",
      name: "ask_human",
      input,
      startedAt: "2026-10-01T00:00:00.000Z",
      endedAt: "2026-10-01T00:00:00.000Z",
      status: "ok",
      preview: "",
      children: [],
    };
    return toolCardModel(entry, { expanded });
  }

  test("AC-16 names the question the call put to the operator", () => {
    expect(askedWith({ text: "Merge PR #583 now?" }).arg).toBe("Merge PR #583 now?");
  });

  test("AC-17 elides a long question at TOOL_ARG_LIMIT", () => {
    const text = "q".repeat(80);
    expect(askedWith({ text }).arg).toBe(`${text.slice(0, TOOL_ARG_LIMIT)}…`);
  });

  test("AC-18 carries no argument for a call with no question in it", () => {
    expect(askedWith({}).arg).toBeUndefined();
    expect("arg" in askedWith({})).toBe(false);
  });

  test("AC-19 falls back to the first choice question when the text is blank", () => {
    const input = { text: " ", questions: [{ question: "Which reviewer?", options: [] }] };
    expect(askedWith(input).arg).toBe("Which reviewer?");
  });

  test("AC-20 prefers the text when both it and a choice question are present", () => {
    const input = { text: "Pick one", questions: [{ question: "Which reviewer?", options: [] }] };
    expect(askedWith(input).arg).toBe("Pick one");
  });

  test("takes the first question when the text is missing altogether", () => {
    const input = {
      questions: [
        { question: "Which reviewer?", options: [] },
        { question: "And then?", options: [] },
      ],
    };
    expect(askedWith(input).arg).toBe("Which reviewer?");
  });

  test.each([
    ["a blank question", { questions: [{ question: "  ", options: [] }] }],
    ["an empty question list", { questions: [] }],
    ["a question that is not a string", { questions: [{ question: 3, options: [] }] }],
    ["a non-array questions field", { questions: "Which reviewer?" }],
    ["a text that is not a string", { text: 7 }],
  ])("carries no argument for %s", (_label, input) => {
    expect(askedWith(input).arg).toBeUndefined();
  });
});

describe("Asked card argument and the answer rows together", () => {
  test("the argument names the question while the summary keeps every answer", () => {
    const entry: ToolEntry = {
      kind: "tool",
      turnId: "history-1",
      callId: "call-1",
      name: "ask_human",
      input: { text: "Who drafts the spec?" },
      startedAt: "2026-10-01T00:00:00.000Z",
      endedAt: "2026-10-01T00:00:00.000Z",
      status: "ok",
      preview: "Who drafts the spec? -> This chat",
      children: [],
    };
    const model = toolCardModel(entry, { expanded: false });
    expect(model.title).toBe("Asked");
    expect(model.arg).toBe("Who drafts the spec?");
    expect(model.summary).toEqual([{ text: "Who drafts the spec? -> This chat", tone: "muted" }]);
  });
});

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
      name: "Frobnicate",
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
