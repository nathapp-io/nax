/**
 * One branch fix session (spec §7 step 3): a branch-fix round (nax#2547) or a final-gate repair
 * (nax#2548). Fresh session, write tools, the fix time limit. Leftover edits are always committed on
 * every non-abort path (even after an interrupt or a failure: a later round only re-checks what is
 * still open, so it may never pick them up), and the fix appends its section to feature-report.md.
 */
import type { ToolProvider } from "@nathapp/nax-agent";
import { errorMessage } from "@nathapp/nax-agent/internal";
import type { ConfiguredModel } from "@/config";
import { getSafeLogger } from "@/logger";
import { workflowBranchFixOp, workflowRepairOp } from "@/operations";
import { buildWorkflowBranchFixPrompt, buildWorkflowCiRepairPrompt } from "@/prompts";
import type { SessionRole } from "@/session/types";
import { FEATURE_SCOPE } from "./advisor-live";
import type { BranchStepContext } from "./branch-step-context";
import { listUncommitted } from "./git";
import { _workflowDeps } from "./step-context";
import type { ImplementerReply, WorkflowFinding } from "./types";
import { excludesFor, nameSome, readUntracked, type UntrackedFiles, unchangedUntracked } from "./untracked";

export interface BranchFixOutcome {
  readonly reply?: ImplementerReply;
  readonly failure?: string;
  readonly autoCommitted: boolean;
  /** True when the leftover commit failed and edits stay in the tree (they are not in the pushed branch). */
  readonly dirty: boolean;
}

interface FixSession {
  readonly reply?: ImplementerReply;
  readonly failure?: string;
}

async function ensureReport(fc: BranchStepContext): Promise<void> {
  if (await Bun.file(fc.reportPath).exists()) return;
  await Bun.write(fc.reportPath, `# Feature report — ${fc.feature}\n\nThe branch fix appends its section below.\n`);
}

/** `undefined` when the tree cannot be read: the leftover commit then takes everything, as it did before. */
async function untrackedBefore(fc: BranchStepContext): Promise<UntrackedFiles | undefined> {
  try {
    return await readUntracked(fc.projectDir);
  } catch (err) {
    getSafeLogger()?.warn("workflow", "Could not list the untracked files before the session", {
      storyId: FEATURE_SCOPE,
      error: errorMessage(err),
    });
    return undefined;
  }
}

/** nax#3295: what was untracked before the session and it did not touch, and how the commit leaves that out. */
async function earlierUntracked(
  fc: BranchStepContext,
  before: UntrackedFiles | undefined,
  uncommitted: readonly string[],
): Promise<{ readonly paths: readonly string[]; readonly excludes: readonly string[] }> {
  if (before === undefined || before.size === 0) return { paths: [], excludes: [] };
  const paths = unchangedUntracked(before, await readUntracked(fc.projectDir));
  const excludes = excludesFor(paths, uncommitted);
  if (excludes === undefined) {
    // Committing them too is bad; losing the session's edits because git cannot start is worse.
    getSafeLogger()?.warn("workflow", "Too many earlier untracked files to leave out; the auto-commit takes them", {
      storyId: FEATURE_SCOPE,
      files: paths.length,
    });
    return { paths: [], excludes: [] };
  }
  if (paths.length > 0) {
    getSafeLogger()?.warn(
      "workflow",
      `Left out of the auto-commit, untracked since before the session: ${nameSome(paths)}`,
      { storyId: FEATURE_SCOPE, files: paths.length },
    );
  }
  return { paths, excludes };
}

/**
 * Best-effort: a failed commit is logged and reported as dirty, never thrown (abort excepted). An
 * unreadable tree (`listUncommitted` throws, nax#2550) lands in the same catch: it is logged and not
 * reported as dirty, because nothing is known to be left; `publish` fails closed on the same read.
 */
async function commitLeftovers(
  fc: BranchStepContext,
  role: SessionRole,
  before: UntrackedFiles | undefined,
): Promise<{ autoCommitted: boolean; dirty: boolean }> {
  let hasEdits = false;
  try {
    const uncommitted = await listUncommitted(fc.projectDir);
    if (uncommitted.length === 0) return { autoCommitted: false, dirty: false };
    hasEdits = true;
    const { paths, excludes } = await earlierUntracked(fc, before, uncommitted);
    if (new Set(uncommitted).isSubsetOf(new Set(paths))) return { autoCommitted: false, dirty: false };
    await _workflowDeps.autoCommitIfDirty(
      fc.projectDir,
      "workflow",
      role,
      FEATURE_SCOPE,
      fc.dryRun,
      fc.runGit,
      ...(excludes.length > 0 ? [excludes] : []),
    );
    return { autoCommitted: true, dirty: false };
  } catch (err) {
    if (fc.runSignal?.aborted) throw err;
    getSafeLogger()?.warn("workflow", "Branch fix leftover commit failed; edits stay uncommitted", {
      storyId: FEATURE_SCOPE,
      error: errorMessage(err),
    });
    return { autoCommitted: false, dirty: hasEdits };
  }
}

interface BranchFixInput {
  specPath?: string;
  findings: readonly WorkflowFinding[];
  model?: ConfiguredModel;
  prompt?: string;
  toolProviders?: readonly ToolProvider[];
  /**
   * US-001: `"repair"` runs the same pass as `wf-repair` — its own session role, so the token meter
   * books it apart from the branch fix, and its own leftover-commit identity. Omitted or `"fix"` is
   * the branch fix, unchanged for every existing caller.
   */
  kind?: "fix" | "repair";
  /**
   * US-004: the CI repair round. Its presence selects the CI repair's brief — the failed checks of
   * the published PR, which is not the branch fix's "fixing a feature branch after its whole-branch
   * review". The final-gate repair names no round and keeps the branch-fix prompt.
   */
  ciRepair?: { readonly round: number; readonly prUrl?: string };
  /**
   * nax#3295: keep files that were untracked before the session out of the leftover commit; `publish`
   * then keeps the draft and names them. The bot leaves it off: it pushes only from a clean tree, and
   * its checkout's own setup may have written files before the session.
   */
  leaveEarlierUntracked?: boolean;
}

/** The dispatch identity of one pass — the op to call, and the role its leftover edits are committed as. */
interface BranchFixDispatch {
  readonly op: typeof workflowBranchFixOp;
  readonly role: SessionRole;
}

function dispatchFor(kind: BranchFixInput["kind"]): BranchFixDispatch {
  return kind === "repair"
    ? { op: workflowRepairOp, role: "wf-repair" }
    : { op: workflowBranchFixOp, role: "wf-branch-fix" };
}

async function runFixSession(
  fc: BranchStepContext,
  op: typeof workflowBranchFixOp,
  input: BranchFixInput & { readonly prompt: string },
): Promise<FixSession> {
  const { model, toolProviders, prompt } = input;
  const callCtx = toolProviders?.length ? { ...fc.callCtx, toolProviders } : fc.callCtx;
  try {
    const reply = await _workflowDeps.callOp(callCtx, op, {
      prompt,
      ...(model !== undefined ? { model } : {}),
      timeoutMs: fc.workflow.timeouts.fixMs,
      reportPath: fc.reportPath,
    });
    return reply.failure ? { reply, failure: reply.failure } : { reply };
  } catch (err) {
    if (fc.runSignal?.aborted) throw err;
    return { failure: errorMessage(err) };
  }
}

/**
 * US-007: the run's fresh memory index for the prompt this pass builds.
 *
 * An explicit `input.prompt` is the whole brief (the bot fix path), so nothing is built and the
 * mirror is not read: check `!== undefined`, not truthiness — an empty override is an override too.
 */
async function memoryIndexFor(fc: BranchStepContext, input: BranchFixInput): Promise<string | undefined> {
  if (input.prompt !== undefined) return undefined;
  return fc.callCtx.runtime.memory?.index();
}

/** The pass's brief: an explicit override wins, then the CI repair round, then the branch fix. */
function promptFor(fc: BranchStepContext, input: BranchFixInput, memoryIndex?: string): string {
  if (input.prompt !== undefined) return input.prompt;
  const prd = fc.prdPath !== undefined ? { prdPath: fc.prdPath } : {};
  const spec = input.specPath ? { specPath: input.specPath } : {};
  const memory = memoryIndex !== undefined ? { memoryIndex } : {};
  if (input.ciRepair) {
    return buildWorkflowCiRepairPrompt({
      ...spec,
      ...prd,
      ...memory,
      round: input.ciRepair.round,
      ...(input.ciRepair.prUrl ? { prUrl: input.ciRepair.prUrl } : {}),
      reportPath: fc.reportPath,
      findings: input.findings,
    });
  }
  return buildWorkflowBranchFixPrompt({
    ...spec,
    ...prd,
    ...memory,
    reportPath: fc.reportPath,
    findings: input.findings,
  });
}

export async function runBranchFix(fc: BranchStepContext, input: BranchFixInput): Promise<BranchFixOutcome> {
  const before = input.leaveEarlierUntracked ? await untrackedBefore(fc) : undefined;
  await ensureReport(fc);
  const { op, role } = dispatchFor(input.kind);
  // The index is read before the session scope opens: rendering a mirror is not agent work, and it
  // must not be done inside the scope that limits the session's configuration.
  const memoryIndex = await memoryIndexFor(fc, input);
  const run = () => runFixSession(fc, op, { ...input, prompt: promptFor(fc, input, memoryIndex) });
  const session = await (fc.sessionScope ? fc.sessionScope(run) : run());
  return { ...session, ...(await commitLeftovers(fc, role, before)) };
}
