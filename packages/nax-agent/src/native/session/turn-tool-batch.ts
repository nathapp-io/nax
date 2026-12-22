/**
 * The per-batch tool-call loop of the native turn loop.
 *
 * One assistant message may carry several tool calls; this module answers every
 * one of them, applying the six distinct rules the loop has accumulated. It is
 * the largest move out of `turn-loop.ts` and the one with the most invariants,
 * so it is extracted unchanged: the rules are the point, not the plumbing.
 *
 * The batch owns a mutable copy of the transcript for its duration and returns
 * the final array; `interactions` and `codingToolsCalled` accumulate locally and
 * come back as NEW entries, so the caller appends rather than the batch
 * mutating turn-lifetime arrays it does not own.
 *
 * `spinWarned` is a snapshot: it is set by the spin breaker's `onSpinStop`
 * callback during this batch only in tandem with a `terminate` outcome, which
 * breaks the batch immediately — so no later call in the same batch needs the
 * flipped value. The batch reports the resulting `spinStopped` back out.
 */

import type { ToolCall, ToolDefinition } from "@nathapp/nax-ai";
import { NaxError } from "#src/infra/nax-error";
import type { SpinBreaker } from "#src/infra/spin-breaker/index";
import type { InteractionExchange, SendTurnOpts } from "#src/session/session-types";
import { ASK_HUMAN_TOOL_NAME } from "./ask-human.ts";
import type { TranscriptMessage as NativeTranscriptMessage } from "./compaction.ts";
import { type InvalidCallBudget, rewriteToolCallInput } from "./handle-invalid-tool-call.ts";
import type { LoopEventRegistry } from "./loop-events/index.ts";
import { buildToolResult } from "./tool-result.ts";
import { runAskHumanCall } from "./turn-ask-human.ts";
import type { TurnEventEmitter } from "./turn-event-emitter.ts";
import type { TurnDeps } from "./turn-types.ts";

/** A failed Bash/Exec throws; the sandbox status it ran under rides the error's context. */
function thrownSandboxStatus(err: unknown): "sandboxed" | "unsandboxed" | undefined {
  if (!(err instanceof NaxError)) return undefined;
  const status = err.context?.sandbox;
  return status === "sandboxed" || status === "unsandboxed" ? status : undefined;
}

export interface ToolBatchResult {
  readonly messages: readonly NativeTranscriptMessage[];
  /** Only the exchanges recorded in THIS batch; the caller appends them. */
  readonly interactions: readonly InteractionExchange[];
  /** Only the coding tools called in THIS batch; the caller appends them. */
  readonly codingToolsCalled: readonly string[];
  /** The caller breaks out of the while loop on either. */
  readonly spinStopped: boolean;
  readonly budgetExceeded: boolean;
  /**
   * US-002: the turn signal (`deps.signal`) was aborted during this batch.
   * True means the batch answered this-and-later calls with the synthetic
   * "Not run: the turn was cancelled." result and stopped dispatching; the
   * loop throws the abort reason instead of continuing to another round trip.
   * False (never aborted) preserves the pre-feature shape exactly.
   */
  readonly cancelled: boolean;
}

export interface ToolBatchArgs {
  readonly messages: readonly NativeTranscriptMessage[];
  readonly toolCalls: readonly ToolCall[];
  readonly tools: readonly ToolDefinition[];
  readonly codingToolNames: ReadonlySet<string>;
  readonly roundTrips: number;
  readonly opts: SendTurnOpts;
  readonly deps: TurnDeps;
  readonly loopEvents: LoopEventRegistry;
  readonly invalidCallBudget: InvalidCallBudget;
  readonly spinBreaker: SpinBreaker | undefined;
  readonly maxInteractions: number;
  /** Snapshot of the loop's `spinWarned` at batch dispatch. */
  readonly spinWarned: boolean;
  /** Exchanges already recorded this turn, so the ask_human budget is turn-lifetime, not per-batch. */
  readonly interactionsSoFar: number;
  /** S3-3: the turn's event emitter; reports each answered call (no-op without a sink). */
  readonly turnEvents: TurnEventEmitter;
}

/** The per-call `onWaiting` hook: beats activity first, then notifies; absent when neither is in scope. */
function waitingCallback(deps: TurnDeps): { onWaiting?: () => void } {
  if (deps.onWaiting === undefined && deps.onActivity === undefined) return {};
  return {
    onWaiting: () => {
      deps.onActivity?.({ kind: "awaiting_human" });
      try {
        deps.onWaiting?.();
      } catch {
        // notification only — onWaiting throwing must not
        // surface to the tool, the run, or the cancel logic
      }
    },
  };
}

export async function runToolBatch(args: ToolBatchArgs): Promise<ToolBatchResult> {
  const {
    toolCalls,
    tools,
    codingToolNames,
    roundTrips,
    opts,
    deps,
    loopEvents,
    invalidCallBudget,
    spinBreaker,
    maxInteractions,
    spinWarned,
    interactionsSoFar,
    turnEvents,
  } = args;

  let messages: NativeTranscriptMessage[] = [...args.messages];
  const interactions: InteractionExchange[] = [];
  const codingToolsCalled: string[] = [];
  // The ask_human budget counts exchanges across the whole turn, not this
  // batch: `interactionsSoFar` is the caller's count at dispatch, and each
  // successful exchange below advances `recorded` so a second ask in the same
  // batch sees the first one spent.
  let recorded = interactionsSoFar;
  let spinStopped = false;
  // US-002: a cancelled turn signal short-circuits this batch. The check runs
  // at the TOP of every iteration (before activity, before dispatch) so an
  // already-aborted signal at batch start also answers this-and-later calls
  // from the first iteration; an in-flight call (the one that triggered the
  // abort) finishes on its own path, the check begins there.
  let cancelled = false;
  const isTurnCancelled = (): boolean => deps.signal?.aborted === true;

  function answerCancelledFrom(callIndex: number): void {
    cancelled = true;
    for (const outstanding of toolCalls.slice(callIndex)) {
      messages.push(
        buildToolResult({
          toolCallId: outstanding.id,
          content: "Not run: the turn was cancelled.",
          isError: true,
        }),
      );
    }
  }

  for (const [callIndex, call] of toolCalls.entries()) {
    // US-002: check the turn signal FIRST (before spinWarned) so a cancelled
    // turn always synthesises results for every outstanding call. A batch
    // dispatch that arrives with both a frozen `spinWarned` snapshot AND an
    // aborted signal must preserve the one-result-per-id invariant — the
    // cancelled branch is the stronger guarantee, so it wins when both hold.
    // AC1 / AC7 / AC8.
    if (isTurnCancelled()) {
      answerCancelledFrom(callIndex);
      break;
    }
    if (spinWarned) {
      spinStopped = true;
      // The terminal round trip is answer-only. Any subsequent tool call
      // is neither executed nor answered; the fail-spin retry starts from
      // a fresh session and deliberately drops this unanswered request.
      break;
    }
    deps.onActivity?.({ kind: "tool", toolName: call.name });
    let pendingNudge: string | undefined;
    try {
      if (call.name === ASK_HUMAN_TOOL_NAME) {
        // These push sites — and the spin notice below — are answers to a call no
        // tool produced. They use the chokepoint and deliberately fire no
        // `after_tool` event: a policy that shapes tool output has nothing to
        // shape here.
        const outcome = await runAskHumanCall({
          toolCall: call,
          interactionsSoFar: recorded,
          maxInteractions,
          roundTrips,
          interactionHandler: opts.interactionHandler,
          // US-001: a plain `signal: deps.signal` property — a conditional
          // spread would grow this function's complexity, and it sits at its
          // `check:complexity` baseline. The ask branch reads `undefined` as
          // "no signal in scope" and leaves the request shape untouched.
          signal: deps.signal,
        });
        if (outcome.exchange !== undefined) {
          interactions.push(outcome.exchange);
          recorded += 1;
        }
        messages.push(outcome.result);
        continue;
      }
      const outcome = await loopEvents.dispatch("before_tool", { call, tools });
      if (isTurnCancelled()) {
        answerCancelledFrom(callIndex);
        break;
      }
      // nax#2047 Task 4: a tripped invalid-call budget ends the batch with
      // NO result — "a result nobody reads only grows the transcript". None
      // of the four seam outcomes can express that (each answers the call),
      // so the halt is read from the budget the repair handler counts into,
      // and checked before the outcome is applied.
      if (invalidCallBudget.exceeded) break;
      // The spin breaker's stop is a batch-level outcome (nax#2120): every
      // OUTSTANDING call in this batch is answered, not just the triggering
      // one, or the next `complete()` is sent a tool_call with no matching
      // result, which strict providers reject. Answer-only — the loop
      // continues so the model can close the turn out — and synthetic, so
      // no `after_tool` handler sees it.
      if (outcome.kind === "terminate") {
        for (const outstanding of toolCalls.slice(callIndex)) {
          messages.push(
            buildToolResult({
              toolCallId: outstanding.id,
              content: outcome.content,
              isError: outcome.isError,
            }),
          );
        }
        break;
      }
      if (outcome.kind === "block") {
        // Answered on the tool's behalf: the call never runs. A blocked
        // call may still carry the input to record in its place (the
        // invalid-call repair's redacted call), written before the answer.
        if (outcome.input !== undefined) messages = rewriteToolCallInput(messages, call.id, outcome.input);
        turnEvents.toolCall(call, outcome.input);
        const blocked = buildToolResult({ toolCallId: call.id, content: outcome.content, isError: outcome.isError });
        messages.push(blocked);
        turnEvents.toolResult(blocked);
        continue;
      }
      // `allow` and `nudge` may rewrite the call's input; the rewritten value
      // is what the transcript records and what the tool is invoked with, so
      // the model's own history stays a truthful account of what ran.
      const rewritten = outcome.input;
      const input = rewritten ?? call.input;
      if (rewritten !== undefined) messages = rewriteToolCallInput(messages, call.id, rewritten);
      const nudgeText = outcome.kind === "nudge" ? outcome.text : undefined;
      pendingNudge = nudgeText;
      const kind = codingToolNames.has(call.name) ? "coding-tool" : "context-tool";
      if (kind === "coding-tool") codingToolsCalled.push(call.name);
      turnEvents.toolCall(call, rewritten);
      const answer = await opts.interactionHandler.onInteraction(
        kind === "coding-tool"
          ? {
              kind,
              name: call.name,
              // MUST be `input`, NOT `call.input`. #2162's US-002 added a
              // `before_tool` `allow` outcome that may REWRITE the input;
              // the merged line is `input: (input ?? {}) as Record<...>`
              // where `input = rewritten ?? call.input` (turn-loop.ts:448).
              // Using `call.input` here runs the tool on the model's
              // original arguments while `rewriteToolCallInput` has already
              // recorded the corrected ones — execution and transcript
              // diverge, silently, with no test in this plan covering it.
              input: (input ?? {}) as Record<string, unknown>,
              ...(opts.turnId !== undefined ? { turnId: opts.turnId } : {}),
              roundTrips,
              toolCallId: call.id,
              deferModelTruncation: true,
              // US-002: forward the per-turn signal into the coding-tool
              // request. The handler copies it onto the `ToolCallContext`
              // and `runTool` copies it onto the tool's `ToolRunContext`, so
              // an in-flight tool observes the turn's cancellation. Absent
              // when no signal is in scope (the no-signal regression guard).
              ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
              // US-002 AC14: forward the per-turn onWaiting callback too.
              // Without this forwarding the `onWaiting` field on the request
              // is unreachable from native tool dispatch, leaving the
              // handler's onWaiting-forwarding plumbing inert in the real
              // native path. Absent when no watcher is in scope.
              //
              // US-004 AC1: the forwarded onWaiting ALSO emits awaiting_human
              // activity through deps.onActivity — a bare forwarding of
              // deps.onWaiting never reaches the activity hook, so the
              // watchdog would still cancel a turn that is legitimately
              // waiting on a human approval prompt.
              //
              // Activity is emitted FIRST so a throwing onWaiting does not
              // suppress the watchdog beat. The onWaiting call is wrapped in
              // try/catch because it is a notification, not a gate — the
              // request proceeds either way.
              ...waitingCallback(deps),
            }
          : { kind, name: call.name, input },
      );
      const answerText = answer?.answer ?? "";
      // Genuine execution: the result is shaped by `after_tool` BEFORE it
      // enters the array, which is what makes the event safe by
      // construction (no handler can rewrite history). `denied` is threaded
      // through untouched — a refused Write is not a crashed Write
      // (ADR-029 s5) — and `nudge` prefixes the surviving content.
      // Model-facing truncation (US-003) is the LAST of those handlers, so it
      // shapes whatever earlier handlers produced; the payload carries the
      // tool identity and the pending nudge, whose bytes the handler reserves
      // out of this result's budget before `withNudge` prepends it below.
      const patch = await loopEvents.dispatch("after_tool", {
        content: answerText,
        denied: answer?.denied,
        toolName: call.name,
        callId: call.id,
        ...(nudgeText !== undefined ? { nudgeText } : {}),
      });
      const result = buildToolResult({
        toolCallId: call.id,
        content: patch.content ?? answerText,
        nudgeText,
        isError: patch.isError,
        denied: answer?.denied,
        // The images come from the handler's answer, beside the patch rather
        // than through it: `after_tool` shapes content only, so a policy cannot
        // invent a picture or drop the one the tool produced. The builder keeps
        // an absent or empty list off the message, as it does for `isError`.
        images: answer?.images,
      });
      answer?.finalizeAudit?.(result.content);
      messages.push(result);
      turnEvents.toolResult(result, answer?.sandbox);
      // The breaker observed the call through the seam, i.e. with whatever
      // input a handler rewrote in place — so the result has to be noted
      // against that same input, or the key misses and result-based
      // repetition detection silently stops for rewritten calls.
      // The answer's images ride along: their bytes are part of the result's
      // identity, and two different screenshots Read from the same path carry
      // identical text (the label names only the MIME type, the pixels and the
      // byte count), so a changing image would otherwise read as "no progress".
      spinBreaker?.noteResult(call.name, input, answerText, answer?.images);
    } catch (err) {
      // A tool failure is data, not a turn failure: the existing pull-tool
      // contract already surfaces a handler throw as status "error". The
      // event still fires — a policy that bounds result size has to see the
      // results that arrive as errors too.
      const errorText = err instanceof Error ? err.message : String(err);
      const patch = await loopEvents.dispatch("after_tool", {
        content: errorText,
        isError: true,
        toolName: call.name,
        callId: call.id,
        ...(pendingNudge !== undefined ? { nudgeText: pendingNudge } : {}),
      });
      const failed = buildToolResult({
        toolCallId: call.id,
        content: patch.content ?? errorText,
        nudgeText: pendingNudge,
        isError: patch.isError ?? true,
      });
      messages.push(failed);
      turnEvents.toolResult(failed, thrownSandboxStatus(err));
    }
  }

  return {
    messages,
    interactions,
    codingToolsCalled,
    spinStopped,
    budgetExceeded: invalidCallBudget.exceeded,
    // US-002: true when this batch saw an aborted `deps.signal` between tool
    // calls; the loop throws the abort reason instead of issuing another
    // round trip. A batch that never consulted a signal — the normal
    // pre-feature path — never sees an aborted signal, so this stays false
    // and the result shape is unchanged.
    cancelled: cancelled || isTurnCancelled(),
  };
}
