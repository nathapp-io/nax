import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type GitRunner, gitlinkSafeAdd, parseGitlinks } from "#src/internal/git-add";

export type FolderStagePaths =
  | {
      readonly ok: true;
      readonly pathspecs: string[];
      readonly deletions: string[];
      readonly skipped: string[];
      /** Submodule entries in the index under the kept paths, still in the worktree's own folders. */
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
 * The folder above `path` that is no longer a real directory, if any: a file or a
 * symlink took its name. Git still lists the old child, but it is gone from the
 * worktree, and no pathspec can name it: `lstat` fails with ENOTDIR below a file,
 * and git refuses a path beyond a symbolic link.
 */
function replacedFolderAbove(root: string, path: string): string | undefined {
  const parent = dirname(path);
  if (parent === "." || parent === path) return undefined;
  // Topmost first: below a replaced folder, `lstat` would throw or follow the link.
  const above = replacedFolderAbove(root, parent);
  if (above !== undefined) return above;
  const entry = lstatSync(join(root, parent), { throwIfNoEntry: false });
  return entry !== undefined && !entry.isDirectory() ? parent : undefined;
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
 * carry the additions. The reverse, a folder replaced by a file or a symlink,
 * leaves its old children in the listing; they are index removals too. That
 * holds for a nax-owned child as well when its replacement is being staged: the
 * index cannot hold both, so the child leaves the commit and was not skipped.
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
  // Git lists a conflicted path once per side; staged twice, a deleted one is unknown the second time.
  const changed = new Set(changedPaths);
  for (const path of changed) {
    const replaced = replacedFolderAbove(root, path);
    if (ownedPaths.has(path)) {
      const replacementStaged = replaced !== undefined && changed.has(replaced) && !ownedPaths.has(replaced);
      (replacementStaged ? deletions : skipped).push(path);
      continue;
    }
    if (replaced !== undefined || (!isNestedRepository(path, gitlinks) && isDirectoryOnDisk(root, path))) {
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
 * Every new, changed or deleted path under the kept pathspecs.
 *
 * `ls-files --modified` would answer in one call, but it dies on the whole index when the
 * folder above any submodule has become a symlink, even for a commit elsewhere.
 * `git diff` does not. `--ignore-submodules=dirty` compares a submodule's HEAD only, so git
 * never runs inside it (#2210), and `diff.autoRefreshIndex` leaves out a file that was only
 * touched.
 */
async function listChangedPaths(
  git: GitRunner,
  root: string,
  kept: readonly string[],
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly paths: string[] } | { readonly ok: false; readonly error: string }> {
  const listings = [
    ["ls-files", "-z", "--others", "--exclude-standard"],
    [
      ...["-c", "diff.autoRefreshIndex=true", "diff", "-z", "--name-only", "--relative"],
      ...["--no-renames", "--no-ext-diff", "--ignore-submodules=dirty"],
    ],
  ];
  const paths: string[] = [];
  for (const listing of listings) {
    const listed = await git([...listing, "--", ...kept], root, timeoutMs);
    if (listed.timedOut || listed.exitCode !== 0) {
      return { ok: false, error: failure("git changed-path listing", listed) };
    }
    paths.push(...nulPaths(listed.stdout));
  }
  return { ok: true, paths };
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
  const changed = await listChangedPaths(git, root, kept, timeoutMs);
  if (!changed.ok) return changed;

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
      ...classifyChangedPaths(root, changed.paths, ownedPaths, new Set(gitlinks)),
      // One below a replaced folder is gone: git never enters it, and cannot exclude a path beyond a symlink.
      gitlinks: gitlinks.filter((path) => replacedFolderAbove(root, path) === undefined),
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

/**
 * How many bytes of paths one git call may carry. The operating system limits a
 * command line (1 MiB on macOS, environment included), and a folder's changed
 * paths are named one by one, so a large folder would not fit in one call.
 */
const MAX_PATH_BYTES_PER_CALL = 100_000;

/** Split `paths` into groups that each fit one command line, keeping their order. */
function commandLineBatches(paths: readonly string[]): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const size = Buffer.byteLength(path) + 1;
    if (current.length > 0 && bytes + size > MAX_PATH_BYTES_PER_CALL) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(path);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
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
  // Removals first: `gitlinkSafeAdd` excludes every gitlink it finds in the index, and one
  // below a symlink that replaced its folder is a path git refuses to be given.
  for (const deletions of commandLineBatches(paths.deletions)) {
    // `update-index` rather than `git rm`: it records the removal of the
    // tracked file the worktree replaced, without touching the directory that
    // now holds its name.
    const removed = await git(["update-index", "--force-remove", "--", ...deletions], root, timeoutMs);
    if (removed.exitCode !== 0 || removed.timedOut) {
      return { ok: false, error: failure("git update-index", removed) };
    }
  }
  for (const pathspecs of commandLineBatches(paths.pathspecs)) {
    const staged = await gitlinkSafeAdd(git, root, { pathspecs, timeoutMs });
    if (staged.exitCode !== 0 || staged.timedOut) return { ok: false, error: failure("git add", staged) };
  }
  return { ok: true, skipped: paths.skipped };
}
