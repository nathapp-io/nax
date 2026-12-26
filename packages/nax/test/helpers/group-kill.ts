/**
 * A recording stub for `_gitDeps.killProcessGroup` (US-002, #2900).
 *
 * `makeSpawnResult` reports pid 4242 for every fake process unless told
 * otherwise, so a test that fakes `_gitDeps.spawn` and reaches gitWithTimeout's
 * kill path would send a real SIGKILL to process group 4242 on the machine
 * running the tests. Assigning this stub keeps the signal inside the test
 * process and records what would have been sent:
 *
 * ```ts
 * const groupKill = makeGroupKillRecorder();
 * _gitDeps.killProcessGroup = groupKill.killProcessGroup;
 * // ...drive a hung fake spawn...
 * expect(groupKill.calls).toEqual([{ pid: FAKE_PID, signal: "SIGKILL", singleProcessFallback: false }]);
 * ```
 */
import type { _gitDeps } from "@nathapp/nax-agent/internal";

/** One recorded `killProcessGroup` call. */
export interface GroupKillCall {
  pid: number;
  signal: string | number;
  singleProcessFallback: boolean | undefined;
}

export interface GroupKillRecorder {
  /** Assign to `_gitDeps.killProcessGroup`; every call is recorded and reported as sent. */
  killProcessGroup: typeof _gitDeps.killProcessGroup;
  /** Every call, in order. */
  calls: GroupKillCall[];
  /** The pid of each call, in order — the shape most assertions want. */
  pids: () => number[];
  /** How many signals were recorded. */
  count: () => number;
}

/** Build a fresh recorder. Not installed anywhere — the test assigns it. */
export function makeGroupKillRecorder(): GroupKillRecorder {
  const calls: GroupKillCall[] = [];
  return {
    killProcessGroup: (pid, signal, opts) => {
      // Signal 0 only probes for survivors: report an empty group and record real kills alone.
      if (signal === 0) return false;
      calls.push({ pid, signal, singleProcessFallback: opts?.singleProcessFallback });
      return true;
    },
    calls,
    pids: () => calls.map((call) => call.pid),
    count: () => calls.length,
  };
}

/** The signature the group-signal seams share (`_gitDeps`, `_qualityRunnerDeps`). */
type GroupKill = typeof _gitDeps.killProcessGroup;

/**
 * Wrap a `killProcessGroup` so the signal-0 liveness probe always reports an
 * empty group, and every real signal still goes to `inner` (#3184).
 *
 * The quality runner probes a command's process group when its leader exits.
 * A test that fakes the spawn hands it a made-up pid (4242 by default), and a
 * real probe of that pid could find an unrelated group on the machine running
 * the tests — which the runner would then SIGTERM. Install this in a file-level
 * `beforeEach` of any file that fakes `_qualityRunnerDeps.spawn` without
 * replacing the seam itself:
 *
 * ```ts
 * const realGroupKill = _qualityRunnerDeps.killProcessGroup;
 * beforeEach(() => {
 *   _qualityRunnerDeps.killProcessGroup = withEmptyGroupProbe(realGroupKill);
 * });
 * afterEach(() => {
 *   _qualityRunnerDeps.killProcessGroup = realGroupKill;
 * });
 * ```
 */
export function withEmptyGroupProbe(inner: GroupKill): GroupKill {
  return (pid, signal, opts) => (signal === 0 ? false : inner(pid, signal, opts));
}
