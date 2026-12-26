/**
 * Agent Protocol Configuration Type Definitions
 *
 * Agent-related configuration interfaces extracted from runtime-types.ts
 * to keep each file within the 600-line project limit.
 */

import type { NativeGatewayOptions } from "@nathapp/nax-agent";
import type { ProviderCatalogOverride } from "./schema-types";

/** Generate command configuration */
export interface GenerateConfig {
  /**
   * Agents to generate config files for (default: all).
   * Restricts `nax generate` to only the listed agents.
   * @example ["claude", "opencode"]
   */
  agents?: Array<"claude" | "codex" | "opencode" | "cursor" | "windsurf" | "aider" | "gemini">;
}

/** Prompt audit configuration — opt-in file-based audit of all ACP-bound prompts. */
export interface PromptAuditConfig {
  /** When true, every prompt sent to ACP is written to a file for auditing. */
  enabled: boolean;
  /**
   * Directory to write audit files into.
   * Absolute path, or relative to workdir. Defaults to <workdir>/.nax/prompt-audit/ when absent.
   */
  dir?: string;
}

/** Usage audit configuration — opt-in file-based per-round-trip usage records (nax#2045).
 *  `scopeId` is populated on the native transport only; ACP rows carry no exact ledger/transcript join. */
export interface UsageAuditConfig {
  /** When true, every agent round trip's usage is written to a file for auditing. */
  enabled: boolean;
  /**
   * Directory to write usage audit files into.
   * Absolute path, or relative to workdir. Defaults to `<outputDir>/usage` when absent.
   */
  dir?: string;
}

/** Transcript audit configuration — opt-in archive of native session transcripts on close (nax#2453). */
export interface TranscriptAuditConfig {
  /** When true, every native session transcript is archived (redacted) on close. */
  enabled: boolean;
  /** Archive root. Absolute, or used as given. Defaults to `<outputDir>/transcript-audit` when absent. */
  dir?: string;
  /** Archived transcripts kept per feature directory, oldest pruned first (default: 200). */
  maxRetained: number;
}

/** Agent fallback configuration */
export interface AgentFallbackConfig {
  /** Whether agent fallback is enabled (default: false) */
  enabled?: boolean;
  /**
   * Fallback map: agent name → ordered list of fallback targets, each a bare
   * agent name, `{ agent, tier }` naming the tier, or `{ agent, model }`
   * (ConfiguredModel-style: `model` is a literal id).
   */
  map?: Record<string, (string | { agent: string; tier: string } | { agent: string; model: string })[]>;
  /** Maximum fallback hops per story (default: 2, min 1, max 10) */
  maxHopsPerStory?: number;
  /** Whether to fall back on quality failure (default: false) */
  onQualityFailure?: boolean;
  /** Whether to rebuild context on fallback (default: true) */
  rebuildContext?: boolean;
}

/** Idle watchdog configuration */
export interface IdleWatchdogConfig {
  /** Whether the idle watchdog is enabled (default: true) */
  enabled?: boolean;
  /** Watchdog mode: off (disabled), observe (log only), warn-then-cancel (log + grace period + cancel), cancel (immediate) */
  mode?: "off" | "observe" | "warn-then-cancel" | "cancel";
  /** Idle timeout in seconds before watchdog triggers (default: 900) */
  idleTimeoutSeconds?: number;
  /** Max seconds a call may emit only tool-call activity before watchdog triggers (default: 1800, 0 disables this cap) */
  toolCallOnlyIdleTimeoutSeconds?: number;
  /** Activity kinds that reset the idle timer (default: all message, thinking, usage, and tool-call updates) */
  activityKinds?: Array<"message_update" | "thinking_update" | "usage_update" | "tool_call_update">;
  /** Grace period in seconds before cancel actually happens (used in warn-then-cancel mode, default: 10) */
  cancelGraceSeconds?: number;
  /** Maximum retry attempts before emitting terminal failure (default: 3) */
  maxRetryAttempts?: number;
}

/** ACP-specific agent configuration */
export interface AgentAcpConfig {
  /** Retries for transient prompt failures (default: 0, opt-in) */
  promptRetries?: number;
  /**
   * trackedSpawn hard deadline (ms) for teardown ops — sessions close/stop/cancel
   * (default: 10000). #1583.
   */
  trackedSpawnDeadlineMs?: number;
  /**
   * trackedSpawn hard deadline (ms) for startup ops — sessions ensure
   * (createSession/loadSession/applyReasoningEffort) (default: 30000). #1583.
   */
  trackedSpawnStartupDeadlineMs?: number;
  /**
   * codex-only launch settings (US-002): what codex's `full` profile means, and
   * whether the session gets its own codex home (sharing only `auth.json`).
   * Both default when unset — see `DEFAULT_AGENT_CODEX_ACP_CONFIG`.
   */
  codex?: {
    isolateHome?: boolean;
    fullMode?: "workspace-write" | "agent-full-access";
  };
  /**
   * opencode-only launch settings (US-002, opencode-acp-read-only): whether the
   * session gets its own, empty config dir so the operator's plugins, MCP
   * servers, agents and providers stay out. Defaults when unset — see
   * `DEFAULT_AGENT_OPENCODE_ACP_CONFIG`.
   */
  opencode?: {
    isolateConfig?: boolean;
  };
  /**
   * gemini-only launch settings (US-002, gemini-acp-read-only): whether the
   * session gets its own gemini home — linking only the operator's credentials
   * and carrying only `security.auth.selectedType` — so the operator's saved
   * approvals, policies, extensions and MCP servers stay out. Defaults when
   * unset — see `DEFAULT_AGENT_GEMINI_ACP_CONFIG`.
   */
  gemini?: {
    isolateHome?: boolean;
  };
  shellSandbox?: {
    mode?: "auto" | "off";
    pi?: { extensions?: "user" | "none" };
    opencode?: { projectConfig?: "disable" | "keep" };
    cursor?: { onUnwrapped?: "rules" | "deny" };
  };
}

/**
 * Bounded retry for a transport/overloaded fault from the native turn loop
 * (nax#1870). The native counterpart to `agent.acp.promptRetries`: an ACP
 * agent's spawned process absorbs a transient provider stall internally before
 * nax ever observes it, but native has no such process — nax is the harness
 * for it, and `packages/nax-agent/src/native/session/turn-retry.ts` is where it lives.
 */
export interface AgentNativeTransportRetryConfig {
  /** Total call attempts including the first (default: 3 — two retries beyond the original call). */
  maxAttempts?: number;
  /** Base delay for exponential backoff with jitter, in ms, when the provider gives no retryAfter (default: 2000). */
  baseDelayMs?: number;
}

/** Native-agent-specific configuration, the counterpart to AgentAcpConfig. */
export interface AgentNativeConfig {
  /** Repository instruction filename (default: AGENTS.md); a basename ending in .md. */
  instructionFileName?: string;
  /** Bounded retry for a transport/overloaded fault thrown by the turn loop's complete() call. */
  transportRetry?: AgentNativeTransportRetryConfig;
  /**
   * nax#1982: explicit catalog entries for native model ids the bundled
   * pi-ai snapshot does not know. Applied at client-build time, below every
   * config pin route. One list per process — the client is memoised.
   */
  catalogOverrides?: ProviderCatalogOverride[];
  /**
   * Route native provider requests through one gateway. Set in the global
   * config only — it redirects where credentials are sent.
   */
  gateway?: NativeGatewayOptions;
}

/** Bounded same-agent retry after a wall-clock timeout (US-002) */
export interface AgentTimeoutRetryConfig {
  /** Maximum timeout-retry attempts (default: 1) */
  maxAttempts?: number;
  /** Fraction of the prior hop's timeoutSeconds granted to the retry (default: 0.5) */
  budgetMultiplier?: number;
}

/** Repetition breaker for an agent turn (nax#2013) */
export interface AgentSpinBreakerConfig {
  /** Master switch (default: true) */
  enabled?: boolean;
  /** Repeats since the last new call before the first nudge (default: 25) */
  nudgeAfterRepeats?: number;
  /** Nudges to spend before the hard stop (default: 3) */
  maxNudges?: number;
  /** Repeats since the last new call at which the turn ends (default: 50) */
  stopAfterRepeats?: number;
  /** How many recent distinct keys count as already seen (default: 64) */
  recentKeyWindow?: number;
  /**
   * Cumulative repeats of the same call (counted across all interleavings)
   * at which the turn ends (nax#2047). 0 disables the cumulative check.
   * @default 12
   */
  stopAfterSameKeyRepeats?: number;
  /**
   * Seconds with no new call key after which a repeat run ends the turn, so a
   * slow spin stops as `fail-spin` before the tool-call-only idle watchdog
   * cancels it as `fail-stale` (nax#2017). When unset it is derived as half of
   * `agent.idleWatchdog.toolCallOnlyIdleTimeoutSeconds` (900 when that watchdog
   * is off). 0 disables the axis.
   */
  stopAfterNoProgressSeconds?: number;
}

/** Agent protocol configuration (ACP-003) */
export interface AgentConfig {
  /** Protocol to use for agent communication — a capability gate, not a router ('acp' | 'native' | 'hybrid', default 'acp') */
  protocol?: "acp" | "native" | "hybrid";
  /** Default agent name to use (default: 'claude') */
  default?: string;
  /** Max interaction turns when interactionBridge is active (default: 20) */
  maxInteractionTurns?: number;
  /**
   * Claude Code model name → nax model id (`provider/model[effort]`) or an
   * `acp:<agent>[/<model>]` target, default `{}`.
   * An alias always wins over the `models.native` tier step.
   */
  modelAliases?: Readonly<Record<string, string>>;
  /**
   * Settings for the ACP subagents a chat session may run (chat-acp-subagents).
   * Absent means each agent file supplies its own default; `profile` overrides
   * that default.
   */
  acpSubagents?: { profile?: "review" | "read" | "ask" | "full" };
  /** Prompt audit — write every ACP-bound prompt to a file for auditing. */
  promptAudit?: PromptAuditConfig;
  /** Usage audit — write every agent round trip's usage to a file for auditing (nax#2045). */
  usageAudit?: UsageAuditConfig;
  transcriptAudit?: TranscriptAuditConfig;
  /** Agent fallback configuration */
  fallback?: AgentFallbackConfig;
  /** ACP-specific settings */
  acp?: AgentAcpConfig;
  /** Native-specific settings (nax#1870) */
  native?: AgentNativeConfig;
  /** Idle watchdog configuration */
  idleWatchdog?: IdleWatchdogConfig;
  /** Bounded same-agent retry after a wall-clock timeout */
  timeoutRetry?: AgentTimeoutRetryConfig;
  /** Repetition breaker for a native turn (nax#2013) */
  spinBreaker?: AgentSpinBreakerConfig;
}
