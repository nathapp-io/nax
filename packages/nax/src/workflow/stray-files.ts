/**
 * Keeps files that gates left behind out of the auto-commits (nax#3298).
 *
 * A list taken before each turn would be wrong: an interrupted or failed turn leaves its new files
 * uncommitted for the next one. So a file is a stray only when it appeared while no turn was running,
 * and it stops being one as soon as a turn writes to it.
 */
import { errorMessage } from "@nathapp/nax-agent/internal";
import { getSafeLogger } from "@/logger";
import type { NaxRuntime } from "@/runtime";
import { listUncommitted } from "./git";
import type { StepContext } from "./step-context";
import { excludesFor, nameSome, readUntracked, type UntrackedFiles, unchangedUntracked } from "./untracked";

type RunState = Pick<NaxRuntime, "strayFiles">;

/** What a commit leaves out: the paths, and the fewest pathspecs that cover them. */
export interface LeftOut {
  readonly paths: readonly string[];
  readonly excludes: readonly string[];
}

const NOTHING: LeftOut = { paths: [], excludes: [] };

async function readOrWarn(projectDir: string, storyId: string): Promise<UntrackedFiles | undefined> {
  try {
    return await readUntracked(projectDir);
  } catch (err) {
    getSafeLogger()?.warn("workflow", "Could not list the untracked files; leftovers may be committed", {
      storyId,
      error: errorMessage(err),
    });
    return undefined;
  }
}

/** Before a turn and at run end: what is new since the last turn ended was written by no turn. */
export async function noteStrays(runtime: RunState, projectDir: string, storyId: string): Promise<void> {
  const state = runtime.strayFiles;
  const now = await readOrWarn(projectDir, storyId);
  if (now === undefined) return;
  const { atTurnEnd, found } = state;
  // A known stray that a gate wrote again keeps its place with its new print.
  state.found = new Map([...now].filter(([path]) => found.has(path) || (atTurnEnd && !atTurnEnd.has(path))));
}

/** After a turn, however it ended: what is untracked now is known, and a stray it wrote to is its own. */
export async function noteTurnEnd(runtime: RunState, projectDir: string, storyId: string): Promise<void> {
  const state = runtime.strayFiles;
  const now = await readOrWarn(projectDir, storyId);
  state.atTurnEnd = now && new Set(now.keys());
  // Without the tree, a stray this turn wrote to looks like any other: forget them all, not lose that one.
  const unchanged = new Set(now && unchangedUntracked(state.found, now));
  state.found = new Map([...state.found].filter(([path]) => unchanged.has(path)));
}

/** `paths` as a commit leaves them out, with a warning that names them; nothing when git could not take them. */
export function leaveOutOf(paths: readonly string[], uncommitted: readonly string[], storyId: string): LeftOut {
  if (paths.length === 0) return NOTHING;
  const excludes = excludesFor(paths, uncommitted);
  const files = paths.length;
  if (excludes === undefined) {
    // Committing them too is bad; losing the session's edits because git cannot start is worse.
    getSafeLogger()?.warn("workflow", "Too many leftover files to leave out; the auto-commit takes them", {
      storyId,
      files,
    });
    return NOTHING;
  }
  getSafeLogger()?.warn("workflow", `Left out of the auto-commit, not written by the session: ${nameSome(paths)}`, {
    storyId,
    files,
  });
  return { paths, excludes };
}

async function straysIn(runtime: RunState, projectDir: string, storyId: string): Promise<readonly string[]> {
  const { found } = runtime.strayFiles;
  if (found.size === 0) return [];
  const now = await readOrWarn(projectDir, storyId);
  return now === undefined ? [] : unchangedUntracked(found, now);
}

/** What the implementer's auto-commit leaves out. */
export async function turnLeaveOut(sc: StepContext, uncommitted: readonly string[]): Promise<LeftOut> {
  return leaveOutOf(await straysIn(sc.callCtx.runtime, sc.projectDir, sc.story.id), uncommitted, sc.story.id);
}

/** What the run-end commit leaves out, files from after the last turn included. Never throws. */
export async function runEndLeaveOut(runtime: RunState, projectDir: string): Promise<readonly string[]> {
  await noteStrays(runtime, projectDir, "_run");
  const strays = await straysIn(runtime, projectDir, "_run");
  if (strays.length === 0) return [];
  try {
    return leaveOutOf(strays, await listUncommitted(projectDir), "_run").excludes;
  } catch {
    // The tree was readable a moment ago; without the list the excludes could cover real edits.
    return [];
  }
}

/** The uncommitted paths that can be the implementer's. Throws on a git failure, as `listUncommitted` does. */
export async function ownUncommitted(sc: StepContext): Promise<string[]> {
  const uncommitted = await listUncommitted(sc.projectDir);
  if (uncommitted.length === 0) return uncommitted;
  const strays = new Set(await straysIn(sc.callCtx.runtime, sc.projectDir, sc.story.id));
  return uncommitted.filter((path) => !strays.has(path));
}
