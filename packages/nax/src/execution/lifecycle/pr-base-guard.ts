/**
 * Run-setup guard for `workflow.prBase` (US-005).
 *
 * `setupRun` calls this unconditionally, before any checkout or feature lock is
 * taken, so a run refused here has touched no run state. It cannot live in the
 * precheck: `runPrecheckValidation` returns early unless `NAX_PRECHECK === "1"`,
 * which leaves a default local run unchecked.
 *
 * Two questions, in this order:
 *   1. Does the configured base exist locally as `refs/remotes/origin/<b>`? A
 *      missing ref is a refusal, in every publish mode — the branch seed reads
 *      the same ref, so `publish: "none"` is no exemption.
 *   2. When publishing opens a PR, will that PR carry commits the run did not
 *      write? That is a warning only: the commits are legitimate, the operator
 *      just needs to know the PR includes them.
 *
 * Anything git cannot answer — a rejected call, a non-zero exit, output that is
 * not a count — reads as "unknown": no refusal beyond the one above, no warning.
 */
import type { NaxConfig } from "@/config";
import { NaxError } from "@/errors";
import { getSafeLogger } from "@/logger";
import type { PRD } from "@/prd";
import { gitWithTimeout } from "@/utils/git";

export interface PrBaseGuardInput {
  config: NaxConfig;
  prd: PRD;
  workdir: string;
}

/** What one git call answered; `exitCode` is the only field a decision reads. */
interface GitReply {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Injectable git runner — the same hardened `gitWithTimeout` `_workflowDeps.git`
 * wraps, so a test can state what git answers without spawning it.
 */
export const _prBaseGuardDeps = {
  git: async (args: string[], cwd: string): Promise<GitReply> => {
    const { stdout, stderr, exitCode } = await gitWithTimeout(args, cwd);
    return { stdout, stderr, exitCode };
  },
};

/** The local remote-tracking namespace `prBase` is checked in; nax never fetches. */
const ORIGIN_REF_PREFIX = "refs/remotes/origin/";
/** `git symbolic-ref`'s answer for the remote's default branch. */
const ORIGIN_HEAD_REF = "refs/remotes/origin/HEAD";

/**
 * Refuse a run whose `workflow.prBase` has no local remote-tracking ref, then
 * warn when the PR would carry commits that predate the run.
 *
 * @throws NaxError `PR_BASE_MISSING` when the configured base ref does not resolve.
 */
export async function runPrBaseGuard({ config, prd, workdir }: PrBaseGuardInput): Promise<void> {
  if (config.execution?.mode !== "workflow") return;
  const prBase = config.workflow?.prBase;
  if (prBase !== undefined) await assertPrBaseRef({ workdir, prBase });
  if ((config.workflow?.publish ?? "pr") !== "pr") return;
  const target = prBase !== undefined ? `${ORIGIN_REF_PREFIX}${prBase}` : await resolveOriginHead(workdir);
  if (target === null) return;
  await warnOnPredatingCommits({ workdir, target, probe: probeRef(prd) });
}

/** Throw the run-setup refusal unless `refs/remotes/origin/<prBase>` resolves. */
async function assertPrBaseRef(options: { workdir: string; prBase: string }): Promise<void> {
  const { workdir, prBase } = options;
  if (await refResolves({ workdir, ref: `${ORIGIN_REF_PREFIX}${prBase}` })) return;
  throw new NaxError(
    `workflow.prBase "${prBase}" not found at origin/${prBase} — run git fetch origin ${prBase} or correct the branch name`,
    "PR_BASE_MISSING",
    { stage: "run-setup", prBase },
  );
}

/** Whether `ref` resolves. A rejected call counts as unresolved (git cannot be spawned). */
async function refResolves(options: { workdir: string; ref: string }): Promise<boolean> {
  try {
    const { exitCode } = await _prBaseGuardDeps.git(["rev-parse", "--verify", "--quiet", options.ref], options.workdir);
    return exitCode === 0;
  } catch {
    // git could not be spawned, or the workdir is gone: the ref cannot be confirmed.
    return false;
  }
}

/** The remote's default branch ref, or `null` when it cannot be resolved. */
async function resolveOriginHead(workdir: string): Promise<string | null> {
  try {
    const { stdout, exitCode } = await _prBaseGuardDeps.git(["symbolic-ref", ORIGIN_HEAD_REF], workdir);
    if (exitCode !== 0) return null;
    const ref = stdout.trim();
    return ref.length > 0 ? ref : null;
  } catch {
    // A remote with no recorded HEAD is normal on a clone of a bare repo: unknown, not fatal.
    return null;
  }
}

/**
 * The ref the run started from: the first story's recorded start ref, so a
 * resumed run's own commits do not count as predating it. `HEAD` when no story
 * has one recorded yet.
 */
function probeRef(prd: PRD): string {
  return prd.userStories.find((story) => story.storyGitRef)?.storyGitRef ?? "HEAD";
}

/** Warn once when `<target>..<probe>` holds commits; stay silent when it cannot be counted. */
async function warnOnPredatingCommits(options: { workdir: string; target: string; probe: string }): Promise<void> {
  const count = await countCommits(options);
  if (count === null || count <= 0) return;
  const branch = options.target.startsWith(ORIGIN_REF_PREFIX)
    ? options.target.slice(ORIGIN_REF_PREFIX.length)
    : options.target;
  getSafeLogger()?.warn(
    "pr-base",
    `${count} commit(s) on this branch are not on origin/${branch} and predate this run; the PR will include them`,
    { storyId: "_setup" },
  );
}

/** `git rev-list --count <target>..<probe>`, or `null` when git cannot answer. */
async function countCommits(options: { workdir: string; target: string; probe: string }): Promise<number | null> {
  try {
    const { stdout, exitCode } = await _prBaseGuardDeps.git(
      ["rev-list", "--count", `${options.target}..${options.probe}`],
      options.workdir,
    );
    if (exitCode !== 0) return null;
    const count = Number.parseInt(stdout.trim(), 10);
    return Number.isNaN(count) ? null : count;
  } catch {
    // No count is an unknown, and an unknown is silent.
    return null;
  }
}
