import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GitRunner, gitlinkSafeAdd, parseGitlinks } from "#src/internal/git-add";

export type FolderStagePaths =
  | {
      readonly ok: true;
      readonly pathspecs: string[];
      readonly deletions: string[];
      readonly skipped: string[];
      /** Submodule entries already in the index under the kept paths. */
      readonly gitlinks: string[];
    }
  | { readonly ok: false; readonly error: string };

function nulPaths(output: string): string[] {
  return output.split("\0").filter((path) => path.length > 0);
}

/**
 * True when `path` is a real directory in the worktree. A tracked file
 * replaced by one is listed by its old name, and git treats a pathspec naming
 * that directory recursively -- even `:(literal)<path>`. A symlink to a
 * directory is not one: git stages the link itself.
 */
function isDirectoryOnDisk(root: string, path: string): boolean {
  return lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory() === true;
}

/**
 * True when a changed path is a nested repository: a submodule already in the
 * index, or a new one, which `ls-files --others` lists with a trailing slash.
 * Git stages either as one gitlink and never recurses into it, so it is not
 * the replaced file `isDirectoryOnDisk` looks for.
 */
function isNestedRepository(path: string, gitlinks: ReadonlySet<string>): boolean {
  return gitlinks.has(path) || path.endsWith("/");
}

/**
 * Split the changed listing into the literal pathspecs to stage, the index
 * deletions to record, and the nax-owned paths to leave out.
 *
 * Apart from a nested repository, a path that is a directory on disk is a
 * tracked file the worktree replaced with a folder. It carries no pathspec of
 * its own: git would recurse through it, so an owned descendant would enter the
 * commit without ever being classified. Its deletion is recorded as an index
 * removal instead, and the listing's own entries for the folder's real contents
 * carry the additions.
 */
function classifyChangedPaths(
  root: string,
  changedPaths: readonly string[],
  ownedPaths: ReadonlySet<string>,
  gitlinks: ReadonlySet<string>,
): { pathspecs: string[]; deletions: string[]; skipped: string[] } {
  const pathspecs: string[] = [];
  const deletions: string[] = [];
  const skipped: string[] = [];
  for (const path of changedPaths) {
    if (ownedPaths.has(path)) {
      skipped.push(path);
      continue;
    }
    if (!isNestedRepository(path, gitlinks) && isDirectoryOnDisk(root, path)) {
      deletions.push(path);
      continue;
    }
    pathspecs.push(...literalPathspecs([path]));
  }
  return { pathspecs, deletions, skipped };
}

/**
 * The one spelling of the kept paths every git call here uses. Unmarked, a path
 * such as `:/sub` is pathspec magic, so one call would look at a different folder
 * from the next and a submodule could go unlisted, and so unguarded (#2210).
 */
function literalPathspecs(paths: readonly string[]): string[] {
  return paths.map((path) => `:(literal)${path}`);
}

/**
 * List the changed paths under kept paths and classify them.
 *
 * Staging only the positively classified literal paths -- each as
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
  const kept = literalPathspecs(keptPaths);
  const changed = await git(
    ["ls-files", "-z", "--others", "--modified", "--exclude-standard", "--", ...kept],
    root,
    timeoutMs,
  );
  if (changed.timedOut || changed.exitCode !== 0) {
    return {
      ok: false,
      error: `git ls-files changed paths failed${changed.timedOut ? " (timed out)" : ` (exit ${changed.exitCode})`}`,
    };
  }

  const indexed = await git(["ls-files", "--stage", "-z", "--", ...kept], root, timeoutMs);
  if (indexed.timedOut || indexed.exitCode !== 0) return { ok: false, error: failure("git ls-files index", indexed) };
  const gitlinks = parseGitlinks(indexed.stdout);

  const folder = mkdtempSync(join(tmpdir(), "nax-commit-owned-"));
  const excludeFile = join(folder, "exclude");
  try {
    writeFileSync(excludeFile, `${ignorePatterns.join("\n")}\n`, "utf8");
    const owned = await git(
      ["ls-files", "-z", "--others", "--cached", "--ignored", `--exclude-from=${excludeFile}`, "--", ...kept],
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
    return {
      ok: true,
      ...classifyChangedPaths(root, nulPaths(changed.stdout), ownedPaths, new Set(gitlinks)),
      gitlinks,
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export type StageFolderResult =
  | { readonly ok: true; readonly skipped: string[] }
  | { readonly ok: false; readonly error: string };

/**
 * Validate every kept input path, as the plain `git add` this path replaced
 * did: an unmatched pathspec is an error even when other kept paths classify
 * into something stageable. A dry run answers that without staging anything,
 * so a path matching nothing is refused before the index is touched.
 *
 * The gitlinks are excluded for the reason `gitlinkSafeAdd` excludes them: even
 * a dry run makes git run `status` inside each one, under that repository's own
 * config, which can name a command to run (#2210).
 */
async function checkKeptPathsMatch(
  git: GitRunner,
  root: string,
  keptPaths: readonly string[],
  gitlinks: readonly string[],
  timeoutMs: number,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const dryRun = await git(
    ["add", "--dry-run", "--", ...literalPathspecs(keptPaths), ...gitlinks.map((path) => `:(exclude,literal)${path}`)],
    root,
    timeoutMs,
  );
  if (dryRun.timedOut || dryRun.exitCode !== 0) {
    const detail = dryRun.stderr.trim() || (dryRun.timedOut ? "timed out" : `exit ${dryRun.exitCode}`);
    return { ok: false, error: `git add failed: ${detail}` };
  }
  return { ok: true };
}

function failure(step: string, result: { stderr: string; exitCode: number; timedOut?: boolean }): string {
  const detail = result.stderr.trim() || (result.timedOut === true ? "timed out" : `exit ${result.exitCode}`);
  return `${step} failed: ${detail}`;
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
  const checked = await checkKeptPathsMatch(git, root, keptPaths, paths.gitlinks, timeoutMs);
  if (!checked.ok) return checked;
  if (paths.pathspecs.length > 0) {
    const staged = await gitlinkSafeAdd(git, root, { pathspecs: paths.pathspecs, timeoutMs });
    if (staged.exitCode !== 0 || staged.timedOut) return { ok: false, error: failure("git add", staged) };
  }
  if (paths.deletions.length > 0) {
    // `update-index` rather than `git rm`: it records the removal of the
    // tracked file the worktree replaced, without touching the directory that
    // now holds its name.
    const removed = await git(["update-index", "--force-remove", "--", ...paths.deletions], root, timeoutMs);
    if (removed.exitCode !== 0 || removed.timedOut) {
      return { ok: false, error: failure("git update-index", removed) };
    }
  }
  return { ok: true, skipped: paths.skipped };
}
