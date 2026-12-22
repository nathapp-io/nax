/**
 * US-001 — a pending native `ask_human` question ends when the turn is cancelled.
 *
 * The ask branch (`runAskHumanCall` / `handleAskHumanCall`) now takes the
 * turn's abort signal: an already-aborted signal asks nobody, an abort while
 * the question is pending ends the wait at once with the cancelled text, and a
 * cancelled question is never an exchange (no budget spent, nothing recorded).
 *
 * The first block pins the batch contract (AC-1..AC-5, AC-19, AC-20) through
 * `runToolBatch`, the second the ask branch itself (AC-6..AC-18), the third the
 * interaction handler's forwarding to the ask port (AC-21..AC-23), and the
 * last the whole loop over a real transcript store (AC-24).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall } from "@nathapp/nax-ai";
import { ASK_HUMAN_TOOL_NAME } from "#src/native/session/ask-human";
import type { TranscriptMessage } from "#src/native/session/compaction";
import { createInvalidCallBudget } from "#src/native/session/handle-invalid-tool-call";
import { createLoopEventRegistry } from "#src/native/session/loop-events/index";
import { createNativeSessionState, type NativeSessionState } from "#src/native/session/session";
import type { ToolResultMessage } from "#src/native/session/tool-result";
import { loadTranscript } from "#src/native/session/transcript-store";
import { runAskHumanCall } from "#src/native/session/turn-ask-human";
import { createTurnEventEmitter } from "#src/native/session/turn-event-emitter";
import { runNativeTurn } from "#src/native/session/turn-loop";
import { runToolBatch, type ToolBatchArgs, type ToolBatchResult } from "#src/native/session/turn-tool-batch";
import type { NativeTurnResponse, TurnDeps } from "#src/native/session/turn-types";
import type { ChoiceQuestion } from "#src/session/choice-questions";
import type {
  AdapterInteraction,
  AdapterInteractionResponse,
  InteractionHandler,
} from "#src/session/interaction-handler";
import type { SessionAskPort } from "#src/session/session-backend";
import { createSessionInteractionHandler } from "#src/session/session-interaction";
import type { SendTurnOpts, SessionHandle } from "#src/session/session-types";
import { compileToolPolicy, createCodingToolRuntime } from "#src/tools/index";
import { seedNativeSession, withTimeout } from "#test/helpers/index";

const CANCELLED = "Not run: the turn was cancelled.";
const NO_OPERATOR = "No human operator is available for this run. Proceed on your best judgement.";
const BUDGET_SPENT = "The human Q&A budget for this turn is spent. Proceed on your best judgement.";

const baseUsage = { inputTokens: 1, outputTokens: 1 };

/** How long a wait that must end "at once" is allowed before the test calls it hung. */
const SETTLE_MS = 1_000;

const handle: SessionHandle = { id: "sess-ask-human-cancel", agentName: "native" };

let dir: string;
let sessionState: NativeSessionState;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nax-ask-human-cancel-"));
  sessionState = seedNativeSession(createNativeSessionState(), handle.id, { transcriptDir: dir });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ── shared harness ───────────────────────────────────────────────────────────

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The one ask_human call every batch harness sends. */
function askCall(id: string, text = "which db?"): ToolCall {
  return { id, name: ASK_HUMAN_TOOL_NAME, input: { text } };
}

function batchArgs(
  over: Partial<ToolBatchArgs> & {
    readonly deps: TurnDeps;
    readonly opts: SendTurnOpts;
    readonly toolCalls: ToolCall[];
  },
): ToolBatchArgs {
  return {
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", toolCalls: [...over.toolCalls] },
    ],
    tools: [],
    codingToolNames: new Set([ASK_HUMAN_TOOL_NAME]),
    roundTrips: 1,
    loopEvents: createLoopEventRegistry(),
    invalidCallBudget: createInvalidCallBudget(),
    spinBreaker: undefined,
    maxInteractions: 5,
    spinWarned: false,
    interactionsSoFar: 0,
    turnEvents: createTurnEventEmitter(undefined),
    ...over,
  };
}

function toolResults(messages: readonly TranscriptMessage[]): ToolResultMessage[] {
  return messages.filter((m): m is ToolResultMessage => m.role === "tool-result");
}

function depsWithoutComplete(signal: AbortSignal | undefined): TurnDeps {
  return {
    sessionState,
    ...(signal !== undefined ? { signal } : {}),
    complete: async () => {
      throw new Error("complete must not be reached from a tool batch");
    },
  };
}

/**
 * A handler that never answers, plus the gate that says it was entered. The
 * abort must not be raised before `onInteraction` has been called, or the wait
 * would never have started.
 */
function hangingHandler(): {
  handler: InteractionHandler;
  entered: Deferred<void>;
  requests: AdapterInteraction[];
} {
  const entered = deferred<void>();
  const requests: AdapterInteraction[] = [];
  return {
    entered,
    requests,
    handler: {
      onInteraction: (request) => {
        requests.push(request);
        entered.resolve();
        return new Promise<AdapterInteractionResponse | null>(() => {});
      },
    },
  };
}

/**
 * The scenario AC-1..AC-5 share: one batch of `toolCalls` whose first ask is
 * put to a handler that never answers, aborted while that question is pending.
 */
async function abortWhileAsking(toolCalls: readonly ToolCall[]): Promise<{
  readonly result: ToolBatchResult;
  readonly requests: readonly AdapterInteraction[];
}> {
  const controller = new AbortController();
  const { handler, entered, requests } = hangingHandler();
  const pending = runToolBatch(
    batchArgs({
      deps: depsWithoutComplete(controller.signal),
      opts: { interactionHandler: handler },
      toolCalls: [...toolCalls],
    }),
  );
  await entered.promise;
  controller.abort("operator pressed stop");
  return { result: await withTimeout(pending, SETTLE_MS, "the cancelled ask_human batch"), requests };
}

/** Drives `runAskHumanCall` with the one plain text ask the unit cases all use. */
function askQuietly(args: {
  readonly interactionHandler: InteractionHandler;
  readonly signal?: AbortSignal;
  readonly interactionsSoFar?: number;
  readonly maxInteractions?: number;
}): ReturnType<typeof runAskHumanCall> {
  return runAskHumanCall({
    toolCall: askCall("q1"),
    interactionsSoFar: args.interactionsSoFar ?? 0,
    maxInteractions: args.maxInteractions ?? 5,
    roundTrips: 1,
    interactionHandler: args.interactionHandler,
    signal: args.signal,
  });
}

/** An ask port recording the exact argument list each call received. */
function recordingAsks(): {
  readonly port: SessionAskPort;
  readonly questionArgs: readonly unknown[][];
  readonly choiceArgs: readonly unknown[][];
} {
  const questionArgs: unknown[][] = [];
  const choiceArgs: unknown[][] = [];
  return {
    questionArgs,
    choiceArgs,
    port: {
      requestApproval: async () => ({ decision: "allow", decidedBy: "profile" }),
      recordAutoDecision: () => {},
      askQuestion: async (...args: unknown[]) => {
        questionArgs.push(args);
        return "typed the answer";
      },
      askChoices: async (...args: unknown[]) => {
        choiceArgs.push(args);
        return { text: "picked" };
      },
      noteQuestion: () => {},
    },
  };
}

function sessionHandler(asks: SessionAskPort): InteractionHandler {
  return createSessionInteractionHandler({
    sessionId: handle.id,
    runtime: createCodingToolRuntime({ policy: compileToolPolicy([{ tool: "Read", patterns: ["*"] }], dir) }),
    embedderTools: new Map(),
    asks,
    turnSignal: () => new AbortController().signal,
    setCurrentCallId: () => {},
  });
}

// ── AC-1..AC-5, AC-19, AC-20: the batch's ask_human branch ──────────────────

describe("runToolBatch — an ask_human question pending when the turn is cancelled", () => {
  test("AC-1: the call is answered with the cancelled text", async () => {
    const { result } = await abortWhileAsking([askCall("q1")]);
    const results = toolResults(result.messages);
    expect(results.map((m) => m.content)).toEqual([CANCELLED]);
    expect(results[0]?.toolCallId).toBe("q1");
  });

  test("AC-2: the tool-result for that call is an error", async () => {
    const { result } = await abortWhileAsking([askCall("q1")]);
    expect(toolResults(result.messages).map((m) => m.isError)).toEqual([true]);
  });

  test("AC-3: nothing is recorded as an interaction", async () => {
    const { result } = await abortWhileAsking([askCall("q1")]);
    expect(result.interactions).toEqual([]);
  });

  test("AC-4: two asks in one batch are BOTH answered with the cancelled text", async () => {
    const { result } = await abortWhileAsking([askCall("q1"), askCall("q2")]);
    const answered = toolResults(result.messages).map((m) => ({ id: m.toolCallId, content: m.content }));
    expect(answered).toEqual([
      { id: "q1", content: CANCELLED },
      { id: "q2", content: CANCELLED },
    ]);
  });

  test("AC-5: the second ask is never put to the handler", async () => {
    const { requests } = await abortWhileAsking([askCall("q1"), askCall("q2")]);
    expect(requests).toHaveLength(1);
  });

  test("AC-19: the question request carries the turn's own signal", async () => {
    const controller = new AbortController();
    const requests: AdapterInteraction[] = [];
    const result = await runToolBatch(
      batchArgs({
        deps: depsWithoutComplete(controller.signal),
        opts: {
          interactionHandler: {
            onInteraction: async (request) => {
              requests.push(request);
              return { answer: "ok" };
            },
          },
        },
        toolCalls: [askCall("q1")],
      }),
    );

    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request?.kind).toBe("question");
    expect(request?.kind === "question" ? request.signal : undefined).toBe(controller.signal);
    expect(toolResults(result.messages).map((m) => m.content)).toEqual(["ok"]);
  });

  test("AC-20: without a turn signal the plain ask is exactly { kind, text }", async () => {
    const requests: AdapterInteraction[] = [];
    await runToolBatch(
      batchArgs({
        deps: depsWithoutComplete(undefined),
        opts: {
          interactionHandler: {
            onInteraction: async (request) => {
              requests.push(request);
              return { answer: "ok" };
            },
          },
        },
        toolCalls: [askCall("q1")],
      }),
    );

    expect(requests).toEqual([{ kind: "question", text: "which db?" }]);
    // Not merely equal — no `signal` KEY at all (the no-signal shape is pinned).
    expect(Object.keys(requests[0] ?? {}).sort()).toEqual(["kind", "text"]);
  });
});

// ── AC-6..AC-18: the ask branch itself ──────────────────────────────────────

describe("runAskHumanCall — a signal that is already aborted", () => {
  test("AC-6: the outcome carries the cancelled text", async () => {
    const outcome = await askQuietly({
      interactionHandler: { onInteraction: async () => ({ answer: "yes" }) },
      signal: AbortSignal.abort(),
    });
    expect(outcome.result.content).toBe(CANCELLED);
    expect(outcome.result.isError).toBe(true);
    expect(outcome.exchange).toBeUndefined();
  });

  test("AC-7: nobody is asked", async () => {
    let asks = 0;
    await askQuietly({
      interactionHandler: {
        onInteraction: async () => {
          asks += 1;
          return { answer: "yes" };
        },
      },
      signal: AbortSignal.abort(),
    });
    expect(asks).toBe(0);
  });

  test("AC-8: a spent budget still answers with the budget text, not the cancelled one", async () => {
    let asks = 0;
    const outcome = await askQuietly({
      interactionHandler: {
        onInteraction: async () => {
          asks += 1;
          return { answer: "yes" };
        },
      },
      signal: AbortSignal.abort(),
      interactionsSoFar: 2,
      maxInteractions: 2,
    });
    expect(outcome.result.content).toBe(BUDGET_SPENT);
    expect(asks).toBe(0);
  });
});

describe("runAskHumanCall — an abort while the question is on its way", () => {
  test("AC-9: aborting inside onInteraction ends the wait even when the promise never settles", async () => {
    const controller = new AbortController();
    const outcome = await withTimeout(
      askQuietly({
        signal: controller.signal,
        interactionHandler: {
          onInteraction: () => {
            controller.abort("operator pressed stop");
            return new Promise<AdapterInteractionResponse | null>(() => {});
          },
        },
      }),
      SETTLE_MS,
      "the question cancelled inside onInteraction",
    );
    expect(outcome.result.content).toBe(CANCELLED);
  });

  test("AC-10: an abort inside onInteraction wins over the promise's later rejection", async () => {
    const controller = new AbortController();
    const outcome = await askQuietly({
      signal: controller.signal,
      interactionHandler: {
        onInteraction: () => {
          controller.abort("operator pressed stop");
          return Promise.reject(new Error("the handler gave up after the abort"));
        },
      },
    });
    expect(outcome.result.content).toBe(CANCELLED);
  });

  test("AC-9: a handler that aborts and then throws synchronously is still a cancelled question", async () => {
    const controller = new AbortController();
    const outcome = await askQuietly({
      signal: controller.signal,
      interactionHandler: {
        onInteraction: () => {
          controller.abort("operator pressed stop");
          // Thrown before the handler returned a promise: there is no promise
          // for the abort race to settle, so the call itself has to be caught.
          throw new Error("the handler gave up synchronously");
        },
      },
    });
    expect(outcome.result.content).toBe(CANCELLED);
    expect(outcome.exchange).toBeUndefined();
  });

  test("AC-11: that ignored rejection is never reported as unhandled", async () => {
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const outcome = await askQuietly({
        signal: controller.signal,
        interactionHandler: {
          onInteraction: () => {
            controller.abort("operator pressed stop");
            return Promise.reject(new Error("the handler gave up after the abort"));
          },
        },
      });
      expect(outcome.result.content).toBe(CANCELLED);
      // Let the runtime report any unhandled rejection before asserting.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("AC-12: a handler that rejects from its own abort listener is a cancelled question", async () => {
    const controller = new AbortController();
    const entered = deferred<void>();
    let seen: AbortSignal | undefined;
    const pending = askQuietly({
      signal: controller.signal,
      interactionHandler: {
        onInteraction: (request) => {
          entered.resolve();
          const signal = request.kind === "question" ? request.signal : undefined;
          seen = signal;
          return new Promise<AdapterInteractionResponse | null>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("the handler gave up")), { once: true });
          });
        },
      },
    });
    await entered.promise;
    controller.abort("operator pressed stop");

    const outcome = await withTimeout(pending, SETTLE_MS, "the question cancelled under the handler");
    expect(seen).toBe(controller.signal);
    expect(outcome.result.content).toBe(CANCELLED);
  });

  test("AC-13: an answer that arrives after the abort is ignored and records no exchange", async () => {
    const controller = new AbortController();
    const answer = deferred<AdapterInteractionResponse | null>();
    const entered = deferred<void>();
    const pending = askQuietly({
      signal: controller.signal,
      interactionHandler: {
        onInteraction: () => {
          entered.resolve();
          return answer.promise;
        },
      },
    });
    await entered.promise;
    controller.abort("operator pressed stop");
    answer.resolve({ answer: "yes" });

    const outcome = await withTimeout(pending, SETTLE_MS, "the cancelled question");
    expect(outcome.result.content).toBe(CANCELLED);
    expect(outcome.exchange).toBeUndefined();
  });

  test("AC-14: a null answer that arrives after the abort reads as cancelled, not as no operator", async () => {
    const controller = new AbortController();
    const answer = deferred<AdapterInteractionResponse | null>();
    const entered = deferred<void>();
    const pending = askQuietly({
      signal: controller.signal,
      interactionHandler: {
        onInteraction: () => {
          entered.resolve();
          return answer.promise;
        },
      },
    });
    await entered.promise;
    controller.abort("operator pressed stop");
    answer.resolve(null);

    const outcome = await withTimeout(pending, SETTLE_MS, "the cancelled question");
    expect(outcome.result.content).toBe(CANCELLED);
  });

  test("AC-18: a rejection that arrives after the abort is ignored and stays handled", async () => {
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const answer = deferred<AdapterInteractionResponse | null>();
      const entered = deferred<void>();
      const pending = askQuietly({
        signal: controller.signal,
        interactionHandler: {
          onInteraction: () => {
            entered.resolve();
            return answer.promise;
          },
        },
      });
      await entered.promise;
      controller.abort("operator pressed stop");
      answer.reject(new Error("the handler failed after the abort"));

      const outcome = await withTimeout(pending, SETTLE_MS, "the cancelled question");
      expect(outcome.result.content).toBe(CANCELLED);
      // Let the runtime report any unhandled rejection before asserting.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("runAskHumanCall — the unaborted paths are unchanged", () => {
  test("AC-15: a null answer with no abort keeps the no-operator text", async () => {
    const controller = new AbortController();
    const outcome = await askQuietly({
      signal: controller.signal,
      interactionHandler: { onInteraction: async () => null },
    });
    expect(outcome.result.content).toBe(NO_OPERATOR);
    expect(outcome.exchange).toBeUndefined();
  });

  test("AC-16: an answer from an unaborted signal becomes the tool result", async () => {
    const controller = new AbortController();
    const outcome = await askQuietly({
      signal: controller.signal,
      interactionHandler: { onInteraction: async () => ({ answer: "yes" }) },
    });
    expect(outcome.result.content).toBe("yes");
    expect(outcome.result.isError).toBeUndefined();
  });

  test("AC-17: and the exchange is recorded", async () => {
    const controller = new AbortController();
    const outcome = await askQuietly({
      signal: controller.signal,
      interactionHandler: { onInteraction: async () => ({ answer: "yes" }) },
    });
    expect(outcome.exchange).toEqual({ turnIndex: 1, question: "which db?", reply: "yes" });
  });

  test("a handler that throws with no abort still fails the call", async () => {
    const controller = new AbortController();
    await expect(
      askQuietly({
        signal: controller.signal,
        interactionHandler: {
          onInteraction: () => {
            throw new Error("the handler is broken");
          },
        },
      }),
    ).rejects.toThrow("the handler is broken");
  });
});

// ── AC-21..AC-23: the handler forwards the signal to the ask port ───────────

describe("createSessionInteractionHandler — the question's signal reaches the ask port", () => {
  const choice: ChoiceQuestion = {
    header: "Q1",
    question: "Which checks?",
    options: [{ label: "lint" }, { label: "tests" }],
    multiSelect: false,
    allowOther: true,
    required: true,
  };

  test("AC-21: a plain question with a signal asks askQuestion(text, { signal })", async () => {
    const asks = recordingAsks();
    const signal = new AbortController().signal;

    await sessionHandler(asks.port).onInteraction({ kind: "question", text: "which db?", signal });

    expect(asks.questionArgs).toEqual([["which db?", { signal }]]);
    expect(asks.choiceArgs).toEqual([]);
  });

  test("AC-22: a choice question with a signal passes it as askChoices's third argument", async () => {
    const asks = recordingAsks();
    const signal = new AbortController().signal;

    await sessionHandler(asks.port).onInteraction({
      kind: "question",
      text: "Pick\n1. lint",
      prompt: "Pick",
      questions: [choice],
      signal,
    });

    expect(asks.choiceArgs).toEqual([["Pick", [choice], { signal }]]);
    expect(asks.questionArgs).toEqual([]);
  });

  test("AC-23: without a signal askQuestion is called with the text alone", async () => {
    const asks = recordingAsks();

    await sessionHandler(asks.port).onInteraction({ kind: "question", text: "which db?" });

    expect(asks.questionArgs).toEqual([["which db?"]]);
    expect(asks.questionArgs[0]).toHaveLength(1);
  });
});

// ── AC-24: the whole loop over a real transcript store ─────────────────────

describe("runNativeTurn — [integration] the cancelled question reaches the saved transcript", () => {
  test("AC-24: the turn settles and the transcript holds the cancelled tool-result", async () => {
    const controller = new AbortController();
    const { handler, entered } = hangingHandler();
    let rounds = 0;
    const complete = async (): Promise<NativeTurnResponse> => {
      rounds += 1;
      if (rounds === 1) {
        return { text: "", toolCalls: [askCall("q1")], usage: baseUsage, costUsd: 0 };
      }
      return { text: "done", usage: baseUsage, costUsd: 0 };
    };

    const pending = runNativeTurn(
      handle,
      "hi",
      { interactionHandler: handler, codingTools: [], maxInteractions: 3 },
      { sessionState, complete, signal: controller.signal },
    ).then(
      () => "resolved",
      () => "rejected",
    );
    await entered.promise;
    controller.abort("operator pressed stop");

    expect(await withTimeout(pending, SETTLE_MS, "the cancelled turn")).toBe("rejected");
    const saved = await loadTranscript(dir, handle.id);
    const answered = saved.filter((m): m is ToolResultMessage => m.role === "tool-result" && m.toolCallId === "q1");
    expect(answered).toHaveLength(1);
    expect(answered[0]?.content).toBe(CANCELLED);
  });
});
