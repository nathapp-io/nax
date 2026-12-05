import { describe, expect, test } from "bun:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { TurnEvent } from "@nathapp/nax-agent";
import { createTurnCollector } from "#src/client/events";
import { UNANSWERED_PREVIEW } from "#src/client/tool-events";
import { createCostMeter } from "#src/client/usage";

const SECRET = "s3cr3t-token-value-0123";

const say = (text: string): SessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});
const think = (text: string): SessionUpdate => ({
  sessionUpdate: "agent_thought_chunk",
  content: { type: "text", text },
});

function setup(secrets: readonly string[] = []) {
  const events: TurnEvent[] = [];
  const collector = createTurnCollector((e) => events.push(e), { secrets });
  return { events, collector };
}

describe("createTurnCollector: text and thoughts (spec §6.7, D5-g)", () => {
  test("agent text is text_delta and the output; thoughts are thinking_delta and not output", () => {
    const { events, collector } = setup();
    collector.onUpdate(say("Hel"));
    collector.onUpdate(think("hmm"));
    collector.onUpdate(say("lo"));
    expect(events).toEqual([
      { type: "text_delta", round: 0, text: "Hel" },
      { type: "thinking_delta", round: 0, text: "hmm" },
      { type: "text_delta", round: 0, text: "lo" },
    ]);
    expect(collector.output()).toBe("Hello");
  });

  test("a secret split across text chunks never reaches a delta whole or in joinable parts", () => {
    const { events, collector } = setup([SECRET]);
    collector.onUpdate(say("key s3cr3t-tok"));
    collector.onUpdate(say("en-value-0123 ok"));
    collector.finish();
    const deltas = events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
    expect(deltas.join("")).toBe("key [REDACTED] ok");
    expect(collector.output()).toBe("key [REDACTED] ok");
  });

  test("held text flushes before the other stream and before tool events, keeping the order", () => {
    const { events, collector } = setup([SECRET]);
    collector.onUpdate(say("before"));
    collector.onUpdate(think("thinking"));
    collector.onUpdate({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read", status: "in_progress" });
    collector.onUpdate(say("after"));
    collector.finish();
    expect(events.map((e) => e.type)).toEqual([
      "text_delta",
      "thinking_delta",
      "tool_call",
      "text_delta",
      "tool_result",
    ]);
  });

  test("text runs around a tool call stay separate in the output and the delta stream (#3011)", () => {
    const { events, collector } = setup();
    collector.onUpdate(say("A."));
    collector.onUpdate({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read", status: "in_progress" });
    collector.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
    collector.onUpdate(say("B"));
    collector.onUpdate(say("C"));
    collector.finish();
    const deltas = events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
    expect(collector.output()).toBe("A.\n\nBC");
    expect(deltas.join("")).toBe("A.\n\nBC");
  });

  test("a tool call before any text adds no leading separator (#3011)", () => {
    const { events, collector } = setup();
    collector.onUpdate({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read", status: "in_progress" });
    collector.onUpdate(say("B"));
    collector.finish();
    const deltas = events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
    expect(collector.output()).toBe("B");
    expect(deltas).toEqual(["B"]);
  });

  test("a late update of a known tool call does not split a text run (#3011)", () => {
    const { events, collector } = setup();
    collector.onUpdate({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read", status: "in_progress" });
    collector.onUpdate(say("Reading the"));
    collector.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
    collector.onUpdate(say(" file now"));
    collector.finish();
    const deltas = events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
    expect(collector.output()).toBe("Reading the file now");
    expect(deltas.join("")).toBe("Reading the file now");
  });

  test("consecutive tool calls and an empty chunk add one separator before the next text (#3011)", () => {
    const { collector } = setup();
    collector.onUpdate(say("A."));
    collector.onUpdate({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read", status: "in_progress" });
    collector.onUpdate({ sessionUpdate: "tool_call", toolCallId: "c2", title: "Grep", status: "in_progress" });
    collector.onUpdate(say(""));
    collector.onUpdate(think("hmm"));
    collector.onUpdate(say("B"));
    collector.finish();
    expect(collector.output()).toBe("A.\n\nB");
  });

  test("non-text chunks, user chunks, plans and mode updates are dropped", () => {
    const { events, collector } = setup();
    collector.onUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "AA", mimeType: "image/png" },
    });
    collector.onUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "me" } });
    collector.onUpdate({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
    collector.finish();
    expect(events).toEqual([]);
    expect(collector.output()).toBe("");
  });
});

describe("createTurnCollector: plan -> todo_list", () => {
  type Status = "pending" | "in_progress" | "completed";
  const plan = (entries: { content: string; status: Status }[]): SessionUpdate => ({
    sessionUpdate: "plan",
    entries: entries.map((e) => ({ priority: "medium", ...e })),
  });
  /** A wire payload the SDK types do not allow; JSON.parse yields `any`, so no cast is needed. */
  const runtimeUpdate = (value: object): SessionUpdate => JSON.parse(JSON.stringify(value));
  const entry = (content: string, status: Status = "pending") => ({ content, status });

  test("AC-1: maps entries, dropping priority", () => {
    const { events, collector } = setup();
    collector.onUpdate({
      sessionUpdate: "plan",
      entries: [
        { content: "Read", priority: "high", status: "completed" },
        { content: "Fix", priority: "low", status: "in_progress" },
      ],
    });
    expect(events).toEqual([
      {
        type: "todo_list",
        source: "acp",
        items: [
          { text: "Read", status: "completed" },
          { text: "Fix", status: "in_progress" },
        ],
      },
    ]);
  });

  test("B1: plan text is scrubbed of session secrets", () => {
    const { events, collector } = setup(["sekret-token-123"]);
    collector.onUpdate(plan([entry("use sekret-token-123 now")]));
    expect(JSON.stringify(events)).not.toContain("sekret-token-123");
  });

  test("AC-2: empty plan emits one empty todo_list", () => {
    const { events, collector } = setup();
    collector.onUpdate({ sessionUpdate: "plan", entries: [] });
    expect(events).toEqual([{ type: "todo_list", source: "acp", items: [] }]);
  });

  test("AC-3: keeps the first 30 of 32 entries", () => {
    const { events, collector } = setup();
    collector.onUpdate(plan(Array.from({ length: 32 }, (_, i) => entry(`T${i}`))));
    expect(events).toHaveLength(1);
    const e = events[0];
    expect(e?.type === "todo_list" ? e.items.map((i) => i.text) : []).toEqual(
      Array.from({ length: 30 }, (_, i) => `T${i}`),
    );
  });

  test("AC-4: drops an empty-text entry", () => {
    const { events, collector } = setup();
    collector.onUpdate(plan([entry(""), entry("Keep")]));
    expect(events).toEqual([{ type: "todo_list", source: "acp", items: [{ text: "Keep", status: "pending" }] }]);
  });

  test("AC-5: plan_update and plan_removed emit nothing", () => {
    const { events, collector } = setup();
    collector.onUpdate(runtimeUpdate({ sessionUpdate: "plan_update" }));
    collector.onUpdate(runtimeUpdate({ sessionUpdate: "plan_removed" }));
    expect(events).toEqual([]);
  });

  test("AC-8: truncates, drops empty and invalid status without throwing", () => {
    const { events, collector } = setup();
    collector.onUpdate(
      runtimeUpdate({
        sessionUpdate: "plan",
        entries: [
          { content: "x".repeat(250), priority: "medium", status: "pending" },
          { content: "", priority: "medium", status: "pending" },
          { content: "Bad", priority: "medium", status: "done" },
        ],
      }),
    );
    expect(events).toEqual([
      { type: "todo_list", source: "acp", items: [{ text: "x".repeat(200), status: "pending" }] },
    ]);
  });
});

describe("createTurnCollector: tools, finish and settle (D5-c, D5-e, D5-h)", () => {
  test("announce emits tool_call; finish answers it as not answered; nothing after finish", () => {
    const { events, collector } = setup();
    collector.announce({ toolCallId: "p1", title: "Edit a file", kind: "edit" });
    collector.finish();
    collector.onUpdate(say("late"));
    collector.announce({ toolCallId: "p2", title: "Late" });
    collector.finish();
    expect(events).toEqual([
      { type: "tool_call", callId: "p1", name: "Edit a file", input: {} },
      { type: "tool_result", callId: "p1", isError: true, preview: UNANSWERED_PREVIEW, resultBytes: 0 },
    ]);
  });

  test("settle emits one usage event after the last delta, with the meter's cost", () => {
    const events: TurnEvent[] = [];
    const meter = createCostMeter();
    const collector = createTurnCollector((e) => events.push(e), { secrets: [SECRET], meter });
    collector.onUpdate(say("tail s3cr3t"));
    collector.onUpdate({ sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 0.02, currency: "USD" } });
    const spend = collector.settle({
      stopReason: "end_turn",
      usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5 },
    });
    expect(spend).toEqual({ tokenUsage: { inputTokens: 10, outputTokens: 5 }, costUsd: 0.02, costSource: "reported" });
    expect(events.map((e) => e.type)).toEqual(["context_usage", "text_delta", "usage"]);
    expect(events.at(-1)).toEqual({
      type: "usage",
      round: 0,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.02,
      costSource: "reported",
    });
    expect(collector.settle({ stopReason: "end_turn" })).toBe(spend);
    expect(events.filter((e) => e.type === "usage")).toHaveLength(1);
  });

  test("the collector starts a meter turn: a reading from an unsettled earlier turn is forgotten", () => {
    const meter = createCostMeter();
    meter.beginTurn();
    meter.observe({ amount: 1, currency: "USD" });
    const collector = createTurnCollector(undefined, { meter });
    expect(collector.settle({ stopReason: "end_turn" }).costSource).toBe("unpriced");
  });

  test("a throwing sink does not break collection; no sink is allowed", () => {
    const collector = createTurnCollector(() => {
      throw new Error("sink broke");
    });
    collector.onUpdate(say("x"));
    expect(collector.output()).toBe("x");
    const silent = createTurnCollector(undefined);
    silent.onUpdate(say("y"));
    expect(silent.settle({ stopReason: "end_turn" }).costSource).toBe("unpriced");
    expect(silent.output()).toBe("y");
  });
});

describe("createTurnCollector: onReceipt (#2364)", () => {
  function receipts() {
    let count = 0;
    const collector = createTurnCollector(() => {}, { onReceipt: () => count++ });
    return { collector, count: () => count };
  }
  const END = { stopReason: "end_turn" } as const;

  test.each<SessionUpdate>([
    say("hi"),
    think("hm"),
    { sessionUpdate: "tool_call", toolCallId: "c1", title: "Read", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" },
    { sessionUpdate: "usage_update", used: 1, size: 2 },
    { sessionUpdate: "plan", entries: [] },
  ])("turn content %#: fires once, however many updates follow", (update) => {
    const r = receipts();
    r.collector.onUpdate(update);
    r.collector.onUpdate(say("more"));
    r.collector.settle(END);
    expect(r.count()).toBe(1);
  });

  test.each<SessionUpdate>([
    { sessionUpdate: "available_commands_update", availableCommands: [] },
    { sessionUpdate: "current_mode_update", currentModeId: "default" },
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "replayed" } },
    { sessionUpdate: "config_option_update", configOptions: [] },
  ])("session-level update %#: not receipt", (update) => {
    const r = receipts();
    r.collector.onUpdate(update);
    expect(r.count()).toBe(0);
  });

  test("settle is receipt for any stop reason, also after finish", () => {
    const r = receipts();
    r.collector.finish();
    r.collector.settle({ stopReason: "refusal" });
    expect(r.count()).toBe(1);
  });

  test("nothing after finish without an update or a settle", () => {
    const r = receipts();
    r.collector.finish();
    r.collector.onUpdate(say("late"));
    expect(r.count()).toBe(0);
  });

  test("a throwing onReceipt does not break the turn", () => {
    const collector = createTurnCollector(() => {}, {
      onReceipt: () => {
        throw new Error("boom");
      },
    });
    expect(() => collector.onUpdate(say("hi"))).not.toThrow();
  });
});

describe("createTurnCollector: startup banner and worked() (nax#2591)", () => {
  const BANNER = "pi v0.84.3\n---\n## Skills\n- none\n";

  test("the agent's startup banner chunk is dropped: no delta, not output, not receipt", () => {
    const events: TurnEvent[] = [];
    let receipts = 0;
    const collector = createTurnCollector((e) => events.push(e), {
      startupBanner: BANNER,
      onReceipt: () => receipts++,
    });
    collector.onUpdate(say(BANNER));
    collector.finish();
    expect(events).toEqual([]);
    expect(collector.output()).toBe("");
    expect(receipts).toBe(0);
    expect(collector.worked()).toBe(false);
  });

  test("text after the banner is the output; text that only contains the banner is kept", () => {
    const events: TurnEvent[] = [];
    const collector = createTurnCollector((e) => events.push(e), { startupBanner: BANNER });
    collector.onUpdate(say(BANNER));
    collector.onUpdate(say("answer"));
    collector.onUpdate(say(`${BANNER}!`));
    collector.finish();
    expect(collector.output()).toBe(`answer${BANNER}!`);
    expect(events.map((e) => e.type)).toEqual(["text_delta", "text_delta"]);
  });

  test("worked() is false with nothing or only usage and session updates", () => {
    const { collector } = setup();
    expect(collector.worked()).toBe(false);
    collector.onUpdate({ sessionUpdate: "usage_update", used: 1, size: 2 });
    collector.onUpdate({ sessionUpdate: "current_mode_update", currentModeId: "default" });
    collector.onUpdate(say(""));
    expect(collector.worked()).toBe(false);
  });

  test.each<[string, (c: ReturnType<typeof createTurnCollector>) => void]>([
    ["text", (c) => c.onUpdate(say("hi"))],
    ["a thought", (c) => c.onUpdate(think("hm"))],
    [
      "a non-text reply",
      (c) =>
        c.onUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "resource_link", uri: "file:///a.txt", name: "a.txt" },
        }),
    ],
    ["a tool call", (c) => c.onUpdate({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read" })],
    ["a tool call update", (c) => c.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c1" })],
    ["an announced tool call", (c) => c.announce({ toolCallId: "c1", title: "Edit" })],
  ])("worked() is true after %s", (_, act) => {
    const { collector } = setup();
    act(collector);
    expect(collector.worked()).toBe(true);
  });
});

test("reports live context independently of turn spending", () => {
  const { events, collector } = setup();
  collector.onUpdate({ sessionUpdate: "usage_update", used: 42_000, size: 200_000 });
  expect(events).toEqual([{ type: "context_usage", used: 42_000, size: 200_000 }]);
  collector.settle({
    stopReason: "end_turn",
    usage: { inputTokens: 120_000, outputTokens: 2_000, totalTokens: 122_000 },
  });
  expect(events[1]).toMatchObject({ type: "usage", inputTokens: 120_000, outputTokens: 2_000 });
});

test.each([
  [-1, 200],
  [NaN, 200],
  [1.5, 200],
  [1, 0],
  [1, Infinity],
])("ignores invalid context %s/%s", (used, size) => {
  const { events, collector } = setup();
  collector.onUpdate({ sessionUpdate: "usage_update", used, size });
  expect(events).toEqual([]);
});

test.each([false, true])("context stays live with text buffering=%s", (buffered) => {
  const { events, collector } = setup(buffered ? [SECRET] : []);
  collector.onUpdate(say("All good"));
  collector.onUpdate({ sessionUpdate: "usage_update", used: 42_000, size: 200_000 });
  expect(events.map((event) => event.type)).toEqual(buffered ? ["context_usage"] : ["text_delta", "context_usage"]);
  collector.settle({ stopReason: "end_turn" });
  expect(events.filter((event) => event.type === "text_delta")).toEqual([
    { type: "text_delta", round: 0, text: "All good" },
  ]);
  expect(events.filter((event) => event.type === "context_usage")).toEqual([
    { type: "context_usage", used: 42_000, size: 200_000 },
  ]);
  expect(events.at(-1)?.type).toBe("usage");
});
