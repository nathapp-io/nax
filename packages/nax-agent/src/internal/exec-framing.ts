import type { ArgvExecResult } from "./argv-exec.ts";

export const SANDBOX_CHECK_GUIDANCE =
  "Keep NAX_SANDBOXED intact. Prefer declared commands for host-dependent checks. Report missing infrastructure and skipped tests instead of starting replacement services.";

export function cleanupFields(result?: Pick<ArgvExecResult, "processCleanup">) {
  return result?.processCleanup ? { processCleanup: result.processCleanup } : {};
}

/**
 * Frame a finished spawn result the way the model expects to see it: an
 * aborted call opens with the cancellation line, an orphansKilled call appends
 * the `[nax]` footer, a timed-out call reports the deadline, and everything
 * else gets `exit N\nstdout\nstderr` (US-001 AC14/AC15).
 *
 * One function shared by the `Bash` tool and `RunCommand` (Exec) so the two
 * ladders a model reads interchangeably cannot drift — the deadline label is
 * the only difference between the call sites, so it is a parameter.
 */
export function formatExecBody(launched: ArgvExecResult, timeoutMs: number): string {
  if (launched.aborted === true) {
    return `Cancelled: the turn ended while this command was running.\nexit ${launched.exitCode}\n${launched.stdout}\n${launched.stderr}`;
  }
  if (launched.processCleanup && "failed" in launched.processCleanup) {
    return `exit ${launched.exitCode}\n${launched.stdout}\n${launched.stderr}\n[nax] background cleanup failed. Processes may still be running.`;
  }
  if (launched.orphansKilled === true) {
    return `exit ${launched.exitCode}\n${launched.stdout}\n${launched.stderr}\n[nax] sent termination signals to background processes left by the command`;
  }
  if (launched.timedOut) {
    return `timed out after ${timeoutMs}ms`;
  }
  return `exit ${launched.exitCode}\n${launched.stdout}\n${launched.stderr}`;
}
