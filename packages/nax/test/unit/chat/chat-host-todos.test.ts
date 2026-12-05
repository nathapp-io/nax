import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type AgentSession,
  createSessionStorage,
  type SessionStorage,
  type TodoItem,
} from "@nathapp/nax-agent";
import { assertDefined, cleanupTempDir, makeLogger, makeNaxConfig, makeTempDir } from "@test/helpers";
import { type ChatHost, createChatHost } from "@/chat";
import { _openChatSessionDeps } from "@/chat/open-chat-session";

const NOW = new Date("2026-10-01T00:00:00.000Z");
const MODEL = "anthropic/test";
const READ: readonly TodoItem[] = [{ text: "Read", status: "pending" }];

const originals = { ..._openChatSessionDeps };
let dir: string;
let storage: SessionStorage;
let host: ChatHost;
let opened: number;
let todosOf: (index: number) => (() => readonly TodoItem[] | undefined) | undefined;

function fakeSession(id: string, todos: (() => readonly TodoItem[] | undefined) | undefined): AgentSession {
  return {
    id,
    backend: { kind: "native", capabilities: {} },
    lastTurn: undefined,
    async *send() {},
    answer: () => "unknown",
    cancel() {},
    async close() {},
    ...(todos === undefined ? {} : { todos }),
  };
}

function hostTodos(): readonly TodoItem[] | undefined {
  const read = host.todos;
  assertDefined(read, "host todos");
  return read.call(host);
}

const start = () => host.start({ mode: "guarded", model: MODEL });

beforeEach(() => {
  dir = makeTempDir("chat-todos-");
  storage = createSessionStorage({
    dir: join(dir, "sessions"),
    pid: process.pid,
    now: () => NOW,
    logger: makeLogger(),
    isAlive: () => true,
  });
  opened = 0;
  todosOf = () => undefined;
  let id = 0;
  Object.assign(_openChatSessionDeps, {
    randomUUID: () => `session-${++id}`,
    now: () => NOW,
    createAgentSession: async () => {
      const index = opened++;
      return fakeSession(`session-${index + 1}`, todosOf(index));
    },
  });
  host = createChatHost({
    config: makeNaxConfig({ outputDir: join(dir, "output") }),
    cwd: dir,
    repoRoot: dir,
    storage,
    now: () => NOW,
    logger: makeLogger(),
    chain: null,
  });
});
afterEach(async () => {
  await host?.close();
  Object.assign(_openChatSessionDeps, originals);
  cleanupTempDir(dir);
});

describe("chat host todos", () => {
  test("AC-4 returns undefined before start() opens a session", () => {
    expect(hostTodos()).toBeUndefined();
  });
  test("AC-5 returns the list the current session's todos() returns", async () => {
    todosOf = () => () => READ;
    await start();
    expect(hostTodos()).toEqual(READ);
  });
  test("AC-6 returns undefined when the session does not implement todos", async () => {
    await start();
    expect(hostTodos()).toBeUndefined();
  });
  test("AC-7 after clear() opens a session with no list, returns undefined", async () => {
    todosOf = (index) => (index === 0 ? () => READ : () => undefined);
    await start();
    expect(hostTodos()).toEqual(READ);
    await host.clear();
    expect(opened).toBe(2);
    expect(hostTodos()).toBeUndefined();
  });
});
