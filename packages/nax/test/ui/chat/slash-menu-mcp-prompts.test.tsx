/**
 * US-009 — an attached MCP server's prompts in the `/` menu.
 *
 * Two halves. The model half is pure: `slashMenuItemsForModel` appends one row per prompt the
 * send path would accept, after the built-ins and the catalog, and nothing more — a name a
 * built-in, a catalog command or a skill already answers stays theirs (ruling 2), and a name the
 * envelope could not carry is never offered. The screen half mounts the real `ChatApp` over a
 * host whose `mcp.prompts` is a stub, waits for the listing it makes at mount, and reads the
 * menu the case typed into.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { McpPromptInfo } from "@nathapp/nax-agent/mcp";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import {
  type ChatHost,
  type ChatHostState,
  type ChatMcpPrompts,
  type ChatMcpState,
  createChatAskController,
} from "@/chat";
import {
  buildResourceCatalog,
  type CommandResource,
  type ResourceCatalog,
  type ResourcePackage,
  type SkillResource,
} from "@/resources";
import { ChatApp } from "@/tui/chat";
import type { McpPromptRow } from "@/tui/chat/mcp-prompt-index";
import { type SlashMenuItem, slashMenuItems, slashMenuItemsForModel } from "@/tui/chat/slash-menu";

const ORIGIN = { kind: "claude-project" } as const;
/** The tag every prompt row's description opens with. */
const TAG = "(mcp prompt)";
/** How many microtask hops a listing and the render it schedules may need to reach the frame. */
const FLUSH_TICKS = 8;
/** The control character a server's prompt name must never carry: BEL. */
const BELL = "\u0007";
/** The same for an escape's own start, which a description may carry and the menu must strip. */
const ESC = "\u001b";

/** A menu row of the `docs` server: `row('review', 'Review a file')`. */
function row(name: string, description?: string): McpPromptRow {
  const prompt: McpPromptInfo = {
    name,
    ...(description === undefined ? {} : { description }),
    arguments: [],
  };
  return { serverId: "docs", prompt };
}

/** The prompt rows a list holds, by name — what every "offers nothing" case reads. */
function promptNames(items: readonly SlashMenuItem[]): readonly string[] {
  return items.filter((item) => item.description.startsWith(TAG)).map((item) => item.name);
}

/** A catalog command; `qualifiedName` defaults to the bare name, as an unshadowed one carries. */
function makeCommand(name: string, description: string, qualifiedName = name): CommandResource {
  return {
    kind: "command",
    name,
    qualifiedName,
    description,
    template: `${name} $ARGUMENTS`,
    path: `/kit/${name}.md`,
    origin: ORIGIN,
  };
}

/** A catalog skill, qualified the same way. */
function makeSkill(name: string, description: string, qualifiedName = name): SkillResource {
  return {
    kind: "skill",
    name,
    qualifiedName,
    description,
    body: "",
    baseDir: `/kit/${name}`,
    path: `/kit/${name}/SKILL.md`,
    modelInvocable: true,
    origin: ORIGIN,
  };
}

function makeCatalog(
  commands: readonly CommandResource[] = [],
  skills: readonly SkillResource[] = [],
): ResourceCatalog {
  const pkg: ResourcePackage = {
    id: "kit",
    origin: ORIGIN,
    root: "/kit",
    commands,
    skills,
    agents: [],
    mcpServers: [],
    hooks: [],
    diagnostics: [],
  };
  return buildResourceCatalog([pkg]);
}

const STATE: ChatHostState = {
  sessionId: "mcp-prompt-session",
  mode: "guarded",
  model: "test-model",
  meta: {
    schemaVersion: 1,
    sessionId: "mcp-prompt-session",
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

/** What the stub server lists: one prompt, described. */
const LISTED: readonly McpPromptInfo[] = [{ name: "review", description: "Review a file", arguments: [] }];

type Entries = ChatMcpPrompts["entries"];

/** A `ChatMcpPrompts` stub: `ids` are the attached servers, and every listing call is recorded. */
function stubPrompts(
  ids: readonly string[],
  listing: Entries = async () => LISTED,
): {
  readonly prompts: ChatMcpPrompts;
  readonly entries: ReturnType<typeof mock<Entries>>;
} {
  const entries = mock<Entries>(listing);
  const prompts: ChatMcpPrompts = {
    ids,
    entries,
    get: async () => ({ ok: false, reason: "not asked" }),
  };
  return { prompts, entries };
}

/** The chat's MCP state, as `ChatHost.mcp` carries it: the attached servers' prompts alone. */
function mcpState(prompts: ChatMcpPrompts): ChatMcpState {
  return { servers: [], diagnostics: [], events: () => [], withheld: () => [], prompts };
}

/** A host with one model and no catalog, attached to the MCP state the case hands it. */
function fakeHost(mcp: ChatMcpState): ChatHost {
  return {
    repoRoot: "/repo",
    models: [STATE.model],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: () => STATE,
    notice: () => undefined,
    send: mock(async () => {}),
    cancel: mock(() => {}),
    close: mock(async () => {}),
    start: async () => {},
    clear: async () => {},
    resume: mock(async () => {}),
    switchTo: async () => {},
    listSessions: async () => [],
    mcp,
  };
}

/** Let a listing and the render it schedules land. */
async function settle(): Promise<void> {
  await Promise.resolve(
    act(async () => {
      for (let tick = 0; tick < FLUSH_TICKS; tick += 1) await Promise.resolve();
    }),
  );
}

/** An answer the case decides the timing of, so a listing can be left pending across a re-setup. */
function deferred(): {
  readonly promise: Promise<readonly McpPromptInfo[] | undefined>;
  resolve: (answer: readonly McpPromptInfo[] | undefined) => void;
} {
  return Promise.withResolvers<readonly McpPromptInfo[] | undefined>();
}

/** The mounted screen, its frame's rows, and the verbs a case types with. */
function mount(mcp: ChatMcpState) {
  const ui = render(<ChatApp host={fakeHost(mcp)} />);
  const rows = (): string[] =>
    Bun.stripANSI(ui.lastFrame() ?? "")
      .split("\n")
      .map((row) => row.trimEnd());
  /** One keypress per frame, the way a terminal delivers typing. */
  const type = (text: string): void => {
    for (const char of text) {
      act(() => {
        ui.stdin.write(char);
      });
    }
  };
  return { ui, rows, type };
}

afterEach(() => {
  cleanup();
  mock.restore();
});

describe("slashMenuItemsForModel with prompt rows", () => {
  test("AC-10 appends one row per prompt, after the built-ins and the catalog", () => {
    const items = slashMenuItemsForModel(undefined, "m1", [row("review", "Review a file")]);

    expect(items.at(-1)).toEqual({ name: "docs:review", description: "(mcp prompt) Review a file" });
  });

  test("AC-11 reads an absent description as the tag alone", () => {
    expect(slashMenuItemsForModel(undefined, "m1", [row("review")]).at(-1)).toEqual({
      name: "docs:review",
      description: TAG,
    });
  });

  test("AC-11 reads a blank description as the tag alone", () => {
    expect(slashMenuItemsForModel(undefined, "m1", [row("review", "   ")]).at(-1)).toEqual({
      name: "docs:review",
      description: TAG,
    });
  });

  test("AC-12 offers no row whose name the catalog's findCommand answers by its qualified name", () => {
    // A command named `review` in the `docs` package answers `docs:review` through the catalog's
    // qualified index, which is exactly the row a server called `docs` would otherwise add.
    const shadowed = makeCatalog([makeCommand("review", "Review code", "docs:review")], []);
    const rows = [row("review", "Review a file")];

    expect(promptNames(slashMenuItemsForModel(makeCatalog(), "m1", rows))).toEqual(["docs:review"]);
    expect(shadowed.findCommand("docs:review")).toBeDefined();
    expect(promptNames(slashMenuItemsForModel(shadowed, "m1", rows))).toEqual([]);
  });

  test("AC-12 offers no row whose name a catalog command carries as its own name", () => {
    const shadowed = makeCatalog([makeCommand("docs:review", "Review code")], []);
    const rows = [row("review")];

    expect(promptNames(slashMenuItemsForModel(makeCatalog(), "m1", rows))).toEqual(["docs:review"]);
    expect(promptNames(slashMenuItemsForModel(shadowed, "m1", rows))).toEqual([]);
  });

  test("AC-13 offers no row whose name the catalog's findSkill answers", () => {
    const shadowed = makeCatalog([], [makeSkill("review", "Review code", "docs:review")]);
    const rows = [row("review")];

    expect(promptNames(slashMenuItemsForModel(makeCatalog(), "m1", rows))).toEqual(["docs:review"]);
    expect(shadowed.findSkill("docs:review")).toBeDefined();
    expect(promptNames(slashMenuItemsForModel(shadowed, "m1", rows))).toEqual([]);
  });

  test("AC-14 offers no row whose prompt name holds whitespace", () => {
    expect(promptNames(slashMenuItemsForModel(undefined, "m1", [row("review")]))).toEqual(["docs:review"]);
    expect(promptNames(slashMenuItemsForModel(undefined, "m1", [row("re view")]))).toEqual([]);
  });

  test("AC-15 offers no row whose prompt name holds a quote", () => {
    expect(promptNames(slashMenuItemsForModel(undefined, "m1", [row("review")]))).toEqual(["docs:review"]);
    expect(promptNames(slashMenuItemsForModel(undefined, "m1", [row('a"b')]))).toEqual([]);
  });

  test("AC-16 offers no row whose prompt name holds a control character", () => {
    expect(promptNames(slashMenuItemsForModel(undefined, "m1", [row("review")]))).toEqual(["docs:review"]);
    expect(promptNames(slashMenuItemsForModel(undefined, "m1", [row(`re${BELL}view`)]))).toEqual([]);
  });

  test("AC-17 strips an escape sequence out of a prompt's description", () => {
    const items = slashMenuItemsForModel(undefined, "m1", [row("review", `${ESC}[31mred`)]);

    expect(items.at(-1)?.description).toBe("(mcp prompt) red");
    expect(items.at(-1)?.description).not.toContain(ESC);
  });

  test("AC-18 offers no prompt row on an acp brain", () => {
    const rows = [row("review")];

    expect(promptNames(slashMenuItemsForModel(undefined, "m1", rows))).toEqual(["docs:review"]);
    expect(promptNames(slashMenuItemsForModel(undefined, "acp:codex", rows))).toEqual([]);
  });

  test("AC-18 keeps the built-ins alone on an acp brain", () => {
    const items = slashMenuItemsForModel(undefined, "acp:codex", [row("review")]);

    expect(items).toEqual(slashMenuItemsForModel(undefined, "acp:codex"));
  });

  test("AC-21 an omitted promptRows keeps the two-argument menu exactly as it was", () => {
    const catalog = makeCatalog([makeCommand("deploy", "Ship it")], [makeSkill("zebra", "Zebra stripes")]);

    expect(slashMenuItemsForModel(catalog, "m1")).toEqual(slashMenuItems({ catalog }));
  });
});

describe("ChatApp draws an attached server's prompt in the menu", () => {
  test("AC-19 typing /doc after the listing settled draws the prompt's row", async () => {
    const stub = stubPrompts(["docs"]);
    const ui = mount(mcpState(stub.prompts));
    await settle();

    ui.type("/doc");

    const drawn = ui.rows().find((row) => row.includes("/docs:review"));
    expect(drawn).toBeDefined();
    expect(drawn).toContain("(mcp prompt) Review a file");
  });

  test("AC-20 the listing is asked once, at mount, before anything is typed", () => {
    const stub = stubPrompts(["docs"]);
    mount(mcpState(stub.prompts));

    expect(stub.entries.mock.calls).toEqual([["docs", "/repo"]]);
  });

  test("a query the rows do not match draws no prompt row", async () => {
    const stub = stubPrompts(["docs"]);
    const ui = mount(mcpState(stub.prompts));
    await settle();

    ui.type("/zzz");

    expect(ui.rows().some((row) => row.includes("/docs:review"))).toBe(false);
  });

  /**
   * The index belongs to an effect, so its disposal is the effect's own: a re-setup must put the
   * old index away and start a live replacement, not leave the screen holding one it just disposed.
   * A listing still pending when the screen went away keeps nothing either.
   */
  test("AC-19 a new workdir replaces the listing, and the old index keeps nothing", async () => {
    const listings = new Map<string, ReturnType<typeof deferred>>();
    const entries = mock<Entries>((_serverId, workdir) => {
      const listing = deferred();
      listings.set(workdir, listing);
      return listing.promise;
    });
    const prompts: ChatMcpPrompts = { ids: ["docs"], entries, get: async () => ({ ok: false, reason: "not asked" }) };
    const host = fakeHost(mcpState(prompts));
    const ui = mount(mcpState(prompts));
    await settle();
    expect(entries.mock.calls).toEqual([["docs", "/repo"]]);

    ui.ui.rerender(<ChatApp host={host} cwd="/repo/pkg" />);
    await settle();
    expect(entries.mock.calls).toEqual([
      ["docs", "/repo"],
      ["docs", "/repo/pkg"],
    ]);

    listings.get("/repo")?.resolve(LISTED);
    await settle();
    listings.get("/repo/pkg")?.resolve([{ name: "summarise", arguments: [] }]);
    await settle();

    ui.type("/doc");
    const drawn = ui.rows();
    expect(drawn.some((row) => row.includes("/docs:summarise"))).toBe(true);
    expect(drawn.some((row) => row.includes("/docs:review"))).toBe(false);
  });
});
