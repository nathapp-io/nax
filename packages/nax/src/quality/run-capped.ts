/**
 * One subprocess under a wall-clock cap (#3252, #3255): the default way for nax
 * to run a command to completion. A wedged command must not hold a run past its
 * timeout, so its group gets SIGTERM, then SIGKILL after a grace period, and
 * output that never reaches EOF is abandoned.
 */

import { killProcessGroup } from "@nathapp/nax-agent/internal";
import { type CommandLifecycleDeps, reapSurvivingGroup } from "./runner-lifecycle";

/** Injectable seam; each value is read at call time. */
export const _runCappedDeps = {
  killProcessGroup,
  /** Grace between SIGTERM and SIGKILL. */
  killGraceMs: 5_000,
  /** How long output may keep draining once a timed-out command has been stopped. */
  drainMs: 2_000,
  /** Cap for a quick local command: a `git` read, a `--version` probe, `df`, `tar`. */
  localCommandMs: 60_000,
};

/** The cap for a quick local command, generous enough for `git status` on a cold, large repository. */
export function localCommandTimeoutMs(): number {
  return _runCappedDeps.localCommandMs;
}

/** What {@link runCapped} reads off a spawned process. */
export interface CappedProcess {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
}

export interface CappedSpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdout: "pipe";
  stderr: "pipe";
  detached: true;
}

export interface RunCappedOptions {
  readonly cwd?: string;
  /** The complete child environment; callers harden it for git. Absent inherits nax's own. */
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs: number;
  /**
   * Done when the command itself exits, even if something it started still holds
   * its output, which may then be cut short. For probes that read only the exit code.
   */
  readonly untilExit?: true;
  /** Names the caller in the timeout note, e.g. `forge`. */
  readonly label: string;
  /** The caller's injectable spawn; defaults to `Bun.spawn`. */
  readonly spawn?: (argv: string[], opts: CappedSpawnOptions) => CappedProcess;
}

export interface RunCappedResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Present only when the command was stopped at the cap. */
  timedOut?: true;
}

interface Capture {
  /** Resolves at EOF, on a read error, or once cancelled; never rejects. */
  readonly done: Promise<void>;
  text(): string;
  cancel(): void;
}

/** Read a stream incrementally, so what arrived before a deadline is kept. */
function capture(stream: ReadableStream<Uint8Array>): Capture {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    try {
      for (;;) {
        const { done: eof, value } = await reader.read();
        if (eof) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      // A pipe broken by the kill ends the capture; what arrived before it is kept.
    }
    text += decoder.decode();
  })();
  return {
    done,
    text: () => text,
    cancel: () => {
      reader.cancel().catch(() => {});
    },
  };
}

/** Groups of commands in flight. They are detached, so nax's own exit would not end them. */
const inFlight = new Set<number>();
let exitHookInstalled = false;

function trackUntilExit(pid: number): void {
  inFlight.add(pid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Ctrl-C ends a run through process.exit; an exit listener may only do synchronous work.
  process.on("exit", () => {
    for (const group of inFlight) _runCappedDeps.killProcessGroup(group, "SIGTERM", { singleProcessFallback: false });
  });
}

/** Whether `work` settled within `ms`; the timer never outlives the call. */
async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * SIGTERM first, so a command that exits cleanly on it is still told apart from
 * a real success (the 124 substitution in {@link runCapped}). The leader gets
 * the grace period, then whatever is left of its group does. The bare-pid
 * fallback is used only while the leader is known to be running. Returns whether
 * the leader exited.
 */
async function stopGroup(pid: number, exited: Promise<number>, hasExited: () => boolean): Promise<boolean> {
  const { killProcessGroup: send, killGraceMs } = _runCappedDeps;
  send(pid, "SIGTERM", { singleProcessFallback: !hasExited() });
  if (!(await settledWithin(exited, killGraceMs))) {
    send(pid, "SIGKILL", { singleProcessFallback: !hasExited() });
    // Even SIGKILL cannot end a process stuck in the kernel, e.g. on a dead network mount.
    if (!(await settledWithin(exited, killGraceMs))) return false;
  }
  const lifecycle: CommandLifecycleDeps = {
    killProcessGroup: send,
    // setTimeout, not Bun.sleep: the reap polls the group on a cancellable timer.
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  await reapSurvivingGroup(lifecycle, { pid, gracePeriodMs: killGraceMs });
  return true;
}

// spawn-deadline: runCapped is the bound
// nax-git-env-allow: git callers pass gitSpawnEnv and hardenedGitArgv
const defaultSpawn = (argv: string[], opts: CappedSpawnOptions): CappedProcess => Bun.spawn(argv, opts);

export async function runCapped(argv: string[], opts: RunCappedOptions): Promise<RunCappedResult> {
  // detached (ORPHAN-1): setsid() makes this pid the process-group leader, so the
  // group kills reach what the command started, not only the direct child.
  const spawn = opts.spawn ?? defaultSpawn;
  // spawn-deadline: runCapped is the bound
  // nax-git-env-allow: git callers pass gitSpawnEnv and hardenedGitArgv
  const proc = spawn(argv, {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    env: opts.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  trackUntilExit(proc.pid);
  let leaderExited = false;
  const exited = proc.exited.then((code) => {
    leaderExited = true;
    return code;
  });
  const stdout = capture(proc.stdout);
  const stderr = capture(proc.stderr);

  const finished = opts.untilExit ? exited : Promise.all([exited, stdout.done, stderr.done]);
  if (await settledWithin(finished, opts.timeoutMs)) {
    inFlight.delete(proc.pid);
    if (opts.untilExit) {
      stdout.cancel();
      stderr.cancel();
    }
    return { exitCode: await exited, stdout: stdout.text(), stderr: stderr.text() };
  }

  const exitCode = (await stopGroup(proc.pid, exited, () => leaderExited)) ? await exited : 124;
  inFlight.delete(proc.pid);
  // A process that left the group can still hold the pipes; do not wait for it.
  await settledWithin(Promise.all([stdout.done, stderr.done]), _runCappedDeps.drainMs);
  stdout.cancel();
  stderr.cancel();
  return {
    exitCode: exitCode === 0 ? 124 : exitCode,
    stdout: stdout.text(),
    stderr: `${stderr.text()}\n[${opts.label}] command killed after ${opts.timeoutMs}ms timeout`,
    timedOut: true,
  };
}
