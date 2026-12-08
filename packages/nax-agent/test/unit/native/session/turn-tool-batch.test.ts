/**
 * US-002 — turn-signal cancellation inside `runToolBatch`.
 *
 * AC7 / AC8 pin the batch's contract for the new `TurnDeps.signal`: at the
 * top of every batch iteration (before activity, before any dispatch) an
 * already-aborted signal stops the batch — no interaction is invoked, every
 * call this-and-later gets the synthetic "Not run: the turn was cancelled."
 * result, and the batch reports `cancelled: true` so the loop throws the
 * abort reason instead of issuing another round trip. Synthetic answers are
 * written without firing `after_tool`, mirroring the other synthetic exits
 * (spin stop, invalid-call halt).
 *
 * AC1–AC6 and AC9 (the loop-level wording of the same contract, plus the
 * no-signal regression guard) live in `turn-loop-cancel.test.ts`, which goes
 * through `runNativeTurn` so the transcript persistence is under test.
 */

import { describe, expect, test } from "bun:test";
import type { ImageAttachment } from "#src/cost/standard-types";
import { ASK_HUMAN_TOOL_NAME } from "#src/native/session/ask-human";
import type { TranscriptMessage } from "#src/native/session/compaction";
import { createInvalidCallBudget } from "#src/native/session/handle-invalid-tool-call";
import { createLoopEventRegistry } from "#src/native/session/loop-events/index";
import { createNativeSessionState } from "#src/native/session/session";
import { codingToolsToDefinitions } from "#src/native/session/tool-mapping";
import { buildToolResult } from "#src/native/session/tool-result";
import { createFileTranscriptStore } from "#src/native/session/transcript-store";
import { createTurnEventEmitter } from "#src/native/session/turn-event-emitter";
import type { NativeTurnActivity } from "#src/native/session/turn-events";
import { runToolBatch, type ToolBatchArgs } from "#src/native/session/turn-tool-batch";
import type { TurnDeps } from "#src/native/session/turn-types";
import type { SendTurnOpts } from "#src/session/session-types";
import { todoListFromHistory } from "#src/session/todo-list";
import type { CodingTool } from "#src/tools/index";
import { assertDefined, withTempDir } from "#test/helpers/index";

const CANCELLED_CONTENT = "Not run: the turn was cancelled.";
const sessionState = createNativeSessionState();

const fakeRead: CodingTool = {
  name: "Read",
  description: "Read a file",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
  scope: { pathFields: ["path"] },
  async run() {
    return { content: "raw-body" };
  },
};

const call = (id: string, path: string) => ({ id, name: fakeRead.name, input: { path } });

/** A minimal transcript: a user prompt followed by one assistant tool-call message. */
function messagesWith(toolCalls: readonly { id: string; name: string; input: object }[]): TranscriptMessage[] {
  return [
    { role: "user", content: "hi" },
    { role: "assistant", content: "", toolCalls: [...toolCalls] },
  ];
}

function batchArgs(over: Partial<ToolBatchArgs> & { deps: TurnDeps; opts: SendTurnOpts }): ToolBatchArgs {
  return {
    messages: messagesWith([call("c1", "a.ts"), call("c2", "b.ts")]),
    toolCalls: [call("c1", "a.ts"), call("c2", "b.ts")],
    tools: codingToolsToDefinitions([fakeRead]),
    codingToolNames: new Set([fakeRead.name, ASK_HUMAN_TOOL_NAME]),
    roundTrips: 0,
    loopEvents: createLoopEventRegistry(),
    invalidCallBudget: createInvalidCallBudget(),
    spinBreaker: undefined,
    maxInteractions: 0,
    spinWarned: false,
    interactionsSoFar: 0,
    turnEvents: createTurnEventEmitter(undefined),
    ...over,
  };
}

function cancelledOnlyResult(results: readonly TranscriptMessage[]): Array<{
  toolCallId: string;
  content: unknown;
  isError?: boolean;
}> {
  return results
    .filter((m) => m.role === "tool-result")
    .map((m) => ({
      toolCallId: m.toolCallId,
      content: m.content,
      ...(m.isError === undefined ? {} : { isError: m.isError }),
    }));
}

describe("runToolBatch — turn signal cancellation (US-002)", () => {
  test("abort during before_tool answers outstanding calls without running the tool", async () => {
    const controller = new AbortController();
    const registry = createLoopEventRegistry();
    registry.register("before_tool", async () => {
      controller.abort("stopped during hook");
      return { kind: "allow" };
    });
    let interactions = 0;
    const opts: SendTurnOpts = {
      interactionHandler: {
        onInteraction: async () => {
          interactions++;
          return { answer: "ran" };
        },
      },
    };
    const deps: TurnDeps = {
      sessionState,
      signal: controller.signal,
      complete: async () => {
        throw new Error("unexpected");
      },
    };

    const result = await runToolBatch(batchArgs({ deps, opts, loopEvents: registry }));
    expect(interactions).toBe(0);
    expect(result.cancelled).toBe(true);
    expect(cancelledOnlyResult(result.messages)).toEqual([
      { toolCallId: "c1", content: CANCELLED_CONTENT, isError: true },
      { toolCallId: "c2", content: CANCELLED_CONTENT, isError: true },
    ]);
  });

  test("abort during the final tool call marks the batch cancelled", async () => {
    const controller = new AbortController();
    const opts: SendTurnOpts = {
      interactionHandler: {
        onInteraction: async () => {
          controller.abort("stopped in final call");
          return { answer: "done" };
        },
      },
    };
    const deps: TurnDeps = {
      sessionState,
      signal: controller.signal,
      complete: async () => {
        throw new Error("unexpected");
      },
    };
    const onlyCall = call("c1", "a.ts");

    const result = await runToolBatch(
      batchArgs({
        deps,
        opts,
        messages: messagesWith([onlyCall]),
        toolCalls: [onlyCall],
      }),
    );
    expect(result.cancelled).toBe(true);
    expect(cancelledOnlyResult(result.messages)).toHaveLength(1);
  });

  test("AC7: an already-aborted batch signal invokes no interactions and synthetically answers every call", async () => {
    const controller = new AbortController();
    controller.abort();
    let interactions = 0;
    const opts: SendTurnOpts = {
      interactionHandler: {
        onInteraction: async () => {
          interactions += 1;
          return { answer: "ok" };
        },
      },
    };
    const deps: TurnDeps = {
      sessionState,
      signal: controller.signal,
      complete: async () => {
        throw new Error("complete must not be reached from a cancelled batch");
      },
    };

    const result = await runToolBatch(batchArgs({ deps, opts }));

    // No interaction ran at all.
    expect(interactions).toBe(0);
    expect(result.cancelled).toBe(true);

    // Every call in the batch was answered with the exact cancelled notice.
    const results = cancelledOnlyResult(result.messages);
    expect(new Set(results.map((r) => r.toolCallId))).toEqual(new Set(["c1", "c2"]));
    expect(results.map((r) => r.content)).toEqual([CANCELLED_CONTENT, CANCELLED_CONTENT]);
    expect(results.every((r) => r.isError === true)).toBe(true);
  });

  test("AC7: a batch signal aborted at start answers this-and-later calls from the first iteration", async () => {
    // One call only — the check must fire at the TOP of the first iteration,
    // so the single call is itself answered synthetically and never dispatched.
    const controller = new AbortController();
    controller.abort("cancel now");
    let interactions = 0;
    const opts: SendTurnOpts = {
      interactionHandler: {
        onInteraction: async () => {
          interactions += 1;
          return { answer: "ok" };
        },
      },
    };
    const deps: TurnDeps = {
      sessionState,
      signal: controller.signal,
      complete: async () => ({ text: "", usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0 }),
    };

    const result = await runToolBatch(
      batchArgs({
        deps,
        opts,
        messages: messagesWith([call("c1", "a.ts")]),
        toolCalls: [call("c1", "a.ts")],
      }),
    );

    expect(interactions).toBe(0);
    expect(result.cancelled).toBe(true);
    expect(cancelledOnlyResult(result.messages)).toEqual([
      { toolCallId: "c1", content: CANCELLED_CONTENT, isError: true },
    ]);
  });

  test("AC7: without a signal the batch executes every call and reports cancelled false, as before this feature", async () => {
    let interactions = 0;
    const opts: SendTurnOpts = {
      interactionHandler: {
        onInteraction: async () => {
          interactions += 1;
          return { answer: "ok" };
        },
      },
    };
    const deps: TurnDeps = {
      sessionState,
      complete: async () => ({ text: "", usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0 }),
    };

    const result = await runToolBatch(batchArgs({ deps, opts }));

    expect(interactions).toBe(2);
    expect(result.cancelled).toBe(false);
    expect(cancelledOnlyResult(result.messages).map((r) => r.content)).toEqual(["ok", "ok"]);
  });

  test("AC8: a synthetic cancelled answer fires no registered after_tool handler", async () => {
    const controller = new AbortController();
    controller.abort();
    const registry = createLoopEventRegistry();
    let afterTool = 0;
    registry.register("after_tool", () => {
      afterTool += 1;
      return {};
    });
    const opts: SendTurnOpts = {
      interactionHandler: {
        onInteraction: async () => {
          afterTool += 1_000; // interaction calls are also forbidden here
          return { answer: "ok" };
        },
      },
    };
    const deps: TurnDeps = {
      sessionState,
      signal: controller.signal,
      complete: async () => ({ text: "", usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0 }),
    };

    const result = await runToolBatch(batchArgs({ deps, opts, loopEvents: registry }));

    expect(result.cancelled).toBe(true);
    // The synthetic path pushes results directly, mirroring the spin-stop
    // notice: no tool ran, so no after_tool event describes it.
    expect(afterTool).toBe(0);
  });
});

// US-004: while a human approval prompt is pending, the batch hands the
// coding-tool request an onWaiting that emits awaiting_human activity, so the
// idle watchdog does not cancel a native turn that is legitimately waiting.
describe("runToolBatch — awaiting-human keepalive activity (US-004)", () => {
  test("AC1: calling the coding-tool request's onWaiting invokes deps.onActivity with awaiting_human", async () => {
    const activities: NativeTurnActivity[] = [];
    let requestOnWaiting: (() => void) | undefined;
    const opts: SendTurnOpts = {
      interactionHandler: {
        onInteraction: async (req) => {
          if (req.kind === "coding-tool") requestOnWaiting = req.onWaiting;
          return { answer: "ok" };
        },
      },
    };
    const deps: TurnDeps = {
      sessionState,
      complete: async () => ({ text: "", usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0 }),
      // The batch must forward an onWaiting that ALSO emits the activity; a
      // bare forwarding of `deps.onWaiting` never reaches `deps.onActivity`.
      onWaiting: () => {},
      onActivity: (activity) => activities.push(activity),
    };

    const result = await runToolBatch(batchArgs({ deps, opts }));

    expect(result.cancelled).toBe(false);
    // The two calls emit their own `tool` beats; awaiting_human must appear
    // ONLY once the request's onWaiting is invoked.
    const awaitingBeats = () => activities.filter((a) => a.kind === "awaiting_human");
    expect(awaitingBeats()).toHaveLength(0);

    assertDefined(requestOnWaiting, "coding-tool request onWaiting");
    requestOnWaiting();

    expect(awaitingBeats()).toEqual([{ kind: "awaiting_human" }]);
  });
});

// US-002: a tool's images ride the tool-result message into the next model
// request. The `after_tool` event still shapes content only (the plugin patch
// has no images field), and the error path builds its result without any.
const PNG_A: ImageAttachment = { mimeType: "image/png", data: "AAAA", width: 2, height: 2 };

describe("runToolBatch — persisted nudge boundary", () => {
  const prior = [{ text: "accepted", status: "pending" as const }];
  const updated = [{ text: "replacement", status: "pending" as const }];

  test.each([
    { label: "update", content: "Todo updated: 0/1 completed.", items: updated, expected: updated, throws: false },
    { label: "clear", content: "Todo cleared.", items: [], expected: undefined, throws: false },
    {
      label: "refusal with an embedded success",
      content: "Refused by host.\n\n---\n\nTodo updated: example",
      items: updated,
      expected: prior,
      throws: false,
    },
    { label: "thrown error", content: "Todo updated: example", items: updated, expected: prior, throws: true },
  ])("$label survives a file-store round trip", async (example) => {
    await withTempDir(async (dir) => {
      const registry = createLoopEventRegistry();
      const nudgeText = "Host note 📝\n\n---\n\nTodo updated: quoted example";
      registry.register("before_tool", () => ({ kind: "nudge", text: nudgeText }));
      const todoCall = { id: "todo", name: "nax-todo__todo", input: { items: example.items } };
      const previousCall = { id: "prior", name: "nax-todo__todo", input: { items: prior } };
      const opts: SendTurnOpts = {
        interactionHandler: {
          onInteraction: async () => {
            if (example.throws) throw new Error(example.content);
            return { answer: example.content };
          },
        },
      };
      const deps: TurnDeps = {
        sessionState,
        complete: async () => ({ text: "", usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0 }),
      };
      const batch = await runToolBatch(
        batchArgs({
          deps,
          opts,
          loopEvents: registry,
          toolCalls: [todoCall],
          messages: [
            ...messagesWith([previousCall]),
            buildToolResult({ toolCallId: "prior", content: "Todo updated: 0/1 completed." }),
            { role: "assistant", content: "", toolCalls: [todoCall] },
          ],
        }),
      );
      const result = batch.messages.at(-1);
      expect(result).toMatchObject({
        content: `${nudgeText}\n\n---\n\n${example.content}`,
        nudgePrefixLength: `${nudgeText}\n\n---\n\n`.length,
      });
      const store = createFileTranscriptStore(dir);
      await store.save("nudged", { savedAt: "2026-10-05T00:00:00.000Z", messages: batch.messages });
      const loaded = await store.load("nudged");
      assertDefined(loaded, "saved nudged transcript");
      expect(loaded.messages.at(-1)).toEqual(result);
      expect(todoListFromHistory(loaded.messages)).toEqual(example.expected);
    });
  });
});

describe("buildToolResult — tool-result images (US-002)", () => {
  test("AC-5: the message carries the images it was given", () => {
    const message = buildToolResult({ toolCallId: "c1", content: "x", images: [PNG_A] });
    expect(message).toEqual({ role: "tool-result", toolCallId: "c1", content: "x", images: [PNG_A] });
  });

  test("AC-6: no images, or an empty list, leaves the key absent", () => {
    const absent = buildToolResult({ toolCallId: "c1", content: "x" });
    const empty = buildToolResult({ toolCallId: "c1", content: "x", images: [] });
    expect(absent).toEqual({ role: "tool-result", toolCallId: "c1", content: "x" });
    expect(empty).toEqual({ role: "tool-result", toolCallId: "c1", content: "x" });
    expect(Object.hasOwn(absent, "images")).toBe(false);
    expect(Object.hasOwn(empty, "images")).toBe(false);
  });
});

describe("runToolBatch — tool-result images (US-002)", () => {
  function imageBatch(answerImages: readonly ImageAttachment[] | undefined, options: { throw?: boolean } = {}) {
    const opts: SendTurnOpts = {
      interactionHandler: {
        onInteraction: async () => {
          if (options.throw === true) throw new Error("tool blew up");
          return { answer: "x", ...(answerImages !== undefined ? { images: answerImages } : {}) };
        },
      },
    };
    const deps: TurnDeps = {
      sessionState,
      complete: async () => {
        throw new Error("unexpected");
      },
    };
    const onlyCall = call("c1", "a.ts");
    return runToolBatch(
      batchArgs({
        deps,
        opts,
        messages: messagesWith([onlyCall]),
        toolCalls: [onlyCall],
      }),
    );
  }

  const toolResults = (messages: readonly TranscriptMessage[]) => messages.filter((m) => m.role === "tool-result");

  test("the answer's images reach the tool result, and an after_tool content patch keeps them", async () => {
    const registry = createLoopEventRegistry();
    registry.register("after_tool", () => ({ content: "y" }));
    const opts: SendTurnOpts = {
      interactionHandler: { onInteraction: async () => ({ answer: "x", images: [PNG_A] }) },
    };
    const deps: TurnDeps = {
      sessionState,
      complete: async () => ({ text: "", usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0 }),
    };
    const onlyCall = call("c1", "a.ts");
    const result = await runToolBatch(
      batchArgs({ deps, opts, messages: messagesWith([onlyCall]), toolCalls: [onlyCall], loopEvents: registry }),
    );
    expect(toolResults(result.messages)).toEqual([
      { role: "tool-result", toolCallId: "c1", content: "y", images: [PNG_A] },
    ]);
  });

  test("a tool that returned no images adds no images key", async () => {
    const result = await imageBatch(undefined);
    expect(toolResults(result.messages)).toEqual([{ role: "tool-result", toolCallId: "c1", content: "x" }]);
  });

  test("a failed tool's result carries no images key", async () => {
    const result = await imageBatch([PNG_A], { throw: true });
    const results = toolResults(result.messages);
    expect(results).toHaveLength(1);
    expect(results[0]?.content).toBe("tool blew up");
    expect(Object.hasOwn(results[0] ?? {}, "images")).toBe(false);
  });
});
