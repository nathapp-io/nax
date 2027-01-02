/**
 * Wire-protocol vocabulary.
 *
 * Every concept here appears in more than one provider's wire format, or is a
 * deliberate normalisation. No field is named after one provider's API: the
 * point of this file is that a backend for any provider can be written against
 * it without the interface having already picked a side.
 */

import type { ThinkingBudgets } from "../providers/types.ts";
import type { StopReason, TokenUsage } from "../types.ts";

/** JSON Schema draft 2020-12 object. Structural — nax-ai does not validate it. */
export type JsonSchema = Readonly<Record<string, unknown>>;

/**
 * Ascending order is load-bearing: clamping an unsupported level picks the
 * nearest supported one by index, so reordering this array changes behaviour.
 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const CACHE_RETENTIONS = ["none", "short", "long"] as const;
export type CacheRetention = (typeof CACHE_RETENTIONS)[number];

export const PROTOCOL_EVENT_TYPES = [
  "text-delta",
  "thinking-delta",
  "thinking",
  "tool-call-partial",
  "tool-call",
  "usage",
  "error",
  "done",
] as const;
export type ProtocolEventType = (typeof PROTOCOL_EVENT_TYPES)[number];

export const PROTOCOL_ERROR_KINDS = [
  "rate-limit",
  "quota",
  "auth",
  "overloaded",
  "bad-request",
  "context-overflow",
  "transport",
  "unknown",
] as const;
export type ProtocolErrorKind = (typeof PROTOCOL_ERROR_KINDS)[number];

/**
 * `context-overflow` is a refinement of `bad-request`, not a sibling of it:
 * every provider we speak to reports an oversized prompt as a 4xx, so the two
 * are indistinguishable by status alone. They are split because the recoveries
 * are opposite. A malformed request is terminal — rebuilding it produces the
 * same request. An overflow is not — the same call succeeds once the caller
 * shortens the conversation, and folding it into `bad-request` tells a
 * consumer to give up on a fault it could have recovered from.
 *
 * What to do about it stays with the consumer, as it does for `rate-limit` and
 * `overloaded`: the recovery is to rebuild the request, and only the consumer
 * knows what its conversation may lose.
 */
export interface ProtocolError {
  readonly kind: ProtocolErrorKind;
  readonly message: string;
  readonly status?: number;
  /** Seconds, when the provider signals one. The consumer owns the retry loop. */
  readonly retryAfter?: number;
  /**
   * Present when the reply said `x-should-retry: false`: the request may have
   * been done and billed, so nax-ai does not send it again. Whether it is worth
   * paying for twice stays with the consumer.
   */
  readonly shouldRetry?: false;
  readonly cause?: unknown;
}

/**
 * Provider-side constrained sampling for a tool's arguments.
 *
 * Support is per-MODEL, never caller-controllable: pi-ai's generated catalog
 * sets `supportsStrictMode` / `supportsStrictTools` on each model entry, and a
 * model that lacks it simply cannot honour this. `"prefer"` degrades SILENTLY
 * to an unconstrained tool on such a model — a well-formed response is not
 * evidence the constraint was applied. `"require"` throws instead of
 * degrading. Only the `json_schema` variant is carried here; pi-ai's
 * `grammar` variant is OpenAI-specific Lark/regex encoding with no caller in
 * this codebase, and would put a provider-shaped union into vocabulary this
 * file otherwise keeps free of one.
 */
export type ConstrainedSampling = {
  readonly type: "json_schema";
  readonly strict: "prefer" | "require";
};

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly constrainedSampling?: ConstrainedSampling;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  /** Parsed. A protocol accumulates streamed JSON fragments and parses before emitting. */
  readonly input: unknown;
}

/**
 * A complete extended-thinking block, durable enough to replay on the next
 * turn. Anthropic requires the exact thinking block (text plus signature) that
 * preceded a tool call to be sent back verbatim on the following request, or
 * the call cannot be verified server-side.
 */
export interface ThinkingBlock {
  readonly text: string;
  /**
   * Opaque, like `StoredCredential`'s `key` (see src/types.ts): some
   * providers put a cryptographic signature here, a redacted block puts its
   * entire encrypted payload here instead. Never inspect, compare or log it.
   * Absent means the provider did not send one — never synthesise "" for
   * that, since an empty string is itself a value a provider could send.
   */
  readonly signature?: string;
  readonly redacted?: boolean;
}

export interface ImageAttachment {
  /** One of IMAGE_MIME_TYPES (nax-agent). */
  readonly mimeType: string;
  /** Base64 of the raw image bytes. */
  readonly data: string;
  readonly width?: number;
  readonly height?: number;
  /** Display-only origin (clipboard or path); never sent to a model. */
  readonly source?: string;
}

export type ConversationMessage =
  | { readonly role: "user"; readonly content: string; readonly images?: readonly ImageAttachment[] }
  | {
      readonly role: "assistant";
      readonly content: string;
      readonly toolCalls?: readonly ToolCall[];
      readonly thinking?: readonly ThinkingBlock[];
      /**
       * The catalog provider and model id that wrote this message, when known.
       * Replay stamps it so pi-ai can tell another model's turn from the
       * current model's: another model's thinking is dropped, signature
       * included. Absent means the current model.
       */
      readonly origin?: { readonly provider: string; readonly model: string };
    }
  | {
      readonly role: "tool-result";
      readonly toolCallId: string;
      readonly content: string;
      readonly isError?: boolean;
      /**
       * Images the tool produced, in the order it produced them. A tool result
       * may carry them the same way a user message does: the model sees them
       * when it accepts image input, and a note per image replaces them when
       * it does not.
       */
      readonly images?: readonly ImageAttachment[];
    };

/**
 * Preferred wire transport, for the providers that offer a choice.
 *
 * Declared here rather than imported from pi-ai so the registration surface
 * stays free of pi-ai types. The values match pi-ai's scale because they name
 * real transports rather than an abstraction over them; a backend that offers
 * no choice ignores the setting.
 */
export type Transport = "sse" | "websocket" | "websocket-cached" | "auto";

export interface ProtocolRequest {
  readonly model: string;
  /**
   * The model's owning provider, supplied by the client so a protocol can
   * scope model resolution when ids are ambiguous across providers.
   */
  readonly provider?: string;
  /**
   * Kept out of `messages` deliberately: Anthropic takes a top-level `system`
   * parameter while OpenAI takes a system message in the array. Each backend
   * places it correctly, so callers never encode a provider's shape.
   */
  readonly system?: string;
  readonly messages: readonly ConversationMessage[];
  readonly tools?: readonly ToolDefinition[];
  readonly toolChoice?: "auto" | "none";
  readonly maxTokens?: number;
  readonly temperature?: number;
  /**
   * Requested thinking level. The client clamps it to the model's
   * `thinkingLevels` before a protocol sees it. Absent means the backend's
   * default, NOT off: on a model that cannot disable thinking that default can
   * be costly (the Anthropic backend sends adaptive thinking at effort high on
   * models whose catalog entry marks "off" unsupported). Send "off" for the
   * least thinking the model allows.
   */
  readonly thinking?: ThinkingLevel;
  /** Model-owned token budgets, never a caller-supplied request override. */
  readonly thinkingBudgets?: ThinkingBudgets;
  readonly cacheRetention?: CacheRetention;
  /**
   * Extra headers for this request.
   *
   * The escape hatch for anything this package does not model. Session affinity
   * is modelled — see `sessionId` — so it does not need to go here.
   *
   * A resolved auth header wins a name collision, case-insensitively. That is
   * narrower than it sounds and is NOT an auth boundary: when no credential
   * resolves there is nothing to win, and pi treats a caller-supplied
   * `authorization` / `x-api-key` / `cf-aig-authorization` as satisfying auth,
   * so a header set here can authenticate a request without the credential
   * store being consulted at all. That is intended — it is how a bring-your-own
   * gateway works — but it means this map is trusted input.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Session identifier, for providers that route or cache by session.
   *
   * Supplying it is what enables affinity headers and prompt-cache keying
   * downstream, each chosen per model rather than per provider. What
   * constitutes a session is the consumer's decision; this package only
   * carries the id and adds the one vendor header pi-ai lacks.
   */
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
}

export type ProtocolEvent =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "thinking-delta"; readonly text: string }
  /**
   * Mirrors the "tool-call-partial" -> "tool-call" pair: "thinking-delta"
   * stays display-only progress, this is the durable complete block a
   * consumer can carry into the next request's `ConversationMessage`.
   */
  | { readonly type: "thinking"; readonly block: ThinkingBlock }
  | {
      readonly type: "tool-call-partial";
      readonly id: string;
      readonly name: string;
      /** Raw accumulated JSON fragment — for progress display only. */
      readonly rawInput: string;
    }
  | { readonly type: "tool-call"; readonly call: ToolCall }
  | { readonly type: "usage"; readonly usage: TokenUsage }
  | { readonly type: "error"; readonly error: ProtocolError }
  | {
      readonly type: "done";
      readonly stopReason: StopReason;
      /**
       * The provider's own identifier for this response, when it sent one.
       *
       * Opaque and provider-shaped — never parsed, compared or synthesised
       * here. It exists because an aggregator's model id does not say which
       * upstream endpoint answered: two calls to one id can be served at
       * different prices and different quantizations, and this is the only
       * handle a consumer has for asking the aggregator afterwards (OpenRouter
       * resolves it through `/generation?id=`). Absent means the provider sent
       * no id, which is different from an empty one.
       */
      readonly responseId?: string;
      /**
       * The model the provider says actually answered, when it names one that
       * differs from the id that was requested. Present only on a remap, so
       * absence means "not remapped, or not reported" — never assume it equals
       * the requested id.
       */
      readonly responseModel?: string;
    };

/**
 * A wire protocol.
 *
 * `complete` is deliberately absent. It is derived once, at the client layer,
 * by collecting a stream — so a backend has no way to implement it as a second
 * request path that drifts from this one.
 */
export interface Protocol {
  readonly name: string;
  stream(req: ProtocolRequest): AsyncIterable<ProtocolEvent>;
}
