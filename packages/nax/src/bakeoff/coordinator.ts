/**
 * Bake-off Coordinator
 *
 * Orchestrates sequential contestant runs, ranks them via `rankContestants`,
 * persists the result, and returns the final `BakeoffResult`. Sequential
 * execution guarantees a crash in one contestant never blocks later contestants.
 */

import { join } from "node:path";
import type { NaxConfig } from "../config";
import { featureDir } from "../config";
import { LockAcquisitionError } from "../errors";
import { acquireLock, releaseLock } from "../execution/lock";
import { assertPrdCommitted } from "../prd";
import { WorktreeManager } from "../worktree/manager";
import type { ContestantOptions } from "./contestant";
import { runContestant } from "./contestant";
import { pipeline } from "./pipeline-adapter";
import { buildContestantConfig, parseCompareList, reclaimStaleBakeoffBranches, validateContestants } from "./preflight";
import { rankContestants } from "./ranking";
import type { BakeoffResult, ContestantResult } from "./types";

export interface BakeoffOptions {
  agents: string[];
  feature: string;
  projectRoot: string;
  outputDir: string;
  config: NaxConfig;
  /** Per-contestant cost ceiling. Forwarded to runContestant. */
  maxCostUsd?: number;
}

/** Injectable dependencies for the coordinator. Tests override individual entries. */
export interface BakeoffCoordinatorDeps {
  validateContestants: typeof validateContestants;
  runContestant: (agent: string, options: ContestantOptions) => Promise<ContestantResult>;
  rankContestants: typeof rankContestants;
  persistBakeoffResult: (result: BakeoffResult, outputDir: string) => Promise<void>;
}

/** Default `persistBakeoffResult` dep: writes bakeoff.json under outputDir. */
export async function persistBakeoffResult(result: BakeoffResult, outputDir: string): Promise<void> {
  const filePath = join(outputDir, "bakeoff", result.feature, "bakeoff.json");
  await Bun.write(filePath, JSON.stringify(result, null, 2));
}

export const _coordinatorDeps: BakeoffCoordinatorDeps = {
  validateContestants,
  runContestant: (agent, options) =>
    runContestant(agent, options, {
      worktreeManager: new WorktreeManager(),
      pipeline,
    }),
  rankContestants,
  persistBakeoffResult,
};

/**
 * Statuses that count as a "finisher" — the contestant produced a
 * comparable result. Everything else (cost-limit, timeout, dnf-crashed,
 * dnf-not-installed, or any other non-terminal status) is a non-finisher;
 * an allow-list here is safer than a DNF deny-list since an unrecognized
 * status fails closed rather than silently counting as a finisher.
 */
const FINISHER_STATUSES: ReadonlySet<ContestantResult["status"]> = new Set(["passed", "failed"]);

/**
 * Run a bake-off: validate contestants, run them sequentially, rank the
 * results, persist `bakeoff.json`, and return the final `BakeoffResult`.
 */
export async function runBakeoff(
  options: BakeoffOptions,
  deps: Partial<BakeoffCoordinatorDeps> = {},
): Promise<BakeoffResult> {
  const merged: BakeoffCoordinatorDeps = { ..._coordinatorDeps, ...deps };

  // US-004 AC-6/AC-7: reclaim leftover nax/bakeoff-<id> branches (no live
  // worktree record) before any contestant worktree is created, so a stale
  // branch from a crashed prior run never blocks this one. Best-effort —
  // failures are logged and swallowed inside the function itself.
  await reclaimStaleBakeoffBranches(options.projectRoot);

  const { validAgents, errors, profileData } = await merged.validateContestants(options.agents, options.projectRoot);

  // Reject any malformed profile before the first contestant can incur spend.
  const contestants = validAgents.map((agent) => ({
    agent,
    config: buildContestantConfig(options.config, profileData[agent] ?? {}),
  }));
  const results: ContestantResult[] = [];
  for (const { agent, config } of contestants) {
    const contestantOptions: ContestantOptions = {
      projectRoot: options.projectRoot,
      config,
      maxCostUsd: options.maxCostUsd,
      feature: options.feature,
      outputDir: options.outputDir,
    };
    const result = await merged.runContestant(agent, contestantOptions);
    results.push(result);
  }

  const ranking = merged.rankContestants(results);

  const hasFinisher = ranking.some((r) => FINISHER_STATUSES.has(r.status));
  const outcome = hasFinisher ? 0 : 1;

  const completedAt = new Date().toISOString();

  // Only name a winner when ranking[0] actually finished — an all-DNF
  // outcome must not report a crashed/timed-out contestant as the winner.
  const topResult = ranking[0];
  const hasWinner = topResult !== undefined && FINISHER_STATUSES.has(topResult.status);

  const bakeoffResult: BakeoffResult = {
    feature: options.feature,
    completedAt,
    outcome,
    ranking,
    contestants: results,
    ...(hasWinner ? { winner: topResult } : {}),
    ...(errors.length > 0 ? { validationErrors: errors } : {}),
  };

  await merged.persistBakeoffResult(bakeoffResult, options.outputDir);

  return bakeoffResult;
}

// ── CLI wiring ──────────────────────────────────────────────────────────────

/**
 * Arguments accepted by the bake-off CLI dispatch. Mirrors the slice of
 * `bin/nax.ts` run-action options that matter for the bake-off routing decision.
 */
export interface HandleRunActionOptions {
  /** `--compare` flag value (e.g. "claude,codex"); absent ⇒ single-agent path. */
  compare?: string;
  feature: string;
  projectRoot: string;
  outputDir: string;
  config: NaxConfig;
  /** Optional pre-parsed contestant list — overrides `compare` when provided. */
  agents?: string[];
  /** Per-contestant cost ceiling. Forwarded to runBakeoff. */
  maxCostUsd?: number;
}

/**
 * Injectable dependencies for `handleRunAction`. Tests override these to
 * observe the dispatch decision without invoking real agents.
 */
export interface BakeoffCliDeps {
  runBakeoff: (options: BakeoffOptions) => Promise<BakeoffResult>;
  runSingleAgent: (options: unknown) => Promise<unknown>;
  handleRunAction: (options: HandleRunActionOptions) => Promise<unknown>;
  /**
   * PRD-tracking guard (US-004 AC-1, AC-8, AC-9, AC-10) — rejects the
   * bake-off before any worktree is created or the pipeline is invoked when
   * the feature's `prd.json` is untracked or has uncommitted modifications.
   * Defaults to `assertPrdCommitted`. Only wired into the --compare path;
   * the single-agent path never calls this dep.
   */
  assertPrdCommitted: (prdPath: string, projectRoot: string) => Promise<void>;
  /** Comparison-wide checkout lock (defaults to the execution lock). */
  acquireLock?: typeof acquireLock;
  releaseLock?: typeof releaseLock;
}

export const _bakeoffCliDeps: BakeoffCliDeps = {
  runBakeoff,
  runSingleAgent: async (_options: unknown) => {
    throw new Error("not implemented"); // nax-lint-allow: plain-error
  },
  // Default delegates to the standalone function defined below.
  handleRunAction: (options: HandleRunActionOptions) => handleRunAction(options, _bakeoffCliDeps),
  assertPrdCommitted,
};

/**
 * Route a `nax run` invocation to either the bake-off or the single-agent
 * path based on the presence of `--compare`. Returns the dispatch result.
 */
export async function handleRunAction(
  options: HandleRunActionOptions,
  deps: BakeoffCliDeps = _bakeoffCliDeps,
): Promise<unknown> {
  const compareList = options.compare ? parseCompareList(options.compare) : [];
  if (compareList.length === 0) {
    return deps.runSingleAgent(options);
  }

  // Hold the checkout for the whole comparison — before the stale-branch sweep
  // or any contestant create — and release it on every exit path. Contestant
  // runs lock their own worktrees, not this directory.
  const lock = await (deps.acquireLock ?? acquireLock)(options.projectRoot);
  if (!lock.acquired) {
    throw new LockAcquisitionError({ workdir: options.projectRoot, pid: lock.holder.pid, host: lock.holder.host });
  }
  try {
    const prdPath = join(featureDir(options.projectRoot, options.feature), "prd.json");
    await deps.assertPrdCommitted(prdPath, options.projectRoot);

    const agents = options.agents ?? compareList;
    return await deps.runBakeoff({
      agents,
      feature: options.feature,
      projectRoot: options.projectRoot,
      outputDir: options.outputDir,
      config: options.config,
      maxCostUsd: options.maxCostUsd,
    });
  } finally {
    await (deps.releaseLock ?? releaseLock)(options.projectRoot);
  }
}

// Re-exports for downstream wiring that already imports these names.
export type { ContestantOptions, ContestantResult };
