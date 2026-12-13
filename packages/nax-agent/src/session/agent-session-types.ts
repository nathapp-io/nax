/**
 * Public types of the agent session facade (S3 spec section 4). The facade
 * drives the S1 AgentSessionAdapter; nothing here is backend-specific, so the
 * @nathapp/nax-agent-acp backend (S4) reuses these types unchanged.
 */
import type { CommandInterceptor } from "#src/command-interceptor/index";
import type { CommandShadow } from "#src/command-safety/types";
import type { TokenUsage } from "#src/cost/standard-types";
import type { TranscriptStore } from "#src/native/session/transcript-types";
import type { BackgroundCommandPort } from "#src/tools/bash-background";
import type { ProtectedPathsPolicy } from "#src/tools/protected-paths";
import type { WebCallAssessment, WebGuardDecision, WebGuardRow } from "#src/web/guard";
import type { ChoiceAnswer, ChoiceQuestion } from "./choice-questions.ts";
import type { SendInput } from "./image-input.ts";
import type { BackendInfo, SessionBackend } from "./session-backend.ts";
import type { TodoItem } from "./todo-list.ts";
import type { JSONSchema } from "./tool-descriptor.ts";

/**
 * What the session's agent may touch. Capability statements, not tool lists
 * (spec 4.5). `ask`: every mutating action is approved through `answer()`.
 */
export type AgentSessionProfile = "none" | "read" | "review" | "ask" | "full";

export interface EmbedderToolContext {
  readonly sessionId: string;
  /** The provider's tool-call id: the same id as the `tool_call` / `tool_result` events. */
  readonly toolCallId: string;
  /** Aborts when the turn is cancelled, times out or the session closes. */
  readonly signal: AbortSignal;
}

export interface EmbedderToolResult {
  readonly content: string;
  readonly isError?: boolean;
}

/** An in-process tool the embedder supplies (spec 4.3). */
export interface EmbedderTool {
  /** The name the model sees. A letter, then letters, digits, `_` or `-`; at most 64 characters. */
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JSONSchema;
  /** `always` asks the person through `answer()` before every run. */
  readonly approval: "never" | "always";
  /** The approval summary. Default: the redacted, byte-capped JSON of the input. */
  describe?(input: unknown): string;
  /** A throw, or `isError: true`, reaches the model as an error result. */
  run(input: unknown, ctx: EmbedderToolContext): Promise<EmbedderToolResult>;
}

/** Host ports an embedder may supply (spec 6.2). */
export interface AgentSessionHostPorts {
  /** Paths the sandbox and the read tools deny. Default: the configured credentials directory, if any. */
  readonly protectedPaths?: ProtectedPathsPolicy;
  readonly commandInterceptor?: CommandInterceptor;
  readonly commandShadow?: CommandShadow;
  /** Opt in to host-owned background Bash commands. */
  readonly backgroundCommands?: BackgroundCommandPort;
  /**
   * US-012: the session's web-exposure guard. Once the session has read web
   * content, every ALLOWED tool call is put to it, and a decision it returns
   * becomes one ask through the session's approval port.
   */
  readonly webExposure?: WebExposurePort;
  /**
   * Why a tool name the session does not advertise is unavailable, when the host knows (for example a
   * tool its MCP lock withheld). Called when the model calls an unknown name; a returned text replaces
   * the generic unknown-tool error with a denial carrying it. Return undefined for names it knows nothing about.
   */
  readonly unavailableToolReason?: (toolName: string) => string | undefined;
}

/**
 * The web-exposure guard an embedder may hand a session (US-012).
 *
 * Declared here, structurally, rather than imported from `#src/web`: the
 * session contract is what an embedder codes against, and the guard that
 * `createWebExposureGuard` returns satisfies it without the root entry having
 * to export a second type for it.
 */
export interface WebExposurePort {
  /** The decision this call must ask for, or undefined when it runs as it would have. */
  assess(call: WebCallAssessment): WebGuardDecision | undefined;
  /** The process-wide network ceiling after exposure, undefined before it. */
  exposedNetwork?(): readonly string[] | undefined;
  /** Notify once on exposure, immediately when already exposed. */
  onExposed?(listener: () => void): () => void;
}

export interface CreateAgentSessionOptions {
  /** The driver: `nativeBackend({ model })`, or an ACP backend. Native-only options live on the backend. */
  readonly backend: SessionBackend;
  /** Cancels creation/resume only while opening; ignored once the backend has opened. */
  readonly openSignal?: AbortSignal;
  /** The store key. Generated when absent. Letters, digits, `.`, `_`, `-`; starts with a letter or digit; at most 128 characters. */
  readonly sessionId?: string;
  readonly profile: AgentSessionProfile;
  /** An absolute directory. Required for `read` and `full`; `none` gets a private temporary root. */
  readonly workdir?: string;
  /** The embedder's system prompt. */
  readonly instructions?: string;
  readonly tools?: readonly EmbedderTool[];
  /**
   * Where the conversation lives. The session keeps its document on close, so
   * `resumeAgentSession` can reopen it. A file store's failed-close prune counts
   * every transcript in its directory, so do not share a file-store directory
   * with sessions that are closed as failed.
   */
  readonly transcriptStore: TranscriptStore;
  /** How long an approval or question waits. Default 600000; 30000..3600000. */
  readonly approvalTimeoutMs?: number;
  /**
   * Per-turn wall clock. Default 3600; 1..86400. `"none"` opens the session with no turn
   * deadline at all (neither the facade's timer nor the backend's own): an interactive
   * embedder whose user stops a turn by hand (nax chat) sets it (#2962).
   */
  readonly turnTimeoutSeconds?: TurnTimeoutSeconds;
  /** Copied onto every event. */
  readonly metadata?: Readonly<Record<string, string>>;
  /**
   * How a choice ask (`askChoices`) reaches this host. `"text"` is for a host
   * whose answers are text only: the backend is opened with an ask port that has
   * no `askChoices`. Fallback rendering through `askQuestion` is backend-specific:
   * ACP asks one field at a time; native asks the entire rendered form once.
   * Default `"structured"`, the combined choice ask.
   */
  readonly choiceAnswers?: ChoiceAnswerMode;
}

/**
 * A host's choice-answer surface: `"structured"` takes the combined choice ask
 * (`askChoices`, an answer per question). `"text"` omits `askChoices` and uses
 * backend-specific `askQuestion` fallback rendering: ACP asks per field; native
 * asks the entire rendered form once. Unrelated to the `ChoiceAnswer` answer
 * object in `choice-questions.ts`.
 */
export type ChoiceAnswerMode = "structured" | "text";

/** A turn's wall-clock budget in seconds, or `"none"` for a turn with no deadline. */
export type TurnTimeoutSeconds = number | "none";

export type TurnEndStatus = "completed" | "cancelled" | "timed_out" | "interrupted" | "errored";

export type ApprovalDecidedBy = "human" | "timeout" | "cancelled" | "unavailable" | "unshowable" | "profile";

/**
 * How a turn's `costUsd` was obtained (S4 spec 5.5). Absent means `computed`
 * from the catalog (the native backend). `unpriced` rows carry `costUsd: 0`
 * and must not be summed as a real cost.
 */
export type CostSource = "computed" | "reported" | "unpriced";

export interface SessionEventBase {
  readonly sessionId: string;
  readonly turnId: string;
  /** ISO 8601. */
  readonly at: string;
  readonly metadata: Readonly<Record<string, string>>;
}

export type SessionEventBody =
  | { readonly type: "turn_start" }
  | { readonly type: "text_delta"; readonly round: number; readonly text: string }
  | { readonly type: "thinking_delta"; readonly round: number; readonly text: string }
  | {
      readonly type: "tool_input_delta";
      readonly round: number;
      readonly callId: string;
      readonly name: string;
      readonly chars: number;
    }
  | { readonly type: "stream_reset"; readonly round: number; readonly attempt: number }
  | { readonly type: "tool_call"; readonly callId: string; readonly name: string; readonly input: unknown }
  | {
      readonly type: "tool_result";
      readonly callId: string;
      readonly isError: boolean;
      readonly preview: string;
      /** Bash/Exec only: where the command ran. Absent when the call was not a launched command (or the backend cannot say). */
      readonly sandbox?: "sandboxed" | "unsandboxed";
    }
  | {
      readonly type: "approval_requested";
      readonly requestId: string;
      readonly callId?: string;
      readonly tool: string;
      readonly summary: string;
      readonly command?: string;
      readonly reason: string;
      readonly expiresAt: string;
      /** US-004: the call wants to run outside the OS sandbox. Absent on every ordinary ask. */
      readonly unsandboxed?: true;
      /**
       * US-003: the web-exposure row the guard decided, when it raised or upgraded this
       * ask. A host offers its grant options from it; absent when no row was assessed.
       */
      readonly webExposureRow?: WebGuardRow;
      /** Must be answered by the person, even when the host normally auto-approves. */
      readonly webExposure?: true;
      /** `false`: decided already (by the profile); informational. Absent: a person's answer is awaited. */
      readonly answerable?: false;
    }
  | {
      readonly type: "approval_resolved";
      readonly requestId: string;
      readonly decision: "allow" | "deny";
      readonly decidedBy: ApprovalDecidedBy;
    }
  | {
      readonly type: "question";
      readonly requestId: string;
      readonly text: string;
      readonly expiresAt: string;
      /** `false`: informational (`noteQuestion`); `answer()` on it does nothing. Absent: an answer is awaited. */
      readonly answerable?: false;
      /** Set only on a choice ask (US-001); `text` then carries renderChoiceQuestionsText(prompt, questions). */
      readonly questions?: readonly ChoiceQuestion[];
      /** The context line above the questions, as the asker wrote it. Set only on a choice ask. */
      readonly prompt?: string;
    }
  | {
      readonly type: "usage";
      readonly round: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cacheRead?: number;
      readonly cacheWrite?: number;
      readonly costUsd: number;
      readonly costSource?: CostSource;
    }
  /** Current context occupancy, independent of per-call or per-turn billing totals. */
  | { readonly type: "context_usage"; readonly used: number; readonly size: number }
  | { readonly type: "compaction"; readonly reason: "proactive" | "overflow" }
  /** The whole todo list, replacing any earlier one. */
  | { readonly type: "todo_list"; readonly source: "tool" | "acp"; readonly items: readonly TodoItem[] }
  | {
      readonly type: "turn_end";
      readonly status: TurnEndStatus;
      /** The final round's text, as `TurnResult.output`. Empty when the turn did not complete. */
      readonly output: string;
      readonly usage: TokenUsage;
      readonly costUsd: number;
      readonly costSource?: CostSource;
      readonly error?: { readonly code: string; readonly message: string };
    };

/**
 * One event of a `send()` (spec 4.4). Deltas are provisional: the transcript
 * and `turn_end.output` are authoritative. `turn_end` is always last.
 */
export type SessionEvent = SessionEventBase & SessionEventBody;

export type AnswerReply =
  | { readonly decision: "allow" | "deny" }
  /** `answers` answers a choice ask; absent, `text` is a plain reply (US-001). */
  | { readonly text: string; readonly answers?: readonly ChoiceAnswer[] };

export type AnswerStatus = "accepted" | "expired" | "cancelled" | "unknown";

export interface CommandRunResult {
  /** The Bash tool's result text as the model would see it (capped by the tool runtime). */
  readonly content: string;
  readonly isError: boolean;
}

/** What `AgentSession.configure` changes on a live session; at least one field, never an empty string. */
export interface SessionConfigureInput {
  readonly model?: string;
  readonly effort?: string;
}

/**
 * What one manual compaction cost and what it bought (US-002).
 *
 * `tokensBefore`/`tokensAfter` are estimates over the stored history
 * (`estimateContextTokens`), so they are comparable with each other and with the
 * compaction threshold, not with a provider's billed count. `usage` and
 * `costUsd` are the summarizer call's own, unchanged: nothing else was spent.
 * A no-op compaction reports `compacted: false`, equal token counts, zero usage
 * and zero cost — no model call was made, so zero is the honest answer.
 */
export interface CompactResult {
  readonly compacted: boolean;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly usage: TokenUsage;
  readonly costUsd: number;
}

export interface AgentSession {
  /**
   * Sets the model and/or effort on the live session without a new process. Refuses, in order:
   * `AGENT_SESSION_CLOSED`, `AGENT_SESSION_BUSY` (a turn, a command or another configure is in
   * flight), `AGENT_SESSION_INVALID_OPTIONS` (neither field, or an empty string), then
   * `AGENT_SESSION_CAPABILITY_UNSUPPORTED` (the backend cannot). The facade always provides this method.
   */
  configure?(input: SessionConfigureInput): Promise<void>;
  /**
   * Compacts the stored conversation history on demand (US-002): the finished
   * exploration is replaced by one summary plus the recent window, so the next
   * turn starts small without waiting for the context limit. Refuses, in order:
   * `AGENT_SESSION_CLOSED`, `AGENT_SESSION_BUSY` (a turn, a command, a configure
   * or another compact is in flight), then `AGENT_SESSION_CAPABILITY_UNSUPPORTED`
   * (the backend cannot). Holds the session's single slot while it runs, so
   * `send()` refuses `AGENT_SESSION_BUSY`. The facade always provides this method.
   */
  compact?(): Promise<CompactResult>;
  /** Run through the session's Bash tool without a model turn. The facade always provides this method. */
  runCommand?(command: string, onEvent: (event: SessionEvent) => void): Promise<CommandRunResult>;
  /**
   * Adds text to the running TURN's pending steers (US-001), injected as a user
   * message at the turn's next safe boundary. Throws `AGENT_SESSION_CLOSED` on a
   * closed session and `AGENT_SESSION_INVALID_OPTIONS` for empty or
   * whitespace-only text; answers `unsupported` for a backend with no mid-turn
   * input, and `no_turn` when no turn claim is active (a `runCommand` or
   * `compact` in flight is not a turn). The facade always provides this method.
   */
  steer?(text: string): import("./steer-channel.ts").SteerResult;
  readonly id: string;
  /** The backend that opened this session (`kind` and its capability summary). */
  readonly backend: BackendInfo;
  /** Set after each `turn_end`; on resume, `interrupted` when a dead process left a turn running. Undefined otherwise. */
  readonly lastTurn: { readonly turnId: string; readonly status: TurnEndStatus } | undefined;
  /** The current todo list, or undefined when there is none. Optional: hosts call `session.todos?.()`. */
  todos?(): readonly TodoItem[] | undefined;
  /** Claims the session's single turn slot synchronously; the turn starts on the first `next()`. */
  send(message: string, input?: SendInput): AsyncIterable<SessionEvent>;
  /** Whether the current backend/model reads images. The facade always provides this method. */
  acceptsImages?(): Promise<boolean>;
  answer(requestId: string, reply: AnswerReply): AnswerStatus;
  /** Aborts the running turn; a no-op when none runs. */
  cancel(reason?: string): void;
  /** Idempotent. Cancels a running turn, waits for it, keeps the document in the store. */
  close(): Promise<void>;
}
