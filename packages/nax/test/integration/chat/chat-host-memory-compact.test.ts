/**
 * chat-host-memory-compact.test.ts — the parent chat's own compaction, seen from a real host.
 *
 * Every case runs `createChatHost` itself: the provider list asserted on is the one the host
 * hands its opener, and the list a subagent run receives is the one the host handed
 * `createSubagentRuns`. That distinction is the whole story — the provider is built beside the
 * jobs providers rather than in `resources.toolProviders`, so a subagent cannot reach it.
 *
 * Two seams drive the rest. `_hostMemoryCompactDeps.compactProjectMemory` is replaced so a
 * compaction runs no model and touches no mirror, and `_hostMemoryCompactDeps.createHostMemoryCompact`
 * is wrapped so the factory the host composed is the one asserted on: the `sessionChanged` ids
 * it was told, and the `declined` flag a conversation keeps or forgets. The wrapper delegates,
 * so the factory under test is the real one.
 *
 * The host runs on a stub opener that records each `OpenChatSessionRequest`, which is what makes
 * the parent provider list and the session ids readable without a real session, a real mirror or
 * a real agent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  AgentSession,
  MemoryNote,
  MemorySaveResult,
  RenderedMemoryIndex,
  SessionMeta,
  SessionStorage,
  ToolProvider,
  ToolResult,
} from "@nathapp/nax-agent";
import { createMemoryTranscriptStore } from "@nathapp/nax-agent";
import {
  assertDefined,
  CHAT_MODEL,
  compactNote,
  makeFakeMemoryHost,
  makeLogger,
  makeNaxConfig,
  makeScriptedSession,
  turnEndEvent,
  waitForAsyncCondition,
  withDepsRestore,
} from "@test/helpers";
import { type ChatHost, type ChatResources, createChatHost, createChatStorage } from "@/chat";
import type { HostChoiceAsk } from "@/chat/ask-controller";
import { _hostMemoryCompactDeps, createHostMemoryCompact, type HostMemoryCompact } from "@/chat/host-memory-compact";
import type { OpenChatSessionRequest } from "@/chat/open-chat-session";
import { _subagentSessionDeps } from "@/chat/subagent-session";
import {
  type CompactProjectMemoryInput,
  createMemoryToolProvider,
  type MemoryCompactOutcome,
  type MemoryHost,
} from "@/memory";
import { buildResourceCatalog } from "@/resources";

const NOW = new Date("2026-12-01T00:00:00.000Z");
/** A second native model, so a model switch is a real change on the same conversation. */
const OTHER_MODEL = "anthropic/other-model";
/** The resources' own provider: proof that the subagent list is the real one, not an empty one. */
const BASE_PROVIDER: ToolProvider = { id: "base", kind: "static", stages: ["*"], tools: async () => [] };
const COMPACT_ID = "nax-memory-compact";

const META: SessionMeta = {
  schemaVersion: 1,
  sessionId: "chat-session-0",
  cwd: "/r",
  mode: "ask",
  model: CHAT_MODEL,
  bashApproval: "gated",
  title: null,
  createdAt: NOW.toISOString(),
  updatedAt: null,
};

/** An applied compaction, so a delegating `compactMemory` reports one without a model call. */
const APPLIED: MemoryCompactOutcome = {
  kind: "applied",
  preview: { plan: { retire: [], merge: [] }, dropped: [], fillBefore: 0.85, notesBefore: 3, notesAfter: 3 },
  result: { id: "20261201T000000Z-aa11bb", retired: [], merged: [], notesBefore: 3, notesAfter: 3 },
  fillAfter: 0.85,
};

/** The one report a `nothing-to-compact` outcome produces. */
const NOTHING_LINE = "[memory] nothing to compact (85% full): no note can be retired or merged";

/** A nearly-full index at the fixture's 1000-byte cap: 846 bytes, so the notice names 85% full. */
const NEARLY_INDEX: RenderedMemoryIndex = { text: "x".repeat(846), omitted: 0 };

/** The 115 project notes the nearly notice counts. */
const NOTES_115: readonly MemoryNote[] = Array.from({ length: 115 }, (_, index) => compactNote(`note-${index}`));

/** What the memory host answers a save with; the tool answers `JSON.stringify` of it. */
const SAVE_RESULT: MemorySaveResult = { slug: "a-note", status: "active", delivered: true };

/** The save's own content, which a notice is appended to rather than replacing. */
const SAVE_JSON = JSON.stringify(SAVE_RESULT);

/** The notice a save carries in this fixture: its project key, its 0.846 fill and its 115 notes. */
const NOTICE_LINE = `[memory] project memory for nax-chat-host is 85% full (115 notes). Offer the user a compaction (nax-memory-compact__compact) at a natural pause; never compact without their explicit approval.`;

/** The tool context a memory tool call carries; no case below reads it. */
const TOOL_CONTEXT = { root: "/r", resolvedPaths: [], maxBytes: 1_000_000, maxFileBytes: 1_000_000 };

/** The input a save needs: one note, correctly shaped. */
const SAVE_INPUT = { slug: "a-note", type: "project", description: "about a-note", body: "body of a-note" };

interface MemoryHostOptions {
  /** The index the host renders; a nearly empty one by default, so no case notices by accident. */
  readonly index?: RenderedMemoryIndex;
  /** The project notes the host lists; none by default. */
  readonly notes?: readonly MemoryNote[];
}

/** A memory host whose reads the chat actually makes are answered, and nothing else runs. */
function memoryHost(options: MemoryHostOptions = {}): MemoryHost {
  const never = async (): Promise<never> => {
    throw new Error("the host reads the index, the project notes and its capabilities only");
  };
  return {
    ...makeFakeMemoryHost("the host reads the index, the project notes and its capabilities only"),
    sync: async () => ({ outcome: "synced", pushed: 0, rejected: 0, pulled: 0, skipped: 0 }),
    renderIndex: async (): Promise<RenderedMemoryIndex> =>
      options.index ?? { text: "# Memory\n- [project] a note", omitted: 0 },
    notes: async () => options.notes ?? [],
    save: async () => SAVE_RESULT,
    compactionCandidates: never,
    applyCompaction: never,
  };
}

interface FixtureOptions {
  /** `false` composes a chat with no memory host at all. */
  readonly memory?: boolean;
  /** What a compaction comes to; `applied` by default. */
  readonly outcome?: MemoryCompactOutcome;
  /** `true` puts the real `nax-memory` provider in the resources' list, as a chat's resources do. */
  readonly memoryProvider?: boolean;
  /** The index the memory host renders; nearly empty by default. */
  readonly memoryIndex?: RenderedMemoryIndex;
  /** The project notes the memory host lists. */
  readonly memoryNotes?: readonly MemoryNote[];
}

interface Fixture {
  readonly host: ChatHost;
  /** Every open request the host built, in order. */
  readonly opens: OpenChatSessionRequest[];
  /** Every id the composed factory was told about, in order. */
  readonly changed: string[];
  /** Every compaction the seam was handed, in order. */
  readonly compacted: CompactProjectMemoryInput[];
  /** The factory the host composed; absent when the chat has no memory host. */
  readonly factory?: HostMemoryCompact;
}

const hosts: ChatHost[] = [];

/** One real host over a stub opener, a stubbed compaction and a fake memory host. */
function fixture(options: FixtureOptions = {}): Fixture {
  const opens: OpenChatSessionRequest[] = [];
  const changed: string[] = [];
  const compacted: CompactProjectMemoryInput[] = [];
  let factory: HostMemoryCompact | undefined;
  const logger = makeLogger();
  // The wrapper delegates, so the `sessionChanged` assertions below are the real factory's.
  _hostMemoryCompactDeps.createHostMemoryCompact = (input) => {
    const composed = createHostMemoryCompact(input);
    factory = composed;
    return {
      ...composed,
      sessionChanged(id: string): void {
        changed.push(id);
        composed.sessionChanged(id);
      },
    };
  };
  _hostMemoryCompactDeps.compactProjectMemory = async (input) => {
    compacted.push(input);
    return options.outcome ?? APPLIED;
  };
  const session: AgentSession = {
    id: META.sessionId,
    backend: { kind: "native", capabilities: {} },
    lastTurn: undefined,
    async *send() {},
    answer: () => "unknown",
    cancel() {},
    close: async () => {},
  };
  const open = async (request: OpenChatSessionRequest) => {
    opens.push(request);
    return {
      session,
      meta: {
        ...META,
        sessionId: request.resumeId ?? `chat-session-${opens.length}`,
        mode: request.mode === "full" ? ("full" as const) : ("ask" as const),
        model: request.model ?? META.model,
      },
      release: async () => {},
    };
  };
  // Built before the resources so the same host answers both the chat and its provider.
  const memory =
    options.memory === false ? undefined : memoryHost({ index: options.memoryIndex, notes: options.memoryNotes });
  const resources: ChatResources = {
    catalog: buildResourceCatalog([]),
    toolProviders:
      memory !== undefined && options.memoryProvider === true
        ? [BASE_PROVIDER, createMemoryToolProvider(memory)]
        : [BASE_PROVIDER],
    pluginHandlers: [],
    naxPlugins: [],
    teardown: async () => {},
    ...(memory === undefined ? {} : { memory }),
  };
  const storage: SessionStorage = Object.assign(createChatStorage({ pid: process.pid, now: () => NOW, logger }), {
    acquireLock: async () => async () => {},
    writeMeta: async () => {},
    readMeta: async () => META,
  });
  const host = createChatHost({
    config: makeNaxConfig({ name: "nax-chat-host", outputDir: "/r/output", memory: { indexBytes: 1000 } }),
    cwd: "/r",
    repoRoot: "/r",
    chain: null,
    storage,
    now: () => NOW,
    logger,
    open,
    resources,
  });
  hosts.push(host);
  return { host, opens, changed, compacted, ...(factory === undefined ? {} : { factory }) };
}

/** The provider ids one open carried, in order. */
function openProviderIds(f: Fixture, index = 0): readonly string[] {
  return (f.opens[index]?.toolProviders ?? []).map((provider) => provider.id);
}

/**
 * Run the host's `nax-agents` tool once, as the parent model would, and report the providers the
 * nested run was started with — the list `createSubagentRuns` hands `runSubagent` unchanged.
 */
async function subagentProviders(f: Fixture): Promise<readonly ToolProvider[]> {
  const captured: Parameters<typeof _subagentSessionDeps.nativeBackend>[0][] = [];
  _subagentSessionDeps.nativeBackend = (backendOptions) => {
    captured.push(backendOptions);
    return {
      kind: "native",
      async open() {
        throw new Error("this test never opens the nested backend");
      },
    };
  };
  _subagentSessionDeps.createAgentSession = async () =>
    makeScriptedSession("nested", async function* () {
      yield turnEndEvent("done");
    });
  _subagentSessionDeps.createMemoryTranscriptStore = () => createMemoryTranscriptStore();
  _subagentSessionDeps.resolveRuleSet = async () => ({
    rules: [],
    repoRulesTotal: 0,
    repoRulesMatchedPaths: 0,
    packageRulesCount: 0,
  });
  _subagentSessionDeps.resolveTuiPermissions = () => ({ bashApproval: "raw", askRules: [], denyRules: [] });
  const provider = f.opens.at(-1)?.toolProviders?.find((entry) => entry.id === "nax-agents");
  assertDefined(provider, "the nax-agents provider");
  const tool = (await provider.tools("/r"))?.find((entry) => entry.localName === "run");
  assertDefined(tool, "the nax-agents run tool");
  await tool.run(
    { task: "check it", runInBackground: false },
    { root: "/r", resolvedPaths: [], maxBytes: 1_000_000, maxFileBytes: 1_000_000 },
  );
  return captured[0]?.toolProviders ?? [];
}

/** The same run's provider ids, which is all a provider-list assertion needs. */
async function subagentProviderIds(f: Fixture): Promise<readonly string[]> {
  return (await subagentProviders(f)).map((entry) => entry.id);
}

/** The `nax-memory` provider a list of providers carries, for one save to be driven through. */
function memoryProvider(providers: readonly ToolProvider[] | undefined, label: string): ToolProvider {
  const provider = providers?.find((entry) => entry.id === "nax-memory");
  assertDefined(provider, label);
  return provider;
}

/**
 * Run one `save` through a `nax-memory` provider, as the parent model (or a subagent) would,
 * and report what the tool answered.
 *
 * @param provider - The provider whose save tool runs
 */
async function memorySave(provider: ToolProvider): Promise<ToolResult> {
  const tool = (await provider.tools("/r")).find((entry) => entry.localName === "save");
  assertDefined(tool, "the memory save tool");
  return await tool.run(SAVE_INPUT, TOOL_CONTEXT);
}

/** The parent session's own `nax-memory` provider, from the most recent open. */
function parentMemoryProvider(f: Fixture): ToolProvider {
  return memoryProvider(f.opens.at(-1)?.toolProviders, "the parent session's nax-memory provider");
}

/** The one open host-choice card, once the factory has shown it. */
async function pendingChoice(host: ChatHost): Promise<HostChoiceAsk> {
  const cards = await waitForAsyncCondition(
    async () => host.asks.pending().filter((ask): ask is HostChoiceAsk => ask.type === "host_choice"),
    (pending) => pending.length > 0,
  );
  const card = cards[0];
  assertDefined(card, "the compaction card");
  return card;
}

describe("ChatHost memory compaction", () => {
  withDepsRestore(_hostMemoryCompactDeps);
  withDepsRestore(_subagentSessionDeps);

  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.close()));
  });

  // AC-12
  test("AC-12 a chat with a memory host opens its parent session with nax-memory-compact", async () => {
    const f = fixture();

    await f.host.start({ mode: "guarded", model: CHAT_MODEL });

    expect(openProviderIds(f)).toContain(COMPACT_ID);
  });

  // AC-13
  test("AC-13 the providers a subagent run receives carry no nax-memory-compact", async () => {
    const f = fixture();
    await f.host.start({ mode: "guarded", model: CHAT_MODEL });

    const ids = await subagentProviderIds(f);

    expect(ids).not.toContain(COMPACT_ID);
    // The control: the resources' own list, unchanged — the compaction is the parent's alone.
    expect(ids).toEqual(["base"]);
  });

  // AC-14
  test("AC-14 a chat with no memory host opens no nax-memory-compact provider", async () => {
    const f = fixture({ memory: false });

    await f.host.start({ mode: "guarded", model: CHAT_MODEL });

    expect(openProviderIds(f)).not.toContain(COMPACT_ID);
    expect(openProviderIds(f)).toContain("base");
  });

  // AC-15
  test("AC-15 a chat with no memory host has no compactMemory", () => {
    const f = fixture({ memory: false });

    expect(f.host.compactMemory).toBeUndefined();
  });

  // AC-16
  test("AC-16 host.compactMemory delegates to the composed factory's compaction once", async () => {
    const f = fixture();
    await f.host.start({ mode: "guarded", model: CHAT_MODEL });

    const report = await f.host.compactMemory?.({ approval: "given" });

    expect(f.compacted).toHaveLength(1);
    expect(report?.kind).toBe("applied");
  });

  // AC-17
  test("AC-17 a nothing-to-compact outcome comes back as the not-applied line", async () => {
    const f = fixture({ outcome: { kind: "nothing-to-compact", fill: 0.85 } });
    await f.host.start({ mode: "guarded", model: CHAT_MODEL });

    const report = await f.host.compactMemory?.({ approval: "given" });

    expect(report).toEqual({ kind: "not-applied", line: NOTHING_LINE });
  });

  // AC-18
  test("AC-18 clear() opens a new session and tells the composed factory its id", async () => {
    const f = fixture();
    await f.host.start({ mode: "guarded", model: CHAT_MODEL });
    const first = f.host.current().sessionId;

    await f.host.clear();
    const opened = f.host.current().sessionId;

    expect(opened).not.toBe(first);
    expect(f.changed.at(-1)).toBe(opened);
  });

  // AC-19
  test("AC-19 a model switch on the same conversation tells the factory the unchanged id", async () => {
    const f = fixture();
    await f.host.start({ mode: "guarded", model: CHAT_MODEL });
    const before = f.host.current().sessionId;

    await f.host.switchTo({ model: OTHER_MODEL });

    expect(f.host.current().sessionId).toBe(before);
    expect(f.changed.at(-1)).toBe(before);
    expect(f.changed.filter((id) => id === before)).toHaveLength(2);
  });

  // AC-20
  test("AC-20 a model switch on the same conversation keeps the declined flag", async () => {
    const f = fixture();
    await f.host.start({ mode: "guarded", model: CHAT_MODEL });
    const running = f.host.compactMemory?.({ approval: "card" });
    const card = await pendingChoice(f.host);
    f.host.asks.resolveChoice(card.requestId, "cancel");
    await running;
    assertDefined(f.factory, "the composed factory");
    expect(f.factory.declined()).toBe(true);

    await f.host.switchTo({ model: OTHER_MODEL });

    expect(f.factory.declined()).toBe(true);
  });

  // AC-24
  test("AC-24 the parent session's nax-memory save on a nearly-full index carries the notice", async () => {
    const f = fixture({ memoryProvider: true, memoryIndex: NEARLY_INDEX, memoryNotes: NOTES_115 });
    await f.host.start({ mode: "guarded", model: CHAT_MODEL });

    const result = await memorySave(parentMemoryProvider(f));

    expect(result.content).toBe(`${SAVE_JSON}\n${NOTICE_LINE}`);
  });

  // AC-25
  test("AC-25 the nax-memory provider a subagent run receives answers the same save without the notice", async () => {
    const f = fixture({ memoryProvider: true, memoryIndex: NEARLY_INDEX, memoryNotes: NOTES_115 });
    await f.host.start({ mode: "guarded", model: CHAT_MODEL });
    const parent = parentMemoryProvider(f);

    const nested = memoryProvider(await subagentProviders(f), "the subagent's nax-memory provider");
    const result = await memorySave(nested);

    // The control: the subagent is handed the resources' provider, not the parent's wrapper.
    expect(nested).not.toBe(parent);
    expect(result.content).toBe(SAVE_JSON);
  });

  // AC-26
  test("AC-26 clear() opens a new conversation, so the next nearly-full save carries the notice again", async () => {
    const f = fixture({ memoryProvider: true, memoryIndex: NEARLY_INDEX, memoryNotes: NOTES_115 });
    await f.host.start({ mode: "guarded", model: CHAT_MODEL });
    const first = await memorySave(parentMemoryProvider(f));

    await f.host.clear();
    const second = await memorySave(parentMemoryProvider(f));

    expect(first.content).toBe(`${SAVE_JSON}\n${NOTICE_LINE}`);
    expect(second.content).toBe(`${SAVE_JSON}\n${NOTICE_LINE}`);
  });

  // AC-27
  test("AC-27 a mode switch on the same conversation appends no second notice", async () => {
    const f = fixture({ memoryProvider: true, memoryIndex: NEARLY_INDEX, memoryNotes: NOTES_115 });
    await f.host.start({ mode: "guarded", model: CHAT_MODEL });
    const first = await memorySave(parentMemoryProvider(f));
    const before = f.host.current().sessionId;

    await f.host.switchTo({ mode: "full" });
    const second = await memorySave(parentMemoryProvider(f));

    expect(f.host.current().sessionId).toBe(before);
    expect(first.content).toBe(`${SAVE_JSON}\n${NOTICE_LINE}`);
    expect(second.content).toBe(SAVE_JSON);
  });
});
