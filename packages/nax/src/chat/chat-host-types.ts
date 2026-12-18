/**
 * The chat host's contract, kept beside the host rather than inside it.
 *
 * These declarations — the host itself, its composition input, the state a mounted screen reads
 * and the options a send carries — are what every caller of `createChatHost` depends on. They
 * live here so `chat-host.ts` can hold only the implementation and stay inside the 600-line
 * source cap, and `chat-host.ts` re-exports all of them, so no consumer's import path changes.
 *
 * `ChatHost.steer` (US-004) is optional on purpose: a hand-built test host typechecks without
 * one, and the screen falls back to interrupt-and-send when it is absent. The real host always
 * provides it (see `host-steer-compact.ts`).
 */
import type {
  CommandRunResult,
  CompactResult,
  ImageAttachment,
  NativeBackendOptions,
  SandboxState,
  SessionEvent,
  SessionMeta,
  SessionStorage,
  SteerResult,
  TodoItem,
} from "@nathapp/nax-agent";
import type { NaxConfig } from "@/config";
import type { InteractionChain } from "@/interaction";
import type { Logger } from "@/logger";
import type { AcpCatalog, AcpRefreshResult } from "./acp";
import type { ChatAskController } from "./ask-controller";
import type { ChatBackgroundTasks, ChatShellOutput } from "./background";
import type { ChatAgentRow } from "./chat-agents-listing";
import type { EffortLevel } from "./chat-effort";
import type { ChatMode } from "./chat-mode";
import type { ChatJobs, ChatRunAsks } from "./jobs";
import type { ChatHistory, openChatSession } from "./open-chat-session";
import type { RecentModelStore } from "./recent-models";
import type { ChatResources } from "./resources";

export interface ChatHostState {
  readonly webGuard?: NonNullable<NativeBackendOptions["hostPorts"]>["webExposure"];
  readonly sessionId: string;
  readonly mode: ChatMode;
  readonly model: string;
  readonly meta: SessionMeta;
  readonly sandbox?: SandboxState;
  /** The session model's catalog context window; absent when the catalog cannot say. */
  readonly contextWindow?: number;
}

/**
 * One chat-initiated memory compaction (US-003 of the host-memory-compact feature).
 *
 * `"card"` asks the user first with the host's own card; `"given"` is the answer the user has
 * already given by typing the command. An absent `model` compacts on the session's current
 * model. The `signal` is honoured while the card is up; a compaction the user approved runs to
 * its end, because `compactProjectMemory` takes no signal.
 */
export interface ChatCompactInput {
  /** A model as `/model` or the CLI accepts it; absent means the session's current model. */
  readonly model?: string;
  /** "card": ask the user first with the host card. "given": the user already approved (typed the command). */
  readonly approval: "card" | "given";
  readonly signal?: AbortSignal;
}

/**
 * What one `compactMemory` call came to, and the one line a chat surface shows for it: the same
 * words `nax memory compact` prints, so the two surfaces read alike. Only `applied` changed the
 * mirror.
 */
export type ChatCompactReport =
  | { readonly kind: "applied"; readonly line: string }
  | { readonly kind: "declined" | "cancelled" | "busy" | "unsupported" | "not-applied"; readonly line: string };

export interface ChatSessionRow {
  readonly sessionId: string;
  readonly title: string | null;
  readonly updatedAt: string | null;
  readonly heldByPid?: number;
}

export interface ChatSendOptions {
  readonly title?: string;
  /** Images to send with this message; an absent or empty list sends the text alone. */
  readonly images?: readonly ImageAttachment[];
  /**
   * A turn the host generated rather than a person — a background task or job notice (US-005).
   * Its text is never recorded as seen URLs: a model-authored command could otherwise mark any
   * URL as seen and a later `web__fetch` of it would skip the unseen-URL ask.
   */
  readonly automatic?: boolean;
}

/** Shared-session chat lifecycle, independent of the terminal shell. */
export interface ChatHost {
  readonly repoRoot: string;
  readonly catalog?: ChatResources["catalog"];
  readonly naxPlugins?: ChatResources["naxPlugins"];
  readonly mcp?: ChatResources["mcp"];
  /** The memory host this chat writes notes through; absent when memory is off or unavailable. */
  readonly memory?: ChatResources["memory"];
  readonly models: readonly string[];
  /** Present only while provider discovery is still updating the native choices. */
  readonly modelsReady?: Promise<void>;
  readonly asks: ChatAskController;
  readonly jobs?: ChatJobs;
  readonly runAsks?: ChatRunAsks;
  readonly tasks?: ChatBackgroundTasks;
  /** The shell output tails; the same registry object as `tasks`, read for display only. */
  readonly shellOutput?: ChatShellOutput;
  /** Task-notice turns in a row that may wake the agent before a user turn (`interaction.defaults.chatTaskNoticeTurns`). */
  readonly taskNoticeTurns?: number;
  readonly confirmBeforeClose?: () => Promise<boolean>;
  current(): ChatHostState;
  history?(): ChatHistory;
  effortLevels?(model: string): readonly EffortLevel[];
  refreshAcpModels?(): Promise<readonly AcpRefreshResult[]>;
  /** Why the model cannot be used right now (an ACP agent that is not installed or not logged in), if it cannot. */
  modelNote?(model: string): string | undefined;
  /** One row per catalog agent in catalog order, resolved against the chat session's current model. */
  agents?(): readonly ChatAgentRow[];
  start(input: { mode: ChatMode; model: string }): Promise<void>;
  clear(): Promise<void>;
  resume(input: { id?: string }): Promise<void>;
  notice(): string | undefined;
  switchTo(input: { mode?: ChatMode; model?: string }): Promise<void>;
  send(message: string, onEvent: (event: SessionEvent) => void, options?: ChatSendOptions): Promise<void>;
  /** Whether the open session reads images; `false` when no session is open or it cannot say. */
  acceptsImages?(): Promise<boolean>;
  /** The open session's current todo list; `undefined` with no session, no list, or no todo support. */
  todos?(): readonly TodoItem[] | undefined;
  /** Identity of the open session; a change means the live session was replaced. */
  liveSession?(): object | undefined;
  /**
   * Hand text to the running turn (US-004). Optional so a hand-built host typechecks: a host
   * without it makes the screen interrupt and send instead, exactly as an `unsupported` brain
   * does. `no_turn` when there is no session to steer.
   *
   * A steer whose text the session takes records the URLs that text names, unless the caller
   * marks it `automatic` — a host-generated notice, whose text must never be recorded (US-005).
   */
  steer?(text: string, options?: { readonly automatic?: boolean }): SteerResult;
  /**
   * Compact the conversation history now (US-005), recording what the summarizer call spent.
   * Optional so a hand-built host typechecks: one without it makes the screen's `/compact`
   * answer that compaction is not available here. Rejects when no session is open, when the
   * session's brain cannot compact, and when the summarizer itself fails.
   */
  compact?(): Promise<CompactResult>;
  /**
   * Compact this project's *memory*, and report the line a surface shows for it (US-004).
   * Optional so a hand-built host typechecks: one without it — a chat with no memory host, or
   * a memory provider that cannot compact — makes `/memory compact` answer that compaction is
   * not available here.
   *
   * `approval: "card"` asks the user first with the host's own card, which is what the agent's
   * `nax-memory-compact__compact` tool does; `"given"` is an answer the user already gave by
   * typing the command. Never throws: a compaction that failed comes back as a `not-applied`
   * line, so the conversation carries on.
   */
  compactMemory?(input: ChatCompactInput): Promise<ChatCompactReport>;
  /**
   * The models used most recently, newest first, with the effort each was used at (US-006).
   * Optional so a hand-built host typechecks: one without it makes `/model` list the catalogue
   * alone, as it did before the list existed.
   */
  recentModels?(): readonly string[];
  runCommand?(command: string, onEvent: (event: SessionEvent) => void): Promise<CommandRunResult>;
  cancel(): void;
  listSessions(): Promise<readonly ChatSessionRow[]>;
  close(): Promise<void>;
}

export interface ChatHostDeps {
  readonly naxEntry?: readonly string[];
  readonly resources?: ChatResources;
  readonly models?: readonly string[];
  readonly modelsReady?: Promise<void>;
  /** The ACP agents offered as chat models; absent on a host that offers native models only. */
  readonly acp?: AcpCatalog;
  readonly primeEffort?: (model: string) => Promise<void>;
  readonly effortLevels?: ReadonlyMap<string, readonly EffortLevel[]>;
  readonly config: NaxConfig;
  readonly cwd: string;
  readonly repoRoot: string;
  readonly chain: InteractionChain | null;
  readonly open?: typeof openChatSession;
  readonly storage: SessionStorage;
  /**
   * The persisted recent models and the list loaded from them before the host was built
   * (US-006). Optional so a host composed without one simply has no recent rows.
   */
  readonly recents?: { readonly store: RecentModelStore; readonly initial: readonly string[] };
  readonly now: () => Date;
  readonly logger: Pick<Logger, "warn">;
}
