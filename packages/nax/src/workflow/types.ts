/** A5 workflow mode — story-loop state and artifact shapes. */
export type {
  BranchReviewVerdict,
  GateName,
  ImplementerReply,
  ImplementerStatus,
  MinorTriageDecision,
  ReReviewResidual,
  ReReviewVerdict,
  StoryReviewVerdict,
  VerdictMismatch,
  WorkflowFinding,
  WorkflowFindingDraft,
  WorkflowFindingKind,
  WorkflowSeverity,
} from "@/operations";
export type { ConfigChangeRefusal } from "./config-change";

import type {
  GateName,
  MinorTriageDecision,
  StoryReviewVerdict,
  VerdictMismatch,
  WorkflowFinding,
  WorkflowFindingDraft,
  WorkflowSeverity,
} from "@/operations";
import type { QualityCommandKey } from "../advisor";
import type { FinalCiRun } from "./ci-final";
import type { ConfigChangeRefusal } from "./config-change";

export type GateState = "green" | "red" | "skipped";

export interface GateRunResult {
  readonly timedOut?: readonly GateName[];
  readonly suiteCovered?: true;
  readonly red: boolean;
  readonly states: Readonly<Partial<Record<GateName, GateState>>>;
  readonly findings: readonly WorkflowFindingDraft[];
}

export type WorkflowEndState = "complete" | "complete-with-rulings" | "complete-gate-open";

export type WorkflowPhase = "implement" | "gates" | "review" | "fix" | "rereview" | "suite" | "residual" | "closed";

export interface WorkflowRuling {
  readonly findingId?: string;
  readonly action: "hold" | "waive" | "defer" | "carry";
  readonly text: string;
  readonly why: string;
  readonly costIfWrong: string;
  readonly source: "advisor" | "default";
  /** The advisor decision behind this ruling (absent for deterministic defaults). */
  readonly decisionId?: string;
  /** carry only: the dependent stories whose briefs receive the instruction. */
  readonly toStories?: readonly string[];
  /** The advisor asked for a human to confirm this ruling (keeps the PR a draft). */
  readonly needsHumanConfirm?: boolean;
  /** Set when the advisor answered an action the scope does not allow and nax substituted this one (#2496). */
  readonly coercedFrom?: "defer";
}

/**
 * US-004 (gate-config-route, #2897/#2898): one config change a story's loop recorded — applied or
 * refused — as `result.json` and `nax workflow status` keep it. `from` is the command the key held
 * before the change; `reason` names why a change was refused and is absent when it was applied.
 */
export interface ConfigChangeRecord {
  readonly round: number;
  readonly key: QualityCommandKey;
  readonly from?: string;
  readonly to: string;
  readonly applied: boolean;
  readonly reason?: ConfigChangeRefusal;
  readonly decisionId: string;
}

export interface WorkflowStoryRecord {
  readonly reviewOverlapMs?: number;
  /** HEAD before the pending fix, retained until its re-review completes. */
  readonly fixBase?: string;
  readonly storyId: string;
  readonly state?: WorkflowEndState;
  readonly reason?: string;
  readonly gateTimeouts?: readonly GateName[];
  readonly round: number;
  readonly maxRounds: number;
  readonly phase: WorkflowPhase;
  readonly reviewed: boolean;
  readonly unreviewed: boolean;
  readonly openFindings: readonly WorkflowFinding[];
  readonly nextFindingId: number;
  readonly deferredMinors: number;
  readonly verdictMismatch?: {
    readonly kinds: NonNullable<StoryReviewVerdict["mismatch"]>;
    readonly model?: string;
  };
  readonly rulings: number;
  /** Rulings flagged for a human (hold, or needs confirmation), set at close. */
  readonly flagged?: number;
  readonly gates: Readonly<Partial<Record<GateName, GateState>>>;
  readonly timings: Readonly<Record<string, number>>;
  readonly tokensByRole?: Readonly<Record<string, RoleTokens>>;
  readonly startedAt: string;
  readonly endedAt?: string;
  /**
   * US-004 (gate-config-route): every config change this story's loop recorded, oldest first,
   * appended through the story env's `recordConfigChange` sink — never through the shallow `update`
   * patch, which would drop an earlier one. Absent until a change is recorded, and on records
   * written before the field existed.
   */
  readonly configChanges?: readonly ConfigChangeRecord[];
}

export interface WorkflowResultFile {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly feature: string;
  readonly stories: Readonly<Record<string, WorkflowStoryRecord>>;
  readonly featureWorkflow?: WorkflowFeatureRecord;
  /** #2496: the one place a finishing tool reads. Absent until the feature workflow publishes. */
  readonly verdict?: WorkflowVerdict;
  /**
   * US-004: the pre-flight advisor's own spend, metered by `runWorkflowPreflight`. It belongs to
   * no story, so `WorkflowStoryRecord.tokensByRole` could not hold it; `rolesOf` folds it into the
   * end-of-run role table. Absent when the pre-flight dispatched nothing (an adopted earlier
   * pre-flight) and on every result written before this field existed.
   */
  readonly preflightTokensByRole?: Readonly<Record<string, RoleTokens>>;
}

/**
 * #2496: one thing still open on a workflow feature, with its evidence in full. US-002 adds the four
 * kinds a finishing tool had to rebuild by hand: the advisor's hold (`advisor`), a story that did not
 * finish (`story`), the CI state that blocks (`ci`) and a reason no other item explains (`reason`).
 * Only `finding`, `ruling` and `gate` block the verdict.
 */
export interface OpenItem {
  readonly id: string;
  readonly kind: "finding" | "ruling" | "cannot-verify" | "gate" | "advisor" | "story" | "ci" | "reason";
  readonly severity?: WorkflowSeverity;
  readonly file?: string;
  readonly line?: number;
  readonly issue: string;
  readonly suggestion?: string;
  readonly ruling?: { readonly action: WorkflowRuling["action"]; readonly why: string; readonly decisionId?: string };
  /**
   * US-010: the paths this item covers, listed on its PR opener so a ruling can name what it
   * covered. Set on the reason item whose text names the files a branch review did not read.
   * Identity (`itemKey`) hashes kind and issue only, so an item that gains files keeps its thread.
   */
  readonly files?: readonly string[];
}

/** #2496: the feature's top-level verdict in result.json (see the A5 spec appendix). */
export interface WorkflowVerdict {
  readonly workflowPassed: boolean;
  readonly outcome: FeatureOutcome;
  readonly reasons: readonly string[];
  readonly openItems: readonly OpenItem[];
}

export interface RoleTokens {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly calls: number;
  /**
   * US-005 (nax#2525): prompt-cache reads/writes, additive telemetry beside `inputTokens` (which
   * keeps its meaning: uncached input). Absent when the role saw no cache traffic — a record
   * written before this field existed therefore reads as zero, and every older shape is unchanged.
   */
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export type FeatureStep =
  | "repo-gates"
  | "branch-review"
  | "branch-fix"
  | "branch-rereview"
  | "adjudicate"
  | "final-gates"
  | "gate-repair"
  | "publish"
  | "ci-repair"
  | "done";

/** One runQualityGates pass. Nothing ran = nothing verified (P4-R5). */
export interface RepoGateSummary {
  readonly ran: readonly string[];
  readonly failing: readonly string[];
}

/**
 * The CI states a feature record can carry. `starved` (US-002) is a check whose job never got a
 * runner, and `deferred` (US-001 ci-final-head) a head with no final CI run in final mode:
 * `CiWaitOutcome` is assigned into this type, so the two must agree.
 */
export type FeatureCiState =
  | "green"
  | "failed"
  | "pending"
  | "skipped"
  | "conflicting"
  | "no-checks"
  | "unavailable"
  | "starved"
  | "deferred";
export type FeatureOutcome = "ready" | "draft" | "local-only" | "pushed";

/** A story loop's deferred minor, numbered for the branch review's triage (P4-R7, P4-R8). */
export interface MinorItem {
  readonly id: string;
  readonly storyId: string;
  readonly text: string;
  readonly triage: MinorTriageDecision;
}

export type StoryState = WorkflowEndState | "not-run";

/**
 * US-002: one advisor decision a human still has to confirm, as the `flaggedDecisions` step
 * reports it — the id the record carries, and the one line that names it to a reader.
 */
export interface FlaggedDecision {
  readonly id: string;
  readonly summary: string;
}

export interface StorySummary {
  readonly id: string;
  readonly title: string;
  readonly state: StoryState;
  readonly reason?: string;
  readonly rounds: number;
  readonly unreviewed: boolean;
  readonly flagged: number;
  /** The run dir holding this story's brief/report (absent when it has no record). */
  readonly runDir?: string;
}

/**
 * US-001 (nax#2569): the finish-approval advisor's outcome, with the decision behind it. The record
 * keeps the decision id so the verdict can cite the ruling, not only the prose it produced.
 */
export interface ApprovalOutcome {
  readonly inspectedFiles?: readonly string[];
  readonly approved: boolean;
  readonly rationale: string;
  /** The `AdviceDecision.id` the outcome came from; absent when the advisor answered nothing or threw. */
  readonly decisionId?: string;
}

/** US-001 (nax#2569): one story's end state, as `publish` saw it, for the verdict's open items. */
export interface StoryStateItem {
  readonly id: string;
  readonly state: StoryState;
  readonly reason?: string;
}

/**
 * US-005: one CI check a repair round targeted — the check's name, plus the step that failed when
 * the job log named it. `failedStep` is absent, never empty, when the CI could not say.
 */
export interface CiCheckRef {
  readonly name: string;
  readonly failedStep?: string;
}

/**
 * US-006: one CI check still failing after the last repair round, classified against
 * `ciRepairTargets`. `newFailure` is false only when a target has the same name *and* the same
 * failed step, so a check that moved to a new step is a new failure, not a repeated one.
 */
export type CiRemainingCheck = CiCheckRef & { readonly newFailure: boolean };

/**
 * US-009: the kinds of inconsistency a branch review's verdict carried, in the stable order
 * `spec` then `quality`. Persisted instead of a synthesized finding, so an inconsistent verdict is
 * recorded as what it is: the reviewer's verdict and its findings disagree.
 */
export interface WorkflowReviewMismatch {
  readonly kinds: readonly VerdictMismatch[];
}

/**
 * US-004 (ci-final-head): the final-mode CI a publish ran or deferred. `workflow` is the
 * `workflow.ci.dispatchWorkflow` a GitHub run dispatches (absent on GitLab, which names none), and
 * `run` is the run the forge named — absent when no run was observed (CI deferred, or unavailable).
 */
export interface CiFinalRecord {
  readonly workflow?: string;
  readonly run?: FinalCiRun;
}

/** The feature workflow's persisted state (spec §7, §10, P4-R1). `step` is the NEXT step to run. */
export interface WorkflowFeatureRecord {
  readonly step: FeatureStep;
  readonly startedAt: string;
  readonly endedAt?: string;
  /** HEAD when the workflow reached `done`. */
  readonly head?: string;
  /**
   * nax#2550: HEAD when this record started. A resume on a different HEAD restarts at `repo-gates`,
   * since the recorded gates, review and `fixBase` describe code that is no longer the branch.
   * Absent on records written before this field existed, which resume as they always did.
   */
  readonly startHead?: string;
  /**
   * nax#2550: the HEAD after the last step that can commit (branch fix, gate repair, publish), read by
   * the machine itself. A resume compares the current HEAD to `lastHead ?? startHead`, so the
   * workflow's own commits never force a restart. Absent until such a step ran, and when its read failed.
   */
  readonly lastHead?: string;
  readonly seed: string | null;
  readonly repoGates?: RepoGateSummary;
  /** Red repo gates and gate-open stories (step 1), handed to the branch fix. */
  readonly gateFindings: readonly WorkflowFinding[];
  readonly reviewRan: boolean;
  /**
   * US-003 (nax#2532): the changed files the branch review's verdict did not read, from the
   * verdict `runBranchReview` annotated. Absent when the review read everything (and on every
   * record written before this field existed), so its presence alone means the review was
   * incomplete — `publish` turns it into the reason that keeps the PR a draft.
   */
  readonly reviewUnread?: readonly string[];
  /**
   * US-009: the branch review's verdict contradicted its own findings — `spec` fail with no blocking
   * spec finding, `quality` changes with no blocking finding. Evidence, never a finding: it opens no
   * B id, no fix round and no gate, so it spends none of the run's budget. A later consistent full
   * branch review clears it; a downstream fix, re-review or publish leaves it exactly as it is.
   * Absent when the review was consistent, when it did not run, and on records written before the
   * field existed — which therefore read as an absence of mismatch evidence, never as a green one.
   */
  readonly reviewMismatch?: WorkflowReviewMismatch;
  /** nax#2550: an agent step was skipped because the run reached `execution.costLimit`. */
  readonly costLimited?: true;
  /**
   * A branch re-review did not run (timeout, unparseable reply, missing targets/base), so the fix commits it was
   * to check are unreviewed. Absent when every re-review ran, and on records written before this
   * field existed; `publish` turns its presence into the reason that keeps the PR a draft.
   */
  readonly reReviewSkipped?: true;
  /** The branch review's cannot-verify items (#2496: listed as open items, never blocking). */
  readonly cannotVerify?: readonly string[];
  /** Blocking branch-review findings still open. */
  readonly reviewOpen: readonly WorkflowFinding[];
  readonly minors: readonly MinorItem[];
  /** Minor findings raised by the branch review or re-review (PR body, `leave`). */
  readonly newMinors: readonly string[];
  readonly nextFindingId: number;
  readonly fixBase?: string;
  readonly fixRan: boolean;
  /**
   * Branch fix sessions run so far (#2496), at most `workflow.maxBranchFixRounds` (nax#2547).
   * Absent on records written before #2496.
   */
  readonly fixRounds?: number;
  /** Rounds 2+ only: the ids of the findings the next fix targets (still open or introduced by the last fix). */
  readonly fixTargets?: readonly string[];
  readonly rulings: readonly WorkflowRuling[];
  readonly finalGates?: RepoGateSummary;
  /** The excerpts from a red final gate pass, one per failing gate (nax#2484). Absent when the pass is green. */
  readonly finalGateFindings?: readonly WorkflowFindingDraft[];
  /** nax#2548: the red final-gate excerpts the next repair round targets. */
  readonly gateRepairFindings?: readonly WorkflowFindingDraft[];
  /** nax#2548: repair rounds run for final gates the branch fix turned red. Absent when none ran. */
  readonly gateRepairRounds?: number;
  /**
   * US-004: the evidence-only review of each repair round's committed diff, one line per round that
   * had one, in round order — `<kind> r<N> reviewed: <verdicts>` or `<kind> r<N> review skipped: <why>`.
   * Absent when no repair diff was reviewed (no wired review, an unmoved HEAD, a failed repair
   * session) and on records written before this field existed. `repairEvidence` renders it for the
   * approval advisor; it never opens a fix round.
   */
  readonly repairReviews?: readonly string[];
  /**
   * US-006: the failed CI checks of the published PR, as the repair findings the next CI repair
   * round targets. Absent when no repair was decided.
   */
  readonly ciRepairFindings?: readonly WorkflowFindingDraft[];
  /** US-006: repair rounds run for a failed CI on the published PR. Absent when none ran. */
  readonly ciRepairRounds?: number;
  /**
   * US-005: the CI checks the last decided repair targeted. Written by `publish` from the same read
   * that produced `ciRepairFindings`; absent when no repair was decided, and on older records.
   */
  readonly ciRepairTargets?: readonly CiCheckRef[];
  /**
   * US-005: the concerns the CI repair replies raised, one `r<N>: <concerns>` entry per round that
   * raised any, in round order. Absent when no round raised a concern (and on older records), so its
   * presence alone means a repair's reply admitted something it could not check.
   */
  readonly ciRepairConcerns?: readonly string[];
  /**
   * US-006: the failed CI checks still red after the last repair round, each classified against
   * `ciRepairTargets`. Written by `publish` from a read that runs no agent; absent when no round
   * ran, when the rounds are not spent, when the check is green, when the read threw, and when it
   * named no failed check.
   */
  readonly ciRemaining?: readonly CiRemainingCheck[];
  readonly ci?: FeatureCiState;
  readonly outcome?: FeatureOutcome;
  readonly reasons: readonly string[];
  readonly url?: string;
  readonly passed?: boolean;
  /** Whether the latest publish attempted and failed to push. */
  readonly pushFailed?: boolean;
  /**
   * US-005: the ids of the feature's trusted ledger decisions flagged for a human
   * (`needsHumanConfirm`), in ledger order, collected after publish. Absent when
   * nothing was flagged, when the ledger could not be read, or on records written
   * before the step existed.
   */
  readonly flaggedDecisions?: readonly string[];
  /**
   * US-002: the one-line summary that names each flagged decision (`advisorDecisionSummary`), by
   * decision id. Written by `publish` from the same read that produced `flaggedDecisions`, and only
   * when that list is non-empty — so an open item can say what the decision was about instead of
   * pointing at `nax advisor list`. Absent on records written before this field existed, which keep
   * the old issue text.
   */
  readonly flaggedDecisionSummaries?: Readonly<Record<string, string>>;
  /**
   * US-003: the PR this run published has no nax item index, so every bot command will refuse it
   * (`no nax item index on this PR`). Written by `publish` from the item-thread step's outcome —
   * `true` when that publish ended with no index, `false` when a later publish wrote one — and
   * absent when the thread step returned no outcome at all, which says nothing either way.
   */
  readonly itemIndexMissing?: boolean;
  /**
   * US-001 (nax#2569): the advisor's approval outcome, decision id included. Absent when the advisor
   * was never asked — a deterministic reason already kept the PR a draft — and on records written
   * before this field existed.
   */
  readonly approval?: ApprovalOutcome;
  /**
   * US-001 (nax#2569): the CI wait's own `detail` for the four states whose reason is built from it
   * (`conflicting`, `no-checks`, `unavailable` and, since ci-starved-checks US-003, `starved`).
   * Absent for every other state, and on records written before the field existed.
   */
  readonly ciDetail?: string;
  /**
   * US-003: the checks the CI wait re-ran because they passed on another pipeline for the same
   * commit, as the publish that waited recorded them. Absent when that publish re-ran nothing.
   */
  readonly ciReruns?: readonly string[];
  /**
   * US-004 (ci-final-head): the final-mode CI the last publish ran or deferred. Written by
   * `publish` unconditionally, so a per-push publish clears what an earlier final-mode one
   * recorded; absent on records written before the field existed and outside final mode.
   */
  readonly ciFinal?: CiFinalRecord;
  /** US-001 (nax#2569): each story's end state as `publish` saw it. Absent on older records. */
  readonly storyStates?: readonly StoryStateItem[];
  readonly timings: Readonly<Record<string, number>>;
  readonly tokensByRole: Readonly<Record<string, RoleTokens>>;
}

/**
 * nax#2706: the story loop ran out of iterations with stories still pending. Carried from the run
 * into the feature workflow so the readiness reasons (and so the PR body and the run summary) say
 * the loop bound stopped the run instead of only listing the stories that did not run.
 */
export interface IterationCapStop {
  readonly pendingIds: readonly string[];
}
