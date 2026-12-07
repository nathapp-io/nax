/**
 * US-008: `/server:prompt` on the chat screen — the dispatch that recognizes the line once the
 * built-ins and the catalog have answered, and the turn that line becomes.
 *
 * The dispatch cases call `runSlashCommand` directly, the way the slash-command screen tests do:
 * what they read is the outcome the screen acts on. The send cases are the mounted screen's own
 * output — the line is typed at the prompt, a return submits it, and the assertions are on the
 * message `host.send` actually received, the images that travelled with it, and the rows the
 * transcript drew. The prompt index is a stub, so no server is contacted and every await settles
 * on microtasks the case waits for.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { SessionEvent } from "@nathapp/nax-agent";
import type { McpPromptAnswer, McpPromptInfo } from "@nathapp/nax-agent/mcp";
import { assertDefined } from "@test/helpers";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import {
  buildMcpPromptMessage,
  type ChatHost,
  type ChatHostState,
  type ChatMcpPrompts,
  type ChatMcpState,
  type ChatSendOptions,
  createChatAskController,
  type MentionFileList,
} from "@/chat";
import { buildSkillInvocationMessage } from "@/prompts";
import { buildResourceCatalog, type CommandResource, type ResourceCatalog, type SkillResource } from "@/resources";
import { _chatAppDeps, ChatApp } from "@/tui/chat/ChatApp";
import { parseSlashCommand, runSlashCommand, type SlashCommand } from "@/tui/chat/slash-commands";

const RETURN = "\r";
/** A valid base64 PNG stand-in; the validator reads the encoding, not the magic bytes. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
/** How many microtask hops a listing, the one `get` and the render they schedule may need. */
const FLUSH_TICKS = 8;
/** The model both the session state and the image refusal note name. */
const MODEL = "test-model";
/** The repository every case runs against. */
const REPO = "/repo";

const STATE: ChatHostState = {
  sessionId: "mcp-prompts-session",
  mode: "guarded",
  model: MODEL,
  meta: {
    schemaVersion: 1,
    sessionId: "mcp-prompts-session",
    cwd: REPO,
    mode: "ask",
    model: MODEL,
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
    costUsd: 0,
  },
};

/** The default listing: one required argument, which is what `usage:` names. */
const REVIEW: McpPromptInfo = { name: "review", arguments: [{ name: "file", required: true }] };
const LISTED: readonly McpPromptInfo[] = [REVIEW];
/** What the prompt answers with, and what `buildMcpPromptMessage` frames. */
const ANSWER: McpPromptAnswer = {
  ok: true,
  result: { messages: [{ role: "user", content: { type: "text", text: "Review it" } }] },
};

type Entries = ChatMcpPrompts["entries"];
type Get = ChatMcpPrompts["get"];

afterEach(() => {
  cleanup();
  mock.restore();
});

/** A prompt index whose two operations answer what the case says, with both calls recorded. */
function promptsAnswering(answers: { readonly entries?: Entries; readonly get?: Get } = {}) {
  const entries = mock<Entries>(answers.entries ?? (async () => LISTED));
  const get = mock<Get>(answers.get ?? (async () => ANSWER));
  const prompts: ChatMcpPrompts = { ids: ["docs"], entries, get };
  return { prompts, entries, get };
}

/** The chat's MCP state as `ChatHost.mcp` carries it: one attached server, and its prompts. */
function mcpState(prompts: ChatMcpPrompts): ChatMcpState {
  return { servers: [], diagnostics: [], events: () => [], withheld: () => [], prompts };
}

/** A host with one model and whatever catalog and prompt index the case hands it. `send` records
 * every call and never settles, so the screen sees a turn in flight as a real one does. */
function fakeHost(
  options: { mcp?: ChatMcpState; catalog?: ResourceCatalog; acceptsImages?: () => Promise<boolean> } = {},
) {
  const gate = Promise.withResolvers<void>();
  const send = mock(async (_message: string, _onEvent: (event: SessionEvent) => void, _options?: ChatSendOptions) => {
    await gate.promise;
  });
  const host: ChatHost = {
    repoRoot: REPO,
    models: [MODEL],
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
    ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
    ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
    ...(options.acceptsImages === undefined ? {} : { acceptsImages: options.acceptsImages }),
  };
  return { host, send };
}

/** The command a typed line parses into; a line that is not a command fails the case. */
function commandOf(line: string): SlashCommand {
  const command = parseSlashCommand(line);
  assertDefined(command, `the command ${line}`);
  return command;
}

/** One case's `show`: every listing and notice the dispatch drew, in order. */
function shown() {
  return mock((_text: string) => {});
}

const PROJECT_ORIGIN = { kind: "claude-project" } as const;

/** A catalog whose one package holds the resources a case lists, each already name-indexed. */
function catalogOf(resources: { command?: CommandResource; skill?: SkillResource }): ResourceCatalog {
  return buildResourceCatalog([
    {
      id: "claude-project",
      origin: PROJECT_ORIGIN,
      root: REPO,
      skills: resources.skill === undefined ? [] : [resources.skill],
      commands: resources.command === undefined ? [] : [resources.command],
      agents: [],
      mcpServers: [],
      hooks: [],
      diagnostics: [],
    },
  ]);
}

/** A plugin-qualified command: `<plugin>:<name>` is what the person types (ruling 2). */
const QUALIFIED_COMMAND: CommandResource = {
  kind: "command",
  name: "review",
  qualifiedName: "docs:review",
  description: "Review a file",
  template: "Review $ARGUMENTS",
  path: `${REPO}/.claude/commands/review.md`,
  origin: PROJECT_ORIGIN,
};

/** A plugin-qualified skill, the other name a `docs:review` line can be answered by. */
const QUALIFIED_SKILL: SkillResource = {
  kind: "skill",
  name: "review",
  qualifiedName: "docs:review",
  description: "Reviews diffs",
  body: "",
  baseDir: `${REPO}/.claude/skills`,
  path: `${REPO}/.claude/skills/review/SKILL.md`,
  modelInvocable: true,
  origin: PROJECT_ORIGIN,
};

/** The picker's file list as a script: nothing to list, so no `@` query reaches git. */
function scriptFileIndex(list: MentionFileList = { git: true, rows: [] }): void {
  spyOn(_chatAppDeps, "mentionFileIndex").mockReturnValue({ get: () => Promise.resolve(list) });
}

/** Every frame a case reads: the terminal's rows, escape codes and trailing blanks removed. */
function frameRows(frame: string | undefined): string[] {
  return Bun.stripANSI(frame ?? "")
    .split("\n")
    .map((row) => row.trimEnd());
}

/** The mounted screen, its frame and the verbs a case types with. */
function mount(options: { mcp?: ChatMcpState; acceptsImages?: () => Promise<boolean> } = {}) {
  scriptFileIndex();
  const fake = fakeHost(options);
  const ui = render(<ChatApp host={fake.host} />);
  const rows = (): string[] => frameRows(ui.lastFrame());
  const press = (sequence: string): void =>
    act(() => {
      ui.stdin.write(sequence);
    });
  /** One keypress per frame, the way a terminal delivers typing. */
  const type = (text: string): void => {
    for (const char of text) press(char);
  };
  /** A terminal tall and wide enough for the transcript rows a case asserts on. */
  const resize = async (columns: number, height: number): Promise<void> => {
    await Promise.resolve(
      act(async () => {
        Object.defineProperty(ui.stdout, "columns", { value: columns, configurable: true });
        Object.defineProperty(ui.stdout, "rows", { value: height, configurable: true });
        ui.stdout.emit("resize");
      }),
    );
  };
  /** Return on a line already typed, then every hop the preparation and its render need. */
  const submitTyped = async (): Promise<void> => {
    await Promise.resolve(
      act(async () => {
        ui.stdin.write(RETURN);
        for (let tick = 0; tick < FLUSH_TICKS; tick += 1) await Promise.resolve();
      }),
    );
  };
  return { ...fake, ui, rows, resize, type, submitTyped };
}

/** The message `host.send` received first. */
function sent(send: ReturnType<typeof fakeHost>["send"]): string {
  const message = send.mock.calls[0]?.[0];
  assertDefined(message, "the message host.send received");
  return message;
}

/** The images `host.send` received first. */
function sentImages(send: ReturnType<typeof fakeHost>["send"]): readonly { mimeType: string; data: string }[] {
  const options = send.mock.calls[0]?.[2];
  assertDefined(options, "the options host.send received");
  return options.images ?? [];
}

describe("the /server:prompt slash outcome", () => {
  test("AC-1 a line naming an attached server's prompt becomes the prompt's own outcome", async () => {
    const { host } = fakeHost({ mcp: mcpState(promptsAnswering().prompts) });
    const show = shown();

    const outcome = await runSlashCommand(commandOf("/docs:review a.ts"), { host, show });

    expect(outcome).toEqual({ kind: "mcp-prompt", serverId: "docs", prompt: "review", rest: " a.ts" });
    expect(show).not.toHaveBeenCalled();
  });

  test("AC-2 a catalog command answering the name keeps it", async () => {
    const { host } = fakeHost({
      mcp: mcpState(promptsAnswering().prompts),
      catalog: catalogOf({ command: QUALIFIED_COMMAND }),
    });
    const show = shown();

    const outcome = await runSlashCommand(commandOf("/docs:review a.ts"), { host, show });

    expect(outcome).toEqual({ kind: "command", name: "docs:review", template: "Review $ARGUMENTS", rest: " a.ts" });
    expect(show).not.toHaveBeenCalled();
  });

  test("AC-3 a skill answering the name keeps it", async () => {
    const { host } = fakeHost({
      mcp: mcpState(promptsAnswering().prompts),
      catalog: catalogOf({ skill: QUALIFIED_SKILL }),
    });
    const show = shown();

    const outcome = await runSlashCommand(commandOf("/docs:review a.ts"), { host, show });

    expect(outcome).toEqual({
      kind: "send",
      message: buildSkillInvocationMessage({ skill: QUALIFIED_SKILL, args: " a.ts" }),
    });
    expect(show).not.toHaveBeenCalled();
  });

  test("AC-4 a server the index does not list is an unknown command", async () => {
    const { host } = fakeHost({ mcp: mcpState(promptsAnswering().prompts) });
    const show = shown();

    const outcome = await runSlashCommand(commandOf("/other:review"), { host, show });

    expect(outcome).toBeUndefined();
    expect(show).toHaveBeenCalledWith("unknown command /other:review");
  });

  test("AC-5 a colon with no prompt after it is an unknown command", async () => {
    const { host } = fakeHost({ mcp: mcpState(promptsAnswering().prompts) });
    const show = shown();

    const outcome = await runSlashCommand(commandOf("/docs:"), { host, show });

    expect(outcome).toBeUndefined();
    expect(show).toHaveBeenCalledWith("unknown command /docs:");
  });
});

describe("sending /server:prompt", () => {
  test("AC-6 the turn carries the prompt's envelope, with its body and the typed arguments", async () => {
    const stub = promptsAnswering();
    const ui = mount({ mcp: mcpState(stub.prompts) });
    await ui.resize(100, 40);

    ui.type("/docs:review a.ts");
    await ui.submitTyped();

    expect(ui.send).toHaveBeenCalledTimes(1);
    expect(sent(ui.send)).toBe(
      buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "Review it" }),
    );
  });

  test("AC-7 the transcript draws the prompt's own row after that send", async () => {
    const stub = promptsAnswering();
    const ui = mount({ mcp: mcpState(stub.prompts) });
    await ui.resize(100, 40);

    ui.type("/docs:review a.ts");
    await ui.submitTyped();

    expect(ui.rows().some((row) => row.includes("MCP prompt docs:review"))).toBe(true);
  });

  test("AC-8 a missing required argument draws the usage line and sends nothing", async () => {
    const stub = promptsAnswering();
    const ui = mount({ mcp: mcpState(stub.prompts) });
    await ui.resize(100, 40);

    ui.type("/docs:review");
    await ui.submitTyped();

    expect(ui.rows().some((row) => row.includes("usage: /docs:review <file>"))).toBe(true);
    expect(ui.send).not.toHaveBeenCalled();
  });

  test("AC-9 a server that lists no prompts is named in the notice, and nothing is sent", async () => {
    const stub = promptsAnswering({ entries: async () => undefined });
    const ui = mount({ mcp: mcpState(stub.prompts) });
    await ui.resize(100, 40);

    ui.type("/docs:review a.ts");
    await ui.submitTyped();

    const expected = 'prompt /docs:review not sent: MCP server "docs" listed no prompts';
    expect(ui.rows().some((row) => row.includes(expected))).toBe(true);
    expect(ui.send).not.toHaveBeenCalled();
  });

  test("AC-10 an image part travels as exactly one attachment when the model reads images", async () => {
    const image: McpPromptAnswer = {
      ok: true,
      result: {
        messages: [
          { role: "user", content: { type: "text", text: "Review it" } },
          { role: "user", content: { type: "image", mimeType: "image/png", data: PNG } },
        ],
      },
    };
    const stub = promptsAnswering({ get: async () => image });
    const ui = mount({ mcp: mcpState(stub.prompts), acceptsImages: async () => true });
    await ui.resize(100, 40);

    ui.type("/docs:review a.ts");
    await ui.submitTyped();

    expect(ui.send).toHaveBeenCalledTimes(1);
    expect(sentImages(ui.send)).toEqual([{ mimeType: "image/png", data: PNG }]);
  });
});
