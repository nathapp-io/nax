/**
 * What one `publish` (spec §7 steps 7-9) reports back: its outcome, the PR it left, the readiness
 * reasons that kept it a draft, the approval that ruled on it, and the CI facts its wait observed.
 *
 * US-004 (ci-final-head) moved these out of `finalize.ts`, which was at its 600-line limit and gains
 * the final-mode CI branch: `finalize.ts` re-exports every name here, so the public API is unchanged.
 */
import type { CiWaitResult } from "./ci-wait";
import type { ApprovalOutcome, CiFinalRecord, FeatureCiState, FeatureOutcome } from "./types";

export interface PublishOutcome {
  readonly outcome: FeatureOutcome;
  readonly pushFailed?: true;
  readonly ci: FeatureCiState;
  readonly url?: string;
  readonly reasons: readonly string[];
  /**
   * US-001 (nax#2569): the advisor's own outcome, with the decision id, present only when the advisor
   * was asked. A deterministic reason means it never was, so the key is absent rather than null.
   */
  readonly approval?: ApprovalOutcome;
  /**
   * US-001 (nax#2569): the CI wait's `detail` for `conflicting`, `no-checks`, `unavailable` and
   * (US-003) `starved` — the states whose reason is built from it. Absent for every other state.
   */
  readonly ciDetail?: string;
  /**
   * US-003: the checks this publish's CI wait re-ran because they passed on another pipeline for the
   * same commit. Present exactly when the wait re-ran something, so a publish that re-ran nothing
   * clears what an earlier publish recorded.
   */
  readonly ciReruns?: readonly string[];
  /**
   * US-004 (ci-final-head): the final-mode CI this publish waited on, or only the workflow when it
   * deferred CI. Present exactly when the publish ran in final mode, so a per-push publish clears
   * what an earlier final-mode one recorded.
   */
  readonly ciFinal?: CiFinalRecord;
}

/** The CI states whose readiness reason is the wait's own `detail` rather than a fixed sentence. */
export const DETAILED_CI_STATES: ReadonlySet<FeatureCiState> = new Set<FeatureCiState>([
  "conflicting",
  "no-checks",
  "unavailable",
  // US-003: a starved CI keeps the wait's detail, which names the checks that never ran and the two
  // ways out (`--waive-starved <reason>`); a fixed sentence would drop both.
  "starved",
]);

/**
 * US-001: the `ciDetail` a result carries, so the verdict keeps the text the draft marker used. An
 * absent key (not an empty one) for `green`, `pending`, `skipped` and `failed` — `pending` keeps
 * none (US-003), so its open item uses the fallback text, not the wait's own detail. US-003: the
 * wait's same-head re-runs ride along, present exactly when it re-ran a check.
 */
export function ciDetailFields(ci: CiWaitResult): Pick<PublishOutcome, "ciDetail" | "ciReruns"> {
  const detail = DETAILED_CI_STATES.has(ci.outcome) ? { ciDetail: ci.detail } : {};
  const reruns = ci.sameHeadReruns?.length ? { ciReruns: ci.sameHeadReruns } : {};
  return { ...detail, ...reruns };
}
