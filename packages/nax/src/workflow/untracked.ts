/**
 * The untracked files a fix or repair session starts with (nax#3295). A test run that failed or was
 * stopped can leave files in the tree; without knowing they were there first, the auto-commit after
 * the session commits them as the session's own edits.
 */
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { NaxError } from "@/errors";
import { safeCode } from "./pr-body-safe";
import { _workflowDeps } from "./step-context";

/** Untracked paths, from the repo root, each with a print that changes when the file is written to. */
export type UntrackedFiles = ReadonlyMap<string, string>;

const UNTRACKED_PREFIX = "?? ";
const NAMED_PATHS = 5;
/** Each one is an argument of a git command; far more of them and the command cannot start. */
const MAX_EXCLUDES = 1000;

async function read(args: string[], projectDir: string): Promise<string> {
  const result = await _workflowDeps.git(args, projectDir);
  if (result.exitCode === 0) return result.stdout;
  const detail = result.stderr?.trim() || `exit ${result.exitCode}`;
  throw new NaxError(`git ${args[0]} failed: ${detail}`, "WORKFLOW_GIT_FAILED", { stage: "workflow", storyId: "_run" });
}

/** A path that is gone by now has no print, so it is never taken for an unchanged file. */
async function printOf(path: string): Promise<string | undefined> {
  try {
    const { ino, size, mtimeMs } = await lstat(path);
    return `${ino}:${size}:${mtimeMs}`;
  } catch {
    return undefined;
  }
}

/**
 * Every untracked file but nax's own; a nested repository is one entry, as git reports it. Throws
 * `WORKFLOW_GIT_FAILED` when git cannot read the tree.
 */
export async function readUntracked(projectDir: string): Promise<UntrackedFiles> {
  const status = await read(["status", "--porcelain", "-z", "--untracked-files=all"], projectDir);
  const paths = status
    .split("\0")
    .filter((record) => record.startsWith(UNTRACKED_PREFIX))
    .map((record) => record.slice(UNTRACKED_PREFIX.length))
    .filter((path) => !path.startsWith(".nax/") && !path.startsWith(".nax-"));
  if (paths.length === 0) return new Map();
  // Status names paths from the repo root, also when it runs in a package directory.
  const root = (await read(["rev-parse", "--show-toplevel"], projectDir)).trim();
  const prints = await Promise.all(paths.map(async (path) => [path, await printOf(join(root, path))] as const));
  return new Map(prints.flatMap(([path, print]) => (print === undefined ? [] : [[path, print] as const])));
}

/** The files of `before` that are still untracked and were not written to since. */
export function unchangedUntracked(before: UntrackedFiles, after: UntrackedFiles): string[] {
  return [...before].flatMap(([path, print]) => (after.get(path) === print ? [path] : []));
}

/** Every directory above a path, the top one first. */
function parentDirs(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/**
 * The fewest paths that cover `leaveOut` and no other uncommitted path: a directory stands for its files
 * when all that is uncommitted in it is left out. `undefined` when they are still too many for git.
 */
export function excludesFor(leaveOut: readonly string[], uncommitted: readonly string[]): string[] | undefined {
  const left = new Set(leaveOut);
  const shared = new Set(uncommitted.filter((path) => !left.has(path)).flatMap(parentDirs));
  const covers = new Set(leaveOut.map((path) => parentDirs(path).find((dir) => !shared.has(dir)) ?? path));
  return covers.size > MAX_EXCLUDES ? undefined : [...covers];
}

/** The first few paths as code, so a PR body shows them as they are, and the number of the others. */
export function nameSome(paths: readonly string[]): string {
  const rest = paths.length - NAMED_PATHS;
  return `${paths
    .slice(0, NAMED_PATHS)
    .map((path) => `\`${safeCode(path)}\``)
    .join(", ")}${rest > 0 ? ` (+${rest} more)` : ""}`;
}
