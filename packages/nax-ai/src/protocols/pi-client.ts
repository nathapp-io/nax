/**
 * The pi-ai-backed protocol.
 *
 * This file and the two other files on the ALLOWED list in
 * scripts/check-pi-ai-imports.ts are the only places pi-ai may be imported.
 * Nothing exported here may expose a pi-ai type in a shape a consumer sees.
 *
 * One implementation serves all four protocols. They differ only in where a
 * system prompt sits in the wire request, and pi-ai's Context carries it in a
 * dedicated field, so on this path the difference does not exist. The protocol
 * name is still a parameter because a per-api quirk would branch on it.
 */

import type {
  Api,
  AssistantMessageEvent,
  Context,
  JsonObject,
  Model,
  MutableModels,
  Message as PiMessage,
  Provider as PiProvider,
  Tool as PiTool,
  Usage as PiUsage,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { envApiKeyAuth, getSupportedThinkingLevels, normalizeContext } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createProvider } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createPiAuthResolver, toPiCredentialStore } from "../auth/pi-auth.ts";
import type { AuthResolver, ResolvedAuth } from "../auth/resolver.ts";
import {
  assertOverrideModelProvider,
  assertOverrideModelRouting,
  assertOverrideModelThinkingBudget,
  assertOverrideModelThinkingFormat,
} from "../providers/override-model.ts";
import type {
  OpenRouterRouting,
  PercentileTarget,
  Pricing,
  ProviderOverride,
  ResolvedModel,
} from "../providers/types.ts";
import type { CredentialStore, StopReason } from "../types.ts";
import { toTokenUsage, totalTokens } from "../usage.ts";
import { clientUserAgent, vendorAppHeaders } from "./client-app.ts";
import { type DirectFallback, dropGatewayHeaders } from "./direct-fallback.ts";
import { observeErrorResponses } from "./error-response-fetch.ts";
import {
  AuthResolutionError,
  classifyProviderError,
  classifyThrown,
  forbidsRetry,
  ProtocolSetupError,
  parseRetryAfter,
  statusFromSdkMessage,
} from "./errors.ts";
import {
  dropCredentialHeaders,
  GATEWAY_PROVIDER_ID,
  type GatewayOptions,
  type GatewayProbe,
  isGatewayRouted,
  probedGatewayFetch,
  reservedGatewayProviderMessage,
} from "./gateway.ts";
import type { PiProtocolOptions } from "./pi-protocols.ts";
import {
  assertValidHeaders,
  assertValidSessionId,
  assertValidUserAgent,
  mergeRequestHeaders,
  withoutEmpty,
} from "./request-headers.ts";
import { vendorSessionHeaders } from "./session-id.ts";
import { createToolArgAccumulator, parseToolArgs } from "./tool-args.ts";
import type {
  ConversationMessage,
  ImageAttachment,
  Protocol,
  ProtocolEvent,
  ProtocolRequest,
  ThinkingBlock,
  ThinkingLevel,
  Transport,
} from "./types.ts";
import { THINKING_LEVELS } from "./types.ts";

export interface PiResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
}

export type PiStreamFn = (
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  /**
   * Called once, before the body is consumed. pi-ai's error event carries no
   * status and no retry-after, so without this the classifier would return
   * "unknown" for every failure and the consumer's retry policy — which M1
   * section 10.1 deliberately assigns to the consumer — would be blind.
   */
  onResponse: (response: PiResponse) => void,
) => AsyncIterable<AssistantMessageEvent>;

export interface PiDeps {
  readonly resolveModel: (modelId: string, provider?: string) => Promise<Model<Api>>;
  readonly stream: PiStreamFn;
}

/**
 * pi-ai's Message requires a timestamp, but no wire module under its api/
 * directory reads one. A constant keeps translation deterministic; Date.now()
 * would make tests flap over a field that is never sent.
 */
const NO_TIMESTAMP = 0;

/** Placeholder accounting for a replayed assistant turn. Never sent upstream. */
const NO_USAGE: PiUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function toPiTool(tool: ProtocolRequest["tools"] extends readonly (infer T)[] | undefined ? T : never): PiTool {
  return {
    name: tool.name,
    description: tool.description,
    // pi-ai types this as a TypeBox TSchema, which is a JSON Schema object at
    // runtime. nax-ai does not validate schemas; it forwards what it was given.
    parameters: tool.inputSchema as PiTool["parameters"],
    ...(tool.constrainedSampling !== undefined ? { constrainedSampling: tool.constrainedSampling } : {}),
  };
}

/**
 * pi's ThinkingContent, from our ThinkingBlock. `thinkingSignature` is left
 * unset rather than "" when absent, because pi's own request-side handling
 * (dist/api/anthropic-messages.js:923-957) treats "no signature" and "empty
 * signature" differently — a synthesised "" would pick the wrong branch.
 */
function toPiThinking(block: ThinkingBlock): {
  type: "thinking";
  thinking: string;
  thinkingSignature?: string;
  redacted?: boolean;
} {
  return {
    type: "thinking",
    thinking: block.text,
    ...(block.signature !== undefined ? { thinkingSignature: block.signature } : {}),
    ...(block.redacted !== undefined ? { redacted: block.redacted } : {}),
  };
}

/** One part of a pi tool result's content. */
type PiToolResultPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

/**
 * What a tool-result image becomes when the model cannot see it: one line per
 * image, naming the type and, when the attachment carries them, the
 * dimensions. The bytes are left out entirely — a model that cannot decode an
 * image gains nothing from several thousand base64 characters, and the note is
 * the only thing it can act on.
 */
function imageNotShownNote(image: ImageAttachment): string {
  const size = image.width !== undefined && image.height !== undefined ? ` ${image.width}x${image.height}` : "";
  return `[image not shown: this model does not accept image input (${image.mimeType}${size})]`;
}

/**
 * The wire content of one tool result.
 *
 * This is the one place nax decides vision support for a tool-result image, so
 * a conversation that switches to a text-only model mid-session degrades the
 * same way it would have from the start: the images are replaced by notes
 * rather than sent and rejected. Only `type`, `data` and `mimeType` are
 * carried — `width`, `height` and `source` are display-side facts.
 */
function toPiToolResultContent(
  content: string,
  images: readonly ImageAttachment[] | undefined,
  model: Model<Api>,
): PiToolResultPart[] {
  if (images === undefined || images.length === 0) return [{ type: "text", text: content }];
  if (model.input.includes("image")) {
    return [
      { type: "text", text: content },
      ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
    ];
  }
  return [{ type: "text", text: [content, ...images.map(imageNotShownNote)].join("\n") }];
}

function toPiMessages(messages: readonly ConversationMessage[], model: Model<Api>): PiMessage[] {
  const toolNames = new Map<string, string>();
  const out: PiMessage[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      out.push({
        role: "user",
        content: message.images?.length
          ? [
              ...message.images.map((image) => ({
                type: "image" as const,
                data: image.data,
                mimeType: image.mimeType,
              })),
              ...(message.content === "" ? [] : [{ type: "text" as const, text: message.content }]),
            ]
          : message.content,
        timestamp: NO_TIMESTAMP,
      });
      continue;
    }

    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) toolNames.set(call.id, call.name);
      out.push({
        role: "assistant",
        content: [
          // Anthropic requires thinking blocks to lead the assistant
          // message when present — this is a wire ordering requirement, not
          // a style choice, so it goes first unconditionally.
          ...(message.thinking ?? []).map(toPiThinking),
          ...(message.content === "" ? [] : [{ type: "text" as const, text: message.content }]),
          ...(message.toolCalls ?? []).map((call) => ({
            type: "toolCall" as const,
            id: call.id,
            name: call.name,
            // pi-ai 0.86.0 narrowed ToolCall.arguments from Record<string,
            // unknown> to its own JsonObject. nax-ai does not validate tool
            // arguments — it forwards what the consumer was given, the same
            // way toPiTool forwards an unvalidated schema — so this asserts
            // the shape rather than proving it.
            arguments: (call.input ?? {}) as JsonObject,
          })),
        ],
        // The author, not the current model: pi-ai's transformMessages compares
        // provider/api/model to decide whether thinking signatures replay.
        api: model.api,
        provider: message.origin?.provider ?? model.provider,
        model: message.origin?.model ?? model.id,
        usage: NO_USAGE,
        stopReason: "stop",
        timestamp: NO_TIMESTAMP,
      });
      continue;
    }

    // toolName is not on our ConversationMessage but is read on the wire by
    // several providers, so it is recovered from the call that produced this
    // result. No match means the caller assembled an impossible conversation.
    const toolName = toolNames.get(message.toolCallId);
    if (toolName === undefined) {
      throw new ProtocolSetupError(
        `Tool result references tool call "${message.toolCallId}", which no earlier assistant message made.`,
      );
    }

    out.push({
      role: "toolResult",
      toolCallId: message.toolCallId,
      toolName,
      content: toPiToolResultContent(message.content, message.images, model),
      isError: message.isError ?? false,
      timestamp: NO_TIMESTAMP,
    });
  }

  return out;
}

export function toPiContext(req: ProtocolRequest, model: Model<Api>): Context {
  return {
    ...(req.system !== undefined ? { systemPrompt: req.system } : {}),
    messages: toPiMessages(req.messages, model),
    ...(req.tools !== undefined ? { tools: req.tools.map(toPiTool) } : {}),
  };
}

export function toPiOptions(req: ProtocolRequest): SimpleStreamOptions {
  return {
    ...(req.toolChoice !== undefined ? { toolChoice: req.toolChoice } : {}),
    ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.thinkingBudgets !== undefined ? { thinkingBudgets: { ...req.thinkingBudgets } } : {}),
    ...(req.cacheRetention !== undefined ? { cacheRetention: req.cacheRetention } : {}),
    ...(req.signal !== undefined ? { signal: req.signal } : {}),
    ...(req.headers !== undefined ? { headers: { ...req.headers } } : {}),
    // Empty is treated as absent, matching vendorSessionHeaders: an id that
    // cannot identify anything should not reach pi as though it could.
    ...(req.sessionId !== undefined && req.sessionId !== "" ? { sessionId: req.sessionId } : {}),
    // pi-ai's scale has no "off", so "off" is sent as the absence of the
    // field: mapping it to a value would silently enable thinking. Absence
    // disables thinking only where the model allows "off"; via the client,
    // "off" is clamped away for a model that does not, so it never reaches
    // here as such on that path.
    ...(req.thinking !== undefined && req.thinking !== "off" ? { reasoning: req.thinking } : {}),
  };
}

/**
 * pi-ai's terminal reasons, narrowed to ours.
 *
 * "deferred" is absent by design: we never request a deferred response, so
 * receiving one means an assumption broke and it must surface rather than be
 * folded into "stop". "content_filter" has no pi-ai equivalent and is
 * unreachable here; it exists for a hand-written backend.
 */
const STOP_REASONS: Readonly<Record<string, StopReason>> = {
  stop: "stop",
  length: "length",
  toolUse: "tool_use",
};

/** The in-progress tool call at a content index, when there is one. */
function toolCallAt(partial: { content: readonly unknown[] }, index: number): { id: string; name: string } | undefined {
  const block = partial.content[index];
  if (typeof block !== "object" || block === null) return undefined;
  const candidate = block as { type?: unknown; id?: unknown; name?: unknown };
  if (candidate.type !== "toolCall" || typeof candidate.id !== "string" || typeof candidate.name !== "string") {
    return undefined;
  }
  return { id: candidate.id, name: candidate.name };
}

/**
 * The input a finished tool call is reported with.
 *
 * nax sees only the argument text it accumulated from `toolcall_delta`, but a
 * provider is free to send the whole argument object once, on the item that
 * finishes the call, and emit no delta at all: OpenAI Responses replaces the
 * streamed text at `output_item.done` without pushing a delta for the
 * replacement. The accumulation then parses as `{}` while pi's own message
 * already holds `{"city":"KL"}`, and reporting the accumulation loses the call
 * (finding 3). So pi's completed object wins whenever it is trustworthy.
 *
 * `argumentsError` is pi's own verdict that the completed text was not a JSON
 * object (`arguments` is `{}` in that case), so it keeps the accumulation —
 * and so does a completed value that is not a plain object, which a
 * hand-written backend could hand over. In both of those the accumulated
 * deltas remain the only source of truth nax has. That "keeps the
 * accumulation" reading applies only when there IS one: `argumentsError` with
 * no accumulated deltas (or an accumulation that is empty, such as a single
 * zero-length delta) never reaches here — the caller reports it as a
 * bad-request error, because there is no input to fall back to and reporting
 * `{}` would hand back a successful call that carries no arguments at all.
 */
function completedToolInput(
  toolCall: { readonly arguments: JsonObject; readonly argumentsError?: string },
  accumulated: unknown,
): unknown {
  if (toolCall.argumentsError !== undefined) return accumulated;
  const completed: unknown = toolCall.arguments;
  if (typeof completed !== "object" || completed === null || Array.isArray(completed)) return accumulated;
  return completed;
}

/**
 * The signature and redacted flag for the thinking block at a content index,
 * when the block at that index has that shape. `thinking_end`'s own event
 * carries no signature — pi accumulates it onto the block in `partial`
 * during the stream (signature_delta, dist/api/anthropic-messages.js:501-502)
 * so by the time the block ends it is complete there. Same trap as
 * `toolCallAt` above: the terminal event is missing fields only the partial
 * carries.
 */
function thinkingBlockAt(
  partial: { content: readonly unknown[] },
  index: number,
): { signature?: string; redacted?: boolean } {
  const block = partial.content[index];
  if (typeof block !== "object" || block === null) return {};
  const candidate = block as { type?: unknown; thinkingSignature?: unknown; redacted?: unknown };
  if (candidate.type !== "thinking") return {};
  return {
    ...(typeof candidate.thinkingSignature === "string" ? { signature: candidate.thinkingSignature } : {}),
    ...(typeof candidate.redacted === "boolean" ? { redacted: candidate.redacted } : {}),
  };
}

/**
 * A complete thinking block held back until the stream ends.
 *
 * `contentIndex` is kept because the terminal message is the only place a
 * signature fit for a stateless replay appears: a provider may send the
 * encrypted payload in the closing item rather than with the text, and pi-ai
 * backfills it onto the message's block in `finalizeResponse` after
 * `thinking_end` has already fired with a partial that lacked it (finding 7).
 */
interface HeldThinking {
  readonly contentIndex: number;
  readonly text: string;
  readonly signature?: string;
  readonly redacted?: boolean;
}

/**
 * One held block, as the event to emit for it.
 *
 * `terminal` is the message a `done` event carries and is absent on every
 * other end of the stream: an error, a drain, a truncated stream or a throw
 * reports the values `thinking_end` held, because a failing stream never
 * produced a terminal item worth trusting. When it is present, a field it
 * carries replaces the held one and a field it omits keeps it — the text
 * always comes from `thinking_end`, since that is the block whose boundaries
 * the stream declared.
 */
function heldThinkingEvent(held: HeldThinking, terminal?: { content: readonly unknown[] }): ProtocolEvent {
  const terminalMeta = terminal === undefined ? {} : thinkingBlockAt(terminal, held.contentIndex);
  const signature = terminalMeta.signature ?? held.signature;
  const redacted = terminalMeta.redacted ?? held.redacted;
  return {
    type: "thinking",
    block: {
      text: held.text,
      ...(signature !== undefined ? { signature } : {}),
      ...(redacted !== undefined ? { redacted } : {}),
    },
  };
}

export function createPiProtocol(name: string, deps: PiDeps): Protocol {
  return {
    name,

    async *stream(req: ProtocolRequest): AsyncIterable<ProtocolEvent> {
      const model = await deps.resolveModel(req.model, req.provider);
      let observed: PiResponse | undefined;
      const events = deps.stream(model, toPiContext(req, model), toPiOptions(req), (response) => {
        observed = response;
      });
      const toolArgs = createToolArgAccumulator();
      /**
       * Text emitted per content index, so `text_end` can deliver a suffix its
       * deltas never carried. Entries are removed when their block ends; a
       * block whose `text_end` never arrives simply goes with the stream —
       * there is no `done`-time flush, because the terminal message's blocks
       * are not a source nax reconciles text from.
       */
      const emittedText = new Map<number, string>();
      let malformedToolArgs: Extract<ProtocolEvent, { type: "error" }> | undefined;
      // Complete thinking blocks, in the order their thinking_end events
      // arrived. Held rather than emitted there so the terminal message can
      // supply the signature a stateless replay needs.
      const heldThinking: HeldThinking[] = [];

      /**
       * Emits every held block and forgets them. Absent `terminal` is the
       * "the stream did not end well" case, which keeps the thinking_end values.
       *
       * The abort check lives here rather than at each call site: a request the
       * caller cancelled must not hand back a thinking block on ANY ending —
       * including a `done` pi-ai delivers after the abort — and one guard
       * forgotten at one call site is one leaked block (finding F1). The held
       * blocks are dropped either way, so a later path cannot resurrect them.
       */
      const flushThinking = (terminal?: { content: readonly unknown[] }): ProtocolEvent[] => {
        const held = heldThinking.splice(0);
        return req.signal?.aborted ? [] : held.map((block) => heldThinkingEvent(block, terminal));
      };

      try {
        for await (const event of events) {
          // Once a tool call is malformed, keep consuming pi's stream so the
          // terminal event can still report usage, but do not expose anything
          // after the malformed call except its final usage and one error.
          if (malformedToolArgs !== undefined) {
            if (event.type === "done") {
              // Held values, never the terminal message's: the response is not
              // replayable with a tool call whose arguments did not parse.
              yield* flushThinking();
              yield { type: "usage", usage: toTokenUsage(event.message.usage) };
              yield malformedToolArgs;
              return;
            }
            if (event.type === "error") {
              const usage = toTokenUsage(event.error.usage);
              yield* flushThinking();
              if (totalTokens(usage) > 0) yield { type: "usage", usage };
              if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
              yield malformedToolArgs;
              return;
            }
            continue;
          }

          switch (event.type) {
            case "text_delta":
              // Remembered per content index so text_end can tell what it still
              // owes the consumer: a provider may deliver a block's text only on
              // the item that closes it, and the deltas then carry nothing.
              emittedText.set(event.contentIndex, (emittedText.get(event.contentIndex) ?? "") + event.delta);
              yield { type: "text-delta", text: event.delta };
              break;

            case "text_end": {
              // The terminal content is authoritative about what the block says,
              // but text already emitted cannot be retracted. So only a content
              // that EXTENDS what this index delivered adds the missing suffix
              // (finding 8: a stream answering "42" only on text_end answered
              // nothing at all). Equal is already delivered; divergent is a
              // provider inconsistency the deltas stand for.
              const emitted = emittedText.get(event.contentIndex) ?? "";
              emittedText.delete(event.contentIndex);
              if (event.content.startsWith(emitted) && event.content.length > emitted.length) {
                yield { type: "text-delta", text: event.content.slice(emitted.length) };
              }
              break;
            }

            case "thinking_delta":
              yield { type: "thinking-delta", text: event.delta };
              break;

            case "thinking_end": {
              // Held, not emitted. The signature a stateless replay needs
              // (OpenAI Responses' encrypted reasoning payload) can arrive only
              // with the item that closes the response, and pi-ai backfills it
              // onto the terminal message's block after this event fired — so
              // the partial read here is incomplete by construction, and the
              // emittable block exists only once the stream ends. The text is
              // taken from the event regardless: losing it is worse than
              // losing a signature, even when the block at this content index
              // is not the shape we expect.
              const { signature, redacted } = thinkingBlockAt(event.partial, event.contentIndex);
              heldThinking.push({
                contentIndex: event.contentIndex,
                text: event.content,
                ...(signature !== undefined ? { signature } : {}),
                ...(redacted !== undefined ? { redacted } : {}),
              });
              break;
            }

            case "toolcall_delta": {
              // The delta carries neither id nor name; both are only on the
              // in-progress call block that partial.content holds at this index.
              const call = toolCallAt(event.partial, event.contentIndex);
              if (call === undefined) break;
              const rawInput = toolArgs.append(call.id, call.name, event.delta);
              yield { type: "tool-call-partial", id: call.id, name: call.name, rawInput };
              break;
            }

            case "toolcall_end": {
              const pending = toolArgs.take(event.toolCall.id);
              // pi reports argumentsError when the completed argument text was
              // not a JSON object. With no accumulation to fall back on there is
              // no input at all, so this takes the same draining bad-request path
              // as an accumulation that failed to parse (finding 9). An empty
              // accumulation is the same case: one zero-length delta records an
              // entry whose raw text says nothing.
              if (event.toolCall.argumentsError !== undefined && (pending === undefined || pending.raw === "")) {
                malformedToolArgs = {
                  type: "error",
                  error: {
                    kind: "bad-request",
                    message: `Tool "${event.toolCall.name}" returned unparseable arguments.`,
                    cause: event.toolCall.argumentsError,
                  },
                };
                break;
              }
              let input: unknown;
              try {
                input = parseToolArgs(pending?.raw ?? "");
              } catch (cause) {
                // Keep the same bad-request details, but drain pi's stream so
                // terminal token usage is not discarded with the malformed call.
                malformedToolArgs = {
                  type: "error",
                  error: {
                    kind: "bad-request",
                    message: `Tool "${event.toolCall.name}" returned unparseable arguments.`,
                    cause,
                  },
                };
                break;
              }
              yield {
                type: "tool-call",
                call: {
                  id: event.toolCall.id,
                  name: event.toolCall.name,
                  input: completedToolInput(event.toolCall, input),
                },
              };
              break;
            }

            case "done": {
              const stopReason = STOP_REASONS[event.reason];
              // The terminal message is the only place the signature fit for a
              // stateless replay appears. A request the caller aborted gets no
              // block even here, which flushThinking enforces.
              yield* flushThinking(event.message);
              yield { type: "usage", usage: toTokenUsage(event.message.usage) };
              if (stopReason === undefined) {
                yield {
                  type: "error",
                  error: {
                    kind: "unknown",
                    message: `Upstream reported stop reason "${event.reason}", which nax-ai never requests.`,
                  },
                };
                return;
              }
              // pi holds both on the terminal message and nax-ai used to drop
              // them. Conditional spreads because `exactOptionalPropertyTypes`
              // is on and "the provider reported nothing" must stay
              // distinguishable from "reported an empty string".
              const { responseId, responseModel } = event.message;
              yield {
                type: "done",
                stopReason,
                ...(responseId !== undefined ? { responseId } : {}),
                ...(responseModel !== undefined ? { responseModel } : {}),
              };
              return;
            }

            case "error": {
              const directFailure = event.error.errorMessage?.startsWith("gateway could not be reached: ") === true;
              const status = directFailure
                ? undefined
                : (observed?.status ?? statusFromSdkMessage(event.error.errorMessage));
              const retryAfter = directFailure ? undefined : parseRetryAfter(observed?.headers);
              const noRetry = !directFailure && forbidsRetry(observed?.headers);
              const usage = toTokenUsage(event.error.usage);
              // Held blocks go out first, and with their thinking_end values:
              // a failed stream never delivered a terminal item, so there is
              // nothing newer to read. `flushThinking` withholds them entirely
              // on an aborted request.
              yield* flushThinking();
              // A failed request that consumed tokens still bills for them.
              if (totalTokens(usage) > 0) yield { type: "usage", usage };
              // pi-ai delivers the CALLER's abort as an error event ("Request was aborted"), not a
              // throw; classifying that message would file it as a retryable transport fault (#5).
              // Throw the abort instead — the catch below rethrows it untouched, like a raw abort.
              if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
              const upstreamMessage = event.error.errorMessage;
              yield {
                type: "error",
                error: {
                  // The status alone cannot separate an overflow from a
                  // malformed request; the upstream message can, and it is
                  // already here.
                  kind: directFailure ? "overloaded" : classifyProviderError(status, upstreamMessage),
                  message: upstreamMessage ?? `Upstream stream ended: ${event.reason}.`,
                  ...(status !== undefined ? { status } : {}),
                  ...(retryAfter !== undefined ? { retryAfter } : {}),
                  ...(noRetry ? { shouldRetry: false as const } : {}),
                },
              };
              return;
            }

            default:
              // start, text_start, thinking_start and toolcall_start carry
              // nothing our vocabulary expresses: content is already delivered
              // by the deltas (text_end and thinking_end are handled above,
              // because each can carry content the deltas did not).
              break;
          }
        }
        // The stream ended with no terminal event: hand over what the
        // thinking_end events already gave us rather than dropping it.
        yield* flushThinking();
        if (malformedToolArgs !== undefined) yield malformedToolArgs;
      } catch (cause) {
        // A stream failure with no HTTP response (connection reset, DNS
        // failure, an immediate socket error) propagates as a raw throw
        // rather than pi-ai's own "error" event — there was never a response
        // to build one from, which is why classifyHttpError(undefined) would
        // otherwise return "unknown" here. The caller's own abort must not be
        // relabelled as a transport fault: retryTransportFaults, and any
        // consumer-level abort handling, both need to see abort as abort.
        if (req.signal?.aborted) throw cause;
        yield* flushThinking();
        if (malformedToolArgs !== undefined) yield malformedToolArgs;
        else if (cause instanceof DirectFallbackFailure) {
          yield {
            type: "error",
            error: { kind: "overloaded", message: `gateway could not be reached: ${cause.message}` },
          };
        } else yield { type: "error", error: classifyThrown(cause) };
      }
    },
  };
}

let shared: MutableModels | undefined;

/**
 * The credential-backed twin of `shared`, keyed by the store itself. Each of
 * the four protocol entries resolves lazily through `createPiDeps`, so without
 * this memo a consumer with credentials would construct one Models per entry
 * instead of the single instance pi-protocols.ts promises.
 */
const credentialed = new WeakMap<CredentialStore, MutableModels>();

/** Stands in for "no credential store" as the outer key of `overridden`. */
const AMBIENT_CREDENTIALS: object = {};

/**
 * Catalogs carrying provider overrides, keyed by credential store (or the
 * ambient sentinel) and then by the IDENTITY of the overrides array.
 *
 * Neither `shared` nor `credentialed` may ever be patched: both are process
 * globals, so one client's override would make a phantom model visible to
 * every other client in the process — a subtler bug than the one being fixed.
 * An override therefore always gets its own `builtinModels()` instance.
 *
 * Array identity is the key, rather than the array's contents, for two
 * reasons. `defaultProtocols` hands one options object to all four lazy
 * protocol factories, so keying on identity still yields exactly one Models
 * instance for the four — which is what pi-protocols.ts's header comment
 * promises. And a content key means stringifying externally-supplied data on
 * every construction, which is both slower and wrong the moment an override
 * carries a value JSON does not round-trip. Two separately-constructed but
 * equal arrays getting two catalogs costs memory only; cross-client bleed
 * costs correctness.
 */
const overridden = new WeakMap<object, WeakMap<readonly ProviderOverride[], MutableModels>>();

function toPiCost(pricing: Pricing): Model<Api>["cost"] {
  return {
    input: pricing.input,
    output: pricing.output,
    cacheRead: pricing.cacheRead,
    cacheWrite: pricing.cacheWrite,
    ...(pricing.tiers !== undefined
      ? {
          tiers: pricing.tiers.map((tier) => ({
            inputTokensAbove: tier.inputTokensAbove,
            input: tier.input,
            output: tier.output,
            cacheRead: tier.cacheRead,
            cacheWrite: tier.cacheWrite,
          })),
        }
      : {}),
  };
}

/**
 * The bundled sibling an override model is templated from.
 *
 * The size rule (contextWindow, then maxTokens, then id) is deliberate rather
 * than positional. Taking the first model on the api meant the choice was an
 * artefact of the snapshot's array order: a pi-ai bump that reordered or
 * inserted models silently changed which `input`, `compat` and
 * `thinkingLevelMap` an existing override inherited. Largest `contextWindow`
 * is the closest data-driven proxy for "the model this override is a sibling
 * of"; larger `maxTokens` breaks a context tie, and id is the final key so the
 * pick is a total order that cannot move when the catalog is merely
 * reordered. The id key is a stability measure, not a quality ranking.
 *
 * Issue #47: sizing alone can pick a sibling whose thinking support does not
 * cover the override's declared levels — a smaller-context sibling that
 * supports "high" is a better template for an override declaring "high" than
 * a larger one that maps it to `null`, because `synthesiseModel` inherits
 * `thinkingLevelMap` (and `compat.thinkingFormat`) from whichever template is
 * picked. So when `thinkingLevels` is given, candidates are first restricted
 * to those pi's own `getSupportedThinkingLevels` says cover every declared
 * level, including "off": a model whose map marks it unsupported can turn
 * a non-thinking request into paid reasoning. The size rule
 * remains the tie-break among compatible candidates, and the whole rule when
 * no candidate is compatible — so the pick stays a total order that cannot
 * move when the catalog is merely reordered, compatible or not.
 *
 * This can change which sibling an *existing* override inherits its other
 * unstated fields from, not just `thinkingLevelMap` — `synthesiseModel`
 * spreads the whole template, `input` (text/image support) included. When
 * the size winner accepts images and a smaller thinking-compatible winner
 * does not, an override whose declared levels flip the pick this way loses
 * vision support it previously inherited incidentally. That is accepted:
 * getting the declared thinking levels translated correctly is the override's
 * one explicit contract, while `input` was always an inherited accident of
 * whichever sibling sizing happened to prefer — never something an override
 * declares or can rely on. A consumer that needs a specific `input` should
 * not depend on template inheritance for it.
 */
export function pickTemplate(
  models: readonly Model<Api>[],
  protocol: string,
  thinkingLevels?: readonly ThinkingLevel[],
): Model<Api> | undefined {
  const candidates = models.filter((candidate) => candidate.api === protocol);
  if (candidates.length === 0) return undefined;

  const required = thinkingLevels ?? [];
  if (required.length > 0) {
    const compatible = candidates.filter((candidate) => isThinkingCompatible(candidate, required));
    if (compatible.length > 0) return bestBySize(compatible);
  }

  return bestBySize(candidates);
}

/** Whether every declared level, including "off", is pi-supported on `candidate`. */
function isThinkingCompatible(candidate: Model<Api>, required: readonly ThinkingLevel[]): boolean {
  const supported = new Set(getSupportedThinkingLevels(candidate));
  return required.every((level) => supported.has(level));
}

function bestBySize(candidates: readonly Model<Api>[]): Model<Api> {
  let best = candidates[0] as Model<Api>;
  for (const candidate of candidates.slice(1)) {
    if (isBetterTemplate(candidate, best)) best = candidate;
  }
  return best;
}

function isBetterTemplate(candidate: Model<Api>, best: Model<Api>): boolean {
  if (candidate.contextWindow !== best.contextWindow) return candidate.contextWindow > best.contextWindow;
  if (candidate.maxTokens !== best.maxTokens) return candidate.maxTokens > best.maxTokens;
  return candidate.id < best.id;
}

/**
 * A pi `Model` for an override entry, templated off a sibling.
 *
 * `ResolvedModel` is deliberately narrower than pi's `Model`: it carries no
 * `name`, `baseUrl`, `input` or `compat`, and those are not optional on the
 * wire side. Inventing values for them would be guessing at provider behaviour,
 * so instead every field the override does not speak about is inherited from a
 * bundled model of the same provider on the same api — the closest thing to
 * "what this provider's models look like" that exists. `maxTokens` is not in
 * that list: `ResolvedModel` carries it, so an override that declares one has
 * it sent (`model.maxTokens ?? template.maxTokens`) rather than clamped to the
 * template's.
 *
 * When the base catalog already carries this id on this api, that entry is the
 * template and none of the selection rules below apply: an amendment inherits
 * from the model it amends.
 *
 * `thinkingLevelMap` (and the `compat.thinkingFormat` bundled inside
 * `compat`) is inherited from the template `pickTemplate` selects, which is
 * now itself thinking-aware (issue #47) — so an inherited map is expected to
 * cover the override's declared levels whenever a compatible sibling exists.
 * Four cases, in priority order:
 *
 * 1. `model.thinkingLevelMap` is explicit: it always wins, over both the
 *    template's map and anything this function would derive.
 * 2. An explicit `thinkingFormat` uses the declared level names rather than
 *    the template's provider/model-specific vocabulary (such as Groq's
 *    "default" effort). That vocabulary need not suit the selected endpoint.
 * 3. Otherwise, when the picked template covers every declared level
 *    (including "off"), its map is inherited as-is via `...template` below —
 *    it already translates each declared level correctly.
 * 4. Otherwise (no compatible sibling exists on this provider/api, so the
 *    template is the best available by size alone), a map is derived from
 *    the override's own `thinkingLevels` rather than a size-picked stranger's
 *    — see `deriveThinkingLevelMap`.
 */
function synthesiseModel(base: PiProvider, model: ResolvedModel, inheritedRouting?: OpenRouterRouting): Model<Api> {
  // An override may amend a model the base catalog already carries — correcting
  // stale pricing is the usual reason, pinning routing (issue #43) the new one.
  // For that id the honest template is that model itself: `pickTemplate` answers
  // "what does a model of this provider on this api look like", which for an id
  // the catalog already has would hand it a size-picked stranger's `maxTokens`
  // and `input`. The api must match too, since `compat` is api-typed and an
  // override is free to re-declare the protocol.
  const own = base.getModels().find((candidate) => candidate.id === model.id && candidate.api === model.protocol);
  const template = own ?? pickTemplate(base.getModels(), model.protocol, model.thinkingLevels);
  if (template === undefined) {
    throw new Error(
      `Provider "${base.id}" has no model on api "${model.protocol}" to template override model "${model.id}" from.`,
    );
  }

  if (
    model.thinkingFormat === "openai" &&
    template.compat !== undefined &&
    "supportsReasoningEffort" in template.compat &&
    template.compat.supportsReasoningEffort === false
  ) {
    throw new Error(
      `Model "${model.id}" declares thinkingFormat "openai" but its provider template disables reasoning_effort. ` +
        `Choose a thinkingFormat supported by this endpoint or omit the declaration.`,
    );
  }

  const thinkingLevelMap =
    model.thinkingLevelMap ??
    (model.thinkingFormat !== undefined
      ? deriveThinkingLevelMap(model, undefined)
      : isThinkingCompatible(template, model.thinkingLevels)
        ? undefined
        : deriveThinkingLevelMap(model, template.thinkingLevelMap));

  const routing = routingFor(model, inheritedRouting);
  const compat = compatFor(template, model, routing);

  return {
    ...template,
    input: model.input !== undefined ? [...model.input] : template.input,
    id: model.id,
    // ResolvedModel has no display name and pi's is required. The id is the
    // only honest value: a template's name would name a different model.
    name: model.id,
    api: model.protocol as Api,
    provider: model.provider,
    contextWindow: model.contextWindow,
    // The override's own ceiling wins; the template's is only a fallback for
    // an override that states none. pi clamps to `model.maxTokens` in
    // buildBaseOptions whenever a request omits its own cap, and anthropic's
    // thinking adjustment clamps to it even when a caller supplies one, so
    // inheriting a smaller sibling's value is a silent truncation.
    maxTokens: model.maxTokens ?? template.maxTokens,
    cost: toPiCost(model.pricing),
    // Explicit formats also need the backend's reasoning branch for an
    // off-only declaration: it emits the endpoint's disable-thinking signal.
    reasoning:
      model.thinkingLevels.some((level) => level !== "off") ||
      (model.thinkingFormat !== undefined && model.thinkingLevels.includes("off")),
    ...(compat !== undefined ? { compat } : {}),
    ...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
  };
}

/**
 * The `compat` an override model carries: the template's own settings, with this declaration's
 * resolved routing in place of whatever the template happened to hold.
 *
 * Merged onto the template's compat, never replacing it: `thinkingFormat` and the rest of the
 * provider's detected settings live in the same object and are what translate a thinking level
 * on the wire. Routing is the exception, and it is why this is not a spread at the call site.
 * The template may be a model an *earlier override in the same sequence* synthesised, so its
 * `compat.openRouterRouting` is that earlier declaration's, not this one's; copying it while the
 * resolved routing is `undefined` sends a restriction whose effective value is none — the state
 * `recordRouting` cleared and `override-declaration.ts`'s `effectiveRouting` reports as no
 * routing, so the wire and the two-catalog check would disagree. The key is therefore always
 * rebuilt: present when there is routing to send, absent when there is not.
 *
 * `undefined` only when the template has no compat at all and the declaration adds nothing to
 * it — the shape an override with no thinking declaration and no routing leaves behind.
 */
function compatFor(
  template: Model<Api>,
  model: ResolvedModel,
  routing: OpenRouterRouting | undefined,
): Model<Api>["compat"] | undefined {
  const templateCompat = template.compat as Record<string, unknown> | undefined;
  // Destructured rather than spread so the key is gone rather than re-specified: the model must
  // carry no `openRouterRouting` when there is none, and a spread of `template` already put one
  // there — an empty compat is what removes it.
  const { openRouterRouting: _templateRouting, ...inherited } = templateCompat ?? {};
  const declared = {
    ...toPiThinkingBudgetCompat(model.thinkingBudgetField),
    ...(model.thinkingFormat !== undefined ? { thinkingFormat: model.thinkingFormat } : {}),
    ...(routing !== undefined ? { openRouterRouting: toPiOpenRouterRouting(routing) } : {}),
  };
  if (templateCompat === undefined && Object.keys(declared).length === 0) return undefined;
  return { ...inherited, ...declared } as Model<Api>["compat"];
}

/**
 * The routing one declaration puts on the wire: its own, or the restriction an
 * earlier declaration of the same id already stated (finding 6).
 *
 * `applyOverrides` keeps the last of a repeated id, so without this a second
 * declaration that only repriced a model silently dropped the restriction the
 * first had pinned, and a request the consumer believed was filtered to
 * zero-data-retention endpoints fell back to OpenRouter's routing lottery.
 * `override-declaration.ts` compares the two catalogs on this same effective
 * value, so the two must resolve inheritance identically or that check would
 * bless a restriction the request never carries.
 *
 * The inherited value is dropped when the declaration's protocol cannot send
 * it: pi reads `compat.openRouterRouting` from its openai-completions adapter
 * and from no other, so chaining an id onto another api would otherwise carry
 * a value the wire never reads — the state `assertOverrideModelRouting`
 * rejects when it is declared outright.
 */
function routingFor(model: ResolvedModel, inherited: OpenRouterRouting | undefined): OpenRouterRouting | undefined {
  if (model.openRouterRouting !== undefined) return model.openRouterRouting;
  return model.protocol === "openai-completions" ? inherited : undefined;
}

/** Bridge the upstream literal-only type to validated endpoint-owned field names. */
function toPiThinkingBudgetCompat(field: string | undefined) {
  // acp-close-and-thinking-budget spec, US-003: pi-ai's openai-completions
  // builder uses Object.assign(params, { [field]: budget }) without checking
  // the name at runtime. Validation above excludes collisions and malformed names.
  return field === undefined
    ? {}
    : {
        thinkingTokenBudgetField: field as NonNullable<
          NonNullable<Model<"openai-completions">["compat"]>["thinkingTokenBudgetField"]
        >,
      };
}

/**
 * Our routing declaration, in the shape pi's `compat` wants.
 *
 * A copy rather than a pass-through for one reason: our arrays are `readonly`
 * and pi's are not, so spreading each present one is what makes the object
 * assignable without a cast. Conditional spreads keep an undeclared preference
 * out of the request entirely — `exactOptionalPropertyTypes`, and an
 * `undefined`-valued key would be serialised as a stated non-preference.
 */
function toPiOpenRouterRouting(routing: OpenRouterRouting) {
  return {
    ...(routing.allow_fallbacks !== undefined ? { allow_fallbacks: routing.allow_fallbacks } : {}),
    ...(routing.require_parameters !== undefined ? { require_parameters: routing.require_parameters } : {}),
    ...(routing.data_collection !== undefined ? { data_collection: routing.data_collection } : {}),
    ...(routing.zdr !== undefined ? { zdr: routing.zdr } : {}),
    ...(routing.order !== undefined ? { order: [...routing.order] } : {}),
    ...(routing.only !== undefined ? { only: [...routing.only] } : {}),
    ...(routing.ignore !== undefined ? { ignore: [...routing.ignore] } : {}),
    ...(routing.quantizations !== undefined ? { quantizations: [...routing.quantizations] } : {}),
    ...(routing.sort !== undefined ? { sort: routing.sort } : {}),
    ...(routing.preferred_min_throughput !== undefined
      ? { preferred_min_throughput: copyTarget(routing.preferred_min_throughput) }
      : {}),
    ...(routing.preferred_max_latency !== undefined
      ? { preferred_max_latency: copyTarget(routing.preferred_max_latency) }
      : {}),
  };
}

/** Copies a percentile object so pi never holds the caller's readonly reference. */
function copyTarget(target: PercentileTarget): PercentileTarget {
  return typeof target === "number" ? target : { ...target };
}

/**
 * Builds a `thinkingLevelMap` from the override's own declared levels,
 * instead of inheriting a size-picked template's. An explicit format passes
 * no template map, so provider-specific translations cannot leak into the
 * selected format. Otherwise this is used when no level-compatible template
 * exists. An explicit override map always takes precedence (cases 2 and 4).
 *
 * A declared level maps to the template's value when that value is a string
 * (keeps the provider's own wire vocabulary for a level the template does
 * happen to translate), otherwise to the level's own name — identity, which
 * is what pi's `?? effort` fallback already does on an absent mapping, and is
 * required for "xhigh"/"max" to count as pi-supported at all (a `undefined`
 * entry there is read as unsupported). An undeclared level maps to `null`.
 *
 * "off" is never derived this way — an invented identity value ("off") would
 * reach the wire as a real `reasoning_effort`/`reasoning`/`thinking` string on
 * every non-thinking request, which several of pi's `thinkingFormat` branches
 * (`deepseek`, `openrouter`, `string-thinking`) would send as-is. Instead
 * `off` is taken from the template's own state, by the rule below, because
 * those same branches distinguish two of its three states: a missing key (`undefined`) sends the
 * disable-thinking signal (`model.thinkingLevelMap?.off !== null` reads true),
 * an explicit `null` suppresses it (the check reads false), and a string
 * overrides it with that value. Collapsing "missing" and `null` into one
 * `null` — as an earlier version of this function did — silently stopped
 * sending the disable signal for every template that simply never stated an
 * "off" entry, which is the same silent-extra-reasoning-cost defect issue #47
 * exists to close, just relocated to the "off" side. So: template value is a
 * string → that string; key absent → leave the key unset on the derived map
 * too (`Model.thinkingLevelMap.off` stays `undefined`), matching what case 3's
 * `...template` inherit-as-is already does correctly; `null` → `null` only
 * when the override does not declare "off". A declared "off" over a `null`
 * template is left unset as well: the override's declaration is its contract,
 * as for every positive level, and an inherited `null` would make pi clamp an
 * "off" request up to the lowest positive level (pi-ai 1.4.0 left opencode-go
 * with no sibling that avoids this).
 */
function deriveThinkingLevelMap(
  model: ResolvedModel,
  templateMap: Model<Api>["thinkingLevelMap"],
): Readonly<Partial<Record<ThinkingLevel, string | null>>> {
  const map: Partial<Record<ThinkingLevel, string | null>> = {};

  const templateOff = templateMap?.off;
  if (typeof templateOff === "string") {
    map.off = templateOff;
  } else if (templateOff === null && !model.thinkingLevels.includes("off")) {
    map.off = null;
  }
  // else: the template has no "off" key at all, or marks it null while the
  // override declares "off" — leave it unset rather than inventing a string.
  // Copying that null would make pi read a declared "off" as unsupported and
  // clamp an "off" request up to the lowest positive level.

  for (const level of THINKING_LEVELS) {
    if (level === "off") continue;
    if (!model.thinkingLevels.includes(level)) {
      map[level] = null;
      continue;
    }
    const templateValue = templateMap?.[level];
    map[level] = typeof templateValue === "string" ? templateValue : level;
  }
  return map;
}

/**
 * Builds a custom provider with only explicitly supported lazy wire backends.
 *
 * `routingById` is the sequence's map for this provider, handed in rather than made here: a
 * declaration of an id that states no routing keeps the restriction already declared for it, and
 * a declaration that moves the id off openai-completions clears it — the same walk the bundled
 * branch and `effectiveRouting` take.
 */
function introduceProvider(override: ProviderOverride, routingById: Map<string, OpenRouterRouting>): PiProvider {
  if (override.baseUrl === undefined) {
    throw new Error(`Provider "${override.provider}" requires baseUrl to be introduced.`);
  }
  if (override.models === undefined || override.models.length === 0) {
    throw new Error(`Provider "${override.provider}" requires a non-empty models list.`);
  }
  const byId = new Map<string, Model<Api>>();
  for (const model of override.models) {
    byId.set(model.id, synthesiseIntroducedModel(override, model, override.baseUrl, routingById.get(model.id)));
    recordRouting(routingById, model);
  }
  const entries = [...byId.values()];
  return createProvider({
    id: override.provider,
    name: override.provider,
    baseUrl: override.baseUrl,
    ...(override.headers !== undefined ? { headers: { ...override.headers } } : {}),
    auth: { apiKey: envApiKeyAuth(override.provider, override.authEnv !== undefined ? [override.authEnv] : []) },
    models: entries,
    api: {
      ...(entries.some((model) => model.api === "openai-completions")
        ? { "openai-completions": openAICompletionsApi() }
        : {}),
      ...(entries.some((model) => model.api === "anthropic-messages")
        ? { "anthropic-messages": anthropicMessagesApi() }
        : {}),
    },
  });
}

/** No template exists for an introduced provider: all wire metadata is declared. */
function synthesiseIntroducedModel(
  override: ProviderOverride,
  model: ResolvedModel,
  baseUrl: string,
  inheritedRouting?: OpenRouterRouting,
): Model<Api> {
  assertOverrideModelProvider(override.provider, model);
  assertOverrideModelRouting(model);
  assertOverrideModelThinkingFormat(model);
  assertOverrideModelThinkingBudget(model);
  if (model.protocol !== "openai-completions" && model.protocol !== "anthropic-messages") {
    throw new Error(
      `Provider "${override.provider}" model "${model.id}" uses unsupported protocol "${model.protocol}".`,
    );
  }
  if (model.maxTokens === undefined) {
    throw new Error(`Provider "${override.provider}" model "${model.id}" requires maxTokens.`);
  }
  const routing = routingFor(model, inheritedRouting);
  return {
    id: model.id,
    name: model.id,
    api: model.protocol,
    provider: override.provider,
    baseUrl,
    input: model.input !== undefined ? [...model.input] : ["text"],
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    cost: toPiCost(model.pricing),
    reasoning:
      model.thinkingLevels.some((level) => level !== "off") ||
      (model.thinkingFormat !== undefined && model.thinkingLevels.includes("off")),
    compat: {
      ...toPiThinkingBudgetCompat(model.thinkingBudgetField),
      ...(model.thinkingFormat !== undefined ? { thinkingFormat: model.thinkingFormat } : {}),
      ...(routing !== undefined ? { openRouterRouting: toPiOpenRouterRouting(routing) } : {}),
    },
    thinkingLevelMap: model.thinkingLevelMap ?? deriveThinkingLevelMap(model, undefined),
    ...(override.headers !== undefined ? { headers: { ...override.headers } } : {}),
  };
}

/**
 * Applies overrides by introducing custom providers or wrapping bundled ones.
 *
 * A pi `Provider` is behaviour-bearing — `getModels()`, `stream()`,
 * `streamSimple()`, `auth` — not a data record with a `.models` array, and
 * `setProvider` upserts by id. Bundled providers are wrapped to retain their
 * implementation and auth; custom providers get explicit lazy wire backends.
 *
 * Mutates only the dedicated instance its caller just constructed.
 */
function applyOverrides(models: MutableModels, overrides: readonly ProviderOverride[]): void {
  const introduced = new Set<string>();
  // The routing each model id has already been declared with, per provider, across the WHOLE
  // sequence — not per override.
  //
  // `override-declaration.ts`'s `effectiveRouting` resolves the same way: it walks every
  // override in order, so a later override of a bundled provider that states no routing inherits
  // what an earlier one declared. Requiring the two to agree is the point of that check, so this
  // has to be the same walk. Read back off the provider's own models instead and the answer
  // depends on the template an override happened to be synthesised from, which is how a cleared
  // restriction survived to the wire.
  const routingByProvider = new Map<string, Map<string, OpenRouterRouting>>();
  /** The routing map one provider's declarations accumulate into. */
  const routingSeenFor = (provider: string): Map<string, OpenRouterRouting> => {
    const existing = routingByProvider.get(provider);
    if (existing !== undefined) return existing;
    const created = new Map<string, OpenRouterRouting>();
    routingByProvider.set(provider, created);
    return created;
  };

  for (const override of overrides) {
    if (introduced.has(override.provider)) {
      throw new Error(`Provider "${override.provider}" was already introduced in this override list.`);
    }
    const routingById = routingSeenFor(override.provider);
    const base = models.getProvider(override.provider);
    if (base === undefined) {
      models.setProvider(introduceProvider(override, routingById));
      introduced.add(override.provider);
      continue;
    }
    if (override.authEnv !== undefined) {
      throw new Error(`Provider "${override.provider}" is bundled and cannot declare authEnv.`);
    }

    // Keyed by id, last-wins, because normaliseCatalog stores override models
    // into a Map and so keeps the last of a repeated id. Mapping to an array
    // here instead would keep the first at the wire (resolveModel takes the
    // first match) while the client kept the last — the two catalogs would
    // disagree about which model an id names, which is the whole class of bug
    // this seam exists to close.
    const byId = new Map<string, Model<Api>>();
    // `routingById` is kept beside byId rather than read back off it: the earlier model is gone
    // from byId the moment it is replaced, which is exactly the loss that map prevents.
    for (const model of override.models ?? []) {
      // Rejected before synthesis, so the two catalogs refuse the same config
      // with the same message rather than one of them building a model whose
      // provider field would then pick the wrong credentials at the wire.
      assertOverrideModelProvider(override.provider, model);
      assertOverrideModelRouting(model);
      assertOverrideModelThinkingFormat(model);
      assertOverrideModelThinkingBudget(model);
      byId.set(model.id, synthesiseModel(base, model, routingById.get(model.id)));
      recordRouting(routingById, model);
    }
    const synthesised = [...byId.values()];
    const overriddenIds = new Set(byId.keys());
    // The override wins on an id collision and every other bundled model
    // survives — the same semantics normaliseCatalog applies on the client
    // side, so the two catalogs cannot disagree about which model an id names.
    const merged = [...base.getModels().filter((model) => !overriddenIds.has(model.id)), ...synthesised].map(
      (model) => ({
        ...model,
        // baseUrl and headers are provider-level and replace rather than
        // merge, mirroring catalog.ts. They are applied to every model of the
        // provider, bundled ones included, because pi dispatches against
        // Model.baseUrl / Model.headers, not against the provider's.
        ...(override.baseUrl !== undefined ? { baseUrl: override.baseUrl } : {}),
        ...(override.headers !== undefined ? { headers: { ...override.headers } } : {}),
      }),
    );

    models.setProvider({
      ...base,
      ...(override.baseUrl !== undefined ? { baseUrl: override.baseUrl } : {}),
      ...(override.headers !== undefined ? { headers: { ...override.headers } } : {}),
      getModels: () => merged,
    });
  }
}

/**
 * Records what one declaration leaves as the effective routing for its id.
 *
 * A declaration that states routing replaces what came before. One that omits
 * it inherits — unless it also moves the id to a protocol that cannot send
 * routing, in which case the effective value is cleared: `routingFor` drops the
 * inherited restriction for such a declaration, so keeping it here would let a
 * later openai-completions declaration resurrect a restriction the wire had
 * already dropped, and `override-declaration.ts`'s effectiveRouting (which
 * clears on the same protocol switch) would then disagree with the outgoing
 * model.
 */
function recordRouting(routingById: Map<string, OpenRouterRouting>, model: ResolvedModel): void {
  if (model.openRouterRouting !== undefined) routingById.set(model.id, model.openRouterRouting);
  else if (model.protocol !== "openai-completions") routingById.delete(model.id);
}

/**
 * The pi catalog for these options: the process-wide instance when there is
 * nothing to override, and a dedicated one when there is.
 */
function catalogFor(options: PiProtocolOptions): MutableModels {
  const store = options.credentials;
  const overrides = options.providerOverrides;
  const build = (): MutableModels =>
    store === undefined ? builtinModels() : builtinModels({ credentials: toPiCredentialStore(store) });

  // An empty array is "no overrides": the shared instances stay in play, so
  // this path is byte-for-byte what it was before overrides existed.
  if (overrides === undefined || overrides.length === 0) {
    if (store === undefined) {
      shared ??= builtinModels();
      return shared;
    }
    const existing = credentialed.get(store);
    if (existing !== undefined) return existing;
    const created = build();
    credentialed.set(store, created);
    return created;
  }

  const key = store ?? AMBIENT_CREDENTIALS;
  let byOverrides = overridden.get(key);
  if (byOverrides === undefined) {
    byOverrides = new WeakMap<readonly ProviderOverride[], MutableModels>();
    overridden.set(key, byOverrides);
  }
  const cached = byOverrides.get(overrides);
  if (cached !== undefined) return cached;

  const created = build();
  applyOverrides(created, overrides);
  byOverrides.set(overrides, created);
  return created;
}

/**
 * See PiProtocolOptions.transport for why this is not pi-ai's own "auto".
 */
const DEFAULT_TRANSPORT: Transport = "sse";

/**
 * pi-ai's stream entry point, injectable so tests need no network.
 *
 * Narrowed to what this file uses — an async iterable — rather than reusing
 * MutableModels["streamSimple"], whose return type is a concrete class a test
 * double would have to reimplement to satisfy.
 */
type StreamSimple = (
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
) => AsyncIterable<AssistantMessageEvent>;

export function createPiDeps(
  options: PiProtocolOptions = {},
  streamSimple?: StreamSimple,
  /**
   * Test seam, following `streamSimple`. Without it `auth.headers` is
   * `undefined` for every provider unless a credential store is configured, so
   * a test cannot reach the auth/request header merge at all — which is how the
   * merge shipped with a regression test that passed against the bug.
   */
  authResolver?: AuthResolver,
): PiDeps {
  const models = catalogFor(options);

  const resolver = authResolver ?? createPiAuthResolver(models);

  return {
    resolveModel: async (modelId, provider) => {
      // pi-ai serves one model id from many providers (e.g. gpt-5.4 under
      // azure, openai and openai-codex), so when the client
      // supplies the owning provider the search is scoped to it. Without a
      // provider — protocol-direct callers and existing tests — the global
      // catalog's first match stays as the documented fallback.
      const found =
        provider !== undefined
          ? models.getModels(provider).find((candidate) => candidate.id === modelId)
          : models.getModels().find((candidate) => candidate.id === modelId);
      if (found === undefined) {
        if (provider !== undefined) {
          throw new ProtocolSetupError(`Unknown model "${modelId}" for provider "${provider}" in the pi-ai catalog.`);
        }
        throw new ProtocolSetupError(`Unknown model "${modelId}" in the pi-ai catalog.`);
      }
      return found;
    },

    stream: async function* (model, context, options_, onResponse) {
      const gateway = options.gateway;
      if (gateway !== undefined && model.provider === GATEWAY_PROVIDER_ID) {
        throw new AuthResolutionError(model.provider, new Error(reservedGatewayProviderMessage()));
      }
      // Narrowed to the gateway this request would actually go to, so every
      // later step can reach its options without re-testing the routing rule.
      const routedGateway =
        gateway !== undefined && isGatewayRouted(gateway, model.provider, model.api) ? gateway : undefined;
      // Read before anything consults the outage state: a request with no
      // usable gateway key fails as it always has, in or out of a window, and
      // never becomes a direct request.
      const gatewayKey = routedGateway === undefined ? undefined : await readGatewayKey(routedGateway, model.provider);
      const direct = routedGateway?.directFallback;

      /**
       * One trip to the wire: through the gateway, or straight to the provider.
       * Every field the two differ in is decided here, so a direct request is
       * an unrouted one — the provider's own URL and nax-ai's own credential
       * for it, and the declared and caller headers an unrouted request carries,
       * less the ones `call.dropHeaders` holds back.
       */
      const wire = async function* (call: WireCall): AsyncIterable<AssistantMessageEvent> {
        const routedKey = call.gateway?.key;
        // Resolve through nax-ai's own port, not through Models' internal path,
        // so the seam a native backend will use is exercised in production
        // rather than merely exported. A routed request never reads the
        // provider's own credential.
        const auth: ResolvedAuth =
          routedKey !== undefined
            ? { apiKey: routedKey }
            : (call.auth ?? (await resolver.resolve({ provider: model.provider, model: model.id })));
        // The vendor header goes under the caller's own headers, so an explicit
        // one still wins; auth stays last and wins over both. Left undefined when
        // there is nothing on the request side, so mergeRequestHeaders can return
        // undefined and the option stays absent rather than being set to `{}`.
        const requestHeaders = withoutEmpty({
          // Both vendor maps sit beneath the caller's own headers, so an explicit
          // spelling still wins. They cannot collide with each other: one names a
          // session, the other an application.
          ...vendorAppHeaders(model.provider, options.clientApp),
          ...vendorSessionHeaders(model.provider, options_?.sessionId),
          ...(options_?.headers !== undefined
            ? routedKey !== undefined
              ? dropCredentialHeaders(options_.headers)
              : options_.headers
            : {}),
        });
        // Validated here rather than only at the client boundary: this is where
        // headers reach the wire, and a protocol-direct caller never passes
        // through the client. The vendor header is included because it is added
        // after that earlier check.
        assertValidHeaders(requestHeaders);
        // Separately, and not covered by the line above: the header check only
        // sees the id once vendorSessionHeaders has embedded it, which happens
        // for opencode alone. Every other provider carries it in options.sessionId
        // and pi-ai turns it into x-session-id / session_id / x-client-request-id
        // / x-session-affinity — so without this the id is unchecked precisely
        // where it does the most work.
        assertValidSessionId(options_?.sessionId);
        // pi-ai fills `User-Agent` with its own product name unless handed a
        // replacement, and it takes one through `identity`, not through headers,
        // so the value bypasses the map checked above and is checked here.
        const userAgent = clientUserAgent(options.clientApp);
        assertValidUserAgent(userAgent);
        const merged = mergeRequestHeaders(requestHeaders, auth.headers);
        // The gateway-only names are dropped here, after the merge, because the
        // map that reaches the provider is not the caller's alone: a resolved
        // credential can add a header the caller never wrote, and a vendor map
        // can carry one — so filtering the caller's map would leave the same name
        // arriving from another source.
        const mergedHeaders =
          call.dropHeaders === undefined || merged === undefined
            ? merged
            : dropGatewayHeaders(merged, call.dropHeaders);
        const codexRouted = routedKey !== undefined && model.provider === "openai-codex";
        const stream: StreamSimple =
          streamSimple ??
          (codexRouted
            ? (openAICodexResponsesApi().streamSimple as unknown as StreamSimple)
            : models.streamSimple.bind(models));
        // Routed: the model keeps its real base URL (pi derives body behaviour from
        // it) apart from a trailing slash, which keeps api.openai.com/v1 from being
        // read as a ChatGPT sign-in; declared credential headers are dropped.
        // Direct: the declared headers stay as the provider declared them, less
        // the names a caller reserved for the gateway — those belong to no
        // provider, whichever source wrote them.
        const wireModel: Model<Api> =
          routedKey !== undefined
            ? {
                ...model,
                ...(model.baseUrl === "https://api.openai.com/v1" ? { baseUrl: `${model.baseUrl}/` } : {}),
                ...(model.headers !== undefined ? { headers: dropCredentialHeaders(model.headers) } : {}),
              }
            : call.dropHeaders !== undefined && model.headers !== undefined
              ? { ...model, headers: dropGatewayHeaders(model.headers, call.dropHeaders) }
              : model;
        const fetchFn = observeErrorResponses(onResponse);
        yield* stream(wireModel, (codexRouted ? normalizeContext(context) : context) as Parameters<StreamSimple>[1], {
          // Construction-time first, so a per-request option could still override
          // it later without this line having to move.
          transport: codexRouted ? "sse" : (options.transport ?? DEFAULT_TRANSPORT),
          // Below `options_` like `transport`. Nothing sets a per-request
          // identity today; one would replace this object whole, not field by
          // field.
          ...(userAgent !== undefined ? { identity: { userAgent: { custom: userAgent } } } : {}),
          ...options_,
          ...(codexRouted ? { transport: "sse" as const } : {}),
          ...(codexRouted
            ? {
                apiKey: `placeholder.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "gateway" } }))}.placeholder`,
              }
            : auth.apiKey !== undefined
              ? { apiKey: auth.apiKey }
              : {}),
          // Merged, not overwritten. Spreading auth.headers alone discarded any
          // per-request headers wholesale, so a request header would have been
          // silently dropped for every credentialed provider — which is every
          // provider that actually needs one.
          //
          // `{}` rather than omission when nothing survived the merge: `...options_`
          // above already put the caller's raw headers on this object, so
          // omitting the key would send every name that was just dropped —
          // a credential header on a routed request, a gateway-only header on a
          // direct one. Nothing to send stays absent only when the caller sent
          // nothing.
          ...(mergedHeaders !== undefined
            ? { headers: mergedHeaders }
            : options_?.headers !== undefined
              ? { headers: {} }
              : {}),
          onResponse: (response) => {
            const observed: PiResponse = { status: response.status, headers: response.headers };
            // Per-trip reader as well as the request-wide one: a direct trip
            // needs its own error status to classify its own failure, and the
            // request-wide slot is only ever written by whichever trip ran.
            call.observe?.(observed);
            onResponse(observed);
          },
          // pi-ai calls the hook above only for a response it went on to consume,
          // so an HTTP error never reached it: the failure arrived as a message
          // with the status embedded and no headers at all, and finding 8's
          // `Retry-After: 41` was dropped. Watching fetch is the only place the
          // error response is visible, and reporting it through the same callback
          // means the existing `error` case needs no second source to consult.
          // pi-ai's own retry, when it succeeds, still overwrites what a failed
          // attempt recorded — its response is the later, real one.
          fetch:
            call.gateway !== undefined
              ? probedGatewayFetch({
                  gateway: call.gateway.options,
                  provider: model.provider,
                  key: call.gateway.key,
                  base: fetchFn,
                  probe: call.gateway.probe,
                })
              : fetchFn,
        });
      };

      /**
       * The fallback's own trip: reported first, while the request is still
       * about to be made, and with the gateway's own headers stripped so a tag
       * written for the gateway does not reach a provider.
       */
      const directRequest = async function* (fallback: DirectFallback): AsyncIterable<AssistantMessageEvent> {
        fallback.onDirect?.(model.provider);
        let auth: ResolvedAuth | undefined;
        // Never let the gateway credential escape to a provider when the
        // provider's own credential resolves to the same value.
        if (gatewayKey !== undefined) {
          try {
            auth = await resolver.resolve({ provider: model.provider, model: model.id });
          } catch (cause) {
            throw new DirectFallbackFailure(cause instanceof Error ? cause.message : String(cause));
          }
          if (auth.apiKey === gatewayKey) {
            throw new DirectFallbackFailure("The provider credential matches the gateway credential.");
          }
        }
        // This trip's own error response, so its error event is classified from
        // the status the provider answered with.
        let observed: PiResponse | undefined;
        for await (const event of wire({
          ...(fallback.gatewayHeaders !== undefined ? { dropHeaders: fallback.gatewayHeaders } : {}),
          ...(auth !== undefined ? { auth } : {}),
          observe: (response) => {
            observed = response;
          },
        })) {
          yield directErrorEvent(event, observed);
        }
      };

      // Not routed, or no gateway at all: an ordinary request, and the one case
      // with nowhere else to go.
      if (routedGateway === undefined || gatewayKey === undefined) {
        yield* wire({});
        return;
      }
      // A window means the gateway is known unreachable, so it is not called:
      // calling it would only delay a request that is going to the provider.
      if (direct?.outage.active()) {
        yield* directRequest(direct);
        return;
      }
      const probe: GatewayProbe = { calls: 0, connectFailures: 0 };
      let unreachable = false;
      for await (const event of wire({ gateway: { options: routedGateway, key: gatewayKey, probe } })) {
        // Only a gateway that never answered hands the request on. Any answer —
        // 401, 429, 503 — is final for this request, and so is a connect failure
        // on a later call of a request pi already had answered (its
        // anthropic-messages resend), which is why every call must have failed.
        // The gateway attempt's own error is not passed on when we do move.
        if (event.type === "error" && direct !== undefined && gatewayNeverReached(probe, options_?.signal?.aborted)) {
          unreachable = true;
          break;
        }
        yield event;
      }
      if (!unreachable || direct === undefined) return;
      // At once, with no delay and no transport retry: the retry would be spent
      // re-asking a gateway already known to be down.
      yield* directRequest(direct);
    },
  };
}

/**
 * Reads the gateway key, failing as an auth error when there is none.
 *
 * A store that throws keeps its own error as the cause, as this path always
 * has: the operator sees what actually went wrong rather than a generic
 * "no gateway key".
 */
async function readGatewayKey(gateway: GatewayOptions, provider: string): Promise<string> {
  let key: string | undefined;
  try {
    key = await gateway.key();
  } catch (err) {
    throw new AuthResolutionError(provider, err);
  }
  if (key === undefined || key === "") {
    throw new AuthResolutionError(provider, new Error("No gateway key is available for the gateway-routed provider."));
  }
  return key;
}

/**
 * Whether a gateway attempt ended with the gateway never reached.
 *
 * `calls > 0` is load-bearing: pi can end a stream with an error before it ever
 * calls fetch (a model it cannot resolve, a missing key), and 0 = 0 would
 * otherwise read as "every call failed to connect". The caller's own abort is
 * excluded here rather than by the caller: an aborted request is finished, and
 * must not start a second one against the provider.
 */
function gatewayNeverReached(probe: GatewayProbe, aborted: boolean | undefined): boolean {
  return aborted !== true && probe.calls > 0 && probe.connectFailures === probe.calls;
}

/** The gateway attempt of one routed request, its key already read. */
interface GatewayAttempt {
  readonly options: GatewayOptions;
  readonly key: string;
  /** Counts this attempt's gateway calls, so an unreachable gateway is visible. */
  readonly probe: GatewayProbe;
}

/** One trip to the wire: through the gateway, or direct to the provider. */
interface WireCall {
  /** Absent sends the request direct. */
  readonly gateway?: GatewayAttempt;
  /** Caller header names that must not reach a provider. */
  readonly dropHeaders?: readonly string[];
  /** Credential already resolved while checking it is not the gateway key. */
  readonly auth?: ResolvedAuth;
  /** Receives this trip's own response once the wire reports it. */
  readonly observe?: (response: PiResponse) => void;
}

/**
 * A direct request's error, reported as the gateway outage it stands in for
 * when the failure is nax's own credential.
 *
 * The kind comes from the message-aware classifier reading the status the
 * provider answered with, never from the message's spelling: provider error
 * text varies by protocol (a Codex 401 arrives as "bad key", with the status
 * only on the response), and a message a regex misses would leave the failure
 * filed as `auth` — which retires the provider for the run instead of reading
 * as the temporary outage it stands in for.
 *
 * Every other failure keeps what it would have for an unrouted request, status
 * and retry-after included: a 429 without quota wording stays a rate limit, a
 * 400 stays a bad request.
 */
function directErrorEvent(event: AssistantMessageEvent, observed: PiResponse | undefined): AssistantMessageEvent {
  if (event.type !== "error") return event;
  const message = event.error.errorMessage ?? "direct provider request failed";
  const status = observed?.status ?? statusFromSdkMessage(message);
  const kind = classifyProviderError(status, message);
  if (kind !== "auth" && kind !== "quota") return event;
  return { ...event, error: { ...event.error, errorMessage: `gateway could not be reached: ${message}` } };
}

/** A credential-side failure of the direct request, mapped to the outage. */
class DirectFallbackFailure extends Error {}
