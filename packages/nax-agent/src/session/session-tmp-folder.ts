/**
 * nax#3262: the temp folder of one facade session. `nax run` confines temp
 * writes to its run root; a session opened through `createAgentSession` has no
 * run, so it gets a root of its own under the same parent. A folder left by a
 * killed process is a sibling of the run roots, which the sweep of `nax run`
 * removes by age.
 */
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { errorMessage } from "#src/infra/errors";
import { getSafeLogger } from "#src/infra/index";
import { runTmpRoot, sessionTmpDirUnder } from "#src/sandbox/index";

export const _sessionTmpCleanupDeps = {
  remove: (path: string): Promise<void> => rm(path, { recursive: true, force: true }),
};

export interface SessionTmp {
  /** The write root the sandbox grants. */
  readonly root: string;
  /** Inside the root; exported to commands as `TMPDIR`. */
  readonly dir: string;
}

/**
 * The same folder for the same session id, so a resumed chat finds the path its
 * history names. The id is hashed: ids are the embedder's text, and two that
 * differ only in replaced characters must not share a folder.
 */
export function sessionTmpFor(sessionId: string): SessionTmp {
  const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
  const root = runTmpRoot(`session-${digest}`);
  return { root, dir: sessionTmpDirUnder(root, "s") };
}

/** Best effort: a temp folder must never fail a close or hide why an open failed. */
export async function removeSessionTmp(tmp: SessionTmp): Promise<void> {
  try {
    await _sessionTmpCleanupDeps.remove(tmp.root);
  } catch (err) {
    getSafeLogger()?.warn("sandbox", "Could not remove the session temp folder", {
      path: tmp.root,
      error: errorMessage(err),
    });
  }
}
