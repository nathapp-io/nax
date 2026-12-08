import { afterEach, beforeEach, describe, expect, type Mock, mock, spyOn, test } from "bun:test";
import { join } from "node:path";
import {
  type AgentSession,
  buildCommandShadow,
  type CommandShadow,
  createSessionStorage,
  defaultSessionsDir,
  type SessionBackend,
  type SessionMeta,
  type SessionStorage,
  type TranscriptDoc,
} from "@nathapp/nax-agent";
import { cleanupTempDir, makeLogger, makeNaxConfig, makeTempDir } from "@test/helpers";
import {
  _openChatSessionDeps,
  createChatStorage,
  type OpenChatSessionRequest,
  openChatSession,
  resolveChatSessionsDir,
} from "@/chat/open-chat-session";
import { DEFAULT_CONFIG, globalConfigDir, type TuiPermissions } from "@/config";
import { NaxError } from "@/errors";
import { buildMemorySection } from "@/prompts";

const ID = "injected-session-id";
const NOW = new Date("2026-10-01T00:00:00.000Z");
const backend: SessionBackend = {
  kind: "native",
  async open() {
    throw new NaxError("unexpected backend open", "TEST_FAILURE", { stage: "test" });
  },
};
const session: AgentSession = {
  id: ID,
  backend: { kind: "native", capabilities: {} },
  lastTurn: undefined,
  async *send() {},
  answer: () => "unknown",
  cancel() {},
  async close() {},
};
let dir: string;
let storage: SessionStorage;
let request: OpenChatSessionRequest;
let deps: typeof _openChatSessionDeps;
let doc: TranscriptDoc | null;
let nativeBackend: Mock<typeof _openChatSessionDeps.nativeBackend>;
const releases: (() => Promise<void>)[] = [];

beforeEach(() => {
  dir = makeTempDir("chat-open-");
  storage = createSessionStorage({ dir, pid: process.pid, now: () => NOW, logger: makeLogger() });
  request = {
    storage,
    cwd: join(dir, "work"),
    repoRoot: dir,
    model: "anthropic/new",
    loopHandlers: [],
    config: makeNaxConfig(),
  };
  nativeBackend = mock<typeof _openChatSessionDeps.nativeBackend>(() => backend);
  doc = null;
  deps = {
    ..._openChatSessionDeps,
    randomUUID: () => ID,
    now: () => NOW,
    nativeBackend,
    createAgentSession: mock(async () => session),
    resumeAgentSession: mock(async () => session),
    createFileTranscriptStore: mock(() => ({
      load: mock(async () => doc),
      save: async () => {},
      retainFailed: async () => {},
      delete: async () => {},
      markTurn: async () => {},
    })),
    resolveRuleSet: mock(_openChatSessionDeps.resolveRuleSet),
  };
});
afterEach(async () => {
  await Promise.all(releases.splice(0).map((release) => release()));
  mock.restore();
  cleanupTempDir(dir);
});

async function open(overrides: Partial<OpenChatSessionRequest> = {}) {
  const handle = await openChatSession({ ...request, ...overrides }, deps);
  releases.push(handle.release);
  return handle;
}
/** The `compaction` the native backend was opened with. */
function nativeCompaction() {
  return nativeBackend.mock.calls[0]?.[0].compaction;
}
async function seed(overrides: Partial<SessionMeta> = {}) {
  await storage.writeMeta({
    schemaVersion: 1,
    sessionId: ID,
    cwd: request.cwd,
    mode: "full",
    model: "anthropic/stored",
    bashApproval: "raw",
    title: "Existing",
    createdAt: NOW.toISOString(),
    updatedAt: null,
    ...overrides,
  });
}

describe("openChatSession", () => {
  test.each(["full", "guarded"] as const)("US-010 AC-7/8 merges background port with %s shadow", async (mode) => {
    const port = { adopt: mock(), foreground: () => () => {} };
    const native = mock(deps.nativeBackend);
    deps.nativeBackend = native;
    const shadow: CommandShadow = { observe() {}, settle() {}, drain: async () => {} };
    deps.buildCommandShadow = mock(() => shadow);
    await open({
      mode,
      backgroundCommands: port,
      config: makeNaxConfig({ execution: { commandSafety: { shadow: { url: "http://127.0.0.1:9999" } } } }),
    });
    expect(native.mock.calls[0]?.[0].hostPorts?.backgroundCommands).toBe(port);
    if (mode === "guarded") expect(native.mock.calls[0]?.[0].hostPorts?.commandShadow).toBe(shadow);
    else expect(native.mock.calls[0]?.[0].hostPorts).not.toHaveProperty("commandShadow");
  });
  test("history AC-1 new session exposes empty opening history", async () => {
    expect((await open()).history).toEqual({ messages: [] });
  });
  test("history AC-2 resume exposes messages and savedAt", async () => {
    await seed();
    doc = {
      savedAt: "2026-10-28T01:00:00.000Z",
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
      ],
    };
    expect((await open({ resumeId: ID })).history).toEqual(doc);
  });

  test.each([
    ["AC-1", "bashApproval", "raw"],
    ["AC-2", "allowUnsandboxed", true],
    ["AC-3", "allowUnsandboxedCommands", true],
    ["AC-4", "loopHandlerRole", "tui"],
  ])("%s guarded backend %s", async (_ac, key, value) => {
    await open({ mode: "guarded" });
    expect(deps.nativeBackend).toHaveBeenCalledWith(expect.objectContaining({ [key]: value }));
  });
  test("todo-tool US-005 AC-1 the parent chat session turns the todo tool on", async () => {
    await open();
    expect(deps.nativeBackend).toHaveBeenCalledWith(expect.objectContaining({ todo: true }));
  });
  test("AC-5 forwards nonempty catalogOverrides", async () => {
    const catalogOverrides = [{ provider: "anthropic", models: [] }];
    await open({ config: makeNaxConfig({ agent: { native: { catalogOverrides } } }) });
    expect(deps.nativeBackend).toHaveBeenCalledWith(expect.objectContaining({ catalogOverrides }));
  });
  test("AC-6 forwards disabled compaction", async () => {
    await open({ config: makeNaxConfig({ execution: { compaction: { enabled: false } } }) });
    expect(deps.nativeBackend).toHaveBeenCalledWith(
      expect.objectContaining({ compaction: expect.objectContaining({ enabled: false }) }),
    );
  });
  test("US-006 AC-12 forwards the percent settings with the chat token cap", async () => {
    // `execution.compaction` is the shared default (US-005) here; the chat cap is added on top.
    const config = makeNaxConfig({
      execution: { compaction: { enabled: true, compactAtPercent: 90, keepRecentPercent: 30 } },
      chat: { compaction: { compactAtTokens: 100_000 } },
    });
    await open({ config });
    expect(deps.nativeBackend).toHaveBeenCalledWith(
      expect.objectContaining({
        compaction: { enabled: true, compactAtPercent: 90, keepRecentPercent: 30, compactAtTokens: 100_000 },
      }),
    );
  });
  test("US-006 AC-13 no chat block forwards execution's settings and no cap", async () => {
    await open();
    expect(nativeCompaction()).toEqual({ enabled: true, compactAtPercent: 90, keepRecentPercent: 30 });
    expect(nativeCompaction()).not.toHaveProperty("compactAtTokens");
  });
  test("US-002 AC-18 chat overrides merge over execution", async () => {
    await open({ config: makeNaxConfig({ chat: { compaction: { compactAtPercent: 80, compactAtTokens: 0 } } }) });
    expect(nativeCompaction()).toEqual({
      enabled: true,
      compactAtPercent: 80,
      keepRecentPercent: 30,
      compactAtTokens: 0,
    });
  });
  test("US-002 AC-19 an execution cap is not inherited by the chat", async () => {
    await open({ config: makeNaxConfig({ execution: { compaction: { compactAtTokens: 150_000 } } }) });
    expect(nativeCompaction()).toStrictEqual({ enabled: true, compactAtPercent: 90, keepRecentPercent: 30 });
  });
  test("US-002 AC-20 execution disabled reaches the chat", async () => {
    await open({ config: makeNaxConfig({ execution: { compaction: { enabled: false } } }) });
    expect(nativeCompaction()?.enabled).toBe(false);
  });
  test("US-002 AC-22 chat.compaction.enabled false reaches the chat", async () => {
    await open({ config: makeNaxConfig({ chat: { compaction: { enabled: false } } }) });
    expect(nativeCompaction()?.enabled).toBe(false);
  });
  test("US-006 a chat cap of 0 overrides an execution cap rather than falling back to it", async () => {
    const config = makeNaxConfig({
      execution: {
        compaction: { enabled: true, compactAtPercent: 90, keepRecentPercent: 30, compactAtTokens: 150_000 },
      },
      chat: { compaction: { compactAtTokens: 0 } },
    });
    await open({ config });
    expect(deps.nativeBackend).toHaveBeenCalledWith(
      expect.objectContaining({ compaction: expect.objectContaining({ compactAtTokens: 0 }) }),
    );
  });
  test.each(["AC-7", "AC-8", "AC-9"])("%s full session options", async () => {
    await open({ mode: "full", config: makeNaxConfig({ execution: { approvalTimeout: 42_000 } }) });
    expect(deps.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({ profile: "full", workdir: request.cwd, approvalTimeoutMs: 42_000 }),
    );
  });
  test("#2962: a native chat session has no turn deadline", async () => {
    await open();
    expect(deps.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ turnTimeoutSeconds: "none" }));
  });
  test("AC-10 includes repository rule index and forwards rule overrides", async () => {
    await Bun.write(
      join(dir, ".nax/rules/error-handling.md"),
      "---\nappliesTo: ['**/*.ts']\n---\n# Error handling\nUse causes.\n",
    );
    await open();
    expect(deps.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({ instructions: expect.stringContaining("error-handling") }),
    );
    expect(deps.resolveRuleSet).toHaveBeenCalledWith(expect.objectContaining({ repoRoot: dir, packageDir: dir }));
  });
  test("AC-11 persists injected id, ISO timestamp and ask metadata", async () => {
    const handle = await open();
    expect(await storage.readMeta(ID)).toEqual(handle.meta);
    expect(handle.meta).toMatchObject({
      sessionId: ID,
      mode: "ask",
      bashApproval: "raw",
      createdAt: NOW.toISOString(),
      updatedAt: null,
      title: null,
    });
  });
  test("AC-12 holds own lock until release", async () => {
    const handle = await open();
    expect(await storage.readLockHolder(ID)).toMatchObject({ state: "own" });
    await handle.release();
    expect(await storage.readLockHolder(ID)).toBeNull();
  });
  test("AC-13 resumes a transcript without creating", async () => {
    await seed();
    doc = { savedAt: NOW.toISOString(), messages: [] };
    await open({ resumeId: ID });
    expect(deps.resumeAgentSession).toHaveBeenCalledWith(ID, expect.objectContaining({ sessionId: ID }));
    expect(deps.createAgentSession).not.toHaveBeenCalled();
    expect(deps.createFileTranscriptStore).toHaveBeenCalledWith(storage.dir);
  });
  test("AC-14 creates an unprompted resumed session", async () => {
    await seed();
    await open({ resumeId: ID });
    expect(deps.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: ID }));
    expect(deps.resumeAgentSession).not.toHaveBeenCalled();
  });
  test("AC-15 plain resume preserves stored model and mode", async () => {
    await seed();
    const handle = await open({ resumeId: ID, model: undefined });
    expect(handle.meta).toMatchObject({ model: "anthropic/stored", mode: "full" });
    expect(deps.nativeBackend).toHaveBeenCalledWith(
      expect.objectContaining({ model: "anthropic/stored", bashApproval: "raw" }),
    );
    expect(deps.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ profile: "full" }));
  });
  test.each(["AC-16", "AC-22"])("%s missing metadata refuses before locking", async () => {
    const acquire = spyOn(storage, "acquireLock");
    const error = open({ resumeId: ID });
    await expect(error).rejects.toBeInstanceOf(NaxError);
    await expect(error).rejects.toMatchObject({
      code: "CHAT_SESSION_NOT_FOUND",
      message: `no session ${ID} in ${dir}`,
    });
    expect(acquire).not.toHaveBeenCalled();
  });
  test.each(["read", "none"] as const)(
    "AC-17/23 unsupported %s refuses before locking even with override",
    async (mode) => {
      await seed({ mode });
      const acquire = spyOn(storage, "acquireLock");
      await expect(open({ resumeId: ID, mode: "full" })).rejects.toMatchObject({
        code: "CHAT_SESSION_MODE_UNSUPPORTED",
        message: `session ${ID} was created in mode ${mode}; nax chat opens full or ask sessions only`,
      });
      expect(acquire).not.toHaveBeenCalled();
    },
  );
  test.each(["AC-18", "AC-24"])("%s corrupt metadata propagates before locking", async () => {
    await Bun.write(join(dir, `${ID}.session.json`), "not json");
    const acquire = spyOn(storage, "acquireLock");
    await expect(open({ resumeId: ID })).rejects.toMatchObject({ code: "SESSION_META_UNREADABLE" });
    expect(acquire).not.toHaveBeenCalled();
  });
  test("AC-19 creation failure releases lock and preserves error identity", async () => {
    const error = new NaxError("creation failed", "TEST_FAILURE", { stage: "test" });
    deps.createAgentSession = mock(async () => {
      throw error;
    });
    await expect(open()).rejects.toBe(error);
    expect(await storage.readLockHolder(ID)).toBeNull();
  });
});

describe("openChatSession resolved posture", () => {
  test("AC-7/8/9/10 resolves once and shares the guarded posture", async () => {
    const posture = { bashApproval: "gated", askRules: ["Write"], denyRules: [] } as const;
    deps.resolveTuiPermissions = mock(() => posture);
    const backendSpy = spyOn(deps, "nativeBackend");
    // Memory asks off, so this case isolates the posture's own rules reaching the backend untouched.
    const config = makeNaxConfig({ memory: { askOnSave: false } });
    const handle = await open({ mode: "guarded", config });
    expect(deps.resolveTuiPermissions).toHaveBeenCalledTimes(1);
    expect(deps.resolveTuiPermissions).toHaveBeenCalledWith(config);
    expect(deps.nativeBackend).toHaveBeenCalledWith(
      expect.objectContaining({
        bashApproval: "gated",
        sandbox: config.execution.sandbox,
        askRules: posture.askRules,
        denyRules: posture.denyRules,
        askOnUnsandboxed: true,
        askWhenSandboxDown: true,
        askDiscoveredTools: true,
      }),
    );
    const options = backendSpy.mock.calls[0]?.[0];
    expect(options?.askRules).toBe(posture.askRules);
    expect(options?.denyRules).toBe(posture.denyRules);
    expect(handle.meta.bashApproval).toBe("gated");
    expect(deps.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ profile: "full" }));
  });
  test("US-014 AC-18 guarded with memory asks passes the memory writes to the native backend", async () => {
    const posture = { bashApproval: "gated", askRules: ["Write"], denyRules: [] } as const;
    deps.resolveTuiPermissions = mock(() => posture);
    const backendSpy = spyOn(deps, "nativeBackend");
    const config = makeNaxConfig({ memory: { enabled: true, askOnSave: true } });

    await open({ mode: "guarded", config });

    const options = backendSpy.mock.calls[0]?.[0];
    expect(options?.askRules).toContain("nax-memory__save");
    expect(options?.askRules).toContain("nax-memory__forget");
    expect(options?.askRules).toContain("Write");
  });
  test("AC-11/12 full never resolves or forwards guarded-only keys", async () => {
    deps.resolveTuiPermissions = mock(_openChatSessionDeps.resolveTuiPermissions);
    const backendSpy = spyOn(deps, "nativeBackend");
    await open({ mode: "full" });
    expect(deps.resolveTuiPermissions).not.toHaveBeenCalled();
    const options = backendSpy.mock.calls[0]?.[0];
    expect(options).toMatchObject({ bashApproval: "raw", sandbox: request.config.execution.sandbox });
    for (const key of ["askRules", "denyRules", "askOnUnsandboxed", "askWhenSandboxDown", "askDiscoveredTools"]) {
      expect(options).not.toHaveProperty(key);
    }
  });
  test.each(["guarded", "full"] as const)("AC-13 %s uses execution sandbox", async (mode) => {
    const config = makeNaxConfig({ execution: { sandbox: { enabled: false } } });
    await open({ mode, config });
    expect(deps.nativeBackend).toHaveBeenCalledWith(expect.objectContaining({ sandbox: config.execution.sandbox }));
  });
  test("AC-14 guarded raw metadata remains ask", async () => {
    await open({ config: makeNaxConfig({ execution: { bashApproval: "raw" } }) });
    expect(await storage.readMeta(ID)).toMatchObject({ mode: "ask", bashApproval: "raw" });
  });
  test("AC-15 resume recomputes current policy without writing stored policy", async () => {
    await seed({ mode: "ask", bashApproval: "gated" });
    doc = { savedAt: NOW.toISOString(), messages: [] };
    deps.resolveTuiPermissions = mock((): TuiPermissions => ({ bashApproval: "raw", askRules: [], denyRules: [] }));
    const handle = await open({ resumeId: ID, model: undefined });
    expect(handle.meta).toMatchObject({ mode: "ask", bashApproval: "raw" });
    expect(deps.resumeAgentSession).toHaveBeenCalledWith(ID, expect.objectContaining({ profile: "full" }));
    expect(deps.nativeBackend).toHaveBeenCalledWith(expect.objectContaining({ bashApproval: "raw" }));
    expect(deps.resolveTuiPermissions).toHaveBeenCalledTimes(1);
    expect(deps.resolveTuiPermissions).toHaveBeenCalledWith(request.config);
    expect(await storage.readMeta(ID)).toMatchObject({ bashApproval: "gated" });
  });
  test("explicit full switch from stored ask skips posture resolution", async () => {
    await seed({ mode: "ask", bashApproval: "gated" });
    deps.resolveTuiPermissions = mock(_openChatSessionDeps.resolveTuiPermissions);
    await open({ resumeId: ID, mode: "full" });
    expect(deps.resolveTuiPermissions).not.toHaveBeenCalled();
  });
});

describe("openChatSession edge cases", () => {
  test.each(["../outside", "nested/session", "nested\\session", "/absolute", "", ".", "..", "a".repeat(129)])(
    "F1 rejects invalid resume id %j before storage access",
    async (resumeId) => {
      const read = spyOn(storage, "readMeta");
      const acquire = spyOn(storage, "acquireLock");
      await expect(open({ resumeId })).rejects.toMatchObject({ code: "CHAT_SESSION_ID_INVALID" });
      expect(read).not.toHaveBeenCalled();
      expect(acquire).not.toHaveBeenCalled();
      expect(deps.createFileTranscriptStore).not.toHaveBeenCalled();
    },
  );
  test.each(["other-session", "../outside"])(
    "F1 rejects mismatched stored session id %j before locking",
    async (sessionId) => {
      await seed();
      const stored = await storage.readMeta(ID);
      await Bun.write(join(dir, `${ID}.session.json`), JSON.stringify({ ...stored, sessionId }));
      const acquire = spyOn(storage, "acquireLock");
      await expect(open({ resumeId: ID })).rejects.toMatchObject({ code: "SESSION_META_UNREADABLE" });
      expect(acquire).not.toHaveBeenCalled();
      expect(deps.nativeBackend).not.toHaveBeenCalled();
      expect(deps.createAgentSession).not.toHaveBeenCalled();
      expect(deps.resumeAgentSession).not.toHaveBeenCalled();
    },
  );
  test("explicit switches override mode and model without committing metadata", async () => {
    await seed();
    const handle = await open({ resumeId: ID, mode: "guarded", model: "anthropic/switched" });
    expect(handle.meta).toMatchObject({
      mode: "ask",
      bashApproval: "raw",
      model: "anthropic/switched",
      title: "Existing",
    });
    expect(await storage.readMeta(ID)).toMatchObject({ mode: "full", model: "anthropic/stored" });
    expect(deps.nativeBackend).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "anthropic/switched",
        bashApproval: "raw",
        carryHistoryAcrossModels: true,
        loopHandlers: request.loopHandlers,
      }),
    );
  });
  test("requires a model before locking a new session", async () => {
    const acquire = spyOn(storage, "acquireLock");
    await expect(open({ model: undefined })).rejects.toMatchObject({ code: "CHAT_SESSION_MODEL_REQUIRED" });
    expect(acquire).not.toHaveBeenCalled();
  });
  test.each(["metadata", "rules", "backend", "transcript", "resume"] as const)(
    "releases ownership after %s failure",
    async (stage) => {
      const error = new NaxError("injected failure", "TEST_FAILURE", { stage: "test" });
      const fail = () => {
        throw error;
      };
      if (stage === "metadata") spyOn(storage, "writeMeta").mockImplementation(fail);
      if (stage === "rules") deps.resolveRuleSet = mock(fail);
      if (stage === "backend") deps.nativeBackend = mock(fail);
      if (stage === "transcript")
        deps.createFileTranscriptStore = mock(() => ({
          ..._openChatSessionDeps.createFileTranscriptStore(dir),
          load: async () => fail(),
        }));
      if (stage === "resume") {
        await seed();
        doc = { savedAt: NOW.toISOString(), messages: [] };
        deps.resumeAgentSession = mock(fail);
      }
      await expect(open(stage === "resume" ? { resumeId: ID } : {})).rejects.toBe(error);
      expect(await storage.readLockHolder(ID)).toBeNull();
    },
  );
  test("passes configured rule overrides and omits an empty catalog", async () => {
    await open({
      config: makeNaxConfig({ context: { rules: { overrideDir: join(dir, "overrides"), overrideMode: "replace" } } }),
    });
    expect(deps.resolveRuleSet).toHaveBeenCalledWith({
      repoRoot: dir,
      packageDir: dir,
      overrideDir: join(dir, "overrides"),
      overrideMode: "replace",
    });
    expect(deps.nativeBackend).not.toHaveBeenCalledWith(
      expect.objectContaining({ catalogOverrides: expect.anything() }),
    );
  });
});

describe("openChatSession command shadow", () => {
  let order: string[];
  let shadow: CommandShadow;
  beforeEach(() => {
    order = [];
    shadow = {
      observe() {},
      settle() {},
      drain: mock(async () => {
        order.push("drain");
      }),
    };
    // Object.assign lets these regressions execute before the new dependency exists.
    Object.assign(deps, { buildCommandShadow: mock(() => shadow) });
    const acquire = storage.acquireLock.bind(storage);
    spyOn(storage, "acquireLock").mockImplementation(async (id) => {
      const unlock = await acquire(id);
      return async () => {
        order.push("unlock");
        await unlock();
      };
    });
  });
  test("shadow AC-1/2 builds once with session identity and forwards the same port", async () => {
    const config = makeNaxConfig({ execution: { commandSafety: { shadow: { url: "http://127.0.0.1:9999" } } } });
    const build = spyOn(deps, "buildCommandShadow");
    const native = spyOn(deps, "nativeBackend");
    const handle = await open({ config });
    expect(build).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledWith({
      config: config.execution.commandSafety,
      outputDir: storage.dir,
      runId: handle.meta.sessionId,
      env: deps.env,
    });
    expect(native.mock.calls[0]?.[0]?.hostPorts?.commandShadow).toBe(shadow);
  });
  test("shadow AC-4 full never builds or forwards a shadow", async () => {
    const build = spyOn(deps, "buildCommandShadow");
    const native = spyOn(deps, "nativeBackend");
    await open({ mode: "full" });
    expect(build).not.toHaveBeenCalled();
    expect(native.mock.calls[0]?.[0]).not.toHaveProperty("hostPorts");
  });
  test("shadow AC-5 drains before unlocking on release", async () => {
    const handle = await open();
    await handle.release();
    expect(order).toEqual(["drain", "unlock"]);
    expect(await storage.readLockHolder(ID)).toBeNull();
  });
  test("retiring a handle drains once while deferring its lock release", async () => {
    const handle = await open();
    await Promise.all([handle.release({ retainLock: true }), handle.release({ retainLock: true })]);
    expect(order).toEqual(["drain"]);
    expect(await storage.readLockHolder(ID)).toMatchObject({ state: "own" });
    await Promise.all([handle.release(), handle.release()]);
    expect(order).toEqual(["drain", "unlock"]);
    expect(shadow.drain).toHaveBeenCalledTimes(1);
    expect(await storage.readLockHolder(ID)).toBeNull();
  });
  test.each(["create", "backend", "resume"] as const)(
    "shadow AC-6/7/13 %s failure preserves error and drains before unlocking",
    async (stage) => {
      const error = new NaxError("open failed", "TEST_FAILURE", { stage: "test" });
      const fail = () => {
        throw error;
      };
      if (stage === "backend") deps.nativeBackend = mock(fail);
      if (stage === "create") deps.createAgentSession = mock(async () => fail());
      if (stage === "resume") {
        await seed({ mode: "ask" });
        doc = { savedAt: NOW.toISOString(), messages: [] };
        deps.resumeAgentSession = mock(async () => fail());
      }
      await expect(open(stage === "resume" ? { resumeId: ID } : {})).rejects.toBe(error);
      expect(shadow.drain).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["drain", "unlock"]);
      expect(await storage.readLockHolder(ID)).toBeNull();
    },
  );
  test.each([undefined, { guard: { threshold: 0.5 } }])(
    "shadow AC-3/11/12 no shadow config %j omits hostPorts and only unlocks",
    async (commandSafety) => {
      const defaultCommandSafety = structuredClone(DEFAULT_CONFIG.execution.commandSafety);
      const config = makeNaxConfig({ execution: { commandSafety } });
      expect(DEFAULT_CONFIG.execution.commandSafety).toEqual(defaultCommandSafety);
      const build = spyOn(deps, "buildCommandShadow").mockImplementation(buildCommandShadow);
      const native = spyOn(deps, "nativeBackend");
      const handle = await open({ config });
      expect(build).toHaveBeenCalledTimes(1);
      expect(build.mock.results[0]?.value).toBeUndefined();
      expect(native.mock.calls[0]?.[0]).not.toHaveProperty("hostPorts");
      await handle.release();
      expect(shadow.drain).not.toHaveBeenCalled();
      expect(order).toEqual(["unlock"]);
      expect(await storage.readLockHolder(ID)).toBeNull();
    },
  );
});

describe("openChatSession memory index", () => {
  const memoryIndex = "# Memory\n- [project] a — b";

  test("AC-12: a native open hands the session the ## Memory section and index", async () => {
    await open({ memoryIndex });
    expect(deps.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({ instructions: expect.stringContaining(buildMemorySection(memoryIndex)) }),
    );
  });

  test("no memory index means native instructions carry no ## Memory heading", async () => {
    await open();
    expect(deps.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({ instructions: expect.not.stringContaining("## Memory") }),
    );
  });
});

describe("resolveChatSessionsDir", () => {
  test("AC-20 honours environment override", () => {
    expect(resolveChatSessionsDir({ NAX_AGENT_SESSIONS_DIR: "/tmp/s" })).toBe("/tmp/s");
  });
  test("AC-21 defaults to shared global sessions directory", () => {
    expect(resolveChatSessionsDir({})).toBe(defaultSessionsDir(globalConfigDir()));
  });
});

describe("createChatStorage", () => {
  test("forwards pid, Date clock and logger to storage factory", () => {
    const logger = makeLogger();
    const now = () => NOW;
    const factory = spyOn(_openChatSessionDeps, "createSessionStorage").mockReturnValue(storage);
    expect(createChatStorage({ env: { NAX_AGENT_SESSIONS_DIR: dir }, pid: 123, now, logger })).toBe(storage);
    expect(factory).toHaveBeenCalledWith({ dir, pid: 123, now, logger });
  });
});
