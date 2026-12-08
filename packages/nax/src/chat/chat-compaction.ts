/**
 * The chat session's compaction policy.
 *
 * `chat.compaction` is an optional override layer over `execution.compaction`: `chatSessionCompaction`
 * merges the two with the shared `mergeCompaction`. Only the native chat session
 * (`open-chat-session.ts`) takes the result; story sessions and chat subagents keep
 * `execution.compaction` exactly as configured. `compactAtTokens` comes only from the chat block.
 */

import { mergeCompaction, type ResolvedCompaction } from "@nathapp/nax-agent/internal";
import type { NaxConfig } from "@/config";
import { DEFAULT_CHAT_COMPACT_AT_TOKENS, DEFAULT_IDLE_COMPACT_AFTER_MINUTES } from "@/config";

const MS_PER_MINUTE = 60_000;

/** Legacy cap resolver; deleted by US-004. */
export function chatCompactAtTokens(config: NaxConfig): number {
  return config.chat?.compaction?.compactAtTokens ?? DEFAULT_CHAT_COMPACT_AT_TOKENS;
}

/** The compaction the native chat session runs with: execution's settings under the chat's overrides. */
export function chatSessionCompaction(config: NaxConfig): ResolvedCompaction {
  return mergeCompaction(config.execution.compaction, config.chat?.compaction);
}

/** How long the chat may sit idle before an idle compaction; 0 when compaction is disabled or the delay is 0. */
export function idleCompactAfterMs(config: NaxConfig): number {
  if (!chatSessionCompaction(config).enabled) return 0;
  return (config.chat?.compaction?.idleCompactAfterMinutes ?? DEFAULT_IDLE_COMPACT_AFTER_MINUTES) * MS_PER_MINUTE;
}

/** A chat below this much context has nothing worth condensing while idle (US-007). */
export const IDLE_COMPACT_MIN_TOKENS = 20_000;

/** What the screen tells the compactor about the chat as it stands now. */
export interface IdleCompactState {
  /** True while no turn is running: nothing else may take the turn slot. */
  readonly idle: boolean;
  /** Identifies the person-turn stretch (`<sessionId>#<userTurns>`); the compactor fires once per value. */
  readonly turnKey: string;
  /** The first job `host.jobs.running()` reports; absent when no job is running. */
  readonly runningJobId?: string;
  /** The footer's context reading; absent when no usage event has reported one yet. */
  readonly contextTokens?: number;
  /** True when the chat runs on an `acp:` model, which owns its own context. */
  readonly acp: boolean;
}

/**
 * An armed timer's handle: the runtime's own, or the fake clock's number.
 *
 * Three libraries declare the global `setTimeout` (Bun returns `Timer`, @types/node returns
 * `Timeout`, lib.dom returns `number`), so its type is one overload set returning all three and
 * no single implementation can satisfy it — a seam typed `typeof setTimeout` cannot be faked.
 * This is the shape the chat's other armed timers already use (`ask-fallback.ts`,
 * `ask-controller.ts`, `job-runner.ts`, `_jobPanelsDeps`), and why `fakeTimers()` exists.
 */
export type TimerHandle = ReturnType<typeof setTimeout> | number;

/**
 * The two timer calls the compactor makes, in the call shape of the runtime's own: injectable so
 * a test drives the delay from a fake clock instead of waiting 55 real minutes.
 */
export interface IdleCompactTimers {
  setTimeout(callback: () => void, delayMs: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

/** The screen's one idle compactor: told what the chat looks like on every render. */
export interface IdleCompactor {
  update(state: IdleCompactState): void;
  dispose(): void;
}

/** The reason the compactor reports, in whole minutes, so the notice reads as the delay. */
function idleReason(delayMs: number, jobId: string | undefined): string {
  const minutes = `${Math.round(delayMs / MS_PER_MINUTE)}m idle`;
  return jobId === undefined ? minutes : `${minutes} while job ${jobId} runs`;
}

/**
 * Compact the native chat once per person-turn key, after the chat has been idle for `delayMs`
 * (US-007, widened by chat-compaction-sync US-003): a running job is no longer required.
 *
 * One timer, armed by the first qualifying `update` for a (`turnKey`, `runningJobId`) pair and
 * left alone by later identical ones. A qualifying update whose pair differs re-arms from that
 * update; anything else clears it. The fired `turnKey` values are kept for the compactor's whole
 * life and never armed for again, whatever the compaction's outcome, so an idle compaction that
 * itself takes the turn slot cannot trigger another. The timer is a `setTimeout`, never an
 * interval, because it must be cancellable mid-flight (`clearTimeout`, `dispose`).
 */
export function createIdleCompactor(options: {
  readonly delayMs: number;
  readonly onDue: (reason: string) => void;
  readonly timers?: IdleCompactTimers;
}): IdleCompactor {
  const { delayMs, onDue } = options;
  const timers: IdleCompactTimers = options.timers ?? {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  };
  const fired = new Set<string>();
  /** The pair the armed timer was set for; absent when no timer is armed. */
  let armed: { readonly turnKey: string; readonly jobId: string | undefined } | undefined;
  let handle: TimerHandle | undefined;

  function clears(): void {
    if (handle !== undefined) timers.clearTimeout(handle);
    handle = undefined;
    armed = undefined;
  }

  function qualifies(state: IdleCompactState): boolean {
    return (
      state.idle &&
      !state.acp &&
      state.contextTokens !== undefined &&
      state.contextTokens >= IDLE_COMPACT_MIN_TOKENS &&
      delayMs > 0 &&
      !fired.has(state.turnKey)
    );
  }

  function arm(turnKey: string, jobId: string | undefined): void {
    armed = { turnKey, jobId };
    const reason = idleReason(delayMs, jobId);
    // setTimeout, not setInterval: the timer is cancelled mid-flight by `clearTimeout`.
    handle = timers.setTimeout(() => {
      handle = undefined;
      armed = undefined;
      fired.add(turnKey);
      onDue(reason);
    }, delayMs);
  }

  return {
    update(state: IdleCompactState): void {
      if (!qualifies(state)) {
        clears();
        return;
      }
      const jobId = state.runningJobId;
      // The timer of a re-render's identical state is already counting from the right origin.
      if (armed?.turnKey === state.turnKey && armed.jobId === jobId) return;
      clears();
      arm(state.turnKey, jobId);
    },
    dispose(): void {
      clears();
    },
  };
}
