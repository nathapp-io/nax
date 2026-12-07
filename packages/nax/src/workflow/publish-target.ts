/**
 * Whether this run may publish, and to which forge (spec §7 step 7).
 *
 * Moved out of `finalize.ts` (US-003) so the `workflow.prBase` checks have a home of their own: a run
 * whose branch *is* the PR base, or whose base is not on the remote, must end local-only before
 * anything is pushed. The order matters and is pinned by the ACs — `dryRun` first (nothing is
 * published at all), then the feature-branch guard, then the two prBase checks, then forge detection:
 * a refusal must not pay for a `gh`/`glab` probe.
 */
import type { ForgeKind } from "@/forge";
import { isPublishableBranch } from "@/utils/git";
import type { FeatureContext } from "./feature-context";
import { _featureDeps } from "./feature-deps";
import { readDefaultBranch } from "./git";
import { _workflowDeps } from "./step-context";

/**
 * The reason a run branch that is also the PR base is refused (US-003). Such a PR would ask the forge
 * to merge a branch into itself; the check runs before the push, in `pr` and `push` mode alike, so
 * nothing leaves.
 */
function sameBranchReason(prBase: string): string {
  return `branch "${prBase}" is the PR base (workflow.prBase)`;
}

/** The reason a base branch with no remote-tracking ref is refused (US-003): nax does not fetch it. */
function missingBaseReason(prBase: string): string {
  return `PR base "${prBase}" not found at origin/${prBase}`;
}

/**
 * Whether `refs/remotes/origin/<prBase>` resolves in this repository.
 *
 * A non-zero exit *and* a rejection both mean "not found": `--verify --quiet` exits non-zero for an
 * absent ref, and a rejected promise means git itself did not run (a missing binary, a killed
 * subprocess). Neither answer proves the ref exists, and nax does not fetch the base branch, so an
 * unproven ref keeps the publish local-only rather than opening a PR the forge would reject.
 */
async function originRefExists(projectDir: string, prBase: string): Promise<boolean> {
  try {
    const result = await _workflowDeps.git(
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${prBase}`],
      projectDir,
    );
    return result.exitCode === 0;
  } catch {
    // git never answered — not a resolved ref (see above).
    return false;
  }
}

/** The prBase refusal for this run, or null when the base is usable (or unset). */
async function prBaseRefusal(fc: FeatureContext): Promise<string | null> {
  const prBase = fc.workflow.prBase;
  if (prBase === undefined) return null;
  if (fc.branch === prBase) return sameBranchReason(prBase);
  return (await originRefExists(fc.projectDir, prBase)) ? null : missingBaseReason(prBase);
}

/** The forge to publish to, or the reason this run publishes nothing. */
export async function publishTarget(fc: FeatureContext): Promise<{ forge: ForgeKind } | { reason: string }> {
  if (fc.dryRun) return { reason: "dry run" };
  const defaultBranch = await readDefaultBranch(fc.projectDir);
  if (!isPublishableBranch(fc.branch, defaultBranch))
    return { reason: `branch "${fc.branch || "(empty)"}" is not a feature branch` };
  const refusal = await prBaseRefusal(fc);
  if (refusal !== null) return { reason: refusal };
  const forge = await _featureDeps.detectForge(fc.projectDir);
  return forge ? { forge } : { reason: "no forge detected (origin is not GitHub or GitLab)" };
}
