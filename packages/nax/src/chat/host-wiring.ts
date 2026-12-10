/**
 * The chat host's two ordering rules, kept out of `chat-host.ts` so the host itself
 * stays a composition point rather than a sequence of `try`/`finally` blocks.
 *
 * **Handler order.** The resources' plugin handlers run first, then the
 * rule-delivery pair, then the memory flush, then the `nax-jobs` write guard. A
 * compaction therefore forgets a session's delivered rule bodies before memory
 * syncs, and the memory entry never sits ahead of a rule nudge or behind a write
 * guard — the guard is the last word on a call, and memory's flush is not a
 * decision about it at all.
 *
 * **Close order.** `closeChatResources` retires the session, the background tasks,
 * the resources and the interaction chain, collecting the first failure and
 * rethrowing it. The memory flush runs in a `finally` after all of that: a
 * teardown that rejects still leaves the mirror synced, and the teardown's own
 * error is the one the caller sees.
 */
import type { LoopHandlerSet } from "@nathapp/nax-agent";
import { createRuleDeliveryHandlers, type RuleDeliveryInput } from "@/context/rules/rule-delivery";
import type { ChatHostState } from "./chat-host-types";
import type { HostMemory } from "./host-memory";
import type { ChatSessionHandle } from "./open-chat-session";
import { closeChatResources } from "./session-hygiene";
import { sessionWebSnapshot } from "./session-web";

export interface ChatLoopHandlerInput {
  /** The handlers the resources' plugins contributed; they run before every built-in. */
  readonly pluginHandlers?: LoopHandlerSet;
  /** `config.context.rules`: the override layer the rule-delivery pair reads. */
  readonly rules: Pick<RuleDeliveryInput, "overrideDir" | "overrideMode">;
  readonly repoRoot: string;
  /** The host's memory handlers; empty when the chat has no memory host. */
  readonly memory: LoopHandlerSet;
  /** The `nax-jobs` write guard, absent on a host with no jobs entry. */
  readonly guard?: LoopHandlerSet;
}

/** Every loop handler one chat session installs, in dispatch order. */
export function createChatLoopHandlers(input: ChatLoopHandlerInput): LoopHandlerSet {
  return Object.freeze([
    ...(input.pluginHandlers ?? []),
    ...createRuleDeliveryHandlers({
      repoRoot: input.repoRoot,
      overrideDir: input.rules.overrideDir,
      overrideMode: input.rules.overrideMode,
    }),
    ...input.memory,
    ...(input.guard ?? []),
  ]);
}

/**
 * Run one session operation with its completion promise registered before it starts.
 *
 * The registration comes first — before the operation is invoked, and therefore before its
 * first asynchronous read or open — so a close that arrives while it runs waits for work that
 * had not begun yet. The promise is removed and resolved however the operation ends, a throw
 * included: a failed open must not leave the drain waiting on it forever.
 *
 * @param operations - The host's live session operations, which its close drains
 * @param operation - One `start`, `resume` or `switchTo`, as the open it performs
 */
export async function withChatSessionOperation(
  operations: Set<Promise<void>>,
  operation: () => Promise<void>,
): Promise<void> {
  const completed = Promise.withResolvers<void>();
  operations.add(completed.promise);
  try {
    await operation();
  } finally {
    operations.delete(completed.promise);
    completed.resolve();
  }
}

/** What `closeChatResources` already needs, plus the memory side to flush after it. */
export type CloseChatHostInput = Parameters<typeof closeChatResources>[0] & {
  /** The host's memory side: one last sync, after every resource teardown has run. */
  readonly memory: Pick<HostMemory, "closeSync">;
};

/** Retire the host's resources, then flush memory whatever that teardown did. */
export async function closeChatHost(input: CloseChatHostInput): Promise<void> {
  const { memory, ...resources } = input;
  try {
    await closeChatResources(resources);
  } finally {
    await memory.closeSync();
  }
}

/**
 * The stored meta with the session's *live* web exposure over it (US-004).
 *
 * `handle.meta` is the snapshot the session opened with, and a read writes the new exposure to
 * storage without touching it — so an ask raised mid-turn, right after the read that exposed the
 * session, would show the pre-turn web. The state therefore carries the exposure as it stands
 * now; the handle keeps what it opened with, and nothing here decides exposure itself.
 */
function liveMeta(handle: ChatSessionHandle): ChatHostState["meta"] {
  const { meta } = handle;
  return { ...meta, web: sessionWebSnapshot(handle.web, meta.web) };
}

/** Materialize the mounted screen's state, including the live native session's web guard. */
export function chatHostState(handle: ChatSessionHandle, contextWindow: number | undefined): ChatHostState {
  const { session, meta } = handle;
  return {
    sessionId: meta.sessionId,
    mode: meta.mode === "full" ? "full" : "guarded",
    model: meta.model,
    meta: liveMeta(handle),
    ...(handle.web ? { webGuard: handle.web.guard } : {}),
    ...(session.backend.sandbox === undefined ? {} : { sandbox: session.backend.sandbox }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
  };
}
