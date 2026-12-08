/**
 * The branch's seed (spec §7 step 2, P4-R15): where the feature branch left its base — `origin/<prBase>`
 * when `workflow.prBase` is set (US-004), otherwise the default branch as it always was.
 */
import type { PRD } from "@/prd";
import { _workflowDeps } from "./step-context";

const ORIGIN_HEAD = "refs/remotes/origin/HEAD";
const ORIGIN_PREFIX = "refs/remotes/origin/";
const FALLBACK_BRANCH = "main";

async function originDefaultRef(projectDir: string): Promise<string | null> {
  const { stdout, exitCode } = await _workflowDeps.git(["symbolic-ref", ORIGIN_HEAD], projectDir);
  const ref = stdout.trim();
  return exitCode === 0 && ref.startsWith(ORIGIN_PREFIX) ? ref : null;
}

async function mergeBase(projectDir: string, ref: string): Promise<string | null> {
  const { stdout, exitCode } = await _workflowDeps.git(["merge-base", ref, "HEAD"], projectDir);
  const sha = stdout.trim();
  return exitCode === 0 && sha !== "" ? sha : null;
}

/**
 * US-004: the seed against the configured PR base. Only the two sources that describe THIS branch's
 * work are consulted: where it left `origin/<prBase>` (the commits the review and the advisor read as
 * its own), then the first persisted story start ref. `origin/HEAD`'s target and `main` are
 * deliberately not tried — on a repo integrated on `dev` they place the seed far below the base and
 * every commit between the two reads as this run's work.
 */
async function seedFromPrBase(projectDir: string, prd: PRD, prBase: string): Promise<string | null> {
  const fromBase = await mergeBase(projectDir, `${ORIGIN_PREFIX}${prBase}`);
  if (fromBase) return fromBase;
  return firstStoryRef(prd);
}

function firstStoryRef(prd: PRD): string | null {
  return prd.userStories.find((s) => s.storyGitRef)?.storyGitRef ?? null;
}

export async function resolveSeed(projectDir: string, prd: PRD, prBase?: string): Promise<string | null> {
  if (prBase !== undefined) return seedFromPrBase(projectDir, prd, prBase);
  const origin = await originDefaultRef(projectDir);
  const fromOrigin = origin ? await mergeBase(projectDir, origin) : null;
  if (fromOrigin) return fromOrigin;
  const fromMain = await mergeBase(projectDir, FALLBACK_BRANCH);
  if (fromMain) return fromMain;
  return firstStoryRef(prd);
}
