/**
 * Process Group Kill Utility
 *
 * Shared helper for killing process groups, preventing orphaned child processes.
 * Uses process.kill(-pid, signal) to kill the entire process group.
 */
import { setTimeout as delay } from "node:timers/promises";

/**
 * Kill a process group by PID, falling back to single process if group kill fails.
 *
 * Process groups are spawned with the negative PID. This function:
 * 1. Attempts to kill the entire process group (negative PID)
 * 2. Falls back to killing the single process if group kill fails
 *
 * @param pid - Process ID (positive, not negative)
 * @param signal - Signal to send (SIGTERM, SIGKILL, etc.); `0` probes whether the group still has a member
 * @param opts - `singleProcessFallback: false` skips step 2. Pass it once the group leader is known to have
 *   exited: the bare pid may have been reused by an unrelated process by then.
 *   Set `throwOnGroupError` to distinguish a refused signal from success.
 * @returns false for a missing target. By default other group errors conservatively count as live.
 *
 * @example
 * ```ts
 * if (killProcessGroup(proc.pid, "SIGTERM")) {
 *   console.log("Process group killed");
 * } else {
 *   console.log("Process already exited");
 * }
 * ```
 */
export function killProcessGroup(
  pid: number,
  signal: NodeJS.Signals | number,
  opts: { readonly singleProcessFallback?: boolean; readonly throwOnGroupError?: boolean } = {},
): boolean {
  // A pid that is not a real child reaches other processes: 0 is our own group,
  // 1 (as -1) is every process we may signal, and a negative pid is init or a
  // foreign group. A spawn that failed has no pid, so refuse rather than signal.
  if (!Number.isInteger(pid) || pid <= 1) return false;
  // Try process group kill first (negative PID)
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    // ESRCH = no such process — process group doesn't exist, try single process
    if (err.code === "ESRCH") {
      if (opts.singleProcessFallback === false) return false;
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        // Process already exited
        return false;
      }
    }
    if (opts.throwOnGroupError) throw error;
    // Existing callers treat an inaccessible group as potentially live.
    return true;
  }
}

const SWEEP_PASSES = 5;
const SWEEP_PAUSE_MS = 10;

/**
 * Finish a group SIGKILL once the leader has exited (#3250). A child that was being forked while
 * the group was signalled can miss the kill and run on with no owner, so probe the group and
 * kill again until it is empty. Bounded, because a group that cannot be signalled counts as live.
 * Never falls back to the bare pid, which may have been reused by then.
 */
export async function sweepKilledGroup(pgid: number, send: typeof killProcessGroup = killProcessGroup): Promise<void> {
  const groupOnly = { singleProcessFallback: false };
  try {
    for (let pass = 0; pass < SWEEP_PASSES; pass += 1) {
      if (!send(pgid, 0, groupOnly)) return;
      send(pgid, "SIGKILL", groupOnly);
      await delay(SWEEP_PAUSE_MS);
    }
  } catch {
    // Best effort: the caller already has its aborted or timed-out result.
  }
}
