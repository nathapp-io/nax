/**
 * Git utility functions
 */

import { _gitDeps, errorMessage, gitlinkSafeAdd, gitWithTimeout, hasStagedChanges } from "@nathapp/nax-agent/internal";
import { restoreDeletedNaxPaths } from "./nax-path-restore";

export { _gitDeps, GIT_TIMEOUT_MS, getGitRoot, gitWithTimeout } from "@nathapp/nax-agent/internal";

/**
 * Turning git's terminal prompt off makes a missing or rejected credential fail
 * at once with git's own message, instead of blocking on a terminal that is not
 * there (a `nax chat` TUI, a headless run). Every nax push overlays it.
 */
export const NO_TERMINAL_PROMPT = { GIT_TERMINAL_PROMPT: "0" } as const;

/**
 * The branches nax never publishes from: the empty branch (a run with no
 * branch, or a detached HEAD) and the two conventional default-branch names.
 */
const PROTECTED_BRANCHES = new Set(["", "main", "master"]);

/**
 * Whether a branch may be published from — the shared publish guard (US-007).
 *
 * A branch is publishable when it is neither one of the static protected names
 * nor the remote's default branch. The default branch is the remote's answer,
 * so it may be unknown (`undefined`); the static protections then stand alone.
 *
 * It lives here, not in `src/workflow/finalize.ts`, so the auto-PR plugin can
 * share it without importing `src/workflow/`; `finalize.ts` re-exports it.
 */
export function isPublishableBranch(branch: string, defaultBranch?: string): boolean {
  return !PROTECTED_BRANCHES.has(branch) && branch !== defaultBranch;
}

/**
 * Timeout for the `git add -A` / `git commit` pair in autoCommitIfDirty.
 * Staging a large monorepo's full working tree routinely exceeds the default
 * GIT_TIMEOUT_MS; a mutating auto-commit call deserves more budget than a
 * read-only status/diff check before being treated as hung.
 */
const AUTO_COMMIT_GIT_TIMEOUT_MS = 30_000;
/**
 * Capture current git HEAD ref.
 *
 * Returns the current HEAD commit hash, or undefined if git is not available
 * or the command fails (e.g., not in a git repo).
 *
 * @param workdir - Working directory to run git command in
 * @returns Git HEAD ref or undefined on failure
 *
 * @example
 * ```typescript
 * const ref = await captureGitRef("/path/to/repo");
 * if (ref) {
 *   console.log(`Current HEAD: ${ref}`);
 * }
 * ```
 */
export async function captureGitRef(workdir: string): Promise<string | undefined> {
  try {
    const { stdout, exitCode } = await gitWithTimeout(["rev-parse", "HEAD"], workdir);
    if (exitCode !== 0) return undefined;
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Verify that a git ref (SHA or branch name) is reachable in the given workdir.
 * Used to validate a persisted storyGitRef before using it in a diff range.
 *
 * @returns true if the ref resolves successfully, false otherwise
 */
export async function isGitRefValid(workdir: string, ref: string): Promise<boolean> {
  try {
    const { exitCode } = await gitWithTimeout(["cat-file", "-e", `${ref}^{commit}`], workdir);
    return exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Return the merge-base SHA between HEAD and the default remote branch.
 * Tries `origin/main` first, then `origin/master`.
 * Falls back to the oldest reachable commit when no remote branch exists.
 *
 * Used as a fallback for storyGitRef when the stored ref is missing or invalid
 * (e.g. after a rebase, or on a brand-new run where no ref was persisted yet).
 */
export async function getMergeBase(workdir: string): Promise<string | undefined> {
  for (const branch of ["origin/main", "origin/master"]) {
    try {
      const { stdout, exitCode } = await gitWithTimeout(["merge-base", "HEAD", branch], workdir);
      if (exitCode === 0) {
        const sha = stdout.trim();
        if (sha) return sha;
      }
    } catch {
      // try next branch
    }
  }
  // Last resort: oldest ancestor (initial commit)
  try {
    const { stdout, exitCode } = await gitWithTimeout(["rev-list", "--max-parents=0", "HEAD"], workdir);
    if (exitCode === 0) {
      const sha = stdout.trim().split("\n")[0];
      if (sha) return sha;
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Check if a story ID appears in recent git commit messages.
 *
 * Searches the last N commits for commit messages containing the story ID.
 * Used for state reconciliation: if a failed story has commits in git history,
 * it means the story was partially completed and should be marked as passed.
 *
 * @param workdir - Working directory to run git command in
 * @param storyId - Story ID to search for (e.g., "US-001")
 * @param maxCommits - Maximum number of commits to search (default: 20)
 * @returns true if story ID found in commit messages, false otherwise
 *
 * @example
 * ```typescript
 * const hasCommits = await hasCommitsForStory("/path/to/repo", "US-001");
 * if (hasCommits) {
 *   console.log("Story US-001 has commits in git history");
 * }
 * ```
 */
export async function hasCommitsForStory(workdir: string, storyId: string, maxCommits = 20): Promise<boolean> {
  try {
    const { stdout, exitCode } = await gitWithTimeout(
      ["log", `-${maxCommits}`, "--oneline", "--grep", storyId],
      workdir,
    );
    if (exitCode !== 0) return false;
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Re-exports of the porcelain parser for callers that import from
 * `@/utils/git`. The parser itself lives in `./porcelain.ts` to keep the
 * pure string-handling code separate from the subprocess orchestration here.
 */
export type { NaxProtectedPath } from "./porcelain";
export { parsePorcelainForNaxPaths } from "./porcelain";

/** Context handed to before-auto-commit hooks (#2497: run-state repair runs here). */
export interface AutoCommitHookContext {
  readonly workdir: string;
  readonly stage: string;
  readonly storyId: string;
}
type AutoCommitHook = (ctx: AutoCommitHookContext) => Promise<void>;
const beforeAutoCommitHooks = new Set<AutoCommitHook>();

/** Registers a hook awaited before every auto-commit; returns its unregister. utils/git never imports the hook owners. */
export function registerBeforeAutoCommit(hook: AutoCommitHook): () => void {
  beforeAutoCommitHooks.add(hook);
  return () => {
    beforeAutoCommitHooks.delete(hook);
  };
}

/**
 * The subject `autoCommitIfDirty` writes. Only this exact shape counts as a nax
 * auto-commit: other nax commits in the same range (the workflow's advisor
 * ledger, `chore(<feature>): advisor decisions`) are real bookkeeping too, but
 * they carry rulings the PR cites and are treated as ordinary commits.
 */
const NAX_AUTO_COMMIT_SUBJECT = /^chore\([^)]*\): auto-commit after .+ session$/;

/**
 * Whether `subject` is the commit message `autoCommitIfDirty` writes below.
 *
 * US-001 (run-start-baseline-fixes): the publish-only HEAD-moved refusal names the
 * commits that moved HEAD and tells the caller when every one of them is a nax
 * auto-commit — the signal that re-running would re-review bookkeeping only.
 */
export function isNaxAutoCommitSubject(subject: string): boolean {
  return NAX_AUTO_COMMIT_SUBJECT.test(subject);
}

/**
 * Auto-commit safety net.
 *
 * If the agent left uncommitted changes after a session, stage and commit them
 * automatically. Prevents the review stage from failing with "uncommitted
 * changes" errors. No-op when the working tree is clean.
 *
 * Used by session-runner.ts (TDD sessions) and execution.ts (single-session / test-after).
 *
 * @param workdir - Working directory (git repo root)
 * @param stage   - Log stage prefix (e.g. "tdd", "execution")
 * @param role    - Session role for the commit message (e.g. "implementer")
 * @param storyId - Story ID for the commit message
 * @param dryRun - When true, refuses outright (nax#1808). A dry run reached the
 *   completion phase and committed the PRD it had just marked passed, together
 *   with any unrelated dirty file, because `git add -A` is unscoped. The refusal
 *   lives here rather than at each call site so a caller added later inherits it
 *   instead of silently reintroducing the bug. Sourced from `runtime.dryRun`.
 * @param runGit - Runner for all git calls, including restore and staging helpers.
 * @param leaveOut - Paths from the repo root to leave uncommitted (nax#3295).
 */
export async function autoCommitIfDirty(
  workdir: string,
  stage: string,
  role: string,
  storyId: string,
  dryRun?: boolean,
  runGit: typeof gitWithTimeout = gitWithTimeout,
  leaveOut: readonly string[] = [],
): Promise<void> {
  const logger = _gitDeps.getSafeLogger();
  if (dryRun === true) {
    logger?.debug(stage, "auto-commit: skipped under dry run", { storyId, role });
    return;
  }
  for (const hook of [...beforeAutoCommitHooks]) {
    await Promise.resolve()
      .then(() => hook({ workdir, stage, storyId }))
      .catch((err: unknown) =>
        logger?.warn(stage, "auto-commit: before-commit hook failed", { storyId, error: errorMessage(err) }),
      );
  }
  try {
    // Guard: only auto-commit if workdir IS the git repository root.
    // Without this, a workdir nested inside another git repo (e.g. a temp dir
    // created inside the nax repo during tests) would cause git to walk up and
    // commit files from the parent repo instead.
    const { stdout: topLevelOut } = await runGit(["rev-parse", "--show-toplevel"], workdir);
    const gitRoot = topLevelOut.trim();

    // Normalize paths to handle symlinks (e.g. /tmp → /private/tmp on macOS)
    const { realpathSync } = await import("node:fs");
    const realWorkdir = (() => {
      try {
        return realpathSync(workdir);
      } catch {
        return workdir;
      }
    })();
    const realGitRoot = (() => {
      try {
        return realpathSync(gitRoot);
      } catch {
        return gitRoot;
      }
    })();
    // Allow: workdir IS the git root, or workdir is a subdirectory (monorepo package)
    // Reject: workdir has no git repo at all (realGitRoot would be empty/error)
    const isAtRoot = realWorkdir === realGitRoot;
    const isSubdir = realGitRoot && realWorkdir.startsWith(`${realGitRoot}/`);
    if (!isAtRoot && !isSubdir) return;

    const { stdout: statusOutput } = await runGit(["status", "--porcelain"], workdir);

    if (!statusOutput.trim()) return;

    logger?.debug(stage, `Agent did not commit after ${role} session — auto-committing`, {
      role,
      storyId,
      dirtyFiles: statusOutput.trim().split("\n").length,
    });

    // Repair agent-deleted .nax/ state before staging; see nax-path-restore.ts.
    await restoreDeletedNaxPaths(statusOutput, {
      gitRoot: realGitRoot,
      run: runGit,
      logger,
      stage,
      role,
      storyId,
    });

    // Always stage from gitRoot with -A so that agent changes outside packageDir
    // (e.g. monorepo root package.json after `bun add`) are captured. Using
    // "git add . from workdir" misses those files, leaving them permanently dirty
    // and causing false-positive escalations in the review dirty-file check.
    //
    // `git add -A` on a large monorepo routinely exceeds the default
    // GIT_TIMEOUT_MS, and gitWithTimeout never throws on a non-zero exit — a
    // timeout would otherwise silently skip the auto-commit, leaving the tree
    // dirty and triggering the very escalation this function exists to avoid.
    // Use a longer budget and log (not throw — still best-effort) on failure.
    // Never a bare `git add -A`, nor a commit with nothing staged: both run status inside gitlinks (#2210).
    const pathspecs = leaveOut.length > 0 ? [":/", ...leaveOut.map((path) => `:(exclude,literal)${path}`)] : [];
    const addOpts = { flags: ["-A"], pathspecs, timeoutMs: AUTO_COMMIT_GIT_TIMEOUT_MS };
    const { exitCode: addExit, stderr: addStderr } = await gitlinkSafeAdd(runGit, realGitRoot, addOpts);
    if (addExit !== 0) {
      logger?.error(stage, "auto-commit: git add -A failed or timed out", {
        storyId,
        role,
        exitCode: addExit,
        stderr: addStderr.trim(),
      });
      return;
    }

    const staged = await hasStagedChanges(runGit, realGitRoot, AUTO_COMMIT_GIT_TIMEOUT_MS);
    if (staged !== true) {
      logger?.debug(stage, "auto-commit: nothing staged; skipping commit", { storyId, role, staged });
      return;
    }

    const { exitCode: commitExit, stderr: commitStderr } = await runGit(
      ["commit", "-m", `chore(${storyId}): auto-commit after ${role} session`],
      workdir,
      AUTO_COMMIT_GIT_TIMEOUT_MS,
    );
    if (commitExit !== 0) {
      logger?.error(stage, "auto-commit: git commit failed or timed out", {
        storyId,
        role,
        exitCode: commitExit,
        stderr: commitStderr.trim(),
      });
    }
  } catch {
    // Silently ignore — auto-commit is best-effort
  }
}

/**
 * Capture files changed since a given git ref (for context chaining, ENH-005).
 * Scopes to scopePrefix (story.workdir) when set — prevents cross-package bleeding in monorepos.
 * Returns empty array if baseRef is falsy or git fails.
 */
export async function captureOutputFiles(
  workdir: string,
  baseRef: string | undefined,
  scopePrefix?: string,
): Promise<string[]> {
  if (!baseRef) return [];
  try {
    const args = ["diff", "--name-only", `${baseRef}..HEAD`];
    if (scopePrefix) args.push("--", `${scopePrefix}/`);
    // MED-04 — route through gitWithTimeout so a wedged git (NFS hang,
    // credential prompt) can't stall this call indefinitely.
    const { stdout, exitCode } = await gitWithTimeout(args, workdir);
    if (exitCode !== 0) return [];
    return stdout.trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Capture ALL working-tree changes vs a pre-attempt git ref (US-003).
 * Unlike captureOutputFiles (committed range only), unions three sources:
 *   - baseRef..HEAD committed range
 *   - uncommitted tracked modifications vs HEAD
 *   - untracked files via ls-files --others --exclude-standard
 * All subprocesses run through gitWithTimeout at TIMEOUT_RETRY_GIT_TIMEOUT_MS
 * so a hung git cannot stall timeout-retry recovery (the agent has already
 * timed out), without shrinking the timeout for unrelated gitWithTimeout callers.
 * Returns empty array when baseRef is falsy or any subprocess fails.
 */
export async function captureWorkingTreeChanges(
  workdir: string,
  baseRef: string | undefined,
  scopePrefix?: string,
): Promise<string[]> {
  if (!baseRef) return [];

  const runDiff = async (args: string[]): Promise<string[]> => {
    const fullArgs = scopePrefix ? [...args, "--", `${scopePrefix}/`] : args;
    const { stdout, exitCode } = await gitWithTimeout(fullArgs, workdir, _gitDeps.timeoutRetryGitTimeoutMs);
    if (exitCode !== 0) return [];
    return stdout.trim().split("\n").filter(Boolean);
  };

  try {
    const [committed, uncommitted, untracked] = await Promise.all([
      runDiff(["diff", "--name-only", `${baseRef}..HEAD`]),
      runDiff(["diff", "--name-only", "HEAD"]),
      runDiff(["ls-files", "--others", "--exclude-standard"]),
    ]);
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const list of [committed, uncommitted, untracked]) {
      for (const file of list) {
        if (!seen.has(file)) {
          seen.add(file);
          merged.push(file);
        }
      }
    }
    return merged;
  } catch {
    return [];
  }
}

/**
 * Capture a concise git diff stat summary for a completed story.
 *
 * Returns a formatted string like:
 *   src/plugins/extensions.ts | 120 +
 *   src/plugins/types.ts     |  24 +-
 *   2 files changed, 130 insertions(+), 14 deletions(-)
 *
 * Returns empty string on failure or when no baseRef is available.
 * Limited to ~30 lines to keep context token-friendly.
 */
export async function captureDiffSummary(
  workdir: string,
  baseRef: string | undefined,
  scopePrefix?: string,
): Promise<string> {
  if (!baseRef) return "";
  try {
    const args = ["diff", "--stat", `${baseRef}..HEAD`];
    if (scopePrefix) args.push("--", `${scopePrefix}/`);
    // MED-04 — route through gitWithTimeout; see captureOutputFiles above.
    const { stdout: output, exitCode } = await gitWithTimeout(args, workdir);
    if (exitCode !== 0) return "";
    const lines = output.trim().split("\n").filter(Boolean);
    // Cap at 30 lines to stay token-friendly
    if (lines.length > 30) {
      return [...lines.slice(0, 28), `... (${lines.length - 29} more files)`, lines[lines.length - 1]].join("\n");
    }
    return lines.join("\n");
  } catch {
    return "";
  }
}
