/**
 * US-005 (embedder-lifecycle-fixes): one reconnect shared by every concurrent
 * caller, a close that waits for it, and a final-transcript failure with its own
 * error code.
 *
 * Every case drives `acpBackend(...).open(ctx)` and reads the fake agent's own
 * launch, kill and termination counts: the facade refuses a `configure` while a
 * turn runs, so this is the only level where a turn and a configure can be in
 * flight together. `OpenedBackend` has no `cancel()`, so a turn is cancelled by
 * aborting the signal in its `SendTurnOpts`.
 *
 * Two fixtures are local by necessity. The shared in-memory launcher resolves
 * `exited` the moment `kill()` is called, so a release that has to be observed
 * before the replacement opens is held by `heldExitLaunch` here. A held
 * `initialize` needs a gate the fake can release — `hangInitialize` never
 * releases — so the fake script takes an optional `initializeGate` promise; it
 * sits in `relaunch`, so only the replacement's initialize is held.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type BackendOpenContext,
  createMemoryTranscriptStore,
  NaxError,
  type OpenedBackend,
  type TranscriptDoc,
  type TranscriptStore,
  type TurnResult,
} from "@nathapp/nax-agent";
import { cleanupTempDir, makeTempDir } from "@nathapp/nax-test-kit/bun/temp";
import { waitForCondition } from "@nathapp/nax-test-kit/bun/timeout";
import { _acpBackendDeps, acpBackend } from "#src/client/backend";
import type { AgentExit, LaunchedAgent, LaunchFn, LaunchRequest } from "#src/client/launch";
import type { AcpBackendOptions } from "#src/client/options";
import { CLAUDE_CONFIG_OPTIONS, type FakeScript, type FakeStep } from "#test/fixtures/fake-agent/script";
import { type InMemoryAgent, inMemoryAgent } from "#test/helpers/in-memory-launch";
import { openContext } from "#test/helpers/open-context";

const realLaunch = _acpBackendDeps.launch;
let workdir: string;
let opened: OpenedBackend | undefined;

beforeEach(() => {
  workdir = makeTempDir("acp-lifecycle-");
});

afterEach(async () => {
  _acpBackendDeps.launch = realLaunch;
  const closing = opened;
  opened = undefined;
  await closing?.close().catch(() => undefined);
  cleanupTempDir(workdir);
});

/** Claude's own capabilities, as backend-reconnect.test.ts declares them: a disconnected session must reconnect. */
const RESUMABLE: FakeScript = {
  agentInfo: { name: "claude-agent-acp", version: "0.85.1" },
  configOptions: CLAUDE_CONFIG_OPTIONS,
  capabilities: { sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } },
};

const text = (t: string): FakeStep => ({ kind: "text", text: t });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Lets the backend observe an in-memory process exit. */
const tick = (): Promise<void> => sleep(10);

/** Whether `promise` settles inside a short window: the in-memory agent answers within a microtask or two. */
async function settlesWithin(promise: Promise<unknown>, ms = 60): Promise<boolean> {
  const outcome = await Promise.race([
    promise.then(
      () => "settled",
      () => "settled",
    ),
    sleep(ms).then(() => "pending"),
  ]);
  return outcome === "settled";
}

interface HeldExits {
  /** Wraps a launcher; the wrapper is what the backend is given. */
  wrap(inner: LaunchFn): LaunchFn;
  /** Holds that launch's `exited` until `release`. Call before the launch happens (launches count from 0). */
  hold(index: number): void;
  release(index: number): void;
}

/**
 * The in-memory launcher's `kill()` resolves `exited` at once, so a test that has
 * to observe "disconnected while the old process is still exiting" holds one
 * launch's exit and releases it when it chooses. Every other launch passes the
 * underlying exit straight through.
 */
function heldExitLaunch(): HeldExits {
  const held = new Set<number>();
  const gates = new Map<number, () => void>();
  return {
    wrap: (inner) => {
      let count = 0;
      return (request: LaunchRequest): LaunchedAgent => {
        const real = inner(request);
        const index = count;
        count += 1;
        const own = Promise.withResolvers<AgentExit>();
        gates.set(index, () => own.resolve({ code: null, signal: "SIGKILL" }));
        return { ...real, exited: held.has(index) ? own.promise : real.exited };
      };
    },
    hold: (index) => held.add(index),
    release: (index) => gates.get(index)?.(),
  };
}

interface Harness {
  readonly fake: InMemoryAgent;
  readonly opened: OpenedBackend;
  /** Simulates the facade's close aborting the session's open signal. */
  abortOpen(): void;
}

interface OpenExtra {
  readonly backend?: Partial<AcpBackendOptions>;
  readonly store?: TranscriptStore;
  /** Wraps the fake's own launcher; the wrapper is what the backend is given. */
  readonly wrapLaunch?: (inner: LaunchFn) => LaunchFn;
}

async function open(script: FakeScript = {}, extra: OpenExtra = {}): Promise<Harness> {
  const fake = inMemoryAgent({ ...RESUMABLE, ...script });
  _acpBackendDeps.launch = extra.wrapLaunch === undefined ? fake.launch : extra.wrapLaunch(fake.launch);
  const openController = new AbortController();
  const ctx: BackendOpenContext = openContext(workdir, {
    openSignal: openController.signal,
    ...(extra.store === undefined ? {} : { transcriptStore: extra.store }),
  });
  const backend = await acpBackend({
    agent: "claude",
    allowUnsandboxed: true,
    command: "fake-claude",
    initializeTimeoutMs: 30_000,
    ...extra.backend,
  }).open(ctx);
  opened = backend;
  return {
    fake,
    opened: backend,
    abortOpen: () => openController.abort(new Error("the session is closing")),
  };
}

function turn(o: OpenedBackend, prompt: string, signal?: AbortSignal): Promise<TurnResult> {
  return o.adapter.sendTurn(o.handle, prompt, { ...o.turnOpts(), ...(signal === undefined ? {} : { signal }) });
}

/** The model change every concurrency case sends; the fake offers "sonnet". */
function configureOf(o: OpenedBackend): (input: { model?: string }) => Promise<void> {
  const configure = o.configure;
  if (configure === undefined) throw new Error("the ACP backend offers no configure");
  return (input) => configure(input);
}

/** A transcript store that breaks only when the test says so, recording what the terminations read then. */
interface BreakableStore {
  readonly store: TranscriptStore;
  fail(kind: "load" | "save", beforeThrow?: () => void): void;
}

const STORE_ERROR = new Error("the transcript store is unavailable");

function breakableStore(): BreakableStore {
  const inner = createMemoryTranscriptStore();
  const state: { fail: "load" | "save" | undefined; beforeThrow: () => void } = {
    fail: undefined,
    beforeThrow: () => {},
  };
  const store: TranscriptStore = {
    ...inner,
    load: async (sessionId: string): Promise<TranscriptDoc | null> => {
      if (state.fail === "load") {
        state.beforeThrow();
        throw STORE_ERROR;
      }
      return inner.load(sessionId);
    },
    save: async (sessionId: string, doc: TranscriptDoc): Promise<void> => {
      if (state.fail === "save") {
        state.beforeThrow();
        throw STORE_ERROR;
      }
      return inner.save(sessionId, doc);
    },
  };
  return {
    store,
    fail: (kind, beforeThrow) => {
      state.fail = kind;
      state.beforeThrow = beforeThrow ?? (() => {});
    },
  };
}

function naxErrorOf(error: unknown): NaxError {
  if (!(error instanceof NaxError)) throw new Error(`expected a NaxError, got ${String(error)}`);
  return error;
}

describe("one reconnect for concurrent callers (US-005)", () => {
  test("AC-1/AC-2/AC-3: a turn and configure starting together share one replacement, and both complete", async () => {
    const gate = Promise.withResolvers<void>();
    const h = await open({
      turns: [{ steps: [text("first")] }],
      relaunch: { initializeGate: gate.promise, turns: [{ steps: [text("back")] }] },
    });
    await turn(h.opened, "one");
    h.fake.crash();
    await tick();
    const turnPromise = turn(h.opened, "two");
    const configurePromise = configureOf(h.opened)({ model: "sonnet" });
    await waitForCondition(() => h.fake.callsTo("initialize").length === 2, 2_000);
    // AC-1: one replacement process, with both callers waiting on it.
    expect(h.fake.requests).toHaveLength(2);
    gate.resolve();
    const [result] = await Promise.all([turnPromise, configurePromise]);
    // AC-2: the turn ran on the replacement, which is the only live process.
    expect(result).toMatchObject({ output: "back" });
    expect(h.fake.requests).toHaveLength(2);
    // AC-3: the configure was applied to the replacement, after the shared reconnect resolved.
    expect(h.fake.callsTo("session/set_config_option")).toContainEqual({
      sessionId: "fake-session-1",
      configId: "model",
      value: "sonnet",
    });
  });

  test("AC-4/AC-5: a shared reconnect whose initialize fails rejects the waiting turn and configure", async () => {
    const gate = Promise.withResolvers<void>();
    const h = await open({
      relaunch: { initializeGate: gate.promise, initializeFailure: { code: -32603, message: "boom" } },
    });
    await turn(h.opened, "one");
    h.fake.crash();
    await tick();
    const turnOutcome = turn(h.opened, "two").catch((err: unknown) => err);
    const configureOutcome = configureOf(h.opened)({ model: "sonnet" }).catch((err: unknown) => err);
    await waitForCondition(() => h.fake.callsTo("initialize").length === 2, 2_000);
    gate.resolve();
    const [fromTurn, fromConfigure] = await Promise.all([turnOutcome, configureOutcome]);
    expect(fromTurn).toMatchObject({ code: "AGENT_SESSION_BACKEND_UNAVAILABLE" });
    expect(fromConfigure).toMatchObject({ code: "AGENT_SESSION_BACKEND_UNAVAILABLE" });
    // Neither waiter opened a replacement of its own.
    expect(h.fake.requests).toHaveLength(2);
  });
});

describe("the old process is retired before the replacement opens (US-005)", () => {
  test("AC-6/AC-7/AC-8: exactly one kill, no launch until the held exit, then exactly one replacement", async () => {
    const held = heldExitLaunch();
    held.hold(0);
    const h = await open(
      { turns: [{ steps: [{ kind: "hang" }] }], relaunch: { turns: [{ steps: [text("back")] }] } },
      { backend: { cancelGraceMs: 30 }, wrapLaunch: (inner) => held.wrap(inner) },
    );
    const cancel = new AbortController();
    const first = turn(h.opened, "one", cancel.signal).catch((err: unknown) => err);
    await waitForCondition(() => h.fake.callsTo("session/prompt").length === 1, 2_000);
    cancel.abort(new Error("cancelled"));
    await first;
    // The cancel grace killed the process and marked the session disconnected; the exit is held.
    expect(h.fake.kills()).toBe(1);
    expect(h.fake.requests).toHaveLength(1);
    const killsBefore = h.fake.kills();
    const second = turn(h.opened, "two").catch((err: unknown) => err);
    await waitForCondition(() => h.fake.kills() > killsBefore, 2_000);
    // AC-6: the reconnect retires the old process exactly once.
    expect(h.fake.kills()).toBe(killsBefore + 1);
    // AC-7: nothing is launched while the old process's exit is held.
    await sleep(60);
    expect(h.fake.requests).toHaveLength(1);
    held.release(0);
    await waitForCondition(() => h.fake.requests.length === 2, 2_000);
    // AC-8: exactly one replacement, and the waiting turn completes on it.
    expect(h.fake.requests).toHaveLength(2);
    expect(await second).toMatchObject({ output: "back" });
  });

  test("AC-9: the single-flight slot clears, so the replacement's exit brings a second replacement", async () => {
    const h = await open({
      turns: [{ steps: [text("a")] }],
      relaunch: { turns: [{ steps: [text("b")] }] },
    });
    await turn(h.opened, "one");
    h.fake.crash();
    await tick();
    expect(await turn(h.opened, "two")).toMatchObject({ output: "b" });
    expect(h.fake.requests).toHaveLength(2);
    h.fake.crash();
    await tick();
    // A turn and a configure need the replacement's replacement together: the slot the first
    // reconnect left behind must have been cleared, or neither would ever be opened.
    const fromTurn = turn(h.opened, "three").catch((err: unknown) => err);
    const fromConfigure = configureOf(h.opened)({ model: "sonnet" }).catch((err: unknown) => err);
    const [result] = await Promise.all([fromTurn, fromConfigure]);
    expect(result).toMatchObject({ output: "b" });
    expect(h.fake.requests).toHaveLength(3);
  });
});

describe("close while a reconnect is in flight (US-005)", () => {
  test("AC-10/AC-11: close waits for the held initialize, then closes the replacement", async () => {
    const gate = Promise.withResolvers<void>();
    const h = await open({
      turns: [{ steps: [text("a")] }],
      relaunch: { initializeGate: gate.promise, turns: [{ steps: [text("back")] }] },
    });
    await turn(h.opened, "one");
    h.fake.crash();
    await tick();
    const second = turn(h.opened, "two").catch((err: unknown) => err);
    await waitForCondition(() => h.fake.callsTo("initialize").length === 2, 2_000);
    const closing = h.opened.close();
    // AC-10: the replacement's initialize is held, so close has not resolved.
    expect(await settlesWithin(closing)).toBe(false);
    gate.resolve();
    await closing;
    // AC-11: close resolved after terminating the replacement it waited for.
    expect(h.fake.requests).toHaveLength(2);
    expect(h.fake.terminations()).toBe(1);
    await second;
  });

  test("AC-12: close with an aborted open signal resolves only once the killed replacement has exited", async () => {
    const gate = Promise.withResolvers<void>();
    const held = heldExitLaunch();
    held.hold(1);
    const h = await open(
      { turns: [{ steps: [text("a")] }], relaunch: { initializeGate: gate.promise } },
      { wrapLaunch: (inner) => held.wrap(inner) },
    );
    await turn(h.opened, "one");
    h.fake.crash();
    await tick();
    const second = turn(h.opened, "two").catch((err: unknown) => err);
    await waitForCondition(() => h.fake.callsTo("initialize").length === 2, 2_000);
    const closing = h.opened.close();
    await tick();
    h.abortOpen();
    // The half-started replacement is killed; only its exit is still held.
    await waitForCondition(() => h.fake.kills() === 2, 2_000);
    expect(await settlesWithin(closing)).toBe(false);
    held.release(1);
    await closing;
    expect(h.fake.requests).toHaveLength(2);
    expect(await second).toMatchObject({ code: "AGENT_SESSION_CLOSED" });
  });
});

describe("a failed final transcript (US-005)", () => {
  test("AC-13/AC-15: a save failure at close is ACP_FINAL_TRANSCRIPT_FAILED, after the process was terminated", async () => {
    const broken = breakableStore();
    const h = await open({}, { store: broken.store });
    let terminationsAtFailure = -1;
    broken.fail("save", () => {
      terminationsAtFailure = h.fake.terminations();
    });
    const error = naxErrorOf(await h.opened.close().catch((err: unknown) => err));
    expect(error.code).toBe("ACP_FINAL_TRANSCRIPT_FAILED");
    expect(error.context?.stage).toBe("acp");
    expect(error.context?.sessionId).toBe("session-1");
    expect(error.context?.cause).toBe(STORE_ERROR);
    // AC-15: terminated once, already, when the store failed.
    expect(terminationsAtFailure).toBe(1);
    expect(h.fake.terminations()).toBe(1);
  });

  test("AC-14/AC-16: a load failure at close is ACP_FINAL_TRANSCRIPT_FAILED, after the process was terminated", async () => {
    const broken = breakableStore();
    const h = await open({}, { store: broken.store });
    let terminationsAtFailure = -1;
    broken.fail("load", () => {
      terminationsAtFailure = h.fake.terminations();
    });
    const error = naxErrorOf(await h.opened.close().catch((err: unknown) => err));
    expect(error.code).toBe("ACP_FINAL_TRANSCRIPT_FAILED");
    expect(error.context?.cause).toBe(STORE_ERROR);
    expect(terminationsAtFailure).toBe(1);
    expect(h.fake.terminations()).toBe(1);
  });
});
