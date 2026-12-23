import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GitRunner, gitlinkSafeAdd } from "#src/internal/git-add";

export type FolderStagePaths =
  | { readonly ok: true; readonly pathspecs: string[]; readonly skipped: string[] }
  | { readonly ok: false; readonly error: string };

function nulPaths(output: string): string[] {
  return output.split("\0").filter((path) => path.length > 0);
}

/**
 * List the changed paths under kept paths and split them into the nax-owned
 * ones to leave out and the literal pathspecs for everything else.
 *
 * Staging only these positively classified paths -- each as
 * `:(literal)<path>` -- keeps the add bounded to the snapshot the two
 * listings agreed on. Naming the original folders instead would let a file
 * created after the listing (a concurrent spill write, for example) enter the
 * commit without ever passing the owned-path classification.
 */
async function folderStagePaths(
  git: GitRunner,
  root: string,
  keptPaths: readonly string[],
  ignorePatterns: readonly string[],
  timeoutMs: number,
): Promise<FolderStagePaths> {
  const changed = await git(
    ["ls-files", "-z", "--others", "--modified", "--exclude-standard", "--", ...keptPaths],
    root,
    timeoutMs,
  );
  if (changed.timedOut || changed.exitCode !== 0) {
    return {
      ok: false,
      error: `git ls-files changed paths failed${changed.timedOut ? " (timed out)" : ` (exit ${changed.exitCode})`}`,
    };
  }

  const folder = mkdtempSync(join(tmpdir(), "nax-commit-owned-"));
  const excludeFile = join(folder, "exclude");
  try {
    writeFileSync(excludeFile, `${ignorePatterns.join("\n")}\n`, "utf8");
    const owned = await git(
      ["ls-files", "-z", "--others", "--cached", "--ignored", `--exclude-from=${excludeFile}`, "--", ...keptPaths],
      root,
      timeoutMs,
    );
    if (owned.timedOut || owned.exitCode !== 0) {
      return {
        ok: false,
        error: `git ls-files nax-owned paths failed${owned.timedOut ? " (timed out)" : ` (exit ${owned.exitCode})`}`,
      };
    }
    const ownedPaths = new Set(nulPaths(owned.stdout));
    const changedPaths = nulPaths(changed.stdout);
    const skipped = changedPaths.filter((path) => ownedPaths.has(path));
    const pathspecs = changedPaths.filter((path) => !ownedPaths.has(path)).map((path) => `:(literal)${path}`);
    return { ok: true, pathspecs, skipped };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export type StageFolderResult =
  | { readonly ok: true; readonly skipped: string[] }
  | { readonly ok: false; readonly error: string };

async function checkKeptPathsMatch(
  git: GitRunner,
  root: string,
  keptPaths: readonly string[],
  timeoutMs: number,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const dryRun = await git(
    ["add", "--dry-run", "--", ...keptPaths.map((path) => `:(literal)${path}`)],
    root,
    timeoutMs,
  );
  if (dryRun.timedOut || dryRun.exitCode !== 0) {
    const detail = dryRun.stderr.trim() || (dryRun.timedOut ? "timed out" : `exit ${dryRun.exitCode}`);
    return { ok: false, error: `git add failed: ${detail}` };
  }
  return { ok: true };
}

export async function stageCommitFolderPaths(
  git: GitRunner,
  root: string,
  keptPaths: readonly string[],
  ignorePatterns: readonly string[],
  timeoutMs: number,
): Promise<StageFolderResult> {
  const paths = await folderStagePaths(git, root, keptPaths, ignorePatterns, timeoutMs);
  if (!paths.ok) return paths;
  if (paths.pathspecs.length === 0) {
    // Nothing in the snapshot is stageable. A dry run still reports an
    // unmatched path the way the plain `git add` used to, without giving a
    // concurrently created file a way back into the index.
    const checked = await checkKeptPathsMatch(git, root, keptPaths, timeoutMs);
    return checked.ok ? { ok: true, skipped: paths.skipped } : checked;
  }
  const staged = await gitlinkSafeAdd(git, root, { pathspecs: paths.pathspecs, timeoutMs });
  if (staged.exitCode !== 0 || staged.timedOut) {
    return { ok: false, error: `git add failed: ${staged.stderr.trim() || `exit ${staged.exitCode}`}` };
  }
  return { ok: true, skipped: paths.skipped };
}
