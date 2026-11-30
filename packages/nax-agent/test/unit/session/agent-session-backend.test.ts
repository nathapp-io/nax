import { afterEach, describe, expect, test } from "bun:test";
import {
  type AgentSession,
  type AgentSessionAdapter,
  AgentSessionError,
  attachTurnSpend,
  type BackendInfo,
  type BackendOpenContext,
  type CreateAgentSessionOptions,
  createAgentSession,
  nativeBackend,
  type OpenedBackend,
  resumeAgentSession,
  type SandboxState,
  type SendTurnOpts,
  type SessionBackend,
  type SessionEvent,
} from "@nathapp/nax-agent";
import { NaxError } from "#src/infra/nax-error";
import { createMemoryTranscriptStore } from "#src/native/session/memory-transcript-store";
import { _agentSessionDeps } from "#src/session/agent-session-deps";
import { collect, eventsOf, MODEL, reader, resetScriptedProvider, turnEndOf } from "#test/helpers/agent-session";
import { assertNaxError } from "#test/helpers/index";

afterEach(resetScriptedProvider);

interface StubState {
  opened: BackendOpenContext[];
  closes: number;
  adapterCloseThrows: boolean;
}

function stubBackend(kind: string, state: StubState, info: Partial<BackendInfo> = {}): SessionBackend {
  return {
    kind,
    async open(ctx) {
      state.opened.push(ctx);
      const adapter: AgentSessionAdapter = {
        openSession: async () => ({ id: "h", agentName: "stub" }),
        sendTurn: async () => ({
          output: "pong",
          tokenUsage: { inputTokens: 1, outputTokens: 1 },
          estimatedCostUsd: 0,
          costSource: "unpriced",
          internalRoundTrips: 1,
        }),
        closeSession: async () => {
          if (state.adapterCloseThrows) throw new Error("adapter close failed");
        },
      };
      const opened: OpenedBackend = {
        adapter,
        handle: { id: "h", agentName: "stub" },
        info: { kind, capabilities: { resume: true }, ...info },
        turnOpts: () => ({ interactionHandler: { onInteraction: async () => null } }),
        close: async () => {
          state.closes += 1;
        },
      };
      return opened;
    },
  };
}

function fresh(): StubState {
  return { opened: [], closes: 0, adapterCloseThrows: false };
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<NaxError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assertNaxError(caught);
  expect(caught.code).toBe(code);
  return caught;
}

describe("agent session: backend seam", () => {
  test("a stub backend drives a turn; backend info is public; turn_end carries costSource", async () => {
    const state = fresh();
    const session = await createAgentSession({
      backend: stubBackend("acp:fake", state),
      profile: "none",
      transcriptStore: createMemoryTranscriptStore(),
    });
    expect(session.backend).toEqual({ kind: "acp:fake", capabilities: { resume: true } });
    expect(Object.isFrozen(session.backend)).toBe(true);
    expect(Object.isFrozen(session.backend.capabilities)).toBe(true);
    const end = turnEndOf(await collect(session.send("ping")));
    expect(end).toMatchObject({ status: "completed", output: "pong", costSource: "unpriced" });
    expect(state.opened[0]?.workdir).toBeString();
    await session.close();
  });

  test("a backend-supplied sandbox is copied through frozen, its network array included", async () => {
    const network = ["registry.npmjs.org"];
    const sandbox: SandboxState = { kind: "available", backend: "srt", network };
    const session = await createAgentSession({
      backend: stubBackend("native", fresh(), { sandbox }),
      profile: "none",
      transcriptStore: createMemoryTranscriptStore(),
    });
    const reported = session.backend.sandbox;
    expect(reported).toEqual(sandbox);
    expect(Object.isFrozen(reported)).toBe(true);
    if (reported?.kind !== "available") throw new Error("expected the available sandbox state");
    // The freeze is deep enough to cover what an embedder could otherwise edit
    // under a frozen record: the `network` list an `available` state carries.
    expect(Object.isFrozen(reported.network)).toBe(true);
    // ...and the report is a COPY: editing the backend's own record cannot
    // rewrite what the session reports its commands ran under.
    network.push("evil.example");
    expect(reported.network).toEqual(["registry.npmjs.org"]);
    await session.close();
  });

  test("close aborts openSignal and closes the backend once, even when the adapter close throws", async () => {
    const state = fresh();
    state.adapterCloseThrows = true;
    const session = await createAgentSession({
      backend: stubBackend("acp:fake", state),
      profile: "none",
      transcriptStore: createMemoryTranscriptStore(),
    });
    await session.close().catch(() => undefined);
    await session.close().catch(() => undefined);
    expect(state.opened[0]?.openSignal.aborted).toBe(true);
    expect(state.closes).toBe(1);
  });

  test("a native-only option at the top level is refused by name", async () => {
    const options = {
      backend: nativeBackend({ model: MODEL }),
      profile: "none" as const,
      transcriptStore: createMemoryTranscriptStore(),
    };
    // Object.assign adds a key the type does not declare: the runtime shape is what this test pins.
    Object.assign(options, { model: MODEL });
    await rejectsWith(createAgentSession(options), "AGENT_SESSION_INVALID_OPTIONS");
  });

  test("backend must be a SessionBackend", async () => {
    const backend: SessionBackend = nativeBackend({ model: MODEL });
    // Object.assign lets a non-backend slip past the type, for the runtime validator to refuse.
    Object.assign(backend, { open: undefined });
    await rejectsWith(
      createAgentSession({ backend, profile: "none", transcriptStore: createMemoryTranscriptStore() }),
      "AGENT_SESSION_INVALID_OPTIONS",
    );
  });

  test('a non-object backend (the primitive "native") is refused', async () => {
    const options = {
      backend: nativeBackend({ model: MODEL }),
      profile: "none" as const,
      transcriptStore: createMemoryTranscriptStore(),
    };
    // Object.assign swaps in a primitive the type does not declare: the runtime shape is what this test pins.
    Object.assign(options, { backend: "native" });
    await rejectsWith(createAgentSession(options), "AGENT_SESSION_INVALID_OPTIONS");
  });

  test("a backend with an empty kind is refused", async () => {
    const backend: SessionBackend = {
      kind: "",
      open: async () => {
        throw new Error("unreachable: validation must reject before open");
      },
    };
    await rejectsWith(
      createAgentSession({ backend, profile: "none", transcriptStore: createMemoryTranscriptStore() }),
      "AGENT_SESSION_INVALID_OPTIONS",
    );
  });

  test("a 0.2.0 document (no backend) resumes with the native backend kind only", async () => {
    const store = createMemoryTranscriptStore();
    await store.save("old", { savedAt: new Date(0).toISOString(), messages: [] });
    const err = await rejectsWith(
      resumeAgentSession("old", { backend: stubBackend("acp:fake", fresh()), profile: "none", transcriptStore: store }),
      "AGENT_SESSION_BACKEND_MISMATCH",
    );
    expect(err).toBeDefined();
    const state = fresh();
    const session = await resumeAgentSession("old", {
      backend: stubBackend("native", state),
      profile: "none",
      transcriptStore: store,
    });
    expect(state.opened[0]?.resume?.doc.messages).toEqual([]);
    await session.close();
  });

  test("a document written by one backend kind is refused by another before open", async () => {
    const store = createMemoryTranscriptStore();
    await store.save("s", { savedAt: new Date(0).toISOString(), messages: [], backend: "acp:claude" });
    const state = fresh();
    await rejectsWith(
      resumeAgentSession("s", { backend: stubBackend("native", state), profile: "none", transcriptStore: store }),
      "AGENT_SESSION_BACKEND_MISMATCH",
    );
    expect(state.opened).toEqual([]);
  });
});

describe("choiceAnswers: the port the backend is opened with (US-001)", () => {
  /** createAgentSession's shared options for a capturing stub backend. */
  function optionsFor(state: StubState, choiceAnswers?: "structured" | "text"): CreateAgentSessionOptions {
    return {
      backend: stubBackend("acp:fake", state),
      profile: "none",
      transcriptStore: createMemoryTranscriptStore(),
      ...(choiceAnswers === undefined ? {} : { choiceAnswers }),
    };
  }

  test('AC-4: createAgentSession with choiceAnswers "html" never opens the backend', async () => {
    const state = fresh();
    const options: CreateAgentSessionOptions = optionsFor(state);
    // Object.assign adds a value the type does not declare: the runtime validator is what this pins.
    Object.assign(options, { choiceAnswers: "html" });
    const error = await rejectsWith(createAgentSession(options), "AGENT_SESSION_INVALID_OPTIONS");
    expect(error).toBeInstanceOf(AgentSessionError);
    // Named, not merely rejected as an unknown key: that is the refusal this test is about.
    expect(error.context).toMatchObject({ path: "choiceAnswers" });
    expect(state.opened).toEqual([]);
  });

  test('AC-5: resumeAgentSession with choiceAnswers "html" is refused by name', async () => {
    const store = createMemoryTranscriptStore();
    await store.save("s", { savedAt: new Date(0).toISOString(), messages: [] });
    const options: CreateAgentSessionOptions = {
      backend: stubBackend("native", fresh()),
      profile: "none",
      transcriptStore: store,
    };
    Object.assign(options, { choiceAnswers: "html" });
    const error = await rejectsWith(resumeAgentSession("s", options), "AGENT_SESSION_INVALID_OPTIONS");
    expect(error).toBeInstanceOf(AgentSessionError);
    expect(error.context).toMatchObject({ path: "choiceAnswers" });
  });

  test('AC-6: resumeAgentSession with choiceAnswers "html" never opens the backend', async () => {
    const store = createMemoryTranscriptStore();
    await store.save("s", { savedAt: new Date(0).toISOString(), messages: [] });
    const state = fresh();
    const options: CreateAgentSessionOptions = {
      backend: stubBackend("native", state),
      profile: "none",
      transcriptStore: store,
    };
    // Object.assign adds a value the type does not declare: the runtime validator is what this pins.
    Object.assign(options, { choiceAnswers: "html" });
    const error = await rejectsWith(resumeAgentSession("s", options), "AGENT_SESSION_INVALID_OPTIONS");
    expect(error).toBeInstanceOf(AgentSessionError);
    expect(error.context).toMatchObject({ path: "choiceAnswers" });
    expect(state.opened).toEqual([]);
  });

  test('AC-7: choiceAnswers "text" opens the backend with no askChoices', async () => {
    const state = fresh();
    const session = await createAgentSession(optionsFor(state, "text"));
    expect(state.opened[0]?.asks.askChoices).toBeUndefined();
    await session.close();
  });

  test('AC-8: choiceAnswers "text" keeps asks.askQuestion a function', async () => {
    const state = fresh();
    const session = await createAgentSession(optionsFor(state, "text"));
    expect(typeof state.opened[0]?.asks.askQuestion).toBe("function");
    await session.close();
  });

  test('AC-9: choiceAnswers "text" keeps asks.requestApproval a function', async () => {
    const state = fresh();
    const session = await createAgentSession(optionsFor(state, "text"));
    expect(typeof state.opened[0]?.asks.requestApproval).toBe("function");
    await session.close();
  });

  test('AC-10: choiceAnswers "text" keeps asks.recordAutoDecision a function', async () => {
    const state = fresh();
    const session = await createAgentSession(optionsFor(state, "text"));
    expect(typeof state.opened[0]?.asks.recordAutoDecision).toBe("function");
    await session.close();
  });

  test('AC-11: choiceAnswers "text" keeps asks.noteQuestion a function', async () => {
    const state = fresh();
    const session = await createAgentSession(optionsFor(state, "text"));
    expect(typeof state.opened[0]?.asks.noteQuestion).toBe("function");
    await session.close();
  });

  test("AC-12: with no choiceAnswers the port keeps askChoices", async () => {
    const state = fresh();
    const session = await createAgentSession(optionsFor(state));
    expect(typeof state.opened[0]?.asks.askChoices).toBe("function");
    await session.close();
  });

  test('AC-13: choiceAnswers "structured" keeps askChoices', async () => {
    const state = fresh();
    const session = await createAgentSession(optionsFor(state, "structured"));
    expect(typeof state.opened[0]?.asks.askChoices).toBe("function");
    await session.close();
  });

  test('AC-14: a resume with choiceAnswers "text" opens the backend with no askChoices', async () => {
    const store = createMemoryTranscriptStore();
    await store.save("s", { savedAt: new Date(0).toISOString(), messages: [] });
    const state = fresh();
    const session = await resumeAgentSession("s", {
      backend: stubBackend("native", state),
      profile: "none",
      transcriptStore: store,
      choiceAnswers: "text",
    });
    expect(state.opened[0]?.asks.askChoices).toBeUndefined();
    await session.close();
  });

  test("AC-15: the option is not stored, so a resume without it keeps askChoices", async () => {
    const store = createMemoryTranscriptStore();
    const created = fresh();
    const first = await createAgentSession({
      backend: stubBackend("native", created),
      profile: "none",
      transcriptStore: store,
      sessionId: "kept",
      choiceAnswers: "text",
    });
    expect(created.opened[0]?.asks.askChoices).toBeUndefined();
    await collect(first.send("ping"));
    await first.close();
    expect(await store.load("kept")).not.toBeNull();

    const resumed = fresh();
    const second = await resumeAgentSession("kept", {
      backend: stubBackend("native", resumed),
      profile: "none",
      transcriptStore: store,
    });
    expect(typeof resumed.opened[0]?.asks.askChoices).toBe("function");
    await second.close();
  });

  test('AC-16/AC-17: a text-mode turn\'s askQuestion emits a question "2" answers', async () => {
    const answers: (string | null)[] = [];
    const session = await createAgentSession({
      backend: questionBackend(answers),
      profile: "none",
      transcriptStore: createMemoryTranscriptStore(),
      choiceAnswers: "text",
    });
    const events = reader(session.send("go"));
    const [question] = eventsOf(await events.until("question"), "question");
    expect(question?.text).toBe("Pick one");
    expect(session.answer(question?.requestId ?? "", { text: "2" })).toBe("accepted");
    const rest = await events.rest();
    expect(answers).toEqual(["2"]);
    expect(turnEndOf(rest).output).toBe("2");
    await session.close();
  });
});

/**
 * A backend whose turn asks one question through the port it was opened with,
 * and whose output is that question's answer: the text-only host's whole path.
 */
function questionBackend(answers: (string | null)[]): SessionBackend {
  return {
    kind: "acp:fake",
    async open(ctx) {
      const handle = { id: "h", agentName: "stub" };
      return {
        adapter: {
          openSession: async () => handle,
          sendTurn: async () => {
            const answer = await ctx.asks.askQuestion("Pick one");
            answers.push(answer);
            return {
              output: answer ?? "",
              tokenUsage: { inputTokens: 1, outputTokens: 1 },
              estimatedCostUsd: 0,
              internalRoundTrips: 1,
            };
          },
          closeSession: async () => {},
        },
        handle,
        info: { kind: "acp:fake", capabilities: {} },
        turnOpts: () => ({ interactionHandler: { onInteraction: async () => null } }),
        close: async () => {},
      };
    },
  };
}

const FAILED_SPEND = {
  tokenUsage: { inputTokens: 4, outputTokens: 5 },
  costUsd: 0.0133,
  costSource: "reported",
} as const;

/** A backend whose sendTurn runs `turn`; everything else is inert. */
function turnBackend(turn: (opts: SendTurnOpts) => Promise<never>): SessionBackend {
  return {
    kind: "acp:fake",
    async open() {
      const handle = { id: "h", agentName: "stub" };
      return {
        adapter: {
          openSession: async () => handle,
          sendTurn: (_h, _m, opts) => turn(opts),
          closeSession: async () => {},
        },
        handle,
        info: { kind: "acp:fake", capabilities: {} },
        turnOpts: () => ({ interactionHandler: { onInteraction: async () => null } }),
        close: async () => {},
      };
    },
  };
}

const withSpend = (message: string): Error => {
  const err = new Error(message);
  attachTurnSpend(err, FAILED_SPEND);
  return err;
};

/** Resolves once the turn signal aborts; at once when cancel() already aborted it. */
const abortOf = (opts: SendTurnOpts): Promise<void> =>
  new Promise((resolve) => {
    if (opts.signal?.aborted === true) resolve();
    else opts.signal?.addEventListener("abort", () => resolve(), { once: true });
  });

async function sessionOn(
  turn: (opts: SendTurnOpts) => Promise<never>,
  turnTimeoutSeconds?: number | "none",
): Promise<AgentSession> {
  return createAgentSession({
    backend: turnBackend(turn),
    profile: "none",
    transcriptStore: createMemoryTranscriptStore(),
    ...(turnTimeoutSeconds === undefined ? {} : { turnTimeoutSeconds }),
  });
}

describe("turn_end keeps a failed turn's attached spend (#2367)", () => {
  const realSetTimeout = _agentSessionDeps.setTimeout;
  afterEach(() => {
    _agentSessionDeps.setTimeout = realSetTimeout;
  });

  test("errored: usage, cost and costSource come from the attached spend; the error code is kept", async () => {
    const session = await sessionOn(async () => {
      const err = new NaxError("stopped", "ACP_STOP_CANCELLED", { stage: "acp" });
      attachTurnSpend(err, FAILED_SPEND);
      throw err;
    });
    expect(turnEndOf(await collect(session.send("go")))).toMatchObject({
      status: "errored",
      error: { code: "ACP_STOP_CANCELLED" },
      usage: { inputTokens: 4, outputTokens: 5 },
      costUsd: 0.0133,
      costSource: "reported",
    });
    await session.close();
  });

  test("cancelled: the spend survives a cancel", async () => {
    const session = await sessionOn(async (opts) => {
      await abortOf(opts);
      throw withSpend("aborted");
    });
    const events: SessionEvent[] = [];
    for await (const event of session.send("go")) {
      events.push(event);
      if (event.type === "turn_start") session.cancel();
    }
    expect(turnEndOf(events)).toMatchObject({ status: "cancelled", costUsd: 0.0133, costSource: "reported" });
    await session.close();
  });

  test("timed_out: the spend survives the turn deadline", async () => {
    _agentSessionDeps.setTimeout = (fn: () => void) => realSetTimeout(fn, 5);
    const session = await sessionOn(async (opts) => {
      await abortOf(opts);
      throw withSpend("deadline");
    }, 1);
    expect(turnEndOf(await collect(session.send("go")))).toMatchObject({
      status: "timed_out",
      usage: { inputTokens: 4, outputTokens: 5 },
      costUsd: 0.0133,
      costSource: "reported",
    });
    await session.close();
  });

  test("an unpriced failed turn says so", async () => {
    const session = await sessionOn(async () => {
      const err = new Error("x");
      attachTurnSpend(err, { tokenUsage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0, costSource: "unpriced" });
      throw err;
    });
    expect(turnEndOf(await collect(session.send("go")))).toMatchObject({ costUsd: 0, costSource: "unpriced" });
    await session.close();
  });

  test("no attached spend: zero usage and no costSource, as before", async () => {
    const session = await sessionOn(async () => {
      throw new Error("plain");
    });
    const end = turnEndOf(await collect(session.send("go")));
    expect(end).toMatchObject({ status: "errored", costUsd: 0, usage: { inputTokens: 0, outputTokens: 0 } });
    expect("costSource" in end).toBe(false);
    await session.close();
  });
});

describe('turnTimeoutSeconds "none": a turn with no deadline (#2962)', () => {
  const realSetTimeout = _agentSessionDeps.setTimeout;
  afterEach(() => {
    _agentSessionDeps.setTimeout = realSetTimeout;
  });

  test("no deadline timer is armed for the turn, and the backend is told so", async () => {
    const armed: number[] = [];
    _agentSessionDeps.setTimeout = (fn: () => void, ms: number) => {
      armed.push(ms);
      return realSetTimeout(fn, ms);
    };
    let opened: BackendOpenContext | undefined;
    const backend: SessionBackend = {
      kind: "acp:fake",
      async open(ctx) {
        opened = ctx;
        const inner = await turnBackend(async () => {
          throw new Error("done");
        }).open(ctx);
        return inner;
      },
    };
    const session = await createAgentSession({
      backend,
      profile: "none",
      transcriptStore: createMemoryTranscriptStore(),
      turnTimeoutSeconds: "none",
    });
    await collect(session.send("go"));
    expect(opened?.turnTimeoutSeconds).toBe("none");
    expect(armed).toEqual([]);
    await session.close();
  });

  test("a numeric turnTimeoutSeconds still arms the deadline", async () => {
    const armed: number[] = [];
    _agentSessionDeps.setTimeout = (fn: () => void, ms: number) => {
      armed.push(ms);
      return realSetTimeout(fn, ms);
    };
    const session = await sessionOn(async () => {
      throw new Error("done");
    }, 7);
    await collect(session.send("go"));
    expect(armed).toContain(7000);
    await session.close();
  });
});

describe('turnTimeoutSeconds "none": `!` commands and compaction (#2962)', () => {
  const realSetTimeout = _agentSessionDeps.setTimeout;
  afterEach(() => {
    _agentSessionDeps.setTimeout = realSetTimeout;
  });

  /** A backend with a host command runner and a compactor, so both claim paths can be driven. */
  function commandBackend(): SessionBackend {
    return {
      kind: "acp:fake",
      async open(ctx) {
        const inner = await turnBackend(async () => {
          throw new Error("unused");
        }).open(ctx);
        return {
          ...inner,
          runCommand: async () => ({ content: "ok", isError: false }),
          compact: async () => ({
            compacted: false,
            tokensBefore: 0,
            tokensAfter: 0,
            usage: { inputTokens: 0, outputTokens: 0 },
            costUsd: 0,
          }),
        };
      },
    };
  }

  test.each([
    ["none", []],
    [9, [9000]],
  ] as const)("turnTimeoutSeconds %p arms %p for a command and for compaction", async (seconds, expected) => {
    const armed: number[] = [];
    _agentSessionDeps.setTimeout = (fn: () => void, ms: number) => {
      armed.push(ms);
      return realSetTimeout(fn, ms);
    };
    const session = await createAgentSession({
      backend: commandBackend(),
      profile: "none",
      transcriptStore: createMemoryTranscriptStore(),
      turnTimeoutSeconds: seconds,
    });
    const command = await session.runCommand?.("echo hi", () => {});
    expect(command).toEqual({ content: "ok", isError: false });
    expect(armed).toEqual([...expected]);
    armed.length = 0;
    const compacted = await session.compact?.();
    expect(compacted?.compacted).toBe(false);
    expect(armed).toEqual([...expected]);
    await session.close();
  });
});
