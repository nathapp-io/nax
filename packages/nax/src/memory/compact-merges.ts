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
const UNPARSEABLE_REASON = "the reply was not a note body";

type SelectedMerge = MemoryCompactSelection["merge"][number];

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
