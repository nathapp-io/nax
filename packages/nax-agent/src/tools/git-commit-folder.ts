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

/** Find changed nax-owned paths under kept paths and exclude them from git add. */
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
    const skipped = nulPaths(changed.stdout).filter((path) => ownedPaths.has(path));
    const excludes = skipped.map((path) => `:(exclude,literal)${path}`);
    return { ok: true, pathspecs: [...keptPaths, ...excludes], skipped };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export type StageFolderResult =
  | { readonly ok: true; readonly skipped: string[] }
  | { readonly ok: false; readonly error: string };

export async function stageCommitFolderPaths(
  git: GitRunner,
  root: string,
  keptPaths: readonly string[],
  ignorePatterns: readonly string[],
  timeoutMs: number,
): Promise<StageFolderResult> {
  const paths = await folderStagePaths(git, root, keptPaths, ignorePatterns, timeoutMs);
  if (!paths.ok) return paths;
  const staged = await gitlinkSafeAdd(git, root, { pathspecs: paths.pathspecs, timeoutMs });
  if (staged.exitCode !== 0 || staged.timedOut) {
    return { ok: false, error: `git add failed: ${staged.stderr.trim() || `exit ${staged.exitCode}`}` };
  }
  return { ok: true, skipped: paths.skipped };
}
