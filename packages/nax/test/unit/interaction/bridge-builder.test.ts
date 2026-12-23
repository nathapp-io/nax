/**
 * Unit tests for src/interaction/bridge-builder.ts — building an
 * `interactionBridge` from an `InteractionChain`, including question
 * detection heuristics and the timeout/error fallback.
 */

import { describe, expect, test } from "bun:test";
import { buildInteractionBridge } from "@/interaction/bridge-builder";
import { InteractionChain } from "@/interaction/chain";
import type { InteractionPlugin, InteractionRequest, InteractionResponse } from "@/interaction/types";

function makeChainWithPlugin(plugin: InteractionPlugin): InteractionChain {
  const chain = new InteractionChain({ defaultTimeout: 1000, defaultFallback: "continue" });
  chain.register(plugin);
  return chain;
}

function makePlugin(overrides: Partial<InteractionPlugin> = {}): InteractionPlugin {
  return {
    name: "mock",
    send: async (_req: InteractionRequest) => {},
    receive: async (_id: string, _timeout?: number): Promise<InteractionResponse> => ({
      requestId: _id,
      action: "input",
      value: "user-answer",
      respondedBy: "user",
      respondedAt: Date.now(),
    }),
    ...overrides,
  };
}

describe("buildInteractionBridge", () => {
  test("returns undefined when chain is null", () => {
    expect(buildInteractionBridge(null, { stage: "execution" })).toBeUndefined();
  });

  test("returns undefined when chain is undefined", () => {
    expect(buildInteractionBridge(undefined, { stage: "execution" })).toBeUndefined();
  });

  test("returns undefined when the chain has no registered plugin", () => {
    const chain = new InteractionChain({ defaultTimeout: 1000, defaultFallback: "continue" });
    expect(buildInteractionBridge(chain, { stage: "execution" })).toBeUndefined();
  });

  test("returns a bridge object with detectQuestion and onQuestionDetected when a plugin is present", () => {
    const chain = makeChainWithPlugin(makePlugin());
    const bridge = buildInteractionBridge(chain, { stage: "execution" });
    expect(bridge).toBeDefined();
    expect(typeof bridge?.detectQuestion).toBe("function");
    expect(typeof bridge?.onQuestionDetected).toBe("function");
  });

  describe("detectQuestion", () => {
    const chain = makeChainWithPlugin(makePlugin());
    const bridge = buildInteractionBridge(chain, { stage: "execution" });

    test("matches text ending in a question mark", async () => {
      expect(await bridge?.detectQuestion("Should I proceed?")).toBe(true);
    });

    test("does not false-positive on code containing ?. or ??", async () => {
      expect(await bridge?.detectQuestion("const x = foo?.bar ?? baz;")).toBe(false);
    });

    test("matches 'which' as a whole word", async () => {
      expect(await bridge?.detectQuestion("Which approach do you prefer")).toBe(true);
    });

    test("matches 'should i'", async () => {
      expect(await bridge?.detectQuestion("should i use approach A")).toBe(true);
    });

    test("matches 'unclear'", async () => {
      expect(await bridge?.detectQuestion("The requirement is unclear here")).toBe(true);
    });

    test("matches 'please clarify'", async () => {
      expect(await bridge?.detectQuestion("please clarify the spec")).toBe(true);
    });

    test("returns false for plain declarative text", async () => {
      expect(await bridge?.detectQuestion("Implemented the feature successfully.")).toBe(false);
    });
  });

  describe("onQuestionDetected", () => {
    test("sends a request and returns the response value on success", async () => {
      let sentRequest: InteractionRequest | undefined;
      const plugin = makePlugin({
        send: async (req) => {
          sentRequest = req;
        },
        receive: async (id) => ({
          requestId: id,
          action: "input",
          value: "the-answer",
          respondedBy: "user",
          respondedAt: Date.now(),
        }),
      });
      const chain = makeChainWithPlugin(plugin);
      const bridge = buildInteractionBridge(chain, { stage: "execution", featureName: "feat-1", storyId: "US-1" }, 500);

      const answer = await bridge?.onQuestionDetected("Which way should we go?");

      expect(answer).toBe("the-answer");
      expect(sentRequest?.type).toBe("input");
      expect(sentRequest?.featureName).toBe("feat-1");
      expect(sentRequest?.storyId).toBe("US-1");
      expect(sentRequest?.stage).toBe("execution");
      expect(sentRequest?.summary).toBe("Which way should we go?");
      expect(sentRequest?.fallback).toBe("continue");
      expect(sentRequest?.id).toMatch(/^ix-execution-\d+-[a-z0-9]+$/);
    });

    test("defaults featureName to 'unknown' when not provided in context", async () => {
      let sentRequest: InteractionRequest | undefined;
      const plugin = makePlugin({
        send: async (req) => {
          sentRequest = req;
        },
      });
      const chain = makeChainWithPlugin(plugin);
      const bridge = buildInteractionBridge(chain, { stage: "pre-flight" });

      await bridge?.onQuestionDetected("A question?");

      expect(sentRequest?.featureName).toBe("unknown");
      expect(sentRequest?.storyId).toBeUndefined();
    });

    test("falls back to 'continue' when the response has no value", async () => {
      const plugin = makePlugin({
        receive: async (id) => ({ requestId: id, action: "skip", respondedBy: "user", respondedAt: Date.now() }),
      });
      const chain = makeChainWithPlugin(plugin);
      const bridge = buildInteractionBridge(chain, { stage: "execution" });

      const answer = await bridge?.onQuestionDetected("A question?");

      expect(answer).toBe("continue");
    });

    test("falls back to 'continue' when receive() throws (e.g. timeout)", async () => {
      const plugin = makePlugin({
        receive: async () => {
          throw new Error("timed out waiting for response");
        },
      });
      const chain = makeChainWithPlugin(plugin);
      const bridge = buildInteractionBridge(chain, { stage: "execution" });

      const answer = await bridge?.onQuestionDetected("A question?");

      expect(answer).toBe("continue");
    });

    test("passes the configured timeoutMs through to plugin.receive", async () => {
      let receivedTimeout: number | undefined;
      const plugin = makePlugin({
        receive: async (id, timeout) => {
          receivedTimeout = timeout;
          return { requestId: id, action: "input", value: "x", respondedBy: "user", respondedAt: Date.now() };
        },
      });
      const chain = makeChainWithPlugin(plugin);
      const bridge = buildInteractionBridge(chain, { stage: "execution" }, 42_000);

      await bridge?.onQuestionDetected("A question?");

      expect(receivedTimeout).toBe(42_000);
    });
  });

  test("already-aborted signal answers continue without sending", async () => {
    let sends = 0;
    const plugin = makePlugin({
      send: async () => {
        sends += 1;
      },
    });
    const bridge = buildInteractionBridge(makeChainWithPlugin(plugin), { stage: "execution" });
    const controller = new AbortController();
    controller.abort();
    const answer = await bridge?.onQuestionDetected("A question?", controller.signal);
    expect(answer).toBe("continue");
    expect(sends).toBe(0);
  });

  test("aborting a pending receive cancels once and answers without waiting", async () => {
    let cancelId: string | undefined;
    let receives = 0;
    let markReceiving: (() => void) | undefined;
    const receiving = new Promise<void>((resolve) => {
      markReceiving = resolve;
    });
    const plugin = makePlugin({
      receive: async () => {
        receives += 1;
        markReceiving?.();
        return await new Promise<InteractionResponse>(() => {});
      },
      cancel: async (id) => {
        cancelId = id;
      },
    });
    const bridge = buildInteractionBridge(makeChainWithPlugin(plugin), { stage: "execution" });
    const controller = new AbortController();
    const pending = bridge?.onQuestionDetected("A question?", controller.signal);
    await receiving;
    controller.abort();
    expect(await pending).toBe("continue");
    expect(cancelId).toMatch(/^ix-execution-/);
    expect(receives).toBe(1);
  });

  test("aborting a pending send answers immediately and cancels after send resolves", async () => {
    let releaseSend: (() => void) | undefined;
    let cancelCount = 0;
    let receiveCount = 0;
    const plugin = makePlugin({
      send: async () =>
        await new Promise<void>((resolve) => {
          releaseSend = resolve;
        }),
      receive: async () => {
        receiveCount += 1;
        return { requestId: "x", action: "input", value: "x", respondedAt: 0 };
      },
      cancel: async () => {
        cancelCount += 1;
      },
    });
    const bridge = buildInteractionBridge(makeChainWithPlugin(plugin), { stage: "execution" });
    const controller = new AbortController();
    const pending = bridge?.onQuestionDetected("A question?", controller.signal);
    await Promise.resolve();
    controller.abort();
    expect(await pending).toBe("continue");
    expect(cancelCount).toBe(0);
    releaseSend?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelCount).toBe(1);
    expect(receiveCount).toBe(0);
  });

  test("AC-11: cancel rejection still resolves to continue", async () => {
    const controller = new AbortController();
    let enteredReceive: (() => void) | undefined;
    const receiving = new Promise<void>((resolve) => {
      enteredReceive = resolve;
    });
    let cancellations = 0;
    const plugin = makePlugin({
      receive: async () => {
        enteredReceive?.();
        return await new Promise<InteractionResponse>(() => {});
      },
      cancel: async () => {
        cancellations += 1;
        throw new Error("cancel failed");
      },
    });
    const bridge = buildInteractionBridge(makeChainWithPlugin(plugin), { stage: "execution" });
    const pending = bridge?.onQuestionDetected("A question?", controller.signal);
    await receiving;
    controller.abort();
    expect(await pending).toBe("continue");
    expect(cancellations).toBe(1);
  });

  test("AC-12: abort without plugin cancel resolves to continue", async () => {
    const controller = new AbortController();
    let enteredReceive: (() => void) | undefined;
    const receiving = new Promise<void>((resolve) => {
      enteredReceive = resolve;
    });
    const plugin = makePlugin({
      receive: async () => {
        enteredReceive?.();
        return await new Promise<InteractionResponse>(() => {});
      },
    });
    const bridge = buildInteractionBridge(makeChainWithPlugin(plugin), { stage: "execution" });
    const pending = bridge?.onQuestionDetected("A question?", controller.signal);
    await receiving;
    controller.abort();
    expect(await pending).toBe("continue");
  });

  test("AC-13: abort after an answer does not call cancel", async () => {
    let cancels = 0;
    const controller = new AbortController();
    const plugin = makePlugin({
      cancel: async () => {
        cancels += 1;
      },
    });
    const bridge = buildInteractionBridge(makeChainWithPlugin(plugin), { stage: "execution" });
    expect(await bridge?.onQuestionDetected("A question?", controller.signal)).toBe("user-answer");
    controller.abort();
    expect(cancels).toBe(0);
  });

  test("send errors propagate without abort and are swallowed after abort", async () => {
    const error = new Error("send failed");
    const bridge = buildInteractionBridge(
      makeChainWithPlugin(
        makePlugin({
          send: async () => {
            throw error;
          },
        }),
      ),
      { stage: "execution" },
    );
    await expect(bridge?.onQuestionDetected("A question?")).rejects.toBe(error);
    const controller = new AbortController();
    const aborted = buildInteractionBridge(
      makeChainWithPlugin(
        makePlugin({
          send: async () => {
            throw error;
          },
        }),
      ),
      { stage: "execution" },
    );
    const pending = aborted?.onQuestionDetected("A question?", controller.signal);
    controller.abort();
    expect(await pending).toBe("continue");
  });
});
