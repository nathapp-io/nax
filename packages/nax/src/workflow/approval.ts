/** Ready or draft (spec §7 step 8, P4-R6, P4-R10): deterministic reasons first, the advisor only when none apply. */
import { errorMessage } from "@nathapp/nax-agent/internal";
import type { Advisor, QuestionDraft } from "@/advisor";
import { buildMenu } from "@/advisor";
import { getSafeLogger } from "@/logger";
import { isFlaggedRuling } from "./advisor";
import type { PreflightFile } from "./preflight";
import type {
  ApprovalOutcome,
  FeatureCiState,
  IterationCapStop,
  RepoGateSummary,
  StoryState,
  StoryStateItem,
  StorySummary,
  VerdictMismatch,
  WorkflowRuling,
} from "./types";

export interface ReadinessFacts {
  readonly finalGates?: RepoGateSummary;
  readonly ci: FeatureCiState;
  readonly ciDetail?: string;
  readonly stories: readonly StorySummary[];
  readonly flagged: number;
  readonly branchReviewRan: boolean;
  /**
   * US-003 (nax#2532): the changed files the whole-branch review never read, from the verdict
   * `runBranchReview` annotated. Non-empty means the review is incomplete, so the PR stays a
   * draft — an unread file is a file no one reviewed. Absent or empty adds no reason.
   */
  readonly branchReviewUnread?: readonly string[];
  /**
   * US-010: the persisted branch verdict mismatch (`WorkflowFeatureRecord.reviewMismatch`), carried
   * into readiness unchanged. Each kind's sentence comes from `_approvalDeps.branchMismatchReasons` —
   * the same seam the branch-review step logs its ledger notes through — so the draft marker, the
   * open item and the published summary read one text. Absent or empty adds no reason.
   */
  readonly branchReviewMismatch?: readonly VerdictMismatch[];
  /** nax#2550: the feature workflow skipped an agent step at the cost limit. */
  readonly costLimited?: boolean;
  /** nax#2706: the story loop hit its iteration limit with stories still pending. */
  readonly iterationCap?: IterationCapStop;
  /** nax#2550: a branch re-review did not run, so the fix commits went unreviewed. */
  readonly reReviewSkipped?: boolean;
}

/** Exported (US-002): the one text that means nothing was verified, which no gate item ever carries. */
export const NOTHING_VERIFIED = "no quality commands configured — nothing was verified";

/** How many unread paths the reason names before it counts the rest instead. */
const UNREAD_PATHS_SHOWN = 5;

/** The sentence `conflicting` uses when the CI wait reported no detail of its own. */
const CONFLICTING_DEFAULT = "PR has merge conflicts with its base branch";
const NO_CHECKS_DEFAULT = "no CI check was reported";
const UNAVAILABLE_DEFAULT = "CI status unavailable";
/** US-003: the sentence `pending` uses when the CI wait reported no detail of its own. */
const PENDING_DEFAULT = "CI still pending after the wait";
/** US-002: a check whose job never got a runner, when the wait reported no detail of its own. */
const STARVED_DEFAULT = "CI checks never got a runner";
/** US-001 (ci-final-head): a head with no final CI run — what is still owed, and when it happens. */
const DEFERRED_DEFAULT = "the final CI run starts once nothing else keeps the PR a draft";

/**
 * US-009: the ledger line each verdict-mismatch kind contributes. A mismatch is not a finding — the
 * reviewer named no defect — so the text says what the verdict claimed and what its evidence lacked,
 * in the same words wherever it is read.
 */
const BRANCH_MISMATCH_REASONS: Readonly<Record<VerdictMismatch, string>> = {
  spec: "branch review verdict inconsistent: spec fail without a blocking spec finding",
  quality: "branch review verdict inconsistent: quality changes without a blocking finding",
};

/** The kinds in the stable order every reader writes them, so `spec` always precedes `quality`. */
const MISMATCH_ORDER: readonly VerdictMismatch[] = ["spec", "quality"];

/**
 * US-009: one sentence per mismatch kind, each applicable sentence exactly once, in the stable
 * `spec` → `quality` order. The branch-review step writes its ledger lines from this and the publish
 * path reads its readiness reason from the same call, so the one text source cannot drift.
 */
export function branchMismatchReasons(kinds: readonly VerdictMismatch[]): string[] {
  const present = new Set(kinds);
  return MISMATCH_ORDER.filter((kind) => present.has(kind)).map((kind) => BRANCH_MISMATCH_REASONS[kind]);
}

/**
 * US-009: the one seam every consumer of the mismatch text goes through — the branch-review step here
 * and the publish readiness in US-010. Tests replace a member to observe the call rather than
 * re-spelling the sentence, which is what kept an inline duplicate possible.
 */
export const _approvalDeps: { branchMismatchReasons: (kinds: readonly VerdictMismatch[]) => string[] } = {
  branchMismatchReasons,
};

/**
 * US-001 (nax#2569): the reason one CI state contributes, or `undefined` when it blocks nothing. The
 * four states nax could not observe, or observed as unresolved, carry the CI wait's own `detail` —
 * the wait knows what gh said, and a fixed sentence would lose it. `readinessReasons` and the verdict
 * both call this, so a draft marker and its open item read the same text.
 */
export function ciReason(ci: FeatureCiState | undefined, detail?: string): string | undefined {
  if (ci === "failed") return "CI failed";
  if (ci === "pending") return detail ?? PENDING_DEFAULT;
  if (ci === "conflicting") return detail ?? CONFLICTING_DEFAULT;
  if (ci === "no-checks") return detail ?? NO_CHECKS_DEFAULT;
  if (ci === "unavailable") return detail ?? UNAVAILABLE_DEFAULT;
  // Strict green: a starved CI never passed, so it blocks readiness like every other non-green state.
  if (ci === "starved") return detail === undefined ? STARVED_DEFAULT : `CI starved: ${detail}`;
  // US-001 (ci-final-head): final mode — the head has no final run yet, so the PR stays a draft. The
  // prefix holds in both forms, so a reader can tell a deferred CI from the run's own report.
  if (ci === "deferred") return `CI deferred: ${detail ?? DEFERRED_DEFAULT}`;
  return undefined;
}

/**
 * The one phrasing of an incomplete branch review, shared by the readiness reason that keeps the PR
 * a draft and the ledger note that says why (US-003). At most five paths are listed — the reason is
 * a draft marker a human reads, and a branch review that missed forty files needs the count, not the
 * list.
 */
export function describeUnread(files: readonly string[]): string {
  const shown = files.slice(0, UNREAD_PATHS_SHOWN).join(", ");
  const rest = files.length - UNREAD_PATHS_SHOWN;
  return `branch review did not read ${files.length} changed file(s): ${shown}${rest > 0 ? `, +${rest} more` : ""}`;
}

function idsIn(states: readonly StoryStateItem[], state: StoryState): string[] {
  return states.filter((s) => s.state === state).map((s) => s.id);
}

/**
 * The two incomplete-story reason texts, in the order `readinessReasons` writes them. Exported
 * (US-002) so `open-items.ts` matches the exact text a story item already carries instead of
 * re-spelling it.
 */
export function storyReasons(states: readonly StoryStateItem[]): string[] {
  const gateOpen = idsIn(states, "complete-gate-open");
  const notRun = idsIn(states, "not-run");
  return [
    ...(gateOpen.length > 0 ? [`stories gate-open: ${gateOpen.join(", ")}`] : []),
    ...(notRun.length > 0 ? [`stories not run: ${notRun.join(", ")}`] : []),
  ];
}

/** The red-gate reason text, or the nothing-verified one when no gate ran. Exported for US-002. */
export function gateReasons(gates: RepoGateSummary | undefined): string[] {
  if (!gates || gates.ran.length === 0) return [NOTHING_VERIFIED];
  return gates.failing.length > 0 ? [`gates red: ${gates.failing.join(", ")}`] : [];
}

const RE_REVIEW_SKIPPED = "branch re-review did not run: the fix commits are unreviewed";
/** nax#2706: why stories did not run when the cap, not a failure, stopped the loop. */
export function iterationCapReason(cap: IterationCapStop): string {
  const n = cap.pendingIds.length;
  return `iteration cap reached: the story loop hit its iteration limit with ${n} ${n === 1 ? "story" : "stories"} pending (${cap.pendingIds.join(", ")})`;
}

const COST_LIMITED = "cost limit reached: the feature workflow stopped before its review and fix steps finished";

/**
 * Why the PR can't be ready, in a stable order; empty = ask the advisor. Strict green (ruled
 * 2026-10-21): only a green CI lets the PR be ready — slow CI (`pending`) and CI that could not be
 * read (`unavailable`) both block, since neither was ever observed to pass (nax#2550).
 */
export function readinessReasons(f: ReadinessFacts): string[] {
  const unread = f.branchReviewUnread ?? [];
  const ci = ciReason(f.ci, f.ciDetail);
  return [
    ...gateReasons(f.finalGates),
    ...(ci === undefined ? [] : [ci]),
    ...(f.iterationCap ? [iterationCapReason(f.iterationCap)] : []),
    ...storyReasons(f.stories),
    ...(f.flagged > 0 ? [`${f.flagged} ruling(s) flagged for a human`] : []),
    ...(f.branchReviewRan ? [] : ["branch review did not run"]),
    ...(unread.length > 0 ? [describeUnread(unread)] : []),
    // US-010: the sentences come from the shared formatter through its seam, so the reason `publish`
    // reports is the very text the branch-review step wrote to its ledger.
    ..._approvalDeps.branchMismatchReasons(f.branchReviewMismatch ?? []),
    ...(f.reReviewSkipped ? [RE_REVIEW_SKIPPED] : []),
    ...(f.costLimited ? [COST_LIMITED] : []),
  ];
}

/** RunResult.success for workflow mode (spec §7, P4-R13). */
export function featurePassed(f: Pick<ReadinessFacts, "finalGates" | "stories">): boolean {
  const storiesOk = f.stories.every((s) => s.state !== "complete-gate-open" && s.state !== "not-run");
  return storiesOk && (f.finalGates?.failing.length ?? 0) === 0;
}

export function flaggedCount(
  stories: readonly StorySummary[],
  preflight: PreflightFile | null,
  rulings: readonly WorkflowRuling[],
): number {
  const storyFlags = stories.reduce((n, s) => n + s.flagged, 0);
  const preflightHolds = (preflight?.conflicts ?? []).filter((c) => c.action === "hold").length;
  return storyFlags + preflightHolds + rulings.filter(isFlaggedRuling).length;
}

export async function askApproval(
  advisor: Advisor,
  input: { readonly feature: string; readonly evidence: readonly string[] },
): Promise<ApprovalOutcome> {
  const draft: QuestionDraft = {
    kind: "finish-approval",
    feature: input.feature,
    // US-001 (nax#2666): the ruling is taken before the push, so CI is the one condition it cannot
    // speak for — the question says when CI runs and what it gates rather than claiming it holds.
    summary: `Approve the workflow PR for ${input.feature}? Every deterministic ready condition except CI holds. CI runs on the pushed head after this ruling, and the PR is ready only when it is green.`,
    evidence: input.evidence.map((text) => ({ source: "review-round", text })),
    options: buildMenu({
      kind: "finish-approval",
      allPhasesComplete: true,
      gatesGreen: true,
      reReviewUsed: true,
      reReviewPhase: "quality",
    }),
  };
  try {
    const { decision, fallbackReason } = await advisor.advise(draft);
    // US-001: a decision that exists carries its id; neither an unavailable advisor nor a throw does.
    if (!decision) return { approved: false, rationale: `advisor unavailable: ${fallbackReason ?? "no decision"}` };
    const files = decision.inspectedFiles !== undefined ? { inspectedFiles: decision.inspectedFiles } : {};
    return decision.action.type === "approve"
      ? { approved: true, rationale: decision.rationale, decisionId: decision.id, ...files }
      : { approved: false, rationale: `advisor held: ${decision.rationale}`, decisionId: decision.id, ...files };
  } catch (err) {
    getSafeLogger()?.warn("workflow", "Approval advisor failed — the PR stays a draft", {
      storyId: "_run",
      error: errorMessage(err),
    });
    return { approved: false, rationale: `advisor unavailable: ${errorMessage(err)}` };
  }
}
