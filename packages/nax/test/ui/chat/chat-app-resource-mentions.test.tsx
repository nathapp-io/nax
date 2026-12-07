/**
 * US-004: MCP resources through the chat screen — the picker's rows and the send path.
 *
 * Every frame here is the screen's own output: text is typed at the prompt and a row is chosen
 * with the key sequences a terminal sends. The picker's *file* list is a script (`_chatAppDeps
 * .mentionFileIndex`, as `chat-mention-picker.test.tsx` scripts it), so what is under test is
 * the resource rows and the composite index the screen builds around them. The mention expander
 * is the real one on the resource-send path: the records `host.send` carries are the ones the
 * production expander makes of an attached server's answer, not a stub's.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { SessionEvent } from "@nathapp/nax-agent";
import type { McpResourceList, McpServerCallResult } from "@nathapp/nax-agent/mcp";
import { assertDefined } from "@test/helpers";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import {
  _mentionExpandDeps,
  type ChatHost,
  type ChatHostState,
  type ChatMcpResources,
  type ChatMcpState,
  type ChatSendOptions,
  createChatAskController,
  MENTION_FILE_MAX_CHARS,
  type MentionFileIndex,
  type MentionFileList,
  parseMentionMessage,
} from "@/chat";
import { _chatAppDeps, ChatApp } from "@/tui/chat/ChatApp";

const RETURN = "\r";
const TAB = "\t";
/** The line every send case types: a resource mention of `docs` and one word after it. */
const TYPED = "@docs:mem://a hi";
/** What the stub server answers a read with: five bytes, nothing truncated. */
const CONTENT = "hello";
const READ_ANSWER: McpServerCallResult = {
  content: CONTENT,
  isError: false,
  bytesPreTruncation: Buffer.byteLength(CONTENT, "utf8"),
};
/** One listed resource, as the server lists it. */
const LISTED: McpResourceList["resources"] = [{ uri: "mem://a", name: "a" }];
/** The picker row a listed resource earns: the server id, then the uri. */
const RESOURCE_ROW = "❯ docs:mem://a";
/** How many microtask hops a listing or a picker refresh may need to reach the frame. */
const FLUSH_TICKS = 8;

const STATE: ChatHostState = {
  sessionId: "resource-mentions-session",
  mode: "guarded",
  model: "test-model",
  meta: {
    schemaVersion: 1,
    sessionId: "resource-mentions-session",
    cwd: "/repo",
    mode: "ask",
    model: "test-model",
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
    costUsd: 0,
  },
};

/** The expander's filesystem seam as it was before a case replaced it. */
const ORIGINAL_EXPAND_DEPS = { ..._mentionExpandDeps };

afterEach(() => {
  cleanup();
  mock.restore();
  Object.assign(_mentionExpandDeps, ORIGINAL_EXPAND_DEPS);
});

/**
 * The expander's filesystem seam, scripted: nothing under the screen's repo exists, so a token
 * naming no listed resource stays the plain text the user typed. Scripted rather than read from
 * the real filesystem, so the send settles on microtasks the case can wait for.
 */
function scriptEmptyRepo(): void {
  _mentionExpandDeps.realpath = async (path: string) => {
    throw new Error(`ENOENT: no such file or directory, realpath '${path}'`);
  };
}

/** Every frame a case reads: the terminal's rows, escape codes and trailing blanks removed. */
function frameRows(frame: string | undefined): string[] {
  return Bun.stripANSI(frame ?? "")
    .split("\n")
    .map((row) => row.trimEnd());
}

/** Let a listing and the render it schedules land. */
async function settle(): Promise<void> {
  await Promise.resolve(
    act(async () => {
      for (let tick = 0; tick < FLUSH_TICKS; tick += 1) await Promise.resolve();
    }),
  );
}

/** The picker's file list as a script: git's answer to a directory with no tracked file. */
function scriptFileIndex(list: MentionFileList = { git: true, rows: [] }): void {
  const index: MentionFileIndex = { get: () => Promise.resolve(list) };
  spyOn(_chatAppDeps, "mentionFileIndex").mockReturnValue(index);
}

/** A `ChatMcpResources` stub: `ids` are the attached servers, and both calls are recorded. */
function stubResources(
  ids: readonly string[],
  listing: (serverId: string, workdir: string) => Promise<McpResourceList["resources"] | undefined> = async () =>
    undefined,
): {
  readonly resources: ChatMcpResources;
  readonly entries: ReturnType<typeof mock>;
  readonly read: ReturnType<typeof mock>;
} {
  const entries = mock(listing);
  const read = mock(
    async (_serverId: string, _workdir: string, _uri: string, _maxBytes: number): Promise<McpServerCallResult> =>
      READ_ANSWER,
  );
  return { resources: { ids, entries, read }, entries, read };
}

/** The chat's MCP state, as `ChatHost.mcp` carries it: the attached servers' resources. */
function mcpState(resources: ChatMcpResources): ChatMcpState {
  return { servers: [], diagnostics: [], events: () => [], withheld: () => [], resources };
}

/**
 * A host with one model and no catalog, attached to the MCP state a case hands it. `send`
 * records every call and never settles, so the screen sees a turn in flight as a real one does.
 */
function fakeHost(mcp: ChatMcpState | undefined, repoRoot = "/repo") {
  const gate = Promise.withResolvers<void>();
  const send = mock(async (_message: string, _onEvent: (event: SessionEvent) => void, _options?: ChatSendOptions) => {
    await gate.promise;
  });
  const host: ChatHost = {
    repoRoot,
    models: ["test-model"],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: () => STATE,
    notice: () => undefined,
    send,
    cancel: mock(() => {}),
    start: async () => {},
    clear: async () => {},
    resume: async () => {},
    switchTo: async () => {},
    listSessions: async () => [],
    close: async () => {},
    ...(mcp === undefined ? {} : { mcp }),
  };
  return { host, send };
}

/** The mounted screen, with its frame and the verbs a case types with. */
function mount(options: { mcp?: ChatMcpState; cwd?: string; repoRoot?: string } = {}) {
  scriptFileIndex();
  const fake = fakeHost(options.mcp, options.repoRoot);
  const ui = render(<ChatApp host={fake.host} cwd={options.cwd} />);
  const rows = (): string[] => frameRows(ui.lastFrame());
  /** The prompt's own row, with its `> ` marker kept: what a completion left in the prompt. */
  const promptRow = (): string => {
    const found = rows().find((row) => row.startsWith("> "));
    assertDefined(found, "the prompt's row");
    return found;
  };
  const press = (sequence: string): void =>
    act(() => {
      ui.stdin.write(sequence);
    });
  /** One keypress per frame, the way a terminal delivers typing. */
  const type = (text: string): void => {
    for (const char of text) press(char);
  };
  /** Return on a line already typed, drained through the screen's own submit path. */
  const submitTyped = async (): Promise<void> => {
    await Promise.resolve(
      act(async () => {
        ui.stdin.write(RETURN);
        await Promise.resolve();
      }),
    );
  };
  return { ...fake, ui, rows, promptRow, press, type, submitTyped };
}

/** The message `host.send` received first, which a resource send must parse back. */
function sent(send: ReturnType<typeof fakeHost>["send"]): string {
  const message = send.mock.calls[0]?.[0];
  assertDefined(message, "the message host.send received");
  return message;
}

describe("sending a resource mention", () => {
  test("AC-16 the record the screen sends is the one the attached server's read produced", async () => {
    const { resources } = stubResources(["docs"]);
    const ui = mount({ mcp: mcpState(resources) });

    ui.type(TYPED);
    await ui.submitTyped();

    const parsed = parseMentionMessage(sent(ui.send));
    assertDefined(parsed, "the parsed mention message");
    expect(parsed.text).toBe(TYPED);
    expect(parsed.records).toHaveLength(1);
    expect(parsed.records[0]).toMatchObject({ path: "docs:mem://a", status: "attached", body: CONTENT });
  });

  test("AC-17 that read is asked for in the screen's cwd", async () => {
    const { resources, read } = stubResources(["docs"]);
    const ui = mount({ mcp: mcpState(resources), cwd: "/repo/pkg", repoRoot: "/repo" });

    ui.type(TYPED);
    await ui.submitTyped();

    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.slice(0, 3)).toEqual(["docs", "/repo/pkg", "mem://a"]);
    expect(read.mock.calls[0]?.[3]).toBe(MENTION_FILE_MAX_CHARS);
  });
});

describe("the picker offers a listed resource", () => {
  /** A screen whose one attached server lists one resource, the listing already settled. */
  async function mountedWithAResource() {
    const { resources, entries } = stubResources(["docs"], async () => LISTED);
    const ui = mount({ mcp: mcpState(resources) });
    const atMount = entries.mock.calls.length;
    await settle();
    return { ...ui, entries, atMount };
  }

  test("AC-18 the listing is asked for once, at mount, before anything is typed", async () => {
    const { entries, atMount } = await mountedWithAResource();

    expect(atMount).toBe(1);
    expect(entries.mock.calls).toEqual([["docs", "/repo"]]);
  });

  test("AC-19 a query typed after that listing draws its row", async () => {
    const ui = await mountedWithAResource();

    ui.type("@do");
    await settle();

    expect(ui.rows()).toContain(RESOURCE_ROW);
  });

  test("AC-20 tab completes the resource's token into the prompt", async () => {
    const ui = await mountedWithAResource();
    ui.type("@do");
    await settle();

    ui.press(TAB);

    expect(ui.promptRow().startsWith("> @docs:mem://a")).toBe(true);
  });
});

describe("a host without MCP", () => {
  test("AC-21 the typed line is sent exactly as typed", async () => {
    scriptEmptyRepo();
    const ui = mount({ mcp: undefined });

    ui.type(TYPED);
    await ui.submitTyped();

    expect(sent(ui.send)).toBe(TYPED);
  });

  test("AC-22 the expander is given a where with no resources key at all", async () => {
    scriptEmptyRepo();
    // Spied *through*: the real expander still composes the message — the captured original is
    // what it calls, never the spy itself — and the argument it was handed is what this AC reads.
    const real = _chatAppDeps.expandMentions;
    const expand = spyOn(_chatAppDeps, "expandMentions").mockImplementation(real);
    const ui = mount({ mcp: undefined });

    ui.type(TYPED);
    await ui.submitTyped();

    expect(expand).toHaveBeenCalledTimes(1);
    const where = expand.mock.calls[0]?.[1];
    assertDefined(where, "the where the expander was handed");
    expect(Object.hasOwn(where, "resources")).toBe(false);
    expect(where.cwd).toBe("/repo");
  });
});
