/**
 * compact-project.ts — one compaction: the plan a model proposes, checked, and
 * applied only if a person says yes.
 *
 * The flow is one shared by `nax memory compact` and the chat's compaction, and it has
 * exactly one billed step. Everything around it is deterministic: the candidates
 * come from the mirror, the facts from the repository, the fill from the index,
 * and the plan is re-validated against the mirror before anything is written.
 *
 * ## What is read, and in which order
 *
 * A host that cannot compact, or that writes proposals, is refused before any
 * read: neither has an apply behind it, and a model call would buy a plan nothing
 * could carry out. A mirror with no candidates is refused next, and before the
 * facts are read — a plan with nothing to act on is not worth three git reads.
 * Both refusals answer the fill, so a surface can say how full memory is while
 * saying there is nothing to compact.
 *
 * ## Why the model runs outside any lock
 *
 * No lock covers the model call or the confirmation: a compaction is a person
 * reading a preview and answering, which can take as long as it takes, and
 * holding the mirror for it would stop every save in the project. The host
 * re-validates the plan against the mirror under its lock at apply time, so a
 * note that changed while the preview was up is reported as an invalid plan
 * rather than written over.
 *
 * ## The CallContext
 *
 * Built from the config this call was handed, with `createRuntime` — never by
 * re-loading the config. That is what makes a chat started with `--profile`
 * compact under the profile it was started with rather than under whatever the
 * disk says now, and it is the one thing this module shares with `nax setup`.
 * The runtime is closed on both exits, so a refused plan costs no idle watchdog.
 *
 * The preview projects a note count, not a fill: a plan's own effect on the index
 * depends on the bodies it writes, so a "fill after" shown before the apply would
 * be a guess. `notesAfter` is exact arithmetic over the plan, and `fillAfter` is
 * measured after the apply, from the mirror as it then stands.
 */
import type { MemoryNote } from "@nathapp/nax-agent";
import {
  type MemoryCompactionPlan,
  type MemoryCompactionResult,
  validateMemoryCompactionPlan,
} from "@nathapp/nax-agent/internal";
import { resolveDefaultAgent } from "@/agents";
import {
  type ConfiguredModel,
  configuredModelName,
  DEFAULT_CONFIG,
  type MemoryConfig,
  memoryConfigOf,
  type NaxConfig,
  toExplicitModelSelector,
} from "@/config";
import {
  type CallContext,
  callOp,
  type MemoryCompactInput,
  type MemoryCompactSelection,
  type MemoryCompactSkippedLine,
  memoryCompactOp,
} from "@/operations";
import { createRuntime } from "@/runtime";
import { readMemoryCompactFacts } from "./compact-facts";
import {
  type MemoryCompactDroppedMerge,
  type MemoryCompactMergeRun,
  partitionSelectedMerges,
  runMemoryCompactMerges,
  skeletonOf,
} from "./compact-merges";
import { memoryIndexFill } from "./fill";
import type { MemoryHost } from "./host";

/**
 * One compaction as its surface shows it before anything is written.
 *
 * `notesBefore` and `notesAfter` are the project scope's note counts on either
 * side of the plan; `fillBefore` is the index's fill at the moment the plan was
 * proposed, which the host records in the archive.
 */
export interface MemoryCompactPreview {
  readonly plan: MemoryCompactionPlan;
  /** The merges that could not be written and are not in the plan; `[]` when none was dropped. */
  readonly dropped: readonly MemoryCompactDroppedMerge[];
  /** The select-reply lines that were not used; `[]` when none was skipped. Optional for older previews. */
  readonly skipped?: readonly MemoryCompactSkippedLine[];
  readonly fillBefore: number;
  readonly notesBefore: number;
  readonly notesAfter: number;
}

/**
 * What one `compactProjectMemory` call came to. Every arm but `applied` leaves
 * the mirror exactly as it was; `fill` is present on `nothing-to-compact` so a
 * surface can report memory's state alongside the refusal. `nothing-to-compact` has
 * two sources: no note is a candidate (no model call), or the planner's plan retires
 * and merges nothing (#3091).
 */
export type MemoryCompactOutcome =
  | {
      readonly kind: "applied";
      readonly preview: MemoryCompactPreview;
      readonly result: MemoryCompactionResult;
      readonly fillAfter: number | null;
    }
  | { readonly kind: "declined"; readonly preview: MemoryCompactPreview }
  | { readonly kind: "dry-run"; readonly preview: MemoryCompactPreview }
  | { readonly kind: "nothing-to-compact"; readonly fill: number }
  | { readonly kind: "unparseable"; readonly reply?: string }
  | { readonly kind: "truncated" }
  | { readonly kind: "merges-failed"; readonly dropped: readonly MemoryCompactDroppedMerge[] }
  | { readonly kind: "invalid"; readonly reasons: readonly string[] }
  | { readonly kind: "unsupported" };

/** One compaction to run: the config, the repository, the mirror, and the person's answer. */
export interface CompactProjectMemoryInput {
  readonly config: NaxConfig;
  readonly repoRoot: string;
  readonly host: MemoryHost;
  /** Answer with the preview and write nothing — the shape `nax memory compact --dry-run` needs. */
  readonly dryRun: boolean;
  /**
   * Compact with this model instead of `memory.compact.model` (US-002). It replaces both the
   * model the plan call dispatches on and the model the archive records, so an undo reports the
   * model the compaction actually ran with.
   */
  readonly model?: ConfiguredModel;
  readonly confirm: (preview: MemoryCompactPreview) => Promise<boolean>;
}

/**
 * The op dispatch and the CallContext builder.
 *
 * `buildCallContext` builds the runtime from `input.config` with `createRuntime`
 * (never re-loading config), so a chat started with `--profile` compacts under
 * its own config.
 */
export const _compactProjectDeps: {
  callOp: typeof callOp;
  readFacts: typeof readMemoryCompactFacts;
  buildCallContext: (
    config: NaxConfig,
    repoRoot: string,
  ) => { readonly ctx: CallContext; readonly close: () => Promise<void> };
} = {
  callOp,
  readFacts: readMemoryCompactFacts,
  buildCallContext: (config, repoRoot) => {
    const runtime = createRuntime(config, repoRoot);
    return {
      ctx: {
        runtime,
        packageView: runtime.packages.resolve(),
        packageDir: repoRoot,
        agentName: runtime.agentManager.getDefault(),
      },
      close: () => runtime.close(),
    };
  },
};

/**
 * The configured compaction model as the string the archive records: a tier or a
 * model id as written, and the object form as `<agent>/<model>`.
 */
function modelString(model: ConfiguredModel): string {
  const name = configuredModelName(model);
  return typeof model === "string" ? name : `${model.agent}/${name}`;
}

/**
 * The model this one compaction runs with: the surface's override when it named one, and
 * `memory.compact.model` otherwise. One expression, so the dispatch and the archive it
 * records cannot name different models.
 *
 * The override does not come from a config file, so its `{ agent, model }` is read here
 * (`toExplicitModelSelector`): a `model` naming a tier is that tier (US-003), as it is in
 * every other selector a surface names. `memory.compact.model` names its shape outright.
 */
function compactionModelOf(input: CompactProjectMemoryInput, memory: MemoryConfig): ConfiguredModel {
  if (input.model === undefined) return memory.compact.model;
  const { config } = input;
  return toExplicitModelSelector(config.models ?? DEFAULT_CONFIG.models, resolveDefaultAgent(config), input.model);
}

/**
 * How many project notes the mirror holds once `plan` has run.
 *
 * A retire takes one note away, a merge writes one and retires its sources. A
 * merge whose target reuses one of its own source slugs is both: the note that
 * was there is retired and the merged note takes its place, so counting the whole
 * source list and then the merge once is right. Excluding that target because the
 * slug already exists would drop the note that replaced it.
 */
function notesAfterOf(plan: MemoryCompactionPlan, notesBefore: number, repository: ReadonlySet<string>): number {
  const unshadowed = [
    ...plan.retire.map((r) => r.slug),
    ...plan.merge.flatMap((m) => m.from.filter((s) => s !== m.into.slug)),
  ].filter((s) => repository.has(s)).length;
  const mergedAway = plan.merge.reduce((total, merge) => total + merge.from.length, 0);
  return notesBefore + unshadowed - plan.retire.length - mergedAway + plan.merge.length;
}

/** The index as a whole percent, which is the unit the prompt is written in. */
function percent(fill: number): number {
  return Math.round(fill * 100);
}

/** Everything the deterministic half of one compaction reads up front. */
interface CompactReads {
  readonly projectNotes: readonly MemoryNote[];
  readonly candidates: readonly MemoryNote[];
  readonly fillBefore: number;
}

/**
 * The mirror as the compaction finds it: the index the fill is measured from, the
 * project notes a merge target may not take the slug of, and the notes a plan may
 * act on. The three reads are independent, so they run together.
 */
async function readMirror(
  host: MemoryHost,
  candidates: NonNullable<MemoryHost["compactionCandidates"]>,
  indexBytes: number,
): Promise<CompactReads> {
  const [index, projectNotes, candidates_] = await Promise.all([
    host.renderIndex(),
    host.notes("project"),
    candidates(),
  ]);
  return { projectNotes, candidates: candidates_, fillBefore: memoryIndexFill(index, indexBytes) };
}

/** What the model stage came to: a plan worth previewing, or the outcome in its place. */
type PlannedCompaction =
  | {
      readonly kind: "planned";
      readonly plan: MemoryCompactionPlan;
      readonly dropped: readonly MemoryCompactDroppedMerge[];
      readonly skipped: readonly MemoryCompactSkippedLine[];
    }
  | { readonly kind: "failed"; readonly outcome: MemoryCompactOutcome };

/** A selection worth merge calls: the merges that passed their own check, and the ones dropped before. */
interface SelectedCompaction {
  readonly selection: MemoryCompactSelection;
  readonly dropped: readonly MemoryCompactDroppedMerge[];
}

/** The select call, read as a selection or as the outcome that stops the compaction. */
async function selectCompaction(
  ctx: CallContext,
  planInput: MemoryCompactInput,
  reads: CompactReads,
): Promise<SelectedCompaction | { readonly outcome: MemoryCompactOutcome }> {
  const reply = await _compactProjectDeps.callOp(ctx, memoryCompactOp, planInput);
  if (reply.kind === "truncated") return { outcome: { kind: "truncated" } };
  if (reply.kind === "unparseable") {
    const kept = reply.reply === undefined || reply.reply === "" ? {} : { reply: reply.reply };
    return { outcome: { kind: "unparseable", ...kept } };
  }
  const selection = reply.value;
  // The planner's own answer that no note overlaps or is stale: there is nothing to compact,
  // not a plan to reject. The validator still refuses an empty plan at apply time (#3091).
  if (selection.retire.length === 0 && selection.merge.length === 0) {
    if (selection.skipped.length > 0) {
      const reasons = selection.skipped.map((s) => `line ${s.line}: ${s.reason}`);
      return { outcome: { kind: "invalid", reasons } };
    }
    return { outcome: { kind: "nothing-to-compact", fill: reads.fillBefore } };
  }
  // The whole selection is checked first. A reason no merge's own check gives spans more than one
  // action, such as a dropped merge's source that is also retired, so it refuses the plan with every
  // reason. Only when each reason is one merge's own are those merges dropped and the rest kept (#3152).
  const existing = new Set(reads.projectNotes.map((note) => note.slug));
  const whole = validateMemoryCompactionPlan(
    { retire: selection.retire, merge: selection.merge.map(skeletonOf) },
    reads.candidates,
    existing,
  );
  const { kept, dropped, ownReasons } = partitionSelectedMerges(selection.merge, reads.candidates, existing);
  if (!whole.ok && whole.reasons.some((reason) => !ownReasons.has(reason))) {
    return { outcome: { kind: "invalid", reasons: whole.reasons } };
  }
  if (selection.retire.length === 0 && kept.length === 0) return { outcome: { kind: "merges-failed", dropped } };
  const check = validateMemoryCompactionPlan(
    { retire: selection.retire, merge: kept.map(skeletonOf) },
    reads.candidates,
    existing,
  );
  if (!check.ok) return { outcome: { kind: "invalid", reasons: check.reasons } };
  return { selection: { ...selection, merge: kept }, dropped };
}

/**
 * The billed half: the facts, the select call, one merge call per group, and the checks.
 *
 * Every call shares one CallContext, closed exactly once on every exit and before the caller
 * previews anything. The check is not a formality — it is the only thing between a model's reply
 * and a person's archive. Every reason it returns reaches the surface.
 */
async function planCompaction(
  input: CompactProjectMemoryInput,
  reads: CompactReads,
  memory: MemoryConfig,
): Promise<PlannedCompaction> {
  const facts = await _compactProjectDeps.readFacts(input.repoRoot);
  const model = compactionModelOf(input, memory);
  const planInput: MemoryCompactInput = {
    notes: reads.candidates,
    features: facts.features,
    branches: facts.branches,
    commits: facts.commits,
    fillPercent: percent(reads.fillBefore),
    targetPercent: percent(memory.compact.threshold),
    model,
  };
  const { ctx, close } = _compactProjectDeps.buildCallContext(input.config, input.repoRoot);
  let selected: Awaited<ReturnType<typeof selectCompaction>>;
  let run: MemoryCompactMergeRun;
  try {
    selected = await selectCompaction(ctx, planInput, reads);
    if ("outcome" in selected) return { kind: "failed", outcome: selected.outcome };
    run = await runMemoryCompactMerges({
      ctx,
      callOp: _compactProjectDeps.callOp,
      merges: selected.selection.merge,
      candidates: reads.candidates,
      existingSlugs: new Set(reads.projectNotes.map((note) => note.slug)),
      model,
    });
  } finally {
    await close();
  }
  const plan: MemoryCompactionPlan = { retire: selected.selection.retire, merge: run.written };
  const dropped = [...selected.dropped, ...run.dropped];
  if (plan.retire.length === 0 && plan.merge.length === 0) {
    return { kind: "failed", outcome: { kind: "merges-failed", dropped } };
  }
  const existingSlugs = new Set(reads.projectNotes.map((note) => note.slug));
  const check = validateMemoryCompactionPlan(plan, reads.candidates, existingSlugs);
  if (!check.ok) return { kind: "failed", outcome: { kind: "invalid", reasons: check.reasons } };
  return { kind: "planned", plan, dropped, skipped: selected.selection.skipped };
}

/**
 * Compact this project's memory: one model call, one validation, one apply.
 *
 * @param input.config - The loaded config this call runs under (not re-loaded)
 * @param input.repoRoot - The repository the facts are read from
 * @param input.host - The mirror being compacted
 * @param input.dryRun - Answer with the preview and write nothing
 * @param input.confirm - Shown the preview; `false` leaves the mirror alone
 */
export async function compactProjectMemory(input: CompactProjectMemoryInput): Promise<MemoryCompactOutcome> {
  const { host } = input;
  const capabilities = host.compactionCandidates;
  if (capabilities === undefined || host.applyCompaction === undefined) return { kind: "unsupported" };
  if (host.writeMode === "proposal") return { kind: "unsupported" };

  const memory = memoryConfigOf(input.config);
  const reads = await readMirror(host, capabilities, memory.indexBytes);
  if (reads.candidates.length === 0) return { kind: "nothing-to-compact", fill: reads.fillBefore };

  const planned = await planCompaction(input, reads, memory);
  if (planned.kind === "failed") return planned.outcome;

  const preview: MemoryCompactPreview = {
    plan: planned.plan,
    dropped: planned.dropped,
    skipped: planned.skipped,
    fillBefore: reads.fillBefore,
    notesBefore: reads.projectNotes.length,
    notesAfter: notesAfterOf(planned.plan, reads.projectNotes.length, (await host.repositorySlugs?.()) ?? new Set()),
  };
  if (input.dryRun) return { kind: "dry-run", preview };
  if (!(await input.confirm(preview))) return { kind: "declined", preview };

  const result = await host.applyCompaction({
    plan: planned.plan,
    expectedCandidates: reads.candidates,
    model: modelString(compactionModelOf(input, memory)),
    fillBefore: reads.fillBefore,
  });
  let fillAfter: number | null = null;
  try {
    fillAfter = memoryIndexFill(await host.renderIndex(), memory.indexBytes);
  } catch {
    // The apply has committed; an unavailable measurement cannot invalidate the undo id.
  }
  return { kind: "applied", preview, result, fillAfter };
}
