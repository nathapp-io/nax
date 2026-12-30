/**
 * The single pre-write invariant for every PRD `nax plan` persists.
 *
 * `applyPlanFidelity` used to be invoked per-strategy — inside `planOp.parse`
 * for single and `planRefineOp.verify` for refine. Every one of those sites
 * sits on the *happy* path, so a
 * throw that diverted a strategy onto its disk-recovery branch persisted the
 * agent-written PRD raw, silently discarding the deterministic spec→PRD repairs
 * (#1494). `modifiedFiles` was the canary: unlike `outOfScope` it has no
 * prompt-side self-heal turn, so the backfill is its only channel.
 *
 * Routing them all through here makes the repair a property of *writing a PRD*
 * rather than of any one code path, which is what `applyPlanFidelity`'s own
 * contract already claimed ("the two plan strategies cannot drift on which
 * repairs they apply"). Re-application is safe: `backfillOutOfScope` early-returns
 * once nothing is missing, and `applyModifiedFiles` merges deduped by path.
 *
 * nax#2080 adds `scope`: a caller that ADDS stories to an existing PRD names them,
 * and every transformation applies only to those. Not an idempotency knob -- two of
 * the three transformations (workdir derivation, routing resolution) are
 * deliberately NOT safe to re-run over a PRD that has started executing, so the
 * scope is what stops them rather than a fixed-point property of each.
 */
import {
  existsSync as defaultExistsSync,
  realpathSync as defaultRealpathSync,
  renameSync as defaultRenameSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import type { AgentRoutingConfig } from "@/config";
import { discoverWorkspacePackages as defaultDiscoverWorkspacePackages } from "@/context/generator";
import { NaxError } from "@/errors";
import { getLogger } from "@/logger";
import { applyPlanFidelity } from "@/operations";
import {
  backfillSpecWorkdirs,
  canonicalizePrdWorkdirs,
  extractSpecStructure,
  findNonCanonicalDeclaredPaths,
  findPrdSecretShapes,
  findSpecStructureViolations,
  formatSpecStructureViolation,
  relativizePrdPaths,
} from "@/prd";
import type { PRD } from "@/prd/types";
import { finalizePrdRouting } from "./finalize-routing";
import type { PlanModeContext } from "./types";

/**
 * Plan-time filesystem probes. Injected so the canonicalization decision table
 * is testable without a fixture tree.
 */
export const _persistPrdDeps = {
  existsSync: (path: string): boolean => defaultExistsSync(path),
  realpathSync: (path: string): string => defaultRealpathSync(path),
  /**
   * Moves a rejected draft aside (US-002). The structure check renames
   * `prd.json` to `prd.rejected.json` before refusing the plan, so the draft the
   * agent wrote is not mistaken for a recoverable plan on the next read.
   */
  renameSync: (from: string, to: string): void => defaultRenameSync(from, to),
  discoverWorkspacePackages: (repoRoot: string): Promise<string[]> => defaultDiscoverWorkspacePackages(repoRoot),
  findPrdSecretShapes,
};

export interface PersistPrdArgs {
  readonly prd: PRD;
  readonly specContent: string;
  readonly featureName: string;
  readonly projectName: string;
  readonly agentRouting: AgentRoutingConfig | undefined;
  readonly profileName: string | undefined;
  readonly outputPath: string;
  /** Repo root, for the plan-time workdir probes (nax#2067). */
  readonly repoRoot: string;
  /**
   * Restrict every transformation to these story ids (nax#2080).
   *
   * Set by a caller that ADDS stories to an existing PRD -- today only
   * `nax plan --decompose`. Absent for `nax plan`, which owns the whole PRD.
   */
  readonly scope?: ReadonlySet<string>;
  /** Preserve an inherited active agent on scoped stories (ADR-025). */
  readonly preserveScopedAgents?: boolean;
  readonly writeFile: (path: string, content: string) => Promise<void>;
}

/**
 * Ids of the stories whose frame stamp a skipped canonicalization pass leaves
 * unverified (US-001): every story that already carries a `workdirSource` and
 * declares at least one path.
 *
 * Only these are exposed to the hazard. The stamp is what `resolveScopeFiles`
 * reads to decide that a declared path needs no runtime re-frame, and the
 * write-time validator cannot stand in for the skipped pass -- it is spelling-only
 * by design, so a bare package-relative path on a stamped story passes it. A
 * story that carries no stamp keeps the legacy runtime re-frame either way, so
 * it needs no mention here.
 */
function unverifiedStampedStoryIds(prd: PRD): string[] {
  return prd.userStories
    .filter(
      (story) =>
        story.workdirSource !== undefined &&
        (story.contextFiles?.length ?? 0) + (story.expectedFiles?.length ?? 0) + (story.modifiedFiles?.length ?? 0) > 0,
    )
    .map((story) => story.id);
}

/** How the refusal describes what became of the rejected draft. */
interface DraftDisposition {
  /** The phrase the refusal message uses to say where the draft is. */
  readonly phrase: string;
  /** Set when the move was attempted and failed — carried as the refusal's cause. */
  readonly failure?: unknown;
}

/**
 * Move the rejected draft aside, and say what happened to it.
 *
 * A rename is a filesystem call and it can fail — a read-only feature directory,
 * a destination this process may not replace, a directory sitting in its place.
 * The failure is REPORTED rather than allowed to escape: the divergence is the
 * reason the plan is refused, and a raw `EACCES` thrown in place of the coded
 * rejection tells the caller neither what diverged nor that a draft is still
 * sitting on disk for the next read to recover as a plan.
 */
function moveDraftAside(outputPath: string): DraftDisposition {
  const rejectedPath = join(dirname(outputPath), "prd.rejected.json");
  if (!_persistPrdDeps.existsSync(outputPath)) {
    return { phrase: `no draft was on disk at ${outputPath}` };
  }

  try {
    _persistPrdDeps.renameSync(outputPath, rejectedPath);
    return { phrase: `the draft was moved to ${rejectedPath}` };
  } catch (err) {
    getLogger().warn("plan", "the rejected PRD draft could not be moved aside", {
      outputPath,
      rejectedPath,
      error: errorMessage(err),
    });
    return {
      phrase: `the draft is still at ${outputPath} — it could not be moved to ${rejectedPath} (${errorMessage(err)})`,
      failure: err,
    };
  }
}

/**
 * Enforce the spec's declared story structure (US-002), or refuse the write.
 *
 * The planner folds a spec story into another and drops its `### Modifies` entry
 * — the only channel that authorises an implementer to update a test its own
 * correct change breaks. Nothing downstream notices, and the run deadlocks
 * against a red suite it may not touch. So the one moment the divergence is
 * still cheap to report is here, before the PRD is written.
 *
 * A workdir the spec states and the planner omitted is not a divergence: it is
 * filled here (and logged, because the PRD shape changes), and only then is the
 * structure compared. A spec field the grammar could not read is logged and left
 * unenforced rather than guessed at.
 *
 * The rejected draft is renamed aside BEFORE the throw: leaving `prd.json` on
 * disk is the shape every reader treats as a recoverable plan, so a refusal that
 * left it there would be recovered on the next read as success. A rename that
 * fails does not replace the refusal — see `moveDraftAside`.
 */
function enforceSpecStructure(prd: PRD, specContent: string, outputPath: string): PRD {
  const structure = extractSpecStructure(specContent);
  for (const warning of structure.warnings) {
    getLogger().warn("plan", "spec story structure could not be read — field not enforced", {
      storyId: warning.storyId,
      field: warning.field,
      message: warning.message,
    });
  }

  // Nothing declared in `## Stories` to compare against: the section is absent,
  // or holds no story id (some specs declare theirs under Acceptance Criteria
  // only). There is no divergence to report and nothing to fill in, so the PRD
  // is written exactly as the planner produced it — planning such a spec is
  // unchanged by this story.
  if (structure.stories.length === 0) return prd;

  const backfilled = backfillSpecWorkdirs(prd, structure);
  if (backfilled.backfilled.length > 0) {
    getLogger().warn("plan", "PRD stories had no workdir — filled from the spec's Workdir", {
      storyIds: backfilled.backfilled,
    });
  }

  const violations = findSpecStructureViolations(backfilled.prd, specContent);
  if (violations.length === 0) return backfilled.prd;

  const rejected = moveDraftAside(outputPath);
  throw new NaxError(
    `[plan] PRD does not match the spec's declared story structure — ${rejected.phrase}:\n${violations
      .map(formatSpecStructureViolation)
      .join("\n")}`,
    "PLAN_SPEC_STRUCTURE_VIOLATION",
    { stage: "plan", violations, ...(rejected.failure !== undefined ? { cause: rejected.failure } : {}) },
  );
}

/**
 * The spellings of the checkout root a planner may quote: as nax was given it, and
 * with links resolved, which is what an agent's shell reports. An unresolvable root
 * leaves the first one; the rewrite is a clean-up, never a reason to lose a plan.
 */
function checkoutRoots(repoRoot: string): string[] {
  try {
    return [repoRoot, _persistPrdDeps.realpathSync(repoRoot)];
  } catch {
    return [repoRoot];
  }
}

/** Store repo-relative paths in the PRD's prose (nax#3278); on a failure, keep the text as the planner wrote it. */
function withRelativePaths(prd: PRD, args: PersistPrdArgs): PRD {
  try {
    return relativizePrdPaths(prd, checkoutRoots(args.repoRoot), args.scope);
  } catch (err) {
    getLogger().warn("plan", "checkout paths in the PRD text could not be made repo-relative", {
      error: errorMessage(err),
    });
    return prd;
  }
}

/** Count finalized assignments only; unknown ids without a default remain unassigned. */
function logAgentProfileAssignment(prd: PRD, args: PersistPrdArgs): void {
  const routing = args.agentRouting;
  if (routing?.enabled !== true || routing.profiles.length === 0) return;

  const configured = new Set(routing.profiles.map((profile) => profile.id));
  const counts = new Map<string, number>();
  let storyCount = 0;
  let unassigned = 0;
  for (const story of prd.userStories) {
    if (args.scope && !args.scope.has(story.id)) continue;
    storyCount++;
    const id = story.routing?.agentProfileId;
    if (id !== undefined && configured.has(id)) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    } else {
      unassigned++;
    }
  }
  getLogger().info("plan", "agent profile assignment", {
    storyCount,
    byProfile: Object.fromEntries(counts),
    unassigned,
  });
}

/**
 * One metadata-only summary of every secret-shaped story string this plan is
 * about to persist.
 *
 * Per-finding warnings were the problem: a feature with 37 secret-shaped fields
 * logged 37 lines, which teaches users to skip the warning. The summary names
 * which fields and which credential kinds, never the matched text — the point is
 * that the planner should look, not that nax should write the credential into a
 * second file.
 */
function warnOnPrdSecretShapes(prd: PRD, scope: ReadonlySet<string> | undefined): void {
  const findings = _persistPrdDeps.findPrdSecretShapes(prd, scope);
  if (findings.length === 0) return;
  const kinds = [...new Set(findings.map((hit) => hit.kind))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  getLogger().warn("plan", "PRD story text has secret shapes", {
    count: findings.length,
    fields: findings.map((hit) => `${hit.storyId} ${hit.field}`),
    kinds,
  });
}

/**
 * Repair → canonicalize → finalize routing → write. Returns the path written.
 *
 * Context-free so callers that never build a `PlanModeContext`
 * share the same invariant as the strategies.
 */
export async function finalizeAndWritePrd(args: PersistPrdArgs): Promise<string> {
  // Fidelity runs BEFORE canonicalization. `applyPlanFidelity` ends by calling
  // `warnOnDroppedContextFiles`, which compares the spec's raw `### Context Files`
  // declarations against `getContextFiles(story)` by exact match. Canonicalization
  // re-spells those entries into the repo frame, so running it first would make
  // every package-relative spec entry read as dropped on exactly the monorepo case
  // this feature targets. Fidelity never writes `contextFiles`/`expectedFiles`, and
  // the repo state does not change between the two calls, so the order is free.
  // nax#2080: fidelity is a FEATURE-level repair keyed on the spec -- it backfills
  // `prd.outOfScope` and attaches `### Modifies` entries by story id. A scoped
  // caller has neither: decompose runs with no spec content, and its sub-story ids
  // are new, so every spec entry would orphan-warn. The parent PRD's fidelity was
  // already applied at plan time; re-running it here would only risk re-deciding
  // feature-level fields on a PRD that has started executing.
  const repaired = args.scope ? args.prd : applyPlanFidelity(args.prd, args.specContent, args.featureName);

  // US-002: an unscoped write owns the whole PRD against the whole spec, so the
  // spec's declared story structure is enforced here. A scoped write
  // (`nax plan --decompose`) adds sub-stories the spec never declares, so it is
  // not subject to this check.
  const structured =
    args.scope === undefined ? enforceSpecStructure(repaired, args.specContent, args.outputPath) : repaired;

  // nax#3278: after fidelity, which matches PRD text against the spec's own wording.
  const portable = withRelativePaths(structured, args);

  // nax#2067: decide each story's workdir and re-spell its declared paths into
  // the repo frame, while the repo is still in the state the planner described.
  // Degrades to the fidelity-repaired PRD rather than failing the plan: a PRD with
  // an underived workdir is the status quo, a lost plan is not.
  let canonical = portable;
  try {
    const packages = await _persistPrdDeps.discoverWorkspacePackages(args.repoRoot);
    // nax#2080: a scoped write turns DERIVATION off as well as narrowing the story
    // set. Path re-spelling is idempotent, but derivation reads the filesystem, and
    // once earlier stories have created files a story that legitimately defaulted at
    // plan time would silently acquire a package. A sub-story inherits its parent's
    // workdir (ADR-025), so there is nothing for derivation to decide.
    const result = canonicalizePrdWorkdirs(portable, args.repoRoot, packages, _persistPrdDeps.existsSync, {
      only: args.scope,
      derive: args.scope === undefined,
    });
    canonical = result.prd;
    // US-001: a re-spell is the one write-time decision that reads the
    // filesystem, so it is reported. Silently prefixed, it is invisible: the
    // author wrote a repo-rooted path and the PRD holds a package-rooted one.
    if (result.respelled.length > 0) {
      getLogger().warn("plan", "declared paths spelled package-relative were re-spelled into the repo frame", {
        respelled: result.respelled,
      });
    }
    // nax#2067: the only point in `nax plan` where "this story will be root-scoped"
    // is known. Both consequences are named because both are silent at every later
    // stage -- plan output, run log, and the completed run's artifacts.
    if (result.defaulted.length > 0 && _persistPrdDeps.existsSync(join(args.repoRoot, ".nax", "mono"))) {
      getLogger().warn(
        "plan",
        "stories have no resolved workdir in a monorepo: they will receive the WHOLE rule corpus and the ROOT quality.commands, not their package's",
        { storyIds: result.defaulted },
      );
    }
  } catch (err) {
    // US-001: the frame of a declared path is decided by canonicalizePrdWorkdirs
    // and nowhere else -- the validator below is spelling-only by design, since a
    // bare package-relative path is indistinguishable from a repo-rooted one
    // without the filesystem. A skipped pass therefore leaves every stamp already
    // on a story unverified, and `resolveScopeFiles` trusts a stamp: it reads a
    // stamped story's declared paths as written. A path this pass would have
    // re-spelled (absent at the root, present under the package) then reaches the
    // context stage in the package frame unannounced.
    //
    // Re-running the pass here is not a fix -- its own failure is what brought us
    // here, and normalising the spelling of a path it would have written through
    // would silence the warning below on exactly the legacy shape it reports.
    // Withholding the stamp is worse: it would re-frame the correctly repo-rooted
    // paths the stamp legitimises (US-001 AC18). So name the stories, and let the
    // operator judge.
    getLogger().warn(
      "plan",
      "workdir canonicalization skipped: declared paths on already-stamped stories are unverified and are read as written downstream",
      { error: errorMessage(err), storyIds: unverifiedStampedStoryIds(portable) },
    );
  }

  // nax#2125: a story THIS pass canonicalized (workdirSource defined) should have
  // every declared path spelled canonically (US-001: spelling, not framing --
  // a repo-rooted path outside the story's package is a designed case). Nothing
  // on the happy path can violate this -- canonicalizePrdWorkdirs normalises the
  // spelling of every path it writes -- so a violation means a caller bypassed
  // the seam or a declared path was written through unnormalised.
  //
  // nax#2080: only inspect stories this pass actually canonicalized. canonicalizePrdWorkdirs
  // returns an out-of-`only` story by IDENTITY, and that story may carry a pre-PR3
  // `workdirSource` stamp whose create-intent path the OLD existence-gated
  // canonicalizer left workdir-relative. On a scoped write that is a legitimate
  // legacy shape -- deliberately not reframed -- not a bypass or a missed field,
  // so validating it would warn on exactly the legacy PRDs this change keeps
  // loading. `args.scope` is therefore a filter here, not just a transformation
  // guard. Unscoped writes (full `nax plan`) validate every stamped story.
  //
  // Sits outside the try/catch so it inspects the final `canonical` whether or
  // not canonicalization threw, and returns rather than throws, so it needs no
  // error handling.
  const scope = args.scope;
  const canonicalizedThisPass = scope
    ? canonical.userStories.filter((story) => scope.has(story.id))
    : canonical.userStories;
  const nonCanonical = findNonCanonicalDeclaredPaths({ ...canonical, userStories: canonicalizedThisPass });
  if (nonCanonical.length > 0) {
    getLogger().warn(
      "plan",
      "declared paths remain outside the repo frame on a story this pass canonicalized -- a caller bypassed canonicalizePrdWorkdirs, reframing missed a field, or a pre-PR3 workdirSource stamp was carried through",
      { nonCanonical },
    );
  }

  const finalized = finalizePrdRouting(
    { ...canonical, project: args.projectName },
    args.agentRouting,
    args.profileName,
    args.scope,
    args.preserveScopedAgents,
  );
  logAgentProfileAssignment(finalized, args);
  try {
    warnOnPrdSecretShapes(finalized, args.scope);
  } catch {
    // Avoid logging an exception that could contain the candidate story text.
    getLogger().warn("plan", "PRD secret-shape scan could not run");
  }
  await args.writeFile(args.outputPath, JSON.stringify(finalized, null, 2));
  return args.outputPath;
}

/** `finalizeAndWritePrd` for the two plan strategies, which both carry a full context. */
export async function persistPrd(ctx: PlanModeContext, prd: PRD): Promise<string> {
  return finalizeAndWritePrd({
    prd,
    specContent: ctx.specContent,
    featureName: ctx.options.feature,
    projectName: ctx.projectName,
    agentRouting: ctx.config.routing?.agents,
    profileName: ctx.profileName,
    outputPath: ctx.outputPath,
    repoRoot: ctx.workdir,
    writeFile: ctx.deps.writeFile,
  });
}
