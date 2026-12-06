import { afterEach, describe, expect, test } from "bun:test";
import type { SessionEvent, TodoItem } from "@nathapp/nax-agent";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { ChatApp } from "@/tui/chat";

afterEach(cleanup);

const base = { sessionId: "s1", turnId: "t", at: "now", metadata: {} };

function session(id: string): ChatHostState {
  return {
    sessionId: id,
    mode: "guarded",
    model: "p/m",
    meta: {
      schemaVersion: 1,
      sessionId: id,
      cwd: "/repo",
      mode: "ask",
      model: "p/m",
      bashApproval: "gated",
      title: null,
      createdAt: "now",
      updatedAt: null,
      costUsd: 0,
    },
  };
}

interface MountOptions {
  readonly todos?: Record<string, readonly TodoItem[] | undefined>;
  readonly sendEvents?: readonly SessionEvent[];
  readonly noTodos?: boolean;
  /** Returns the live-session identity; lets a test swap the handle. */
  readonly live?: () => object | undefined;
  /** The send never settles, so the turn stays running and the working (status) line is drawn. */
  readonly hang?: boolean;
}

function mount(options: MountOptions = {}) {
  let state = session("s1");
  const todos = options.todos ?? {};
  const host: ChatHost = {
    repoRoot: "/repo",
    models: ["p/m"],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: () => state,
    history: () => ({ messages: [] }),
    notice: () => undefined,
    start: async () => {},
    close: async () => {},
    cancel: () => {},
    send: async (_message, onEvent) => {
      for (const event of options.sendEvents ?? []) onEvent(event);
      if (options.hang) await new Promise<void>(() => {});
    },
    clear: async () => {
      state = session("new");
    },
    switchTo: async () => {},
    resume: async ({ id = "s2" }) => {
      state = session(id);
    },
    listSessions: async () => [],
    ...(options.live ? { liveSession: options.live } : {}),
    ...(options.noTodos ? {} : { todos: () => todos[state.sessionId] }),
  };
  const ui = render(<ChatApp host={host} />);
  const key = async (text: string) => {
    await Promise.resolve(
      act(async () => {
        ui.stdin.write(text);
      }),
    );
  };
  const command = async (text: string) => {
    await key(text);
    await key("\r");
  };
  return { ...ui, key, command, frame: () => ui.lastFrame() ?? "" };
}

const list = (event: readonly TodoItem[]): SessionEvent => ({
  ...base,
  type: "todo_list",
  source: "tool",
  items: event,
});

describe("ChatApp todo panel", () => {
  test("US-003 AC-9 a todo_list event draws a ruled header and rows behind two spaces", async () => {
    const ui = mount({
      sendEvents: [
        list([
          { text: "Read", status: "completed" },
          { text: "Fix", status: "in_progress" },
        ]),
      ],
    });
    await ui.command("go");
    const rows = ui.frame().split("\n");
    const header = rows.findIndex((row) => row.startsWith("── Todo 1/2"));
    expect(header).toBeGreaterThanOrEqual(0);
    expect(rows[header + 1]?.startsWith("  ✓ Read")).toBe(true);
    expect(rows[header + 2]?.startsWith("  ▸ Fix")).toBe(true);
  });

  test("AC-7 a todo_list event from a send draws the header and rows above the status line", async () => {
    const ui = mount({
      sendEvents: [
        list([
          { text: "Read", status: "completed" },
          { text: "Fix", status: "in_progress" },
        ]),
      ],
    });
    await ui.command("go");
    const rows = ui.frame().split("\n");
    const header = rows.findIndex((row) => row.includes("Todo 1/2"));
    expect(header).toBeGreaterThanOrEqual(0);
    expect(rows[header + 1]).toContain("  ✓ Read");
    expect(rows[header + 2]).toContain("  ▸ Fix");
  });

  test("AC-7 the panel rows sit above the status line", async () => {
    const ui = mount({
      hang: true,
      sendEvents: [
        { ...base, type: "turn_start" },
        list([
          { text: "Read", status: "completed" },
          { text: "Fix", status: "in_progress" },
        ]),
      ],
    });
    await ui.command("go");
    const rows = ui.frame().split("\n");
    const fix = rows.findIndex((row) => row.includes(" ▸ Fix"));
    const status = rows.findIndex((row) => row.includes("esc to interrupt"));
    expect(fix).toBeGreaterThanOrEqual(0);
    expect(status).toBeGreaterThan(fix);
  });

  test("AC-8 todos() seeds the panel at mount before any send", () => {
    const ui = mount({ todos: { s1: [{ text: "Read", status: "pending" }] } });
    expect(ui.frame()).toContain("Todo 0/1");
    expect(ui.frame()).toContain(" ○ Read");
  });

  test("a host without todos() draws no panel", () => {
    expect(mount({ noTodos: true }).frame()).not.toContain("Todo ");
  });

  test("AC-9 a new session id with no todos removes the panel", async () => {
    const ui = mount({ todos: { s1: [{ text: "Read", status: "pending" }] } });
    expect(ui.frame()).toContain("Todo 0/1");
    await ui.command("/clear");
    expect(ui.frame()).not.toContain("Todo 0/1");
    expect(ui.frame()).not.toContain("Todo ");
  });

  test("AC-10 a resumed session seeds its own list", async () => {
    const ui = mount({
      todos: { s1: [{ text: "Read", status: "pending" }], s2: [{ text: "Other", status: "pending" }] },
    });
    await ui.command("/resume s2");
    expect(ui.frame()).toContain(" ○ Other");
    expect(ui.frame()).not.toContain(" ○ Read");
  });

  test("AC-11 turn_start removes an all-completed list", async () => {
    const ui = mount({
      todos: { s1: [{ text: "Read", status: "completed" }] },
      sendEvents: [{ ...base, type: "turn_start" }],
    });
    expect(ui.frame()).toContain("Todo 1/1 done");
    await ui.command("next");
    expect(ui.frame()).not.toContain("Todo ");
  });

  test("a pending list survives turn_start", async () => {
    const ui = mount({
      todos: { s1: [{ text: "Read", status: "pending" }] },
      sendEvents: [{ ...base, type: "turn_start" }],
    });
    await ui.command("next");
    expect(ui.frame()).toContain("Todo 0/1");
  });

  test("B3 nested turn_start and todo_list do not touch the parent list", async () => {
    const nested = { ...base, metadata: { subagentTask: "t1" } };
    const ui = mount({
      todos: { s1: [{ text: "Read", status: "completed" }] },
      sendEvents: [
        { ...nested, type: "turn_start" },
        { ...nested, type: "todo_list", source: "acp", items: [{ text: "Sub", status: "pending" }] },
      ],
    });
    await ui.command("next");
    expect(ui.frame()).toContain("Todo 1/1 done");
    expect(ui.frame()).not.toContain("Sub");
  });

  test("B4 a replaced live session with the same id reseeds the panel", async () => {
    let live: object = {};
    const todos = { s1: [{ text: "Read", status: "pending" as const }] as readonly TodoItem[] | undefined };
    const ui = mount({ todos, live: () => live });
    expect(ui.frame()).toContain(" ○ Read");
    todos.s1 = undefined;
    live = {};
    await ui.key(" ");
    expect(ui.frame()).not.toContain("Todo ");
  });
});
