/**
 * Interaction Bridge Builder
 *
 * Shared utility to build an `interactionBridge` object from an `InteractionChain`.
 * Used by pipeline stages and the TDD orchestrator to thread interaction Q&A
 * consistently, without duplicating bridge-building logic.
 */

import type { InteractionChain } from "./chain";
import type { InteractionPlugin, InteractionRequest, InteractionResponse, InteractionStage } from "./types";

/** Shape expected by AgentRunOptions.interactionBridge */
export interface InteractionBridge {
  detectQuestion: (text: string) => Promise<boolean>;
  onQuestionDetected: (text: string, signal?: AbortSignal) => Promise<string>;
}

/** Context metadata attached to interaction events */
export interface BridgeContext {
  featureName?: string;
  storyId?: string;
  /** Must be a valid InteractionStage value */
  stage: InteractionStage;
}

// @design: BUG-097: Use /\?\s*$/ instead of /\?/ to avoid false positives on code (?., ??, ternary)
const QUESTION_PATTERNS = [/\?\s*$/, /\bwhich\b/i, /\bshould i\b/i, /\bunclear\b/i, /\bplease clarify\b/i];

/** Default interaction timeout when config value is not available (2 minutes) */
const DEFAULT_INTERACTION_TIMEOUT_MS = 120_000;

type AbortResult = { aborted: true };

interface QuestionAbort {
  readonly result: Promise<AbortResult>;
  readonly isAborted: () => boolean;
  readonly markSent: () => void;
  readonly dispose: () => void;
}

function createQuestionAbort(plugin: InteractionPlugin, requestId: string, signal?: AbortSignal): QuestionAbort {
  let aborted = false;
  let sent = false;
  let cancelled = false;
  let resolveAbort!: (result: AbortResult) => void;
  const result = new Promise<AbortResult>((resolve) => {
    resolveAbort = resolve;
  });
  const cancel = async (): Promise<void> => {
    if (cancelled || !plugin.cancel) return;
    cancelled = true;
    try {
      await plugin.cancel(requestId);
    } catch {
      // The turn has ended; cancellation failure cannot change its answer.
    }
  };
  const onAbort = (): void => {
    aborted = true;
    resolveAbort({ aborted: true });
    if (sent) void cancel();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    result,
    isAborted: () => aborted,
    markSent: () => {
      sent = true;
      if (aborted) void cancel();
    },
    dispose: () => signal?.removeEventListener("abort", onAbort),
  };
}

async function sendQuestion(
  plugin: InteractionPlugin,
  request: InteractionRequest,
  abort: QuestionAbort,
): Promise<boolean> {
  const sending = plugin.send(request).then(() => {
    abort.markSent();
    return { sent: true as const };
  });
  const result = await Promise.race([sending, abort.result]);
  return "sent" in result;
}

async function receiveAnswer(
  plugin: InteractionPlugin,
  requestId: string,
  timeoutMs: number,
  abort: QuestionAbort,
): Promise<string> {
  try {
    const receiving = plugin.receive(requestId, timeoutMs).then((response: InteractionResponse) => ({ response }));
    const result = await Promise.race([receiving, abort.result]);
    return "aborted" in result ? "continue" : (result.response.value ?? "continue");
  } catch {
    return "continue";
  }
}

async function answerQuestion(
  plugin: InteractionPlugin,
  context: BridgeContext,
  text: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return "continue";
  const requestId = `ix-${context.stage}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const abort = createQuestionAbort(plugin, requestId, signal);
  try {
    const request: InteractionRequest = {
      id: requestId,
      type: "input",
      featureName: context.featureName ?? "unknown",
      storyId: context.storyId,
      stage: context.stage,
      summary: text,
      fallback: "continue",
      createdAt: Date.now(),
    };
    if (!(await sendQuestion(plugin, request, abort)) || abort.isAborted()) return "continue";
    return await receiveAnswer(plugin, requestId, timeoutMs, abort);
  } catch (error) {
    if (abort.isAborted()) return "continue";
    throw error;
  } finally {
    abort.dispose();
  }
}

/**
 * Build an interactionBridge from an InteractionChain.
 *
 * Returns `undefined` when no plugin is available (chain is null/undefined or
 * `getPrimary()` returns null), which causes the ACP adapter to run in single-turn
 * mode (maxInteractions = 1).
 *
 * @param chain - Initialized InteractionChain (or null/undefined)
 * @param context - Metadata attached to interaction events
 * @param timeoutMs - How long to wait for a human response (default 120s)
 */
export function buildInteractionBridge(
  chain: InteractionChain | null | undefined,
  context: BridgeContext,
  timeoutMs: number = DEFAULT_INTERACTION_TIMEOUT_MS,
): InteractionBridge | undefined {
  const plugin = chain?.getPrimary();
  if (!plugin) return undefined;

  return {
    detectQuestion: async (text: string): Promise<boolean> => QUESTION_PATTERNS.some((p) => p.test(text)),
    onQuestionDetected: (text: string, signal?: AbortSignal): Promise<string> =>
      answerQuestion(plugin, context, text, timeoutMs, signal),
  };
}
