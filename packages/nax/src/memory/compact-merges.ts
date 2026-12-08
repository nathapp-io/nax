/**
 * compact-merges.ts — the merge half of one compaction: one model call per merge group.
 *
 * The select call names the groups; each merge call writes one note body from its own group's
 * sources, so no reply grows with the mirror. The calls run one after another, in the order the
 * selection lists them, because a local model serves one request at a time. A merge that cannot
 * be written is dropped with its reason and never sinks the others.
 */
import type { MemoryNote } from "@nathapp/nax-agent";
import { errorMessage, type MemoryCompactionMerge, validateMemoryCompactionPlan } from "@nathapp/nax-agent/internal";
import type { ConfiguredModel } from "@/config";
import {
  type CallContext,
  type callOp,
  type MemoryCompactReply,
  type MemoryCompactSelection,
  memoryCompactMergeOp,
} from "@/operations";

/** A merge the compaction could not write, and why; it is listed in the preview and not applied. */
export interface MemoryCompactDroppedMerge {
  readonly from: readonly string[];
  readonly into: string;
  readonly reason: string;
}

/** What the merge loop came to: the merges that were written, and the ones that were not. */
export interface MemoryCompactMergeRun {
  readonly written: readonly MemoryCompactionMerge[];
  readonly dropped: readonly MemoryCompactDroppedMerge[];
}

/** What the merge loop needs: the shared context, the dispatch, and what the validator checks against. */
export interface MemoryCompactMergeRunInput {
  readonly ctx: CallContext;
  readonly callOp: typeof callOp;
  readonly merges: MemoryCompactSelection["merge"];
  readonly candidates: readonly MemoryNote[];
  readonly existingSlugs: ReadonlySet<string>;
  readonly model: ConfiguredModel;
}

const TRUNCATED_REASON = "the reply stopped at the model's output limit";
const UNPARSEABLE_REASON = "the reply was empty";

type SelectedMerge = MemoryCompactSelection["merge"][number];

/** A selected merge as the validator reads it before its body is written: the description stands in. */
export function skeletonOf(merge: SelectedMerge): MemoryCompactionMerge {
  return { from: merge.from, into: { ...merge.into, body: merge.into.description } };
}

/** The merge's source notes, taken from the candidates by slug in the order `from` lists them. */
function sourcesOf(merge: SelectedMerge, candidates: readonly MemoryNote[]): MemoryNote[] {
  const bySlug = new Map(candidates.map((note) => [note.slug, note]));
  return merge.from.flatMap((slug) => bySlug.get(slug) ?? []);
}

/** One merge call: the written merge, or the reason it was dropped. */
async function writeMerge(
  input: MemoryCompactMergeRunInput,
  merge: SelectedMerge,
): Promise<{ readonly merge: MemoryCompactionMerge } | { readonly reason: string }> {
  let answer: MemoryCompactReply<string>;
  try {
    answer = await input.callOp(input.ctx, memoryCompactMergeOp, {
      sources: sourcesOf(merge, input.candidates),
      into: merge.into,
      model: input.model,
    });
  } catch (err) {
    return { reason: `failed: ${errorMessage(err)}` };
  }
  if (answer.kind === "truncated") return { reason: TRUNCATED_REASON };
  if (answer.kind === "unparseable") return { reason: UNPARSEABLE_REASON };
  const written: MemoryCompactionMerge = { from: merge.from, into: { ...merge.into, body: answer.value } };
  const check = validateMemoryCompactionPlan({ retire: [], merge: [written] }, input.candidates, input.existingSlugs);
  if (!check.ok) return { reason: `rejected: ${check.reasons.join("; ")}` };
  return { merge: written };
}

/** The selected merges split by their own check: the ones worth a merge call, and the ones dropped before it. */
export interface MemoryCompactSelectedMerges {
  readonly kept: MemoryCompactSelection["merge"];
  readonly dropped: readonly MemoryCompactDroppedMerge[];
  /** Every reason a merge's own check gave: what a whole-selection check may blame on one merge. */
  readonly ownReasons: ReadonlySet<string>;
}

/**
 * Check each selected merge on its own, with its description standing in for the body it has not
 * been written yet, and drop the ones that fail with their reasons (#3152). A merge group's own
 * fault, such as a description over the cap, then costs that group alone and no merge call;
 * faults that span the plan are left to the check over the whole selection.
 */
export function partitionSelectedMerges(
  merges: MemoryCompactSelection["merge"],
  candidates: readonly MemoryNote[],
  existingSlugs: ReadonlySet<string>,
): MemoryCompactSelectedMerges {
  const kept: SelectedMerge[] = [];
  const dropped: MemoryCompactDroppedMerge[] = [];
  const ownReasons = new Set<string>();
  for (const merge of merges) {
    const check = validateMemoryCompactionPlan({ retire: [], merge: [skeletonOf(merge)] }, candidates, existingSlugs);
    if (check.ok) {
      kept.push(merge);
      continue;
    }
    for (const reason of check.reasons) ownReasons.add(reason);
    dropped.push({ from: merge.from, into: merge.into.slug, reason: `rejected: ${check.reasons.join("; ")}` });
  }
  return { kept, dropped, ownReasons };
}

/** Run every merge call in order, never in parallel, and keep what was written apart from what was dropped. */
export async function runMemoryCompactMerges(input: MemoryCompactMergeRunInput): Promise<MemoryCompactMergeRun> {
  const written: MemoryCompactionMerge[] = [];
  const dropped: MemoryCompactDroppedMerge[] = [];
  for (const merge of input.merges) {
    const result = await writeMerge(input, merge);
    if ("merge" in result) written.push(result.merge);
    else dropped.push({ from: merge.from, into: merge.into.slug, reason: result.reason });
  }
  return { written, dropped };
}
