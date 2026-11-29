/**
 * US-001 (issue item 7): the interaction handler owns a close.
 *
 * The abandon race exists so a tool that ignores its signal never hangs the
 * turn (`raceAbort`), which means a write can still land after the session's
 * `close()` resolved. This handler's `close()` therefore does two things: it
 * aborts a close signal joined into every coding-tool and embedder-tool request
 * (so nothing new is admitted), and it waits — for at most
 * `MAX_CANCEL_GRACE_MS`, the existing ceiling a tool may take after its turn
 * aborts — for the *underlying* work of every call it already admitted.
 *
 * Every case here is virtual: the held work is a promise the test settles by
 * hand and the bound runs on `deps.timers` (a fake clock), so no case waits on
 * wall time.
 */
import { describe, expect, test } from "bun:test";
import type { EmbedderTool, EmbedderToolContext, EmbedderToolResult, SessionEventBody } from "@nathapp/nax-agent";
import { type AgentLogger, setAgentLogger } from "#src/infra/index";
import { NaxError } from "#src/infra/nax-error";
import type { AdapterInteraction } from "#src/session/interaction-handler";
import { createPendingAskTable } from "#src/session/pending-asks";
import { createSessionAskPort } from "#src/session/session-ask-port";
import type { ApprovalRequest, SessionAskPort } from "#src/session/session-backend";
import {
  createSessionInteractionHandler,
  MAX_CANCEL_GRACE_MS,
  type SessionInteractionDeps,
  type SessionInteractionHandler,
} from "#src/session/session-interaction";
import type { CodingToolOutcome, CodingToolRuntime, ToolCallContext } from "#src/tools/runtime";
import {
  assertDefined,
  assertNaxError,
  type FakeClock,
  type LogCall,
  type MockLogger,
  makeFakeClock,
  makeLogger,
} from "#test/helpers/index";

const SESSION_ID = "s-close";
const IDLE = new AbortController().signal;
const ABANDONED_READ = 'Tool "Read" was abandoned: the turn ended';

/** A promise the test settles by hand: "the tool is still running". */
interface Held<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

function held<T>(): Held<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The handler's timer seam on a fake clock, counting the handles it armed. */
function closeTimers(clock: FakeClock): {
  readonly timers: NonNullable<SessionInteractionDeps["timers"]>;
  readonly armed: () => number;
} {
  let armed = 0;
  return {
    timers: {
      setTimeout: (fn, ms) => {
        armed += 1;
        return clock.setTimeout(fn, ms);
      },
      // The seam keeps the handle opaque; the fake clock's ids are numbers.
      clearTimeout: (id) => {
        if (typeof id === "number") clock.clearTimeout(id);
      },
    },
    armed: () => armed,
  };
}

interface HarnessOptions {
  readonly callTool?: (context: ToolCallContext | undefined) => Promise<CodingToolOutcome>;
  readonly tools?: readonly EmbedderTool[];
  readonly asks?: SessionAskPort;
  /** The turn's signal; a never-aborting one (between turns) by default. */
  readonly turn?: AbortSignal;
}

interface Harness {
  readonly handler: SessionInteractionHandler;
  readonly clock: FakeClock;
  /** How many timer handles the handler armed. */
  readonly armed: () => number;
  /** Every ToolCallContext the runtime received, in call order. */
  readonly contexts: ToolCallContext[];
  readonly calls: () => number;
}

function makeHandler(options: HarnessOptions = {}): Harness {
  const clock = makeFakeClock();
  const { timers, armed } = closeTimers(clock);
  const turn = options.turn ?? IDLE;
  const contexts: ToolCallContext[] = [];
  let calls = 0;
  const runtime: CodingToolRuntime = {
    advertised: () => [],
    callTool(_name, _input, context) {
      calls += 1;
      if (context !== undefined) contexts.push(context);
      // Default: the underlying work never settles on its own.
      return options.callTool?.(context) ?? new Promise<CodingToolOutcome>(() => {});
    },
  };
  const asks =
    options.asks ??
    createSessionAskPort({
      table: createPendingAskTable(30_000),
      emit: () => {},
      turn: () => ({ turnId: "turn-1", signal: turn }),
    });
  const deps: SessionInteractionDeps = {
    sessionId: SESSION_ID,
    runtime,
    embedderTools: new Map((options.tools ?? []).map((tool) => [tool.name, tool])),
    asks,
    turnSignal: () => turn,
    setCurrentCallId: () => {},
    timers,
  };
  return { handler: createSessionInteractionHandler(deps), clock, armed, contexts, calls: () => calls };
}

function codingTool(
  name: string,
  input: Record<string, unknown> = {},
): Extract<AdapterInteraction, { kind: "coding-tool" }> {
  return { kind: "coding-tool", name, input, toolCallId: "call-1" };
}

async function thrown(promise: Promise<unknown>): Promise<NaxError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof NaxError) return err;
    throw err;
  }
  throw new Error("expected a NaxError");
}

/** Whether `pending` has settled, without consuming its value or its rejection. */
function track(pending: Promise<unknown>): { readonly done: () => boolean } {
  let settled = false;
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return { done: () => settled };
}

/** Lets queued promises and macrotasks run, so a settlement has happened. */
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Starts a call whose own outcome no case asserts on. */
function start(handler: SessionInteractionHandler, request: AdapterInteraction): void {
  void handler.onInteraction(request).catch(() => {});
}

/** An embedder tool whose `run` the test holds; it ignores its signal. */
function embedderTool(options: {
  readonly gate: Promise<EmbedderToolResult>;
  readonly runs: EmbedderToolContext[];
  readonly approval?: "never" | "always";
}): EmbedderTool {
  return {
    name: "acme__put",
    description: "a long put",
    inputSchema: { type: "object" },
    approval: options.approval ?? "never",
    run(_input, ctx) {
      options.runs.push(ctx);
      return options.gate;
    },
  };
}

/** The session ask port with its approvals recorded. */
function recordingAsks(inner: SessionAskPort, approvals: ApprovalRequest[]): SessionAskPort {
  return {
    requestApproval(req) {
      approvals.push(req);
      return inner.requestApproval(req);
    },
    recordAutoDecision: (req, decision) => inner.recordAutoDecision(req, decision),
    askQuestion: (text, opts) => inner.askQuestion(text, opts),
    noteQuestion: (text) => inner.noteQuestion(text),
  };
}

/** Records everything the handler logs, and puts the slot back afterwards. */
async function withRecordingLogger(fn: (logger: MockLogger) => Promise<void>): Promise<void> {
  const logger = makeLogger();
  setAgentLogger(logger);
  try {
    await fn(logger);
  } finally {
    setAgentLogger(null);
  }
}

function warnsOf(logger: MockLogger): LogCall[] {
  return logger.calls.filter((call) => call.level === "warn");
}

describe("createSessionInteractionHandler close (US-001)", () => {
  test("AC-1: close waits for an abandoned coding call's work, then resolves", async () => {
    const work = held<CodingToolOutcome>();
    const h = makeHandler({ callTool: () => work.promise });
    const turn = new AbortController();
    const pending = h.handler.onInteraction({ ...codingTool("Read"), signal: turn.signal });
    turn.abort(new NaxError("cancelled", "AGENT_SESSION_CANCELLED", { stage: "agent-session" }));
    expect((await thrown(pending)).message).toContain(ABANDONED_READ);

    const closing = h.handler.close();
    const settled = track(closing);
    await tick();
    expect(settled.done()).toBe(false);

    work.resolve({ kind: "ok", content: "late" });
    await closing;
    expect(settled.done()).toBe(true);
  });

  test("AC-2: close waits for an abandoned embedder run, then resolves", async () => {
    const gate = held<EmbedderToolResult>();
    const runs: EmbedderToolContext[] = [];
    const h = makeHandler({ tools: [embedderTool({ gate: gate.promise, runs })] });
    const turn = new AbortController();
    const pending = h.handler.onInteraction({ ...codingTool("acme__put"), signal: turn.signal });
    await tick();
    expect(runs).toHaveLength(1);
    turn.abort(new NaxError("cancelled", "AGENT_SESSION_CANCELLED", { stage: "agent-session" }));
    expect((await thrown(pending)).message).toContain('Tool "acme__put" was abandoned');

    const closing = h.handler.close();
    const settled = track(closing);
    await tick();
    expect(settled.done()).toBe(false);

    gate.resolve({ content: "late" });
    await closing;
    expect(settled.done()).toBe(true);
  });

  test("AC-3: close is pending immediately before MAX_CANCEL_GRACE_MS and resolves at it", async () => {
    const h = makeHandler();
    start(h.handler, codingTool("Read"));

    const closing = h.handler.close();
    const settled = track(closing);
    await h.clock.advance(MAX_CANCEL_GRACE_MS - 1);
    expect(settled.done()).toBe(false);
    await h.clock.advance(1);
    expect(settled.done()).toBe(true);
    await closing;
  });

  test("AC-3: a throwing embedder logger still finishes the bound and resolves close", async () => {
    const throwing: AgentLogger = {
      error: () => {},
      warn: () => {
        throw new Error("logger on fire");
      },
      info: () => {},
      debug: () => {},
    };
    setAgentLogger(throwing);
    try {
      const h = makeHandler();
      start(h.handler, codingTool("Write"));

      const closing = h.handler.close();
      // The warn runs inside the bound's timer callback, so a throw there would
      // both leave close pending forever and escape the timer — which makes
      // this advance reject instead of the promise below resolving.
      await h.clock.advance(MAX_CANCEL_GRACE_MS);
      await expect(closing).resolves.toBeUndefined();
      expect(h.clock.pending()).toBe(0);
    } finally {
      setAgentLogger(null);
    }
  });

  test("AC-4: the bound logs one warn with the session id and the tool still running", async () => {
    await withRecordingLogger(async (logger) => {
      const h = makeHandler();
      start(h.handler, codingTool("Write"));

      const closing = h.handler.close();
      await h.clock.advance(MAX_CANCEL_GRACE_MS);
      await closing;

      const warns = warnsOf(logger);
      expect(warns).toHaveLength(1);
      expect(warns[0]?.stage).toBe("session");
      expect(warns[0]?.data).toMatchObject({ sessionId: SESSION_ID, tools: ["Write"] });
    });
  });

  test("AC-5: the bound names only the calls that are still running", async () => {
    await withRecordingLogger(async (logger) => {
      const first = held<CodingToolOutcome>();
      const second = held<CodingToolOutcome>();
      const works = [first.promise, second.promise];
      const h = makeHandler({
        callTool: () => works.shift() ?? new Promise<CodingToolOutcome>(() => {}),
      });
      start(h.handler, codingTool("Read"));
      start(h.handler, codingTool("Write"));

      const closing = h.handler.close();
      // One settles well inside the bound, so only the other is still running.
      first.resolve({ kind: "ok", content: "done" });
      await tick();
      await h.clock.advance(MAX_CANCEL_GRACE_MS);
      await closing;

      const warns = warnsOf(logger);
      expect(warns).toHaveLength(1);
      expect(warns[0]?.data).toMatchObject({ tools: ["Write"] });
    });
  });

  test("AC-6: a close that drains leaves no timer armed", async () => {
    const work = held<CodingToolOutcome>();
    const h = makeHandler({ callTool: () => work.promise });
    start(h.handler, codingTool("Read"));

    const closing = h.handler.close();
    expect(h.armed()).toBe(1);
    work.resolve({ kind: "ok", content: "done" });
    await closing;

    expect(h.clock.pending()).toBe(0);
  });

  test("AC-7: close with no admitted call arms no timer", async () => {
    const h = makeHandler();
    await h.handler.close();
    expect(h.armed()).toBe(0);
    expect(h.clock.pending()).toBe(0);
  });

  test("AC-8: an admitted call's signal is aborted with a NaxError code AGENT_SESSION_CLOSED", async () => {
    const work = held<CodingToolOutcome>();
    // Between turns: the turn signal never aborts, so only close can abort this.
    const h = makeHandler({ callTool: () => work.promise });
    start(h.handler, codingTool("Read"));

    const closing = h.handler.close();
    const signal = h.contexts[0]?.signal;
    expect(signal?.aborted).toBe(true);
    const reason: unknown = signal?.reason;
    assertNaxError(reason);
    expect(reason.code).toBe("AGENT_SESSION_CLOSED");

    await h.clock.advance(MAX_CANCEL_GRACE_MS);
    await closing;
  });

  test("AC-9: a coding-tool request after close never reaches the runtime", async () => {
    const h = makeHandler();
    await h.handler.close();

    await thrown(h.handler.onInteraction(codingTool("Read")));

    expect(h.calls()).toBe(0);
  });

  test("AC-10: a coding-tool request after close ends with the abandoned-tool error", async () => {
    const h = makeHandler();
    await h.handler.close();

    const err = await thrown(h.handler.onInteraction(codingTool("Read")));

    expect(err.message).toContain(ABANDONED_READ);
    expect(err.message).toContain("AGENT_SESSION_CLOSED");
  });

  test("AC-11: an embedder-tool request after close never runs the tool", async () => {
    const runs: EmbedderToolContext[] = [];
    const h = makeHandler({ tools: [embedderTool({ gate: held<EmbedderToolResult>().promise, runs })] });
    await h.handler.close();

    await thrown(h.handler.onInteraction(codingTool("acme__put")));

    expect(runs).toHaveLength(0);
  });

  test("AC-12: an approval: always request after close asks for no approval", async () => {
    const runs: EmbedderToolContext[] = [];
    const approvals: ApprovalRequest[] = [];
    const inner = createSessionAskPort({
      table: createPendingAskTable(30_000),
      emit: () => {},
      turn: () => ({ turnId: "turn-1", signal: IDLE }),
    });
    const h = makeHandler({
      tools: [embedderTool({ gate: held<EmbedderToolResult>().promise, runs, approval: "always" })],
      asks: recordingAsks(inner, approvals),
    });
    await h.handler.close();

    await thrown(h.handler.onInteraction(codingTool("acme__put")));

    expect(approvals).toHaveLength(0);
    expect(runs).toHaveLength(0);
  });

  test("AC-13: an embedder-tool request after close ends with the abandoned outcome", async () => {
    const runs: EmbedderToolContext[] = [];
    const h = makeHandler({ tools: [embedderTool({ gate: held<EmbedderToolResult>().promise, runs })] });
    await h.handler.close();

    const err = await thrown(h.handler.onInteraction(codingTool("acme__put")));

    expect(err.message).toContain('Tool "acme__put" was abandoned');
    expect(err.message).toContain("AGENT_SESSION_CLOSED");
  });

  test("AC-14: close aborts the signal an in-flight approval received", async () => {
    const turn = new AbortController();
    const approvals: ApprovalRequest[] = [];
    const inner = createSessionAskPort({
      table: createPendingAskTable(30_000),
      emit: () => {},
      turn: () => ({ turnId: "turn-1", signal: turn.signal }),
    });
    const h = makeHandler({
      tools: [embedderTool({ gate: held<EmbedderToolResult>().promise, runs: [], approval: "always" })],
      asks: recordingAsks(inner, approvals),
      turn: turn.signal,
    });
    start(h.handler, codingTool("acme__put"));
    await tick();
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.signal?.aborted).toBe(false);

    await h.handler.close();

    expect(approvals[0]?.signal?.aborted).toBe(true);
  });

  test("AC-15: an approval answered allow after close never runs the tool", async () => {
    const turn = new AbortController();
    const runs: EmbedderToolContext[] = [];
    const events: SessionEventBody[] = [];
    const table = createPendingAskTable(30_000);
    const inner = createSessionAskPort({
      table,
      emit: (body) => events.push(body),
      turn: () => ({ turnId: "turn-1", signal: turn.signal }),
    });
    const h = makeHandler({
      tools: [embedderTool({ gate: held<EmbedderToolResult>().promise, runs, approval: "always" })],
      asks: inner,
      turn: turn.signal,
    });
    start(h.handler, codingTool("acme__put"));
    await tick();
    const [requestId] = events.flatMap((event) => (event.type === "approval_requested" ? [event.requestId] : []));
    assertDefined(requestId, "the approval requestId");

    await h.handler.close();

    expect(table.answer(requestId, { decision: "allow" })).toBe("cancelled");
    expect(runs).toHaveLength(0);
  });

  test("AC-16: held work that rejects still leaves close resolving", async () => {
    const work = held<CodingToolOutcome>();
    const h = makeHandler({ callTool: () => work.promise });
    // Caught here, not after close: the rejection is the case's *setup*, and an
    // unobserved rejection at that moment is reported by the runtime.
    const pending = h.handler.onInteraction(codingTool("Read")).catch((err: unknown) => err);

    const closing = h.handler.close();
    work.reject(new Error("disk on fire"));

    await expect(closing).resolves.toBeUndefined();
    const outcome = await pending;
    assertNaxError(outcome);
    expect(outcome.message).toContain(ABANDONED_READ);
    expect(h.clock.pending()).toBe(0);
  });

  test("AC-17: repeated close calls return the same promise", async () => {
    const work = held<CodingToolOutcome>();
    const h = makeHandler({ callTool: () => work.promise });
    start(h.handler, codingTool("Read"));

    const first = h.handler.close();
    expect(h.handler.close()).toBe(first);

    work.resolve({ kind: "ok", content: "done" });
    await first;
    expect(h.handler.close()).toBe(first);
  });

  test("AC-18: close with no admitted call resolves", async () => {
    const h = makeHandler();
    await expect(h.handler.close()).resolves.toBeUndefined();
  });
});
