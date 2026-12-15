import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { CHAT_MODEL, makeAgentResource, makeSubagentHostHarness } from "@test/helpers";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import type { ChatHost, ChatHostState, ChatMcpState } from "@/chat";
import { type ChatJob, type ChatJobs, formatMcpListing } from "@/chat";
import { featureDir } from "@/config";
import { buildChatFeatureMessage } from "@/prompts";
import {
  buildResourceCatalog,
  CLAUDE_HOOKS_NOTE,
  formatPluginsListing,
  formatSkillsListing,
  type ResourceOrigin,
  type SkillResource,
} from "@/resources";
import { ChatApp } from "@/tui/chat";
import { COMMAND_DESCRIPTIONS, COMMANDS, type SlashCommandName } from "@/tui/chat/slash-commands";
import { _imageAttachDeps } from "@/tui/chat/use-image-attach";

/** The columns every help-overlay label is padded to, and the gap before its description. */
const HELP_LABEL_COLUMNS = 9;
const HELP_COLUMN_GAP = "  ";
/** The overlay's pointer, and the blank that holds an unselected label in its column. */
const HELP_POINTER = "❯ ";
const HELP_BLANK = "  ";

/** The two built-ins whose Help row stages its command rather than running it (US-005). */
const STAGED_HELP_ROWS = new Set<string>(["clear", "quit"]);

/**
 * One built-in row as the help overlay draws it: the pointer, the padded label, the
 * description, and what Return does with the row — run it, or stage its line (US-005).
 */
function helpRow(name: SlashCommandName): string {
  const at = COMMANDS.indexOf(name);
  const prefix = at === 0 ? HELP_POINTER : HELP_BLANK;
  const hint = STAGED_HELP_ROWS.has(name) ? "Enter stages" : "Enter runs";
  return `${prefix}${`/${name}`.padEnd(HELP_LABEL_COLUMNS)}${HELP_COLUMN_GAP}${COMMAND_DESCRIPTIONS[name]} · ${hint}`;
}

afterEach(() => {
  cleanup();
  mock.restore();
});
function mount() {
  // A case that submits every `/` built-in submits `/image` too, and that command reads the
  // clipboard: with an empty one, no case here spawns `osascript`, `wl-paste` or `xclip`.
  spyOn(_imageAttachDeps, "readClipboard").mockResolvedValue({ kind: "none" });
  const state: ChatHostState = {
    sessionId: "old-session",
    mode: "guarded",
    model: "old-model",
    meta: {
      schemaVersion: 1,
      sessionId: "old-session",
      cwd: "/repo",
      mode: "ask",
      model: "old-model",
      bashApproval: "gated",
      title: null,
      createdAt: "now",
      updatedAt: null,
      costUsd: 1.236,
    },
  };
  const gate = Promise.withResolvers<void>();
  const send = mock(async (_message: string, _listener: Parameters<ChatHost["send"]>[1]) => {
    await gate.promise;
  });
  const host: ChatHost = {
    repoRoot: "/repo",
    models: ["model-one", "model-two"],
    asks: {
      pending: () => [],
      canRemember: () => false,
      requestHostApproval: async () => "deny",
      requestHostChoice: async (card) => card.fallback,
      requestHostQuestion: async () => null,
      resolveChoice: () => {},
      resolve: () => {},
      setMode: () => {},
      reset: () => {},
      handle: () => {},
      answerQuestion: () => {},
      answerChoices: () => {},
      declineQuestion: () => {},
      onChange: () => () => {},
    },
    current: () => state,
    notice: () => undefined,
    send,
    start: mock(async () => {}),
    clear: mock(async () => {}),
    resume: mock(async (_input: { id?: string }) => {}),
    switchTo: mock(async (_input: { mode?: "full" | "guarded"; model?: string }) => {}),
    cancel: mock(() => {}),
    close: mock(async () => {}),
    listSessions: mock(async () => [
      { sessionId: "abc", title: "first title", updatedAt: null, heldByPid: 4242 },
      { sessionId: "def", title: "second title", updatedAt: null },
    ]),
  };
  const ui = render(<ChatApp host={host} />);
  /** The frame's rows as the terminal shows them: no escape codes, no trailing blanks. */
  const rows = (): string[] =>
    Bun.stripANSI(ui.lastFrame() ?? "")
      .split("\n")
      .map((row) => row.trimEnd());
  /** The rows' index of one help-overlay row, or -1 when the overlay does not draw it. */
  const helpRowAt = (name: SlashCommandName): number => rows().indexOf(helpRow(name));
  const type = (text: string) =>
    act(() => {
      ui.stdin.write(text);
    });
  /** Give the screen a terminal size: ink's testing stream reports none until one is defined. */
  const resize = async (columns: number, rows: number) => {
    await Promise.resolve(
      act(async () => {
        Object.defineProperty(ui.stdout, "columns", { value: columns, configurable: true });
        Object.defineProperty(ui.stdout, "rows", { value: rows, configurable: true });
        ui.stdout.emit("resize");
      }),
    );
  };
  const line = async (text: string) => {
    type(text);
    await Promise.resolve(
      act(async () => {
        ui.stdin.write("\r");
      }),
    );
  };
  return { ...ui, host, send, line, type, resize, rows, helpRowAt, finish: () => gate.resolve() };
}
describe("parseSlashCommand", () => {
  test("AC-1 returns name, arguments and raw rest", async () => {
    const { parseSlashCommand } = await import("@/tui/chat/slash-commands");
    expect(parseSlashCommand("/mode full")).toEqual({ name: "mode", args: ["full"], rest: " full" });
    expect(parseSlashCommand("/feature auth go  now")?.rest).toBe(" auth go  now");
  });
  test("AC-2 ordinary messages are not commands", async () => {
    const { parseSlashCommand } = await import("@/tui/chat/slash-commands");
    expect(parseSlashCommand("hello")).toBeNull();
  });
});
describe("slash command routing", () => {
  test("AC-3 switches mode", async () => {
    const ui = mount();
    await ui.line("/mode full");
    expect(ui.host.switchTo).toHaveBeenCalledWith({ mode: "full" });
  });
  test.each([...COMMANDS, "unknown", "", "feature missing"])("AC-4 never sends original /%s", async (command) => {
    const ui = mount();
    await ui.line(`/${command}`);
    expect(ui.send).not.toHaveBeenCalled();
  });
  test("US-026 AC-5 /mode with no argument asks for the mode picker and shows nothing", async () => {
    const { runSlashCommand } = await import("@/tui/chat/slash-commands");
    const ui = mount();
    const show = mock((_text: string) => {});
    expect(await runSlashCommand({ name: "mode", args: [], rest: "" }, { host: ui.host, show })).toEqual({
      kind: "picker",
      picker: "mode",
    });
    expect(show).not.toHaveBeenCalled();
  });
  test("AC-6 rejects an invalid mode", async () => {
    const ui = mount();
    await ui.line("/mode bogus");
    expect(ui.lastFrame()).toContain("unknown mode bogus; expected full or guarded");
    expect(ui.host.switchTo).not.toHaveBeenCalled();
  });
  test("AC-7 US-026 AC-7 switches explicit model", async () => {
    const ui = mount();
    await ui.line("/model anthropic/claude-sonnet-5-5");
    expect(ui.host.switchTo).toHaveBeenCalledWith({ model: "anthropic/claude-sonnet-5-5" });
  });
  test("US-026 AC-1 AC-2 /model with no argument asks for the model picker and shows and switches nothing", async () => {
    const { runSlashCommand } = await import("@/tui/chat/slash-commands");
    const ui = mount();
    const show = mock((_text: string) => {});
    expect(await runSlashCommand({ name: "model", args: [], rest: "" }, { host: ui.host, show })).toEqual({
      kind: "picker",
      picker: "model",
    });
    expect(show).not.toHaveBeenCalled();
    expect(ui.host.switchTo).not.toHaveBeenCalled();
  });
  test("AC-9 AC-10 lists session ids, titles and live holders", async () => {
    const ui = mount();
    await ui.line("/sessions");
    for (const text of ["abc", "first title", "def", "second title", "in use by pid 4242"])
      expect(ui.lastFrame()).toContain(text);
  });
  test("US-004 AC-9 /sessions with no saved sessions shows one line", async () => {
    const { runSlashCommand } = await import("@/tui/chat/slash-commands");
    const ui = mount();
    ui.host.listSessions = async () => [];
    const show = mock((_text: string) => {});
    expect(await runSlashCommand({ name: "sessions", args: [], rest: "" }, { host: ui.host, show })).toBeUndefined();
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith("no saved sessions in this directory");
  });
  test("US-004 AC-10 /sessions shows the whole list as one text, a line per row", async () => {
    const { runSlashCommand } = await import("@/tui/chat/slash-commands");
    const ui = mount();
    ui.host.listSessions = async () => [
      { sessionId: "abc", title: "first title", updatedAt: null },
      { sessionId: "def", title: "a", updatedAt: null },
    ];
    const show = mock((_text: string) => {});
    expect(await runSlashCommand({ name: "sessions", args: [], rest: "" }, { host: ui.host, show })).toBeUndefined();
    expect(show).toHaveBeenCalledTimes(1);
    const lines = (show.mock.calls[0]?.[0] ?? "").split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]?.startsWith("first title")).toBe(true);
    expect(lines[0]?.endsWith("abc")).toBe(true);
  });
  test("AC-16 sessions renders null and legacy titles", async () => {
    const ui = mount();
    ui.host.listSessions = async () => [
      { sessionId: "fba63185-0000", title: null, updatedAt: null },
      { sessionId: "legacy", title: '<skill name="superpowers:brainstorming" location="/a', updatedAt: null },
    ];
    await ui.line("/sessions");
    // Title first, then the time and the id: the legacy title is 26 columns and is cut to
    // 23 plus an ellipsis by the 24-column cap.
    for (const text of ["untitled fba63185", "brainstorm", "fba63185-0000", "legacy"]) {
      expect(ui.lastFrame()).toContain(text);
    }
    const row = ui.rows().find((line) => line.includes("fba63185-0000")) ?? "";
    expect(row.indexOf("untitled fba63185")).toBeGreaterThanOrEqual(0);
    expect(row.indexOf("untitled fba63185")).toBeLessThan(row.indexOf("fba63185-0000"));
  });
  test("AC-11 US-026 AC-6 resumes explicit id", async () => {
    const ui = mount();
    await ui.line("/resume abc");
    expect(ui.host.resume).toHaveBeenCalledWith({ id: "abc" });
  });
  test("US-026 AC-3 AC-4 /resume with no argument asks for the resume picker and resumes nothing", async () => {
    const { runSlashCommand } = await import("@/tui/chat/slash-commands");
    const ui = mount();
    const show = mock((_text: string) => {});
    expect(await runSlashCommand({ name: "resume", args: [], rest: "" }, { host: ui.host, show })).toEqual({
      kind: "picker",
      picker: "resume",
    });
    expect(ui.host.resume).not.toHaveBeenCalled();
  });
  test("US-026 AC-8 /model with no argument sends nothing and is not an unknown command", async () => {
    const ui = mount();
    await ui.line("/model");
    expect(ui.send).not.toHaveBeenCalled();
    expect(ui.host.switchTo).not.toHaveBeenCalled();
    expect(ui.lastFrame()).not.toContain("unknown command");
    // The picker outcome is dropped, not misread as a command outcome: no error row appears.
    expect(ui.lastFrame()).not.toContain("✗");
  });
  test("AC-12 clears session", async () => {
    const ui = mount();
    await ui.line("/clear");
    expect(ui.host.clear).toHaveBeenCalledTimes(1);
  });
  test("AC-13 reports rounded spend in transcript", async () => {
    const ui = mount();
    await ui.line("/cost");
    expect(ui.lastFrame()).toContain("$1.24\n");
  });
  test("AC-16 US-024 AC-14 help lists every command with its description", async () => {
    const ui = mount();
    // Tall enough for the whole overlay: its twenty-eight rows outgrow the default frame.
    await ui.resize(80, 40);
    await ui.line("/help");
    expect(ui.host.catalog).toBeUndefined();
    // US-003: one overlay row per built-in, each label padded to nine columns and its
    // description two spaces after it, in COMMANDS order.
    expect(ui.rows().join("\n")).toContain(COMMANDS.map((name) => helpRow(name)).join("\n"));
  });
  test("effort help appears between model and sessions", async () => {
    const ui = mount();
    // Tall enough for the whole overlay: its rows are asserted in order.
    await ui.resize(80, 40);
    await ui.line("/help");
    const model = ui.helpRowAt("model");
    expect(model).toBeGreaterThanOrEqual(0);
    expect(ui.helpRowAt("effort")).toBe(model + 1);
    expect(ui.helpRowAt("sessions")).toBe(model + 2);
  });
  test("US-008 AC-21 US-024 AC-14 help lists /image and /mcp after /plugins", async () => {
    const ui = mount();
    await ui.resize(100, 50);
    await ui.line("/help");
    const plugins = ui.helpRowAt("plugins");
    expect(plugins).toBeGreaterThanOrEqual(0);
    expect(ui.helpRowAt("image")).toBe(plugins + 1);
    expect(ui.helpRowAt("mcp")).toBe(plugins + 2);
  });
  test("AC-17 closes and exits", async () => {
    const ui = mount();
    await ui.line("/quit");
    expect(ui.host.close).toHaveBeenCalledTimes(1);
    await ui.line("hello");
    expect(ui.send).not.toHaveBeenCalled();
  });
  test("AC-18 unknown command notice", async () => {
    const ui = mount();
    await ui.line("/unknown");
    expect(ui.lastFrame()).toContain("unknown command /unknown");
  });
  test("US-002 AC-5 /help renders exactly one overlay titled Help", async () => {
    const ui = mount();
    // Tall enough for the whole overlay: its rows are read in order.
    await ui.resize(80, 40);
    await ui.line("/help");
    const rows = ui.rows();
    expect(rows.filter((row) => row === "Help")).toHaveLength(1);
    expect(ui.helpRowAt("help")).toBeGreaterThanOrEqual(0);
  });
  test("US-002 AC-6 /nope reports the unknown command notice", async () => {
    const ui = mount();
    await ui.line("/nope");
    expect(ui.lastFrame()).toContain("unknown command /nope");
  });
  test.each(COMMANDS.filter((name) => name !== "quit"))("AC-19 blocks /%s during turn", async (name) => {
    const ui = mount();
    await ui.line("hello");
    await ui.line(`/${name}`);
    expect(ui.lastFrame()).toContain("wait for the turn to finish (Ctrl-C to interrupt)");
    expect(ui.host.clear).not.toHaveBeenCalled();
    expect(ui.host.switchTo).not.toHaveBeenCalled();
    expect(ui.host.resume).not.toHaveBeenCalled();
    expect(ui.host.listSessions).not.toHaveBeenCalled();
    expect(ui.send).toHaveBeenCalledTimes(1);
    await Promise.resolve(act(async () => ui.finish()));
  });
  test("AC-20 cancels before close during turn", async () => {
    const ui = mount();
    const order: string[] = [];
    ui.host.cancel = mock(() => {
      order.push("cancel");
    });
    ui.host.close = mock(async () => {
      order.push("close");
    });
    await ui.line("hello");
    await ui.line("/quit");
    expect(order).toEqual(["cancel", "close"]);
    await Promise.resolve(act(async () => ui.finish()));
  });
  test.each(["clear", "resume"] as const)("AC-23 shows rejected /%s without closing old session", async (name) => {
    const ui = mount();
    ui.host[name] = mock(async () => {
      throw new Error("opening failed");
    });
    const previous = ui.host.current();
    await ui.line(`/${name} abc`);
    expect(ui.lastFrame()).toContain("opening failed");
    expect(ui.host.current()).toBe(previous);
    expect(ui.host.close).not.toHaveBeenCalled();
    await ui.line("still open");
    expect(ui.send).toHaveBeenCalledWith("still open", expect.any(Function));
    await Promise.resolve(act(async () => ui.finish()));
  });
});
describe("resource listings", () => {
  const pluginOrigin: ResourceOrigin = { kind: "claude-plugin", plugin: "sp", marketplace: "m" };
  const pluginSkill: SkillResource = {
    kind: "skill",
    name: "demo",
    qualifiedName: "demo",
    description: "",
    body: "",
    baseDir: "/s",
    path: "/s/SKILL.md",
    modelInvocable: true,
    origin: { kind: "claude-project" },
  };
  /** A catalog whose one Claude Code plugin declares `hooks` hook files. */
  function pluginCatalog(hooks: number) {
    return buildResourceCatalog([
      {
        id: "sp@m",
        origin: pluginOrigin,
        root: "/sp",
        skills: [pluginSkill],
        commands: [],
        agents: [],
        mcpServers: [],
        hooks: Array.from({ length: hooks }, (_unused, at) => ({
          kind: "hooks",
          events: ["Start"],
          path: `/sp/hooks${at}.json`,
          origin: pluginOrigin,
        })),
        diagnostics: [],
      },
    ]);
  }
  test.each(["skills", "plugins"] as const)(
    "US-015 AC-7/8/9/10 /%s displays local catalog without sending",
    async (name) => {
      const ui = mount();
      const catalog = buildResourceCatalog([
        {
          id: "project",
          origin: pluginSkill.origin,
          root: "/s",
          skills: [pluginSkill],
          commands: [],
          agents: [],
          mcpServers: [],
          hooks: [],
          diagnostics: [],
        },
      ]);
      const naxPlugins: NonNullable<ChatHost["naxPlugins"]> = [{ name: "kit", provides: ["resources"] }];
      Object.assign(ui.host, { catalog, naxPlugins });
      await ui.line(`/${name}`);
      const expected = name === "skills" ? formatSkillsListing(catalog) : formatPluginsListing(catalog, naxPlugins);
      expect(ui.lastFrame()).toContain(expected);
      expect(ui.send).not.toHaveBeenCalled();
    },
  );
  test("US-005 AC-9 /plugins ends a hook-declaring package's line with its hook count", async () => {
    const ui = mount();
    await ui.resize(80, 40);
    Object.assign(ui.host, { catalog: pluginCatalog(1) });
    await ui.line("/plugins");
    const rows = ui.rows();
    expect(rows.some((row) => row === "Plugins")).toBe(true);
    expect(rows.find((row) => row.startsWith("sp@m  "))?.endsWith("hooks 1 (not run by nax)")).toBe(true);
    expect(ui.send).not.toHaveBeenCalled();
  });
  test("US-005 AC-10 the listing wraps the hooks note at word boundaries and reads whole", async () => {
    const ui = mount();
    await ui.resize(80, 40);
    Object.assign(ui.host, { catalog: pluginCatalog(1) });
    await ui.line("/plugins");
    const wrapped = ui.rows().map((row) => row.trim());
    // Wrapped, not printed on one row: the note is wider than the frame.
    expect(wrapped).not.toContain(CLAUDE_HOOKS_NOTE);
    expect(wrapped.join(" ")).toContain(CLAUDE_HOOKS_NOTE);
    // Every row of the note is a whole-word slice of it: a break inside a word would need a
    // space the note does not have, so the joined rows would no longer read as the note.
    const first = wrapped.findIndex((row) => row.startsWith("hooks from Claude Code"));
    const last = wrapped.findIndex((row) => row.endsWith("~/.nax/hooks.json (global)"));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(last).toBeGreaterThan(first);
    expect(wrapped.slice(first, last + 1).join(" ")).toBe(CLAUDE_HOOKS_NOTE);
  });
});
describe("mcp command", () => {
  const mcp: ChatMcpState = {
    servers: [{ id: "docs", source: "user", transport: "stdio", locked: true }],
    diagnostics: [],
    events: () => [],
    withheld: () => [],
  };
  test("US-008 AC-19 shows the listing of host.mcp", async () => {
    const { runSlashCommand } = await import("@/tui/chat/slash-commands");
    const ui = mount();
    const show = mock((_text: string) => {});
    const outcome = await runSlashCommand(
      { name: "mcp", args: [], rest: "" },
      { host: Object.assign(ui.host, { mcp }), show },
    );
    expect(outcome).toBeUndefined();
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]?.[0]).toBe(formatMcpListing(mcp));
    expect(show.mock.calls[0]?.[0]).toContain("docs");
  });
  test("US-008 AC-20 shows (no MCP servers) when the host has no mcp", async () => {
    const { runSlashCommand } = await import("@/tui/chat/slash-commands");
    const ui = mount();
    const show = mock((_text: string) => {});
    await runSlashCommand({ name: "mcp", args: [], rest: "" }, { host: ui.host, show });
    expect(show).toHaveBeenCalledWith("(no MCP servers)");
  });
  test("/mcp displays in the transcript without sending", async () => {
    const ui = mount();
    Object.assign(ui.host, { mcp });
    await ui.line("/mcp");
    expect(ui.lastFrame()).toContain("docs  user  stdio  not connected");
    expect(ui.send).not.toHaveBeenCalled();
  });
});
describe("agents command", () => {
  test("US-011 AC-14 shows (no agents) when the host has no agents()", async () => {
    const { runSlashCommand } = await import("@/tui/chat/slash-commands");
    const ui = mount();
    const show = mock((_text: string) => {});
    expect(ui.host.agents).toBeUndefined();
    await runSlashCommand({ name: "agents", args: [], rest: "" }, { host: ui.host, show });
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith("(no agents)");
  });

  test("US-011 AC-15 US-024 AC-15 help lists /agents between /mcp and /quit", async () => {
    const ui = mount();
    // A terminal tall enough for the whole overlay: the rows are asserted in order, so a frame
    // that only shows the tail of the block would drop the first of them.
    await ui.resize(100, 60);
    await ui.line("/help");
    // US-005 put `/compact` after `/agents`, and `/copy` sits between it and `/jobs`; US-003 keeps that order in the overlay.
    const chain = ["mcp", "agents", "compact", "copy", "jobs", "memory", "quit"] as const;
    const first = ui.helpRowAt("mcp");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(chain.map((name) => ui.helpRowAt(name))).toEqual(chain.map((_name, at) => first + at));
  });

  test("help summarizes catalog commands and points to search", async () => {
    const ui = mount();
    Object.assign(ui.host, {
      catalog: buildResourceCatalog([
        {
          id: "claude-project",
          origin: { kind: "claude-project" },
          root: "/repo",
          skills: [],
          agents: [],
          mcpServers: [],
          hooks: [],
          diagnostics: [],
          commands: [
            {
              kind: "command",
              name: "deploy",
              qualifiedName: "deploy",
              description: "Ship it",
              template: "Deploy $ARGUMENTS",
              path: "/repo/.claude/commands/deploy.md",
              origin: { kind: "claude-project" },
            },
          ],
        },
      ]),
    });
    await ui.line("/help");
    // US-005: one catalog command is `1 command`, not `1 commands`.
    expect(ui.lastFrame()).toContain("1 command · 0 skills");
    expect(ui.lastFrame()).not.toContain("1 commands");
    expect(ui.lastFrame()).toContain("type / to search");
  });

  test("US-011 shows the listing of host.agents() in the transcript without sending", async () => {
    const ui = mount();
    ui.host.agents = () => [
      { name: "reviewer", description: "Reviews diffs", model: "a/s", modelSource: "alias", tools: "all", dropped: [] },
    ];
    await ui.line("/agents");
    expect(ui.lastFrame()).toContain("reviewer  a/s (alias)  tools all  Reviews diffs");
    expect(ui.send).not.toHaveBeenCalled();
  });

  test("US-011 AC-13 a native host built by createChatHost lists its catalog agent first-line-first", async () => {
    const { runSlashCommand } = await import("@/tui/chat/slash-commands");
    const harness = makeSubagentHostHarness({ agents: [makeAgentResource({ name: "reviewer" })] });
    try {
      await harness.host.start({ mode: "guarded", model: CHAT_MODEL });
      const show = mock((_text: string) => {});
      await runSlashCommand({ name: "agents", args: [], rest: "" }, { host: harness.host, show });
      expect(show).toHaveBeenCalledTimes(1);
      const text = show.mock.calls[0]?.[0] ?? "";
      expect(text.split("\n")[0]?.startsWith("reviewer")).toBe(true);
      expect(text).toContain(`${CHAT_MODEL} (inherit)`);
    } finally {
      await harness.dispose();
    }
  });
});
describe("jobs command", () => {
  test("US-015 AC-1 AC-2 opens the jobs picker without a model call", async () => {
    const ui = mount();
    const job: ChatJob = {
      schemaVersion: 1,
      id: "run-12345678",
      kind: "run",
      target: "f1",
      argv: [],
      cwd: "/repo",
      pid: 123,
      startedAt: "now",
      state: "running",
      logPath: "/log",
      sessionId: "old-session",
      approvedAt: "now",
    };
    const jobs: ChatJobs = {
      list: () => [job],
      running: () => [],
      owned: () => [],
      get: () => job,
      start: async () => job,
      cancel: async () => job,
      canCancel: async () => ({ ok: true }),
      attach: async () => {},
      logTail: async () => "",
      dispose: () => {},
      peekNotice: () => undefined,
      takeNotice: () => undefined,
      onChange: () => () => {},
    };
    Object.assign(ui.host, { jobs });
    await ui.line("/jobs");
    expect(ui.lastFrame()).toContain("Jobs and tasks · enter output · ctrl+x stop");
    expect(ui.lastFrame()).toContain("run f1");
    expect(ui.send).not.toHaveBeenCalled();
  });
  test("US-015 AC-3 reports jobs unavailable", async () => {
    const ui = mount();
    await ui.line("/jobs");
    expect(ui.lastFrame()).toContain("jobs are not available in this session");
  });
});
describe("feature command", () => {
  test("does not send a loaded feature after Ctrl-C closes the app", async () => {
    const { _slashCommandDeps } = await import("@/tui/chat/slash-commands");
    const original = _slashCommandDeps.readText;
    const gate = Promise.withResolvers<string | undefined>();
    _slashCommandDeps.readText = async () => gate.promise;
    try {
      const ui = mount();
      await ui.line("/feature auth");
      ui.type("\u0003");
      await Promise.resolve(
        act(async () => {
          gate.resolve("spec");
        }),
      );
      expect(ui.host.close).toHaveBeenCalledTimes(1);
      expect(ui.send).not.toHaveBeenCalled();
    } finally {
      _slashCommandDeps.readText = original;
    }
  });
  test("AC-15 missing feature names its directory", async () => {
    const { _slashCommandDeps } = await import("@/tui/chat/slash-commands");
    const original = _slashCommandDeps.readText;
    const read = mock(async (_path: string) => undefined);
    _slashCommandDeps.readText = read;
    try {
      const ui = mount();
      await ui.line("/feature missing");
      const dir = featureDir(ui.host.repoRoot, "missing");
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(`${dir}/spec.md`);
      expect(ui.lastFrame()).toContain(`no feature missing (looked in ${dir})`);
      expect(ui.send).not.toHaveBeenCalled();
    } finally {
      _slashCommandDeps.readText = original;
    }
  });
  test.each([
    ["AC-14", "spec text", '{"stories":[]}', "go  now"],
    ["AC-22", "spec only", undefined, ""],
    ["AC-15 AC-21", undefined, undefined, ""],
  ] as const)("%s loads repo feature artifacts and preserves personal spacing", async (_ac, spec, prd, message) => {
    const { _slashCommandDeps } = await import("@/tui/chat/slash-commands");
    const original = _slashCommandDeps.readText;
    const dir = featureDir("/repo", "auth");
    const read = mock(async (path: string) =>
      path === `${dir}/spec.md` ? spec : path === `${dir}/prd.json` ? prd : undefined,
    );
    _slashCommandDeps.readText = read;
    try {
      const ui = mount();
      await ui.line(`/feature auth${message ? ` ${message}` : ""}`);
      expect(read).toHaveBeenCalledWith(`${dir}/spec.md`);
      if (spec === undefined) {
        expect(ui.lastFrame()).toContain(`no feature auth (looked in ${dir})`);
        expect(ui.send).not.toHaveBeenCalled();
      } else {
        expect(read).toHaveBeenCalledWith(`${dir}/prd.json`);
        expect(ui.send).toHaveBeenCalledWith(
          buildChatFeatureMessage({ feature: "auth", spec, prd, message }),
          expect.any(Function),
          { title: `/feature auth${message ? ` ${message}` : ""}` },
        );
      }
      await Promise.resolve(act(async () => ui.finish()));
    } finally {
      _slashCommandDeps.readText = original;
    }
  });
});
