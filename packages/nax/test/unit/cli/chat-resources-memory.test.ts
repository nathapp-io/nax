/**
 * chat-resources-memory.test.ts — the memory host `nax chat` composes.
 *
 * Covers US-010 AC-5..AC-10: `chatResources()` builds the host through
 * `_chatCommandDeps.createMemoryHost`, hands it the chat's repo root and the
 * chat's own logger, stores a non-null host on `ChatResources.memory` and places
 * its provider directly after `nax-workflow` — before the MCP providers, so a
 * subagent (which takes `resources.toolProviders`) gets the tools too.
 *
 * Covers chat-memory-compact-by-agent US-007: the host and its provider are the
 * bare host, with nothing wrapped round either — the chat no longer watches saves
 * and no longer offers a compaction at start-up. That card belongs to the agent
 * now (`nax-memory-compact`), which asks it only when it decides to.
 *
 * `chatResources` is private, so every case reaches it the way the chat does:
 * through `chatCommand`, and then reads the `resources` the stubbed
 * `createChatHost` received. The memory host is stubbed at the dependency seam,
 * so no mirror is read and no note is written while this file runs.
 */

import { describe, expect, mock, test } from "bun:test";
import { dirname } from "node:path";
import type {
  AgentSession,
  MemoryNote,
  MemoryNoteWrite,
  MemorySaveResult,
  ProviderTool,
  RenderedMemoryIndex,
  SessionMeta,
  ToolProvider,
} from "@nathapp/nax-agent";
import type { LoopHandlerSet } from "@nathapp/nax-agent/internal";
import { assertDefined, makeFakeMemoryHost, makeLogger, makeNaxConfig } from "@test/helpers";
import { type AcpCatalog, type ChatHost, type ChatMcp, createChatHost, createChatStorage } from "@/chat";
import type { ChatResources } from "@/chat/resources";
import type { AuthListReport } from "@/cli/auth-list";
import { _chatCommandDeps, type ChatCommandDeps, chatCommand } from "@/cli/chat";
import type { CreateMemoryHostInput, MemoryHost } from "@/memory";
import { PluginRegistry } from "@/plugins";
import { buildResourceCatalog, type loadResourceCatalog } from "@/resources";

/** The repo root and `.nax` directory the chat resolves by default in this file. */
const REPO_ROOT = "/r";
const NAX_DIR = "/r/.nax";

/** Why every host double here refuses a read no case makes. */
const NOT_READ = "the fake memory host is not read by this test";

/** The tool name the retired start-up card carried, and the one the agent's tool carries. */
const MEMORY_COMPACT_TOOL = "nax-memory-compact";

/** The one save a case makes through the composed provider. */
const WRITE: MemoryNoteWrite = {
  slug: "note-one",
  type: "project",
  scope: "project",
  description: "one fact",
  body: "the body",
};

/** The context a tool is run with: nothing here reads the repository. */
const TOOL_CTX = { root: REPO_ROOT, resolvedPaths: [], maxBytes: 1_000_000, maxFileBytes: 1_000_000 };

/**
 * An index that is nearly full: 180 of the renderer's 200 lines, which is 90% —
 * above the default 80% threshold, so it is the state that used to raise the card.
 */
const NEARLY_FULL_INDEX: RenderedMemoryIndex = {
  text: Array.from({ length: 180 }, (_unused, line) => `note ${line}`).join("\n"),
  omitted: 0,
};

const EMPTY_MCP: ChatMcp = {
  state: { servers: [], diagnostics: [], events: () => [], withheld: () => [] },
  providers: [],
  close: async () => {},
};

/** A provider like the one `createChatMcp` builds for a locked MCP server. */
function docsProvider(): ChatMcp["providers"][number] {
  return { id: "docs", kind: "discovered", stages: ["*"], tools: async () => [] };
}

/**
 * The handle the stub session opener answers with: what a host reads from an open session and
 * nothing more, so a real `ChatHost` can open without a terminal, a backend or a transcript.
 */
function stubHandle(): { session: AgentSession; meta: SessionMeta; release: () => Promise<void> } {
  const session: AgentSession = {
    id: "startup-card-session",
    backend: { kind: "native", capabilities: {} },
    lastTurn: undefined,
    send: () => (async function* () {})(),
    answer: () => "accepted",
    cancel() {},
    close: async () => {},
  };
  const meta: SessionMeta = {
    schemaVersion: 1,
    sessionId: session.id,
    cwd: REPO_ROOT,
    mode: "ask",
    model: "test/model",
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
  };
  return { session, meta, release: async () => {} };
}

/** The catalog stub: nothing installed, so only the composition's order is under test. */
function emptyAcpCatalog(): AcpCatalog {
  return {
    load: async () => {},
    warm: () => {},
    refresh: async () => [],
    close: async () => {},
    rows: () => [],
    effortLevels: () => ["default"],
    installed: () => true,
    unavailable: () => undefined,
    opened: () => {},
    failed: () => {},
  };
}

/**
 * A `chatCommand` whose every external call is stubbed: the composition runs
 * end to end without a TTY, a trust store, a plugin directory or a mirror.
 * The factories that receive the composed resources are returned so a case can
 * read their calls, and so is the host every case's cards go through.
 */
function fixture() {
  const config = makeNaxConfig({ models: { native: { balanced: "test/model" } } });
  const logger = makeLogger();
  const storage = createChatStorage({ pid: process.pid, now: () => new Date(), logger });
  const host = Object.assign(
    createChatHost({
      config,
      storage,
      cwd: REPO_ROOT,
      repoRoot: REPO_ROOT,
      chain: null,
      now: () => new Date(),
      logger,
    }),
    { start: mock(async () => {}), close: mock(async () => {}) },
  );
  // The host's own save, so a case can prove a save through the tool reached it.
  const saveMemoryNote = mock(
    async (write: MemoryNoteWrite): Promise<MemorySaveResult> => ({
      slug: write.slug,
      status: "active",
      delivered: false,
    }),
  );
  const memory: MemoryHost = { ...makeFakeMemoryHost(NOT_READ), save: saveMemoryNote };
  const createChatHostMock = mock((_input: Parameters<typeof createChatHost>[0]) => host);
  const createMemoryHostMock = mock(async (_input: CreateMemoryHostInput): Promise<MemoryHost | null> => memory);
  const deps = {
    ..._chatCommandDeps,
    createAcpCatalog: emptyAcpCatalog,
    collectAuthList: mock(
      async (_ids: readonly string[]): Promise<AuthListReport> => ({ source: "file", providers: [] }),
    ),
    listCatalogModels: mock(async (_ids: readonly string[]): Promise<readonly string[]> => []),
    stdinIsTTY: () => true,
    // No transient startup progress line: the real stderr of the test run is not chat's terminal.
    stderrIsTTY: () => false,
    ensureTrusted: mock(async (_cwd: string) => {}),
    findProjectDir: () => NAX_DIR,
    loadConfig: mock(async () => config),
    loadPlugins: mock(async (..._args: Parameters<typeof _chatCommandDeps.loadPlugins>) => new PluginRegistry([])),
    loadResourceCatalog: mock(async (..._args: Parameters<typeof loadResourceCatalog>) => buildResourceCatalog([])),
    createChatMcp: mock(
      async (..._args: Parameters<typeof _chatCommandDeps.createChatMcp>): Promise<ChatMcp> => EMPTY_MCP,
    ),
    createMemoryHost: createMemoryHostMock,
    env: { CLAUDE_CONFIG_DIR: "/nonexistent-claude" },
    initInteractionChain: async () => null,
    createChatStorage: () => storage,
    createChatHost: createChatHostMock,
    loadAgentHookHandlers: mock(
      async (_input: Parameters<typeof _chatCommandDeps.loadAgentHookHandlers>[0]): Promise<LoopHandlerSet> => [],
    ),
    renderChat: mock(() => ({ unmount() {}, waitUntilExit: async () => {} })),
    onSignal: () => () => {},
    writeErr: mock((_message: string) => {}),
    writeOut: mock((_message: string) => {}),
    setExitCode: mock((_code: number) => {}),
  };
  return { deps, config, createChatHostMock, createMemoryHostMock, saveMemoryNote, host, memory };
}

/** The resources the chat handed its host, which is where `chatResources` result is read. */
function composedResources(createChatHostMock: ReturnType<typeof fixture>["createChatHostMock"]): ChatResources {
  const resources = createChatHostMock.mock.calls[0]?.[0].resources;
  assertDefined(resources, "resources handed to createChatHost");
  return resources;
}

/** The `nax-memory` provider the chat composed, which is the one a save is made through. */
function memoryProvider(resources: ChatResources): ToolProvider {
  const provider = resources.toolProviders.find(({ id }) => id === "nax-memory");
  assertDefined(provider, "nax-memory tool provider");
  return provider;
}

/** The one tool a composed `nax-memory` provider offers under this name. */
async function memoryTool(resources: ChatResources, localName: string): Promise<ProviderTool> {
  const tool = (await memoryProvider(resources).tools(REPO_ROOT)).find(
    (candidate) => candidate.localName === localName,
  );
  assertDefined(tool, `nax-memory ${localName} tool`);
  return tool;
}

describe("chatCommand memory composition", () => {
  test("memory-chat US-010 AC-5: composes the host once, labelled nax-chat", async () => {
    const { deps, createMemoryHostMock } = fixture();
    await chatCommand({ dir: REPO_ROOT }, deps);
    expect(createMemoryHostMock).toHaveBeenCalledTimes(1);
    expect(createMemoryHostMock.mock.calls[0]?.[0].source).toBe("nax-chat");
  });

  test("memory-chat US-010 AC-6: hands the host the chat's repo root and its config", async () => {
    const { deps, config, createMemoryHostMock } = fixture();
    // A `.nax` directory two levels down, so a mode that passed the cwd or the
    // `.nax` directory itself would not coincide with the expected value.
    deps.findProjectDir = () => "/repo/.nax";
    await chatCommand({ dir: "/repo" }, deps);
    expect(createMemoryHostMock.mock.calls[0]?.[0].repoRoot).toBe(dirname("/repo/.nax"));
    expect(createMemoryHostMock.mock.calls[0]?.[0].config).toBe(config);
  });

  test("memory-chat US-010 AC-7: hands the host the chat's logger", async () => {
    const { deps, createChatHostMock, createMemoryHostMock } = fixture();
    await chatCommand({ dir: REPO_ROOT }, deps);
    const memoryLogger = createMemoryHostMock.mock.calls[0]?.[0].logger;
    assertDefined(memoryLogger, "logger handed to createMemoryHost");
    expect(typeof memoryLogger.warn).toBe("function");
    // The chat's own logger, not a second one: `composeChat` builds it before the resources.
    expect(memoryLogger.warn).toBe(createChatHostMock.mock.calls[0]?.[0].logger?.warn);
  });

  test("memory-chat US-010 AC-8: the resources carry the fake host", async () => {
    const { deps, createChatHostMock, memory } = fixture();
    await chatCommand({ dir: REPO_ROOT }, deps);
    expect(composedResources(createChatHostMock).memory).toBe(memory);
  });

  test("memory-chat US-010 AC-9: the memory provider follows nax-workflow", async () => {
    const { deps, createChatHostMock } = fixture();
    await chatCommand({ dir: REPO_ROOT }, deps);
    const ids = composedResources(createChatHostMock).toolProviders.map((provider) => provider.id);
    expect(ids.indexOf("nax-memory")).toBe(ids.indexOf("nax-workflow") + 1);
  });

  test("memory-chat US-010 AC-10: skills, workflow, memory, then the MCP providers", async () => {
    const { deps, createChatHostMock } = fixture();
    deps.createChatMcp.mockResolvedValue({ ...EMPTY_MCP, providers: [docsProvider()] });
    await chatCommand({ dir: REPO_ROOT }, deps);
    const ids = composedResources(createChatHostMock).toolProviders.map((provider) => provider.id);
    expect(ids).toEqual(["nax-skills", "nax-workflow", "nax-memory", "docs"]);
  });
});

/**
 * US-007: no offer any more, so the resources hold the bare host.
 *
 * The retired offer's `observe` handed both memory surfaces a host with `save` wrapped —
 * a different object from the one `createMemoryHost` answered with. There is no observer
 * left: `chatResources` builds the provider over the host itself, so a save reaches it
 * unwrapped and `resources.memory` is the same object the chat composed.
 */
describe("chatResources memory provider (US-007)", () => {
  test("US-007 AC-1: hands createMemoryToolProvider the memory host itself", async () => {
    const { deps, createChatHostMock, memory } = fixture();
    await chatCommand({ dir: REPO_ROOT }, deps);
    const resources = composedResources(createChatHostMock);
    // Identity: the object `createMemoryHost` answered with, not a copy of it.
    expect(resources.memory).toBe(memory);
    expect(memoryProvider(resources).id).toBe("nax-memory");
  });

  test("US-007 AC-1: a save through the tool reaches that host unwrapped", async () => {
    const { deps, createChatHostMock, saveMemoryNote } = fixture();
    await chatCommand({ dir: REPO_ROOT }, deps);
    const save = await memoryTool(composedResources(createChatHostMock), "save");
    const result = await save.run(
      { slug: WRITE.slug, type: WRITE.type, description: WRITE.description, body: WRITE.body },
      TOOL_CTX,
    );
    expect(saveMemoryNote).toHaveBeenCalledTimes(1);
    expect(saveMemoryNote.mock.calls[0]?.[0]).toEqual(WRITE);
    // The answer is the host's own: nothing rewrote or appended to it.
    expect(result).toEqual({ content: JSON.stringify({ slug: WRITE.slug, status: "active", delivered: false }) });
  });
});

/**
 * US-007: nothing offers a compaction at start-up.
 *
 * The retired offer fired an unawaited `check()` from `composeChat`, which raised a
 * `nax-memory-compact` card whenever the index was nearly full — before the shell had
 * drawn, and without the agent having decided anything. The card now belongs to the
 * agent's own `compact` tool, so a session that starts on a nearly full index is asked
 * nothing at all.
 *
 * The host here is the **real** `ChatHost`, built from the composition the command itself
 * produced and opened through a stub session opener. A stub host would leave the test green
 * for a card raised anywhere inside `start` — inside its memory preparation, its session
 * replace, or the job attach — which is exactly where a start-up card would come back.
 */
describe("chatCommand start-up cards (US-007)", () => {
  test("US-007 AC-2: a nearly full index raises no compaction card before the shell runs", async () => {
    const { deps, createChatHostMock, createMemoryHostMock } = fixture();
    const nearlyFull: MemoryHost = {
      ...makeFakeMemoryHost(NOT_READ),
      renderIndex: async () => NEARLY_FULL_INDEX,
      notes: async (): Promise<readonly MemoryNote[]> => [],
    };
    createMemoryHostMock.mockResolvedValue(nearlyFull);
    // Every card the real host asks for, in order, and what that list held when the shell drew.
    const asked: string[] = [];
    let askedAtShellEntry: readonly string[] | undefined;
    let composed: ChatHost | undefined;
    const renderChat = mock(() => {
      askedAtShellEntry = [...asked];
      return { unmount() {}, waitUntilExit: async () => {} };
    });
    // The composition the command itself builds, with only the host factory replaced — so the
    // host that starts is a real `ChatHost` over the command's own resources.
    const composedDeps: ChatCommandDeps = {
      ...deps,
      createChatHost: (input) => {
        const host = createChatHost({ ...input, open: async () => stubHandle() });
        // Installed on the host's own controller before `start()`, which the command calls next.
        host.asks.requestHostChoice = (card) => {
          asked.push(card.tool);
          return Promise.resolve(card.fallback);
        };
        composed = host;
        return host;
      },
      // The recent models are a file this case has no use for.
      createRecentModelStore: () => ({ load: async () => [], save: async () => {} }),
      renderChat,
    };

    await chatCommand({ dir: REPO_ROOT }, composedDeps);

    // The real host ran: it holds the nearly full host the command composed …
    assertDefined(composed, "the host the command built");
    expect(composed.memory).toBe(nearlyFull);
    expect(createChatHostMock).not.toHaveBeenCalled();
    // … and nothing had asked it for a card by the time the shell drew.
    assertDefined(askedAtShellEntry, "the shell's render");
    expect(askedAtShellEntry).not.toContain(MEMORY_COMPACT_TOOL);
    // Nor later: the whole start-up asked for no compaction card at all.
    expect(asked).not.toContain(MEMORY_COMPACT_TOOL);
    expect(renderChat).toHaveBeenCalledTimes(1);
  });
});
