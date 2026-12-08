/**
 * US-004: the opt-in native todo tool, driven through createAgentSession over
 * nativeBackend with a scripted model, so the emit sink, state, results and
 * instructions are proven end to end.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type AgentSession,
  type AgentSessionProfile,
  type BackendOpenContext,
  createAgentSession,
  type NativeBackendOptions,
  type SessionBackend,
  type SessionEvent,
  type TodoItem,
} from "@nathapp/nax-agent";
import { nativeBackend } from "#src/session/native-backend";
import { parseNativeBackendOptions } from "#src/session/native-backend-options";
import {
  collect,
  installScriptedProvider,
  MODEL,
  resetScriptedProvider,
  sessionOptions,
  textRound,
  toolRound,
} from "#test/helpers/agent-session";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

const TOOL = "nax-todo__todo";
const sessions: AgentSession[] = [];
const dirs: string[] = [];

afterEach(async () => {
  try {
    await Promise.all(sessions.splice(0).map((s) => s.close()));
  } finally {
    for (const dir of dirs.splice(0)) cleanupTempDir(dir);
    resetScriptedProvider();
  }
});

async function open(profile: AgentSessionProfile, extra: Partial<NativeBackendOptions> = {}) {
  const workdir = makeTempDir("nax-todo-");
  dirs.push(workdir);
  const provider = installScriptedProvider();
  const session = await createAgentSession(
    sessionOptions({
      profile,
      workdir,
      backend: nativeBackend({ model: MODEL, ...(profile === "full" ? { allowUnsandboxed: true } : {}), ...extra }),
    }),
  );
  sessions.push(session);
  return { provider, session };
}

async function callTodo(
  o: Awaited<ReturnType<typeof open>>,
  items: unknown,
  id = "t1",
): Promise<readonly SessionEvent[]> {
  o.provider.push(toolRound([{ id, name: TOOL, input: { items } }]), textRound("done"));
  return collect(o.session.send("go"));
}

function resultOf(o: Awaited<ReturnType<typeof open>>, id = "t1") {
  const msg = o.provider.requests.at(-1)?.messages.findLast((m) => m.role === "tool-result");
  expect(msg).toMatchObject({ toolCallId: id });
  if (msg?.role !== "tool-result") throw new Error("no tool result");
  return msg;
}

async function advertised(profile: AgentSessionProfile, extra: Partial<NativeBackendOptions>) {
  const o = await open(profile, extra);
  o.provider.push(textRound("hi"));
  await collect(o.session.send("hi"));
  return o.provider.requests[0]?.tools ?? [];
}

describe("todo option advertising", () => {
  test("AC-1: todo true advertises nax-todo__todo", async () => {
    expect((await advertised("full", { todo: true })).map((t) => t.name)).toContain(TOOL);
  });
  test("AC-2: absent option does not advertise", async () => {
    expect((await advertised("full", {})).map((t) => t.name)).not.toContain(TOOL);
  });
  test("AC-3: todo false does not advertise", async () => {
    expect((await advertised("full", { todo: false })).map((t) => t.name)).not.toContain(TOOL);
  });
  test("AC-4: profile none does not advertise", async () => {
    expect((await advertised("none", { todo: true })).map((t) => t.name)).not.toContain(TOOL);
  });
  test("AC-5: todo 'yes' throws naming todo", () => {
    const bad: unknown = { model: MODEL, todo: "yes" };
    expect(() => parseNativeBackendOptions(bad)).toThrow(/todo/);
  });
  test("AC-6: schema forbids extra properties and limits status", async () => {
    const tool = (await advertised("full", { todo: true })).find((t) => t.name === TOOL);
    const schema = JSON.stringify(tool?.inputSchema);
    expect(tool?.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(schema).toContain('"enum":["pending","in_progress","completed"]');
    expect(schema).toContain('"additionalProperties":false');
  });
});

describe("todo tool calls", () => {
  const THREE: readonly TodoItem[] = [
    { text: "a", status: "completed" },
    { text: "b", status: "in_progress" },
    { text: "c", status: "pending" },
  ];

  test("AC-7: read profile runs with no approval event", async () => {
    const o = await open("read", { todo: true });
    const events = await callTodo(o, THREE);
    expect(events.some((e) => e.type === "approval_requested")).toBe(false);
    expect(resultOf(o).content).toBe('Todo updated: 1/3 completed. In progress: "b". Next: "c".');
  });

  test("AC-8: summary text and non-error", async () => {
    const o = await open("full", { todo: true });
    await callTodo(o, THREE);
    expect(resultOf(o)).toMatchObject({ content: 'Todo updated: 1/3 completed. In progress: "b". Next: "c".' });
    expect(resultOf(o).isError).not.toBe(true);
  });

  test("AC-9: empty list clears", async () => {
    const o = await open("full", { todo: true });
    await callTodo(o, []);
    expect(resultOf(o).content).toBe("Todo cleared.");
    expect(resultOf(o).isError).not.toBe(true);
  });

  test("AC-10/15: two in_progress is an error, no event, list unchanged", async () => {
    const o = await open("full", { todo: true });
    await callTodo(o, THREE, "t1");
    const before = o.session.todos?.();
    const events = await callTodo(
      o,
      [
        { text: "x", status: "in_progress" },
        { text: "y", status: "in_progress" },
      ],
      "t2",
    );
    const result = resultOf(o, "t2");
    expect(result.isError).toBe(true);
    expect(result.content).toContain("in_progress");
    expect(events.filter((e) => e.type === "todo_list")).toHaveLength(0);
    expect(o.session.todos?.()).toEqual(before);
    expect(before).toEqual(THREE);
  });

  test("AC-11: exactly one todo_list event, after the tool_call", async () => {
    const o = await open("full", { todo: true });
    const events = await callTodo(o, THREE);
    const lists = events.filter((e) => e.type === "todo_list");
    expect(lists).toHaveLength(1);
    expect(lists[0]).toMatchObject({ source: "tool", items: THREE });
    const callAt = events.findIndex((e) => e.type === "tool_call");
    expect(callAt).toBeGreaterThanOrEqual(0);
    expect(events.findIndex((e) => e.type === "todo_list")).toBeGreaterThan(callAt);
  });

  test("AC-12: text is normalised in todos()", async () => {
    const o = await open("full", { todo: true });
    await callTodo(o, [{ text: "  Fix\nparser ", status: "pending" }]);
    expect(o.session.todos?.()).toEqual([{ text: "Fix parser", status: "pending" }]);
  });

  test("AC-14: instructions carry the usage note", async () => {
    const o = await open("full", { todo: true });
    o.provider.push(textRound("hi"));
    await collect(o.session.send("hi"));
    expect(o.provider.requests[0]?.system).toContain("three or more steps");
  });

  test("US-001 AC-7: instructions say the user sees the list live", async () => {
    const o = await open("full", { todo: true });
    o.provider.push(textRound("hi"));
    await collect(o.session.send("hi"));
    expect(o.provider.requests[0]?.system).toContain("The user sees this list update live as you work.");
  });

  test("US-001 AC-9: two in_progress keeps the strict error result", async () => {
    const o = await open("full", { todo: true });
    await callTodo(o, [
      { text: "x", status: "in_progress" },
      { text: "y", status: "in_progress" },
    ]);
    expect(resultOf(o)).toMatchObject({ isError: true, content: "at most one todo item may be in_progress" });
  });
});

describe("BackendOpenContext.emit", () => {
  test("AC-13: an emit before any turn is dropped silently", async () => {
    const inner = nativeBackend({ model: MODEL });
    const backend: SessionBackend = {
      kind: inner.kind,
      open: async (ctx: BackendOpenContext) => {
        ctx.emit?.({ type: "todo_list", source: "tool", items: [{ text: "early", status: "pending" }] });
        return inner.open(ctx);
      },
    };
    const workdir = makeTempDir("nax-todo-");
    dirs.push(workdir);
    const provider = installScriptedProvider();
    const session = await createAgentSession(sessionOptions({ profile: "read", workdir, backend }));
    sessions.push(session);
    provider.push(textRound("hi"));
    const events = await collect(session.send("hi"));
    expect(events.some((e) => e.type === "todo_list")).toBe(false);
    expect(session.todos?.()).toBeUndefined();
  });
});
