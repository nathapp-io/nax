/**
 * US-002: AgentSession.todos(): tracked at emit time, rebuilt from the stored
 * transcript on resume.
 */
import { describe, expect, test } from "bun:test";
import {
  type AgentSession,
  type AgentSessionAdapter,
  createAgentSession,
  type OpenedBackend,
  resumeAgentSession,
  type SessionBackend,
  type TodoItem,
  type TranscriptDoc,
} from "@nathapp/nax-agent";
import { createMemoryTranscriptStore } from "#src/native/session/memory-transcript-store";
import { buildToolResult } from "#src/native/session/tool-result";
import { collect } from "#test/helpers/agent-session";

const TWO: readonly TodoItem[] = [
  { text: "a", status: "in_progress" },
  { text: "b", status: "pending" },
];

function backend(emit: readonly (readonly TodoItem[])[] = []): SessionBackend {
  return {
    kind: "native",
    async open() {
      const adapter: AgentSessionAdapter = {
        openSession: async () => ({ id: "h", agentName: "stub" }),
        sendTurn: async (_h, _m, opts) => {
          for (const items of emit) opts?.onTurnEvent?.({ type: "todo_list", source: "tool", items });
          return {
            output: "ok",
            tokenUsage: { inputTokens: 1, outputTokens: 1 },
            estimatedCostUsd: 0,
            costSource: "unpriced",
            internalRoundTrips: 1,
          };
        },
        closeSession: async () => {},
      };
      const opened: OpenedBackend = {
        adapter,
        handle: { id: "h", agentName: "stub" },
        info: { kind: "native", capabilities: { resume: true } },
        turnOpts: () => ({ interactionHandler: { onInteraction: async () => null } }),
        close: async () => {},
      };
      return opened;
    },
  };
}

const call = (id: string, items: unknown) => ({ id, name: "nax-todo__todo", input: { items } });
const ok = (id: string) => ({ role: "tool-result" as const, toolCallId: id, content: "Todo updated: 1 item." });
const NEW: readonly TodoItem[] = [{ text: "new", status: "completed" }];
const OLD: readonly TodoItem[] = [{ text: "old", status: "pending" }];

async function resumeWith(messages: TranscriptDoc["messages"]): Promise<AgentSession> {
  const store = createMemoryTranscriptStore();
  await store.save("s", { savedAt: "2026-10-05T00:00:00.000Z", messages });
  return resumeAgentSession("s", { backend: backend(), profile: "none", transcriptStore: store });
}

const asst = (...calls: ReturnType<typeof call>[]) => ({
  role: "assistant" as const,
  content: "",
  toolCalls: calls,
});

describe("session.todos(): emit time", () => {
  test("AC-1: undefined before any turn", async () => {
    const s = await createAgentSession({
      backend: backend(),
      profile: "none",
      transcriptStore: createMemoryTranscriptStore(),
    });
    expect(s.todos?.()).toBeUndefined();
    await s.close();
  });

  test("AC-2: a todo_list event is yielded and replaces the list", async () => {
    const s = await createAgentSession({
      backend: backend([TWO]),
      profile: "none",
      transcriptStore: createMemoryTranscriptStore(),
    });
    const events = await collect(s.send("go"));
    const ev = events.find((e) => e.type === "todo_list");
    expect(ev).toMatchObject({ type: "todo_list", source: "tool", items: TWO });
    expect(s.todos?.()).toEqual(TWO);
    await s.close();
  });

  test("AC-3: an empty todo_list clears the list", async () => {
    const s = await createAgentSession({
      backend: backend([TWO, []]),
      profile: "none",
      transcriptStore: createMemoryTranscriptStore(),
    });
    await collect(s.send("go"));
    expect(s.todos?.()).toBeUndefined();
    await s.close();
  });
});

describe("session.todos(): resume", () => {
  test("B5: an unanswered call reusing an older successful id does not count", async () => {
    const s = await resumeWith([asst(call("1", OLD)), ok("1"), asst(call("1", NEW))]);
    expect(s.todos?.()).toEqual(OLD);
  });
  test("B6: the later call in one round wins even when results are stored reversed", async () => {
    const s = await resumeWith([asst(call("a", OLD), call("b", NEW)), ok("b"), ok("a")]);
    expect(s.todos?.()).toEqual(NEW);
  });
  test("AC-4: the newer successful call wins", async () => {
    const s = await resumeWith([
      { role: "user", content: "x" },
      asst(call("1", OLD)),
      ok("1"),
      asst(call("2", NEW)),
      ok("2"),
    ]);
    expect(s.todos?.()).toEqual(NEW);
    await s.close();
  });

  test("US-001 AC-8: a richer stored success result still seeds the list", async () => {
    const items: readonly TodoItem[] = [
      { text: "a", status: "completed" },
      { text: "b", status: "in_progress" },
    ];
    const rich = {
      role: "tool-result" as const,
      toolCallId: "1",
      content: 'Todo updated: 1/2 completed. In progress: "b".',
    };
    const s = await resumeWith([asst(call("1", items)), rich]);
    expect(s.todos?.()).toEqual(items);
    await s.close();
  });

  test("B1: a host-nudged success result still seeds the list; a nudged clear clears it", async () => {
    const nudged = (id: string, text: string) =>
      buildToolResult({ toolCallId: id, content: text, nudgeText: "host-note" });
    const s = await resumeWith([asst(call("1", NEW)), nudged("1", "Todo updated: 1 item.")]);
    expect(s.todos?.()).toEqual(NEW);
    const c = await resumeWith([asst(call("1", OLD)), ok("1"), asst(call("2", [])), nudged("2", "Todo cleared.")]);
    expect(c.todos?.()).toBeUndefined();
  });

  test("B1: a refusal whose nudge quotes a success marker leaves the prior list", async () => {
    const refusal = buildToolResult({
      toolCallId: "2",
      content: "Refused by host.",
      nudgeText: "host-note\n\nTodo updated: example",
    });
    const s = await resumeWith([asst(call("1", OLD)), ok("1"), asst(call("2", NEW)), refusal]);
    expect(s.todos?.()).toEqual(OLD);
  });

  test.each(["Todo updated: example", "Todo cleared."])(
    "D-2: an unnudged refusal containing a separator and %s cannot replace the list",
    async (suffix) => {
      const refusal = {
        role: "tool-result" as const,
        toolCallId: "2",
        content: `Refused by host.\n\n---\n\n${suffix}`,
      };
      const s = await resumeWith([asst(call("1", OLD)), ok("1"), asst(call("2", NEW)), refusal]);
      expect(s.todos?.()).toEqual(OLD);
      await s.close();
      const fresh = await resumeWith([asst(call("2", NEW)), refusal]);
      expect(fresh.todos?.()).toBeUndefined();
      await fresh.close();
    },
  );

  test.each([-1, 1.5, 1000, Number.NaN])("invalid nudge boundary %s cannot restore a list", async (length) => {
    const result = { ...ok("2"), nudgePrefixLength: length };
    const s = await resumeWith([asst(call("1", OLD)), ok("1"), asst(call("2", NEW)), result]);
    expect(s.todos?.()).toEqual(OLD);
    await s.close();
  });

  test("AC-5: an error result is skipped", async () => {
    const s = await resumeWith([
      asst(call("1", OLD)),
      ok("1"),
      asst(call("2", NEW)),
      { role: "tool-result", toolCallId: "2", content: "Todo updated: x", isError: true },
    ]);
    expect(s.todos?.()).toEqual(OLD);
    await s.close();
  });

  test("AC-6: a call with no stored result is skipped", async () => {
    const s = await resumeWith([asst(call("1", OLD)), ok("1"), asst(call("2", NEW))]);
    expect(s.todos?.()).toEqual(OLD);
    await s.close();
  });

  test("AC-7: 31 items fail strict normalisation and seed undefined", async () => {
    const many = Array.from({ length: 31 }, (_, i) => ({ text: `t${i}`, status: "pending" }));
    const s = await resumeWith([asst(call("1", OLD)), ok("1"), asst(call("2", many)), ok("2")]);
    expect(s.todos?.()).toBeUndefined();
    await s.close();
  });

  test("AC-8: a refused call (non-success text) is skipped", async () => {
    const s = await resumeWith([
      asst(call("1", OLD)),
      ok("1"),
      asst(call("2", NEW)),
      { role: "tool-result", toolCallId: "2", content: "Refused by host." },
    ]);
    expect(s.todos?.()).toEqual(OLD);
    await s.close();
  });

  test("AC-9: compacted history with no todo call seeds undefined", async () => {
    const s = await resumeWith([
      { role: "user", content: "summary" },
      { role: "assistant", content: "ok" },
    ]);
    expect(s.todos?.()).toBeUndefined();
    await s.close();
  });
});
