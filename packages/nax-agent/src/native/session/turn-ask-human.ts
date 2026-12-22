/**
 * The `ask_human` branch of the turn loop's tool-call batch.
 *
 * Extracted unchanged. It is not an ordinary tool call: no tool produced it,
 * so it deliberately fires no `before_tool`/`after_tool` event — a policy that
 * shapes tool output has nothing to shape here.
 *
 * US-002 split it in two: `runAskHumanCall` reads the model's call (parsing an
 * optional `questions` set and refusing a malformed one without asking
 * anyone), and `handleAskHumanCall` performs the ask. Keeping the parse here
 * rather than inline in the batch keeps `runToolBatch` under the complexity
 * gate, and keeps every rule of this one branch in the module that owns it.
 *
 * US-001 gives the branch the turn's abort signal: a question nobody answers
 * must not outlive the turn that asked it. An already-aborted signal asks
 * nobody, an abort while the question is pending ends the wait at once, and a
 * cancelled question is never an exchange — so it spends no budget and is not
 * recorded. The budget check stays first, and a `null` answer with no abort
 * keeps its "No human operator" meaning.
 */

import type { ToolCall } from "@nathapp/nax-ai";
import { raceAbort } from "#src/internal/race-abort";
import { type ChoiceQuestion, parseChoiceQuestions, renderChoiceQuestionsText } from "#src/session/choice-questions";
import type { AdapterInteraction, AdapterInteractionResponse } from "#src/session/interaction-handler";
import type { InteractionExchange, SendTurnOpts } from "#src/session/session-types";
import { NATIVE_CHOICE_MAX_OPTIONS } from "./ask-human.ts";
import { buildToolResult, type ToolResultMessage } from "./tool-result.ts";

export interface AskHumanOutcome {
  /** Appended to the message array by the caller. */
  readonly result: ToolResultMessage;
  /** Present only when a real exchange happened; the caller pushes it. */
  readonly exchange?: InteractionExchange;
}

/**
 * US-002: what an `ask_human` call's `questions` input yielded. An absent input
 * is the plain text ask (no `questions` on the request at all); a present but
 * malformed one carries the parser's reason.
 */
type NativeQuestions =
  | { readonly ok: true; readonly questions?: readonly ChoiceQuestion[] }
  | { readonly ok: false; readonly reason: string };

/** Prefix on every malformed-`questions` answer, so the model can tell a refused set from a tool error. */
const INVALID_QUESTIONS_PREFIX = "Invalid questions: ";

/** The answer a cancelled question gets: the same text the batch already uses for cancelled calls. */
const CANCELLED_ASK_CONTENT = "Not run: the turn was cancelled.";

/** One question as the handler receives it. */
type QuestionRequest = Extract<AdapterInteraction, { kind: "question" }>;

function readNativeQuestions(input: unknown): NativeQuestions {
  if (input === undefined) return { ok: true };
  const parsed = parseChoiceQuestions(input, { maxOptions: NATIVE_CHOICE_MAX_OPTIONS, allowOther: true });
  return parsed.ok ? { ok: true, questions: parsed.questions } : { ok: false, reason: parsed.reason };
}

/** A cancelled question: no exchange, so no budget is spent and nothing is recorded (US-001). */
function cancelledOutcome(toolCallId: string): AskHumanOutcome {
  return {
    result: buildToolResult({ toolCallId, content: CANCELLED_ASK_CONTENT, isError: true }),
  };
}

/**
 * The request one question sends: the plain `{ kind, text }` a handler written
 * against the original shape expects, plus the prompt and questions for a
 * choice ask, plus the turn's signal when the turn has one. An absent signal
 * leaves the key off entirely, so the no-signal request shape is unchanged.
 */
function questionRequest(args: {
  readonly question: string;
  readonly questions?: readonly ChoiceQuestion[];
  readonly signal?: AbortSignal | undefined;
}): QuestionRequest {
  const { question, questions, signal } = args;
  const text = questions === undefined ? question : renderChoiceQuestionsText(question, questions);
  const request: QuestionRequest =
    questions === undefined ? { kind: "question", text } : { kind: "question", text, prompt: question, questions };
  return signal === undefined ? request : { ...request, signal };
}

/**
 * Has the turn already abandoned this question?
 *
 * A helper rather than an inline `signal?.aborted === true` at each check site:
 * TypeScript carries the `false` narrowing of a direct property check across the
 * `await` in `awaitAnswer`, where the signal is free to abort underneath us.
 */
function hasAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Wait for the handler's answer, ending the wait at once when `signal` aborts.
 *
 * US-001. Three rules live here because they are one decision:
 * - `raceAbort` only listens for a LATER abort, so a signal that aborted while
 *   `onInteraction` was being called — before it returned its promise — is
 *   checked here too;
 * - the handler's promise is always observed, so a rejection after the wait
 *   ended is never an unhandled rejection;
 * - however the wait ends, by value or by rejection, an aborted signal is the
 *   cancelled answer — which `undefined` reports, keeping a `null` answer with
 *   no abort (the no-operator answer) distinguishable.
 */
async function awaitAnswer(args: {
  readonly work: Promise<AdapterInteractionResponse | null>;
  readonly signal: AbortSignal | undefined;
}): Promise<AdapterInteractionResponse | null | undefined> {
  const { work, signal } = args;
  // Observed first: an abort below may leave this promise unawaited.
  void work.catch(() => {});
  if (hasAborted(signal)) return undefined;

  let answer: AdapterInteractionResponse | null;
  try {
    // The `null` placeholder is never read: the abort check below decides.
    answer = signal === undefined ? await work : await raceAbort(work, signal, () => null);
  } catch (err) {
    // A handler that rejects from its own abort listener is a cancelled
    // question, not a turn failure.
    if (hasAborted(signal)) return undefined;
    throw err;
  }
  // An answer that arrives after the abort is ignored.
  return hasAborted(signal) ? undefined : answer;
}

/**
 * The whole branch for one model call: read the questions, then ask. A
 * malformed `questions` set answers the call with the parser's reason — the
 * model can fix the one field it got wrong — and asks nobody: no interaction,
 * and no budget spent, so a corrected second call in the same turn is still
 * answerable. The parse is the gate the schema cannot be (a provider may ignore
 * it).
 */
export async function runAskHumanCall(args: {
  readonly toolCall: ToolCall;
  readonly interactionsSoFar: number;
  readonly maxInteractions: number;
  readonly roundTrips: number;
  readonly interactionHandler: SendTurnOpts["interactionHandler"];
  /** US-001: the turn's abort signal; the wait ends when it aborts. */
  readonly signal?: AbortSignal | undefined;
}): Promise<AskHumanOutcome> {
  const { toolCall, interactionsSoFar, maxInteractions, roundTrips, interactionHandler, signal } = args;
  const input: { text?: unknown; questions?: unknown } | undefined = toolCall.input as
    | { text?: unknown; questions?: unknown }
    | undefined;
  const choice = readNativeQuestions(input?.questions);
  if (!choice.ok) {
    return {
      result: buildToolResult({
        toolCallId: toolCall.id,
        content: `${INVALID_QUESTIONS_PREFIX}${choice.reason}`,
        isError: true,
      }),
    };
  }
  return handleAskHumanCall({
    toolCallId: toolCall.id,
    question: String(input?.text ?? ""),
    ...(choice.questions !== undefined ? { questions: choice.questions } : {}),
    interactionsSoFar,
    maxInteractions,
    roundTrips,
    interactionHandler,
    signal,
  });
}

export async function handleAskHumanCall(args: {
  readonly toolCallId: string;
  readonly question: string;
  /**
   * US-002: the parsed choice questions the call carried. Present only for a
   * choice ask — the plain `{ text }` ask sends exactly `{ kind, text }`, so a
   * handler written against the old request shape sees no difference.
   */
  readonly questions?: readonly ChoiceQuestion[];
  readonly interactionsSoFar: number;
  readonly maxInteractions: number;
  readonly roundTrips: number;
  readonly interactionHandler: SendTurnOpts["interactionHandler"];
  /** US-001: the turn's abort signal; the wait ends when it aborts. */
  readonly signal?: AbortSignal | undefined;
}): Promise<AskHumanOutcome> {
  const {
    toolCallId,
    question,
    questions,
    interactionsSoFar,
    maxInteractions,
    roundTrips,
    interactionHandler,
    signal,
  } = args;

  // An unset budget (maxInteractions undefined -> 0) keeps the tool unadvertised
  // above AND refuses a call made anyway. "No budget configured" must not
  // read as "unlimited" — that inverts the property this budget provides.
  // US-001: this check stays FIRST — a spent budget answers with the budget
  // text whether or not the signal is aborted.
  if (interactionsSoFar >= maxInteractions) {
    return {
      result: buildToolResult({
        toolCallId,
        content: "The human Q&A budget for this turn is spent. Proceed on your best judgement.",
        isError: true,
      }),
    };
  }

  // US-001: a signal that is already aborted asks nobody.
  if (hasAborted(signal)) return cancelledOutcome(toolCallId);

  // A choice ask renders its prompt and numbered options into `text`, so a
  // handler that reads only `text` still shows every option; the parsed
  // questions ride along for a handler that can draw them as a form or card.
  const request = questionRequest({
    question,
    ...(questions !== undefined ? { questions } : {}),
    signal,
  });
  const text = request.text;
  let work: Promise<AdapterInteractionResponse | null>;
  try {
    work = interactionHandler.onInteraction(request);
  } catch (err) {
    // A handler that aborts the turn and then throws SYNCHRONOUSLY — before it
    // has returned a promise there is nothing for `awaitAnswer` to race — is
    // still a cancelled question; any other synchronous throw is the handler's
    // own error and propagates as it always did.
    if (hasAborted(signal)) return cancelledOutcome(toolCallId);
    throw err;
  }
  const answer = await awaitAnswer({ work, signal });

  // US-001: the wait ended on an abort — the call is answered with the
  // cancelled text and no exchange, so it spends no budget and is not recorded.
  if (answer === undefined) return cancelledOutcome(toolCallId);

  // A null answer means no operator is reachable — run-interaction-handler
  // returns null for kind:"question" when no interactionBridge is
  // configured. That is not an exchange: it must not consume budget and
  // must not be recorded as a question the operator answered with "". A null
  // the handler returned BECAUSE the turn aborted reached the branch above.
  if (answer === null) {
    return {
      result: buildToolResult({
        toolCallId,
        content: "No human operator is available for this run. Proceed on your best judgement.",
        isError: true,
      }),
    };
  }

  return {
    result: buildToolResult({ toolCallId, content: answer.answer }),
    exchange: { turnIndex: roundTrips, question: text, reply: answer.answer },
  };
}
