/**
 * nax#3262: the temp folder of a facade session. `nax run` confines temp writes
 * to its run root; a session opened through `createAgentSession` has no run, so
 * it gets a root of its own under the same parent. A folder left by a killed
 * process is a sibling of the run roots, which the sweep of `nax run` removes
 * by age.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage } from "#src/infra/errors";
import { getSafeLogger } from "#src/infra/index";
import { runTmpRoot, sessionTmpDirUnder } from "#src/sandbox/index";

export const _sessionTmpCleanupDeps = {
  root: (name: string): string => runTmpRoot(name),
  remove: (path: string): Promise<void> => rm(path, { recursive: true, force: true }),
};

export interface SessionTmp {
  /** The write root the sandbox grants. */
  readonly root: string;
  /** Inside the root; exported to commands as `TMPDIR`. */
  readonly dir: string;
}

/** Part of every path, so two processes never share, and never remove, one folder. */
const PROCESS_TOKEN = randomBytes(8).toString("hex");

/** Open sessions per root: ids are the embedder's, and two live sessions may carry the same one. */
const holders = new Map<string, number>();
/** Roots kept past their session's close, removed when the process exits. */
const kept = new Set<string>();
let exitHooked = false;

/**
 * The folder of a session id in this process: a session that is closed and
 * reopened (a model switch in a chat) finds its files again. The id is hashed,
 * so it cannot choose the path and stays out of it.
 */
export function sessionTmpFor(sessionId: string): SessionTmp {
  const digest = createHash("sha256").update(`${PROCESS_TOKEN}:${sessionId}`).digest("hex").slice(0, 16);
  const root = _sessionTmpCleanupDeps.root(`session-${digest}`);
  return { root, dir: sessionTmpDirUnder(root, "s") };
}

export function holdSessionTmp(tmp: SessionTmp): void {
  holders.set(tmp.root, (holders.get(tmp.root) ?? 0) + 1);
}

/**
 * Give the folder up; the last holder removes it, or leaves it to the process
 * exit. Best effort: a temp folder must never fail a close or hide why an open
 * failed.
 */
export async function releaseSessionTmp(tmp: SessionTmp, keepUntilExit: boolean): Promise<void> {
  if (keepUntilExit) {
    kept.add(tmp.root);
    hookExit();
  }
  const left = (holders.get(tmp.root) ?? 1) - 1;
  if (left > 0) {
    holders.set(tmp.root, left);
    return;
  }
  holders.delete(tmp.root);
  if (kept.has(tmp.root)) return;
  try {
    await removeTree(tmp.root);
  } catch (err) {
    getSafeLogger()?.warn("sandbox", "Could not remove the session temp folder", {
      path: tmp.root,
      error: errorMessage(err),
    });
  }
}

/** Removes every kept folder at once; the exit handler, which can only do synchronous work. */
export function removeSessionTmpFoldersNow(): void {
  for (const root of kept) {
    try {
      makeWritable(root);
      rmSync(root, { recursive: true, force: true });
    } catch {
      // The process is ending: what stays is removed by the sweep of a later nax run.
    }
  }
  kept.clear();
}

function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.once("exit", removeSessionTmpFoldersNow);
}

/** A read-only folder, such as a Go module cache, refuses the first attempt. */
async function removeTree(root: string): Promise<void> {
  try {
    await _sessionTmpCleanupDeps.remove(root);
  } catch {
    makeWritable(root);
    await _sessionTmpCleanupDeps.remove(root);
  }
}

/** Real folders only: a link is never followed, so nothing outside the root changes. */
function makeWritable(path: string): void {
  try {
    const stats = lstatSync(path);
    if (!stats.isDirectory()) return;
    if ((stats.mode & 0o700) !== 0o700) chmodSync(path, stats.mode | 0o700);
    for (const entry of readdirSync(path)) makeWritable(join(path, entry));
  } catch {
    // Gone or not ours; the removal that follows reports what matters.
  }
}
