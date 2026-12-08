/**
 * US-002: the stale todo-list notice. Pure notice text, then the session
 * criteria driven through createAgentSession over nativeBackend with a scripted
 * model reading a different file on every Read call.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type AgentSession,
  createAgentSession,
  type LoopHandlerEntry,
  type NativeBackendOptions,
  resumeAgentSession,
  type SessionEvent,
  type TodoItem,
  type TranscriptDoc,
} from "@nathapp/nax-agent";
import { wrapExternalHandler } from "#src/native/session/loop-events/index";
import { createMemoryTranscriptStore } from "#src/native/session/memory-transcript-store";
import { nativeBackend } from "#src/session/native-backend";
import { todoStaleNotice } from "#src/tools/todo-staleness";
import {
  collect,
  installScriptedProvider,
  MODEL,
  resetScriptedProvider,
  type ScriptedProvider,
  sessionOptions,
  textRound,
  toolRound,
} from "#test/helpers/agent-session";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

const TODO = "nax-todo__todo";
const OPEN: readonly TodoItem[] = [
  { text: "a", status: "in_progress" },
  { text: "b", status: "pending" },
];
const DONE: readonly TodoItem[] = [{ text: "a", status: "completed" }];
const TWO_IN_PROGRESS = [
  { text: "x", status: "in_progress" },
  { text: "y", status: "in_progress" },
];
const STALE = "[todo] The todo list has not changed in the last 10 tool calls:";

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

let fileCounter = 0;

interface Opened {
  readonly provider: ScriptedProvider;
  readonly session: AgentSession;
  readonly workdir: string;
}

async function open(extra: Partial<NativeBackendOptions> = { todo: true }): Promise<Opened> {
  const workdir = makeTempDir("nax-todo-stale-");
  dirs.push(workdir);
  const provider = installScriptedProvider();
  const session = await createAgentSession(
    sessionOptions({ profile: "read", workdir, backend: nativeBackend({ model: MODEL, ...extra }) }),
  );
  sessions.push(session);
  return { provider, session, workdir };
}

type Step = { readonly kind: "todo"; readonly items: unknown } | { readonly kind: "read" };
const todo = (items: unknown): Step => ({ kind: "todo", items });
const read: Step = { kind: "read" };
const reads = (n: number): Step[] => Array.from({ length: n }, () => read);

/** One turn: every step is its own round, then a closing text round. Returns each step's tool-result text. */
async function runTurn(o: Opened, steps: readonly Step[]): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, step] of steps.entries()) {
    const id = `c${fileCounter++}-${i}`;
    ids.push(id);
    if (step.kind === "todo") {
      o.provider.push(toolRound([{ id, name: TODO, input: { items: step.items } }]));
    } else {
      const file = `f${fileCounter}.txt`;
      await Bun.write(join(o.workdir, file), `content-of-${file}`);
      o.provider.push(toolRound([{ id, name: "Read", input: { path: join(o.workdir, file) } }]));
    }
  }
  o.provider.push(textRound("done"));
  const events = await collect(o.session.send("go"));
  expect(events.at(-1)?.type).toBe("turn_end");
  const results = o.provider.requests.at(-1)?.messages.filter((m) => m.role === "tool-result") ?? [];
  return ids.map((id) => {
    const msg = results.find((m) => m.role === "tool-result" && m.toolCallId === id);
    if (msg?.role !== "tool-result") throw new Error(`no result for ${id}`);
    return msg.content;
  });
}

describe("todoStaleNotice", () => {
  test("AC-2: exact notice text", () => {
    expect(
      todoStaleNotice(
        [
          { text: "a", status: "completed" },
          { text: "b", status: "in_progress" },
          { text: "c", status: "pending" },
        ],
        10,
      ),
    ).toBe(
      '[todo] The todo list has not changed in the last 10 tool calls: 1/3 completed. In progress: "b". Next: "c". If an item is done, update the list with the todo tool.',
    );
  });
});

describe("stale todo notice in native sessions", () => {
  test("AC-3: the tenth Read result starts with the notice and keeps the file content", async () => {
    const o = await open();
    const out = await runTurn(o, [todo(OPEN), ...reads(10)]);
    const tenth = out[10] ?? "";
    expect(tenth.startsWith(STALE)).toBe(true);
    expect(tenth).toMatch(/content-of-f\d+\.txt/);
  });

  test("AC-4: none of the first nine Read results contains [todo]", async () => {
    const o = await open();
    const out = await runTurn(o, [todo(OPEN), ...reads(10)]);
    for (const text of out.slice(1, 10)) expect(text).not.toContain("[todo]");
  });

  test("AC-5: the notice repeats every ten calls", async () => {
    const o = await open();
    const out = await runTurn(o, [todo(OPEN), ...reads(20)]);
    const readsOnly = out.slice(1);
    for (const [i, text] of readsOnly.entries()) {
      if (i === 9 || i === 19) expect(text.startsWith("[todo]")).toBe(true);
      else expect(text).not.toContain("[todo]");
    }
  });

  test("AC-6: a second successful todo call resets the count", async () => {
    const o = await open();
    const out = await runTurn(o, [todo(OPEN), ...reads(5), todo(OPEN), ...reads(9)]);
    for (const text of out) expect(text).not.toContain("[todo]");
  });

  test("AC-7: a todo call rejected by validation neither counts nor resets", async () => {
    const o = await open();
    const out = await runTurn(o, [todo(OPEN), ...reads(5), todo(TWO_IN_PROGRESS), ...reads(5)]);
    expect(out[6]).toContain("at most one todo item");
    expect(out.at(-1)?.startsWith("[todo]")).toBe(true);
  });

  test("AC-8: an all-completed list is never nudged", async () => {
    const o = await open();
    const out = await runTurn(o, [todo(DONE), ...reads(12)]);
    for (const text of out) expect(text).not.toContain("[todo] The todo list");
  });

  test("AC-9: no list, no notice", async () => {
    const o = await open();
    const out = await runTurn(o, reads(12));
    for (const text of out) expect(text).not.toContain("[todo]");
  });

  test("AC-10: the count spans turns", async () => {
    const o = await open();
    await runTurn(o, [todo(OPEN), ...reads(6)]);
    const second = await runTurn(o, reads(4));
    expect(second[3]?.startsWith("[todo]")).toBe(true);
    for (const text of second.slice(0, 3)) expect(text).not.toContain("[todo]");
  });

  test("AC-11: a resumed session seeds the list from the stored transcript", async () => {
    const store = createMemoryTranscriptStore();
    const doc: TranscriptDoc = {
      savedAt: "2026-10-10T00:00:00.000Z",
      messages: [
        { role: "user", content: "start" },
        { role: "assistant", content: "", toolCalls: [{ id: "old", name: TODO, input: { items: OPEN } }] },
        {
          role: "tool-result",
          toolCallId: "old",
          content: 'Todo updated: 0/2 completed. In progress: "a". Next: "b".',
        },
        { role: "assistant", content: "ok" },
      ],
    };
    await store.save("resume-todo", doc);
    const workdir = makeTempDir("nax-todo-stale-");
    dirs.push(workdir);
    const provider = installScriptedProvider();
    const session = await resumeAgentSession(
      "resume-todo",
      sessionOptions({
        profile: "read",
        workdir,
        transcriptStore: store,
        backend: nativeBackend({ model: MODEL, todo: true }),
      }),
    );
    sessions.push(session);
    const o: Opened = { provider, session, workdir };
    const out = await runTurn(o, reads(10));
    expect(out[9]?.startsWith(STALE)).toBe(true);
  });
});

function recorder(seen: string[], nudge?: string): LoopHandlerEntry {
  return {
    plugin: "host",
    event: "before_tool",
    handler: (payload) => {
      seen.push((payload as { call: { name: string } }).call.name);
      return nudge === undefined ? undefined : { kind: "nudge", text: nudge };
    },
  };
}

describe("host loop handlers alongside the tracker", () => {
  test("AC-12: the host before_tool handler still sees every Read", async () => {
    const seen: string[] = [];
    const o = await open({ todo: true, loopHandlers: [recorder(seen)] });
    await runTurn(o, reads(3));
    expect(seen.filter((n) => n === "Read")).toHaveLength(3);
  });

  test("AC-13: without the todo option the host handler runs and no notice appears", async () => {
    const seen: string[] = [];
    const o = await open({ loopHandlers: [recorder(seen)] });
    const out = await runTurn(o, reads(12));
    expect(seen.filter((n) => n === "Read")).toHaveLength(12);
    for (const text of out) expect(text).not.toContain("[todo]");
  });

  test("AC-14: host nudge and todo notice are joined by a blank line, host first", async () => {
    const o = await open({ todo: true, loopHandlers: [recorder([], "host-note")] });
    const out = await runTurn(o, [todo(OPEN), ...reads(10)]);
    expect(out[10]?.startsWith(`host-note\n\n${STALE}`)).toBe(true);
  });
});

describe("todo validation failures", () => {
  test("AC-15/16: two in_progress is an error result and emits no todo_list", async () => {
    const o = await open();
    o.provider.push(toolRound([{ id: "bad", name: TODO, input: { items: TWO_IN_PROGRESS } }]), textRound("done"));
    const events: SessionEvent[] = await collect(o.session.send("go"));
    const msg = o.provider.requests.at(-1)?.messages.find((m) => m.role === "tool-result");
    expect(msg).toMatchObject({ toolCallId: "bad", isError: true });
    expect(events.filter((e) => e.type === "todo_list")).toHaveLength(0);
  });
});

describe("wrapExternalHandler", () => {
  test("AC-17: a throwing nax-todo entry is blocked with the attributed error", async () => {
    const entry: LoopHandlerEntry = {
      plugin: "nax-todo",
      event: "before_tool",
      handler: () => {
        throw new Error("boom");
      },
    };
    const wrapped = wrapExternalHandler<"before_tool">(
      entry,
      () => ({ sessionName: "s" }),
      new AbortController().signal,
    );
    const outcome = await wrapped({ call: { id: "c", name: "Read", input: {} }, tools: [] });
    expect(outcome).toEqual({
      kind: "block",
      isError: true,
      content: "Blocked: loop handler from plugin 'nax-todo' failed (boom).",
    });
  });
});
