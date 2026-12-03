/**
 * The memory compaction operation: one one-shot model call that answers with a plan.
 *
 * This module owns the select call and its candidate-aware line reader: accepted RETIRE and
 * MERGE lines form a selection, while malformed actions, unknown candidates and conflicting
 * lines are skipped individually with reasons. `compactProjectMemory` checks the accepted
 * selection's skeleton with `validateMemoryCompactionPlan` (`@nathapp/nax-agent/internal`)
 * before requesting merge bodies. That whole-plan check still owns mirror-level constraints,
 * including a merge target colliding with an existing note outside its own sources. The
 * orchestration validates the completed plan before previewing or applying it.
 *
 * Nothing here throws on a bad reply, and the op declares no retry. Parsing returns a tagged
 * `reply`, `truncated` or `unparseable` outcome, retaining the start of an unreadable reply for
 * diagnostics. A selection with only skipped actions is still a `reply`; the caller reports
 * it as `invalid` with those reasons. A reply with no action or NONE line is `unparseable`.
 */
import type { MemoryCompactionRetire } from "@nathapp/nax-agent/internal";
import { memoryCompactConfigSelector } from "@/config";
import type { MemoryCompactOpConfig } from "@/config/selectors";
import type { MemoryCompactInput } from "@/prompts";
import { buildMemoryCompactPrompt } from "@/prompts";
import {
  MEMORY_COMPACT_REPLY_KEEP_MAX,
  type MemoryCompactSkippedLine,
  readMemoryCompactSelectionLines,
} from "./memory-compact-lines";
import type { CompleteOperation } from "./types";

/**
 * The input is the prompt's, not this file's: the builder declares what a compaction is told,
 * and the op only forwards it. Re-exported so callers assembling a compaction import one name
 * from `@/operations` instead of reaching into `@/prompts` for the type and here for the op.
 */
export type { MemoryCompactInput };

/** The tagged answer of a compaction call: a usable reply, one cut off at the output limit, or unreadable. */
export type MemoryCompactReply<T> =
  | { readonly kind: "reply"; readonly value: T }
  | { readonly kind: "truncated" }
  | { readonly kind: "unparseable"; readonly reply?: string };

/** What the select call answers: notes to retire and merge groups, with no merged bodies. */
export interface MemoryCompactSelection {
  readonly retire: readonly MemoryCompactionRetire[];
  readonly merge: readonly {
    readonly from: readonly string[];
    readonly into: { readonly slug: string; readonly type: "project" | "reference"; readonly description: string };
  }[];
  readonly skipped: readonly MemoryCompactSkippedLine[];
}

/**
 * The one billed call a compaction makes. No tools and no session: the model is given facts
 * about this repository and the notes a session could lose, and it answers with a plan the
 * caller re-validates before anything is written.
 *
 * `stage: "plan"` is the permission stage, not the pipeline position — a compaction runs from
 * `nax memory compact` and from the chat offer, neither of which is a story.
 */
export const memoryCompactOp: CompleteOperation<
  MemoryCompactInput,
  MemoryCompactReply<MemoryCompactSelection>,
  MemoryCompactOpConfig
> = {
  kind: "complete",
  name: "memory-compact",
  stage: "plan",
  config: memoryCompactConfigSelector,
  model: (input) => input.model ?? "balanced",
  build: (input) => ({
    role: { id: "role", content: "", overridable: false },
    task: { id: "task", content: buildMemoryCompactPrompt(input), overridable: false },
  }),
  parse: (output, input, _ctx, reply) => {
    if (reply?.stopReason === "length") return { kind: "truncated" };
    const value = readMemoryCompactSelectionLines(output, input.notes);
    if (value === null) return { kind: "unparseable", reply: output.slice(0, MEMORY_COMPACT_REPLY_KEEP_MAX) };
    return { kind: "reply", value };
  },
};
