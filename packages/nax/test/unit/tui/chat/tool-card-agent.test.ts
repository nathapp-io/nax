/**
 * Agent cards (chat-transcript-readability US-005).
 *
 * A finished `nax-agents__run` card used to say only `Done (N tool uses · span)` and, expanded,
 * its child calls — the subagent's answer, which is the call's *result*, was never drawn even
 * with ctrl+o, so a reviewer's report stayed hidden behind a one-line count. The card now shows
 * the answer under its first row: the first `AGENT_ANSWER_PREVIEW_LINES` non-blank lines while
 * collapsed (each clipped to one row, the rest counted), every line — blank ones included —
 * once expanded, after the children. A truncated answer still ends with the truncation row.
 *
 * A native replay cannot rebuild a run's children or its span, so `replayCall` marks what it
 * rebuilds as `replayed` and such a card says `Done` and shows its answer, inventing no counts.
 *
 * These cases go through `toolCardModel` and `layoutTranscript` rather than the helper, because
 * the seam under test is the card's own summary and the rows the layout draws; the two replay
 * cases go through `replayHistory` for the same reason.
 */
import { describe, expect, test } from "bun:test";
import { toolResultPreview } from "@nathapp/nax-agent";
import type { ChatHistory } from "@/chat";
import { replayHistory } from "@/tui/chat/history-replay";
import { layoutTranscript } from "@/tui/chat/layout";
import { plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";
import { type CardLine, toolCardModel } from "@/tui/chat/tool-card";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const AT = "2026-10-01T00:00:00.000Z";
/** `AT` plus 38 seconds: the span a two-child agent run reports. */
const AT_PLUS_38S = "2026-10-01T00:00:38.000Z";
/** The provider-qualified name of the `nax-agents` provider's `run` tool. */
const AGENT_RUN = "nax-agents__run";
/** The byte cap nax-agent applies to a preview; a result that reaches it was cut short. */
const PREVIEW_CAP_BYTES = 4096;
/** The `Done (2 tool uses · 38s)` row a two-child, 38-second agent run opens with. */
const TWO_CHILD_ROW = "Done (2 tool uses · 38s)";
/** The theme the layout cases draw with: Unicode glyphs, so `⎿` and `…`. */
const theme = resolveChatTheme({ env: {}, colorLevel: 3 });
/** The lines of a reviewer's answer, one blank between the summary and the findings. */
const ANSWER_PREVIEW = ["Found 2 issues.", "", "- a", "- b", "- c"].join("\n");
/** An ACP assistant message, which replay reads as its reply plus one entry per tool line. */
const ACP_ORIGIN = { provider: "acp:cursor", model: "default" } as const;

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;
type ToolChild = ToolEntry["children"][number];

function child(callId: string, name: string, input: unknown): ToolChild {
  return { callId, name, input, status: "running" };
}

function toolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    turnId: "t1",
    callId: "c1",
    name: AGENT_RUN,
    input: { agent: "reviewer", task: "review" },
    startedAt: AT,
    endedAt: AT_PLUS_38S,
    status: "ok",
    children: [],
    ...overrides,
  };
}

/** The two finished children AC-4 states, in the order the card lists them. */
function twoChildren(): readonly ToolChild[] {
  return [child("c1", "Read", { path: "a.ts" }), child("c2", "Bash", { command: "ls" })];
}

/** A finished, live (not replayed) agent run whose answer is `preview`. */
function liveAgent(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return toolEntry({ children: twoChildren(), preview: ANSWER_PREVIEW, ...overrides });
}

/** `preview` lines of `line` that together reach nax-agent's byte cap without a marker line. */
function answerAtCap(line = "answer line"): string {
  const rows: string[] = [];
  let bytes = 0;
  while (bytes < PREVIEW_CAP_BYTES) {
    rows.push(line);
    bytes = Buffer.byteLength(rows.join("\n"), "utf8");
  }
  return rows.join("\n");
}

/** The summary texts of one card. */
function texts(model: ReturnType<typeof toolCardModel>): readonly string[] {
  return model.summary.map((row) => row.text);
}

/** The card of one entry, collapsed unless `expanded`. */
function agentCard(entry: ToolEntry, expanded = false): ReturnType<typeof toolCardModel> {
  return toolCardModel(entry, { expanded });
}

/** One stored native turn: an assistant message calling `nax-agents__run`, and its result. */
const AGENT_CALL = { id: "a1", name: AGENT_RUN, input: { agent: "reviewer", task: "review" } } as const;
const AGENT_ANSWER = "Review clean.\nNo blockers.";
const STORED_AGENT_TURN: ChatHistory = {
  messages: [
    { role: "assistant", content: "", toolCalls: [AGENT_CALL] },
    { role: "tool-result", toolCallId: "a1", content: AGENT_ANSWER },
  ],
};

/** The rows a resumed transcript draws of that stored turn, at width 80, collapsed. */
function storedAgentRows(): readonly string[] {
  return layoutTranscript(replayHistory(STORED_AGENT_TURN), { width: 80, theme, expanded: false }).map(plainText);
}

describe("replayHistory provenance", () => {
  test("AC-1: a natively replayed tool entry is marked replayed", () => {
    const entries = replayHistory(STORED_AGENT_TURN);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "tool", callId: "a1", name: AGENT_RUN, replayed: true });
  });

  test("AC-2: an ACP-replayed tool entry carries no replayed key", () => {
    const content = "x\n[tool] Read";
    const entries = replayHistory({ messages: [{ role: "assistant", content, origin: ACP_ORIGIN }] });
    const tools = entries.filter((entry) => entry.kind === "tool");
    expect(tools).toHaveLength(1);
    expect(tools.filter((entry) => "replayed" in entry)).toEqual([]);
  });
});

describe("toolCardModel finished agent answer", () => {
  test("AC-3: a replayed run with no children and no answer says only Done", () => {
    const model = agentCard(toolEntry({ replayed: true, preview: "", startedAt: AT, endedAt: AT }));
    expect(texts(model)).toEqual(["Done"]);
  });

  test("AC-4: a collapsed run shows its count, then the first three answer lines", () => {
    const model = agentCard(liveAgent());
    expect(texts(model)).toEqual([TWO_CHILD_ROW, "Found 2 issues.", "- a", "- b"]);
  });

  test("AC-5: every collapsed answer row is plain and clipped to one row", () => {
    const model = agentCard(liveAgent());
    const answers: readonly CardLine[] = model.summary.slice(1);
    expect(answers).toEqual([
      { text: "Found 2 issues.", tone: "plain", clip: true },
      { text: "- a", tone: "plain", clip: true },
      { text: "- b", tone: "plain", clip: true },
    ]);
  });

  test("AC-6: the collapse counts the withheld answer lines as well as the children", () => {
    expect(agentCard(liveAgent()).hiddenLines).toBe(3);
  });

  test("AC-7: an expanded run lists its children, then every answer line including blanks", () => {
    const model = agentCard(liveAgent(), true);
    expect(texts(model)).toEqual([TWO_CHILD_ROW, "Read(a.ts)", "Bash(ls)", "Found 2 issues.", "", "- a", "- b", "- c"]);
  });

  test("AC-8: no expanded row is clipped, the answer lines included", () => {
    const model = agentCard(liveAgent(), true);
    expect(model.summary.filter((row) => row.clip === true)).toEqual([]);
    expect(texts(model)).toContain("- c");
  });

  test("AC-9: a blank answer adds no row, where content does", () => {
    expect(texts(agentCard(liveAgent({ preview: "\n  \n" })))).toEqual([TWO_CHILD_ROW]);
    expect(texts(agentCard(liveAgent({ preview: "found" })))).toEqual([TWO_CHILD_ROW, "found"]);
  });

  test("AC-10: a blank answer leaves only the children in the collapse count", () => {
    const model = agentCard(liveAgent({ preview: "\n  \n" }));
    expect(model.hiddenLines).toBe(2);
    expect(model.summary).toHaveLength(1);
    expect(agentCard(liveAgent({ preview: "\n\n\n\n\n" })).hiddenLines).toBe(2);
  });

  test("AC-11: an answer that filled the byte cap ends with the bare truncation row", () => {
    const preview = answerAtCap();
    expect(Buffer.byteLength(preview, "utf8")).toBeGreaterThanOrEqual(PREVIEW_CAP_BYTES);
    const model = agentCard(toolEntry({ preview, children: [] }));
    expect(model.summary.at(-1)).toEqual({ text: "… truncated", tone: "muted" });
  });

  test("B1: an answer the cap cut inside a multibyte codepoint ends with the truncation row", () => {
    const preview = toolResultPreview("日".repeat(2000));
    expect(Buffer.byteLength(preview, "utf8")).toBe(PREVIEW_CAP_BYTES - 1);
    const model = agentCard(toolEntry({ preview, children: [] }));
    expect(model.summary.at(-1)).toEqual({ text: "… truncated", tone: "muted" });
  });

  test("AC-12: a marker line is replaced by the counted truncation row", () => {
    const preview = ["Found it.", "... [truncated: showing 9 of 40 bytes]"].join("\n");
    const model = agentCard(toolEntry({ preview, children: [], startedAt: AT, endedAt: AT }));
    expect(texts(model)).toEqual(["Done (0 tool uses · 0s)", "Found it.", "… truncated · showing 9 of 40 bytes"]);
  });

  test("B1: an expanded answer drops its trailing blank lines", () => {
    const model = agentCard(liveAgent({ preview: "report\n\n  \n" }), true);
    expect(texts(model)).toEqual([TWO_CHILD_ROW, "Read(a.ts)", "Bash(ls)", "report"]);
  });

  test("B1: an expanded answer keeps its inner blank lines", () => {
    const model = agentCard(liveAgent({ preview: "report\n\n- a\n\n" }), true);
    expect(texts(model)).toEqual([TWO_CHILD_ROW, "Read(a.ts)", "Bash(ls)", "report", "", "- a"]);
  });

  test("B1: an expanded cut answer still ends with the truncation row after trailing blanks", () => {
    const preview = ["report", "", "  ", "... [truncated: showing 5 of 40 bytes]"].join("\n");
    const model = agentCard(toolEntry({ preview, children: [], startedAt: AT, endedAt: AT }), true);
    expect(texts(model)).toEqual(["Done (0 tool uses · 0s)", "report", "… truncated · showing 5 of 40 bytes"]);
  });
});

test("B1 leaves exactly one separator row after an expanded answer with trailing blanks", () => {
  const entries: readonly TranscriptEntry[] = [
    liveAgent({ preview: "report\n\n  \n" }),
    { kind: "reply", turnId: "t1", text: "next" },
  ];
  const rows = layoutTranscript(entries, { width: 80, theme, expanded: true }).map(plainText);
  const answerRow = rows.findIndex((row) => row.endsWith("report"));
  const between = rows.slice(answerRow + 1, rows.indexOf("⏺ next"));
  expect(between).toHaveLength(1);
  expect(between[0]?.trim()).toBe("");
});

describe("layoutTranscript of a replayed agent card", () => {
  test("AC-13: a resumed run says Done, inventing no counts", () => {
    expect(storedAgentRows().filter((row) => row.endsWith("Done"))).not.toEqual([]);
  });

  test("AC-14: a resumed run draws the first line of its stored answer", () => {
    expect(storedAgentRows().filter((row) => row.endsWith("Review clean."))).not.toEqual([]);
  });

  test("AC-15: a resumed run draws the rest of its stored answer", () => {
    expect(storedAgentRows().filter((row) => row.endsWith("No blockers."))).not.toEqual([]);
  });

  test("AC-16: a resumed run states no tool-use count", () => {
    expect(storedAgentRows().filter((row) => row.includes("tool uses"))).toEqual([]);
  });
});
