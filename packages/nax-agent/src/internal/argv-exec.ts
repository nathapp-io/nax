/**
 * Run an argv with no shell, a deadline, and a process-group kill.
 *
 * Extracted from worktree/dependencies.ts so its two callers cannot drift.
 * The three behaviours here were each a defect once and must not be rewritten
 * from scratch: MEM-4 (a postinstall grandchild survived proc.kill() and kept
 * running against a deleted worktree), BUG-13 (a hung install had no deadline),
 * and the concurrent drain (a child that fills a pipe buffer never reaches
 * `exited`, defeating the timeout).
 *
 * US-001 adds three more invariants on the same shape:
 * - `signal?: AbortSignal` aborts the process group and reports `aborted`.
 * - An already-aborted signal never spawns and resolves with exitCode -1.
 * - After exit, bound the output drain and clean up the detached group even
 *   when descendants redirected both streams (#3171).
 */
import { setTimeout as delay } from "node:timers/promises";
import { runtimeSpawn } from "#src/runtime/index";
import { killProcessGroup, sweepKilledGroup } from "./process-kill.ts";

export interface RunArgvOptions {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly stripEnvVars?: readonly string[];
  /**
   * Overlay applied on top of process.env, after stripping.
   *
   * Yarn 2+ has no --ignore-scripts option and honours the enableScripts
   * setting instead, overridable per invocation by YARN_ENABLE_SCRIPTS. So the
   * no-scripts mechanism is a flag for some managers and an environment
   * variable for others, and both must be nax-supplied.
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * When aborted, the process group is SIGKILLed, both readers are cancelled
   * and the result resolves with `aborted: true`. US-001.
   */
  readonly signal?: AbortSignal;
  /** Abort to remove only the deadline, without cancelling the command. */
  readonly releaseDeadline?: AbortSignal;
  /** Observes every read chunk before capture; observer exceptions are ignored. */
  readonly onOutput?: (stream: "stdout" | "stderr", chunk: Uint8Array) => void;
  /**
   * Called synchronously once, right after the child has been spawned. A throw is
   * swallowed: an observer of the spawn must never fail the command it observes.
   */
  readonly onSpawn?: () => void;
}

export interface ArgvExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** True when an abort killed the process group. Always set by runArgv. */
  readonly aborted?: boolean;
  /** Whether cleanup signalled remaining group members after command exit. */
  readonly orphansKilled?: boolean;
  readonly processCleanup?:
    | { readonly pgid: number; readonly signal: "SIGTERM" | "SIGKILL" }
    | { readonly pgid: number; readonly failed: true };
}

/**
 * Time, in milliseconds, the readers are allowed to drain after `exited`
 * before runArgv cancels outstanding reads. US-001.
 * Injectable for tests; not exposed as user configuration.
 */
export const DRAIN_GRACE_MS = 500;

/**
 * Most bytes of ONE stream runArgv keeps in memory: its first half and its last half, with the
 * middle replaced by a marker naming how much was dropped. Callers cap what they show far below
 * this (Bash at READ_CEILING, 2 MB), so it bounds the work rather than the answer: before it, a
 * `yes` or a looping test runner was buffered whole for up to the timeout and could exhaust the
 * orchestrator's memory. The stream is still read to EOF, so the child never blocks or takes a
 * SIGPIPE on a full pipe; the tail survives because that is where a failure's error usually is.
 */
const STREAM_CAPTURE_BYTES = 8_000_000;

/** Injectable seam, mirroring _worktreeDependencyDeps. */
export const _argvExecDeps = {
  spawn: runtimeSpawn,
  killProcessGroup,
  /**
   * US-004: the host platform, read only to decide how a stripped environment
   * name is matched — case-insensitively on Windows, exactly everywhere else.
   */
  platform: (): NodeJS.Platform => process.platform,
  /**
   * The post-exit drain grace (US-001). A real test can shrink it to keep the
   * "background process holding the pipe" case under a second; production
   * stays at the DRAIN_GRACE_MS constant.
   */
  drainGraceMs: DRAIN_GRACE_MS,
  /** Per-stream capture cap (STREAM_CAPTURE_BYTES); a test shrinks it to exercise the cut. */
  streamCaptureBytes: STREAM_CAPTURE_BYTES,
  /**
   * Injectable timer pair — lets the BUG-13 "hung install" test drive the
   * timeout off a virtual clock instead of waiting the full 1s schema minimum.
   * Mirrors `_heartbeatDeps` / `_idleWatchdogDeps` / `_authDeps`.
   *
   * @internal
   */
  setTimeout: ((fn: () => void, ms: number) => setTimeout(fn, ms)) as (fn: () => void, ms: number) => unknown,
  clearTimeout: ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>)) as (id: unknown) => void,
};

/**
 * Remove every entry of `env` that names `name`.
 *
 * Windows environment names are case-insensitive, so `Api_Key` is the same
 * variable as `API_KEY` there and an exact-key delete would leave it behind.
 * Every other platform matches the name exactly.
 */
function stripEnvName(env: Record<string, string | undefined>, name: string): void {
  if (_argvExecDeps.platform() !== "win32") {
    delete env[name];
    return;
  }
  const wanted = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === wanted) delete env[key];
  }
}

/**
 * Build the child's env only when the caller actually asked for stripping or
 * an overlay. Leaving it `undefined` otherwise means `Bun.spawn` inherits
 * `process.env` on its own, which is both the cheaper path and what every
 * caller without those options already relied on before this seam existed.
 */
function buildEnv(options: RunArgvOptions): Record<string, string | undefined> | undefined {
  const hasStrip = (options.stripEnvVars?.length ?? 0) > 0;
  const hasOverlay = options.env !== undefined && Object.keys(options.env).length > 0;
  if (!hasStrip && !hasOverlay) return undefined;

  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of options.stripEnvVars ?? []) stripEnvName(env, name);
  for (const [key, value] of Object.entries(options.env ?? {})) defineEnvEntry(env, key, value);
  return env;
}

/**
 * Set one child environment entry as an OWN data property. `Object.assign`
 * would invoke the inherited `Object.prototype.__proto__` setter for a
 * variable actually named `__proto__`, dropping the entry instead of handing
 * the value to the child.
 */
function defineEnvEntry(env: Record<string, string | undefined>, key: string, value: string | undefined): void {
  Object.defineProperty(env, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

interface StreamDrain {
  text: string;
  closed: boolean;
}

/**
 * Read a ReadableStream<Uint8Array> to EOF, accumulating text. Resolves when
 * the stream closes (done). The caller races this against a wall-clock
 * deadline to detect an open-after-exit pipe (the `&`ed background case).
 *
 * `Response.text()` doesn't honour a deadline, so the reader is its own
 * function (US-001 "Read stdout and stderr incrementally/concurrently").
 *
 * When `signal` aborts, the reader is cancelled so the pending `read()`
 * resolves with `{done: true}`. The caller uses this to bound settlement
 * after a process-group kill: a child that ignores the kill cannot pin
 * runArgv forever on its still-open pipe.
 */
async function drainToEof(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  onChunk?: (chunk: Uint8Array) => void,
): Promise<StreamDrain> {
  const reader = stream.getReader();
  const capture = new BoundedCapture(_argvExecDeps.streamCaptureBytes);
  const onAbort = (): void => {
    // Closing the stream forces the in-flight `read()` below to resolve with
    // `{done: true}`; any bytes already captured stay in `capture`.
    reader.cancel().catch(() => {
      // Cancelling after the pipe already closed is a no-op race; ignore.
    });
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done === true) break;
      if (value !== undefined) {
        try {
          // Copy even Buffer-backed chunks: observers must not mutate captured bytes.
          onChunk?.(Uint8Array.from(value));
        } catch {
          // Observers are best-effort: never let one truncate capture or stop draining.
        }
        capture.push(value);
      }
    }
  } catch {
    // Stream cancelled by SIGKILL on the process group; the partial text
    // is still in `capture`, so resolve with what it holds and let the caller
    // decide.
  }
  if (signal !== undefined) signal.removeEventListener("abort", onAbort);
  try {
    reader.releaseLock();
  } catch {
    // Already released; nothing to do.
  }
  return { text: capture.text(), closed: true };
}

/**
 * Keeps the first and the last `maxBytes / 2` bytes of a stream and counts what falls between
 * (STREAM_CAPTURE_BYTES). The head is decoded as it arrives; the tail is kept as bytes, trimmed from
 * the front, and decoded once at the end from a codepoint boundary.
 */
class BoundedCapture {
  private readonly half: number;
  private readonly decoder = new TextDecoder();
  private head = "";
  private headBytes = 0;
  private tail: Uint8Array[] = [];
  private tailBytes = 0;
  private omitted = 0;

  constructor(maxBytes: number) {
    this.half = Math.max(1, Math.floor(maxBytes / 2));
  }

  push(chunk: Uint8Array): void {
    let rest = chunk;
    if (this.headBytes < this.half) {
      const take = Math.min(this.half - this.headBytes, rest.length);
      this.head += this.decoder.decode(rest.subarray(0, take), { stream: true });
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    this.tail.push(rest);
    this.tailBytes += rest.length;
    while (this.tailBytes > this.half) {
      const first = this.tail[0] as Uint8Array;
      const excess = this.tailBytes - this.half;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
        this.omitted += first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailBytes -= excess;
        this.omitted += excess;
      }
    }
  }

  text(): string {
    const tail = Buffer.concat(this.tail);
    if (this.omitted === 0) return this.head + this.decoder.decode(tail);
    // The cut can land inside a codepoint: skip its continuation bytes so the tail opens cleanly.
    let start = 0;
    while (start < tail.length && ((tail[start] as number) & 0xc0) === 0x80) start += 1;
    const head = this.head + this.decoder.decode();
    const marker = `\n[... ${this.omitted + start} bytes of output omitted ...]\n`;
    return head + marker + new TextDecoder().decode(tail.subarray(start));
  }
}

/** The deadline is releasable independently of command cancellation and drain grace. */
function armDeadline(options: RunArgvOptions, onTimeout: () => void): () => void {
  let timerId: unknown;
  const release = (): void => {
    if (timerId !== undefined) _argvExecDeps.clearTimeout(timerId);
    timerId = undefined;
  };
  if (options.releaseDeadline?.aborted !== true) {
    // A cancellable timer: releaseDeadline and settlement both clear it mid-flight.
    timerId = _argvExecDeps.setTimeout(onTimeout, options.timeoutMs);
    options.releaseDeadline?.addEventListener("abort", release, { once: true });
  }
  return () => {
    release();
    options.releaseDeadline?.removeEventListener("abort", release);
  };
}

// The leader has exited. Never fall back to its potentially reused bare pid.
// EOF tells us nothing about descendants that redirected their output.
async function cleanupGroup(pgid: number): Promise<ArgvExecResult["processCleanup"]> {
  const groupOnly = { singleProcessFallback: false, throwOnGroupError: true };
  const send = _argvExecDeps.killProcessGroup;
  try {
    if (!send(pgid, 0, groupOnly) || !send(pgid, "SIGTERM", groupOnly)) return undefined;
    await delay(150);
    const forced = send(pgid, "SIGKILL", groupOnly);
    return { pgid, signal: forced ? "SIGKILL" : "SIGTERM" };
  } catch {
    // Preserve the shell result and report the failed cleanup separately.
    return { pgid, failed: true };
  }
}

export async function runArgv(options: RunArgvOptions): Promise<ArgvExecResult> {
  const signal = options.signal;
  // Already-aborted signal: never spawn. The caller gets `aborted: true` with
  // a sentinel exitCode so a misread of the field can't masquerade as a real
  // process completing (US-001 AC7).
  if (signal?.aborted === true) {
    return { exitCode: -1, stdout: "", stderr: "", timedOut: false, aborted: true, orphansKilled: false };
  }

  const env = buildEnv(options);

  // nax-git-env-allow: generic argv executor; caller-supplied argv, not routed through gitSpawnEnv
  const proc = _argvExecDeps.spawn([...options.argv], {
    cwd: options.cwd,
    stdout: "pipe",
    stderr: "pipe",
    ...(env !== undefined ? { env } : {}),
    // MEM-4: setsid() makes this pid the process-group id, so a group kill
    // reaches grandchildren (a package manager's postinstall) rather than only
    // the direct child.
    detached: true,
  });

  try {
    options.onSpawn?.();
  } catch {
    // Observer only; see RunArgvOptions.onSpawn.
  }

  let timedOut = false;
  let aborted = false;
  let leaderExited = false;

  const killGroup = (): void => {
    _argvExecDeps.killProcessGroup(proc.pid, "SIGKILL", { singleProcessFallback: !leaderExited });
  };

  const stdoutController = new AbortController();
  const stderrController = new AbortController();
  const stopReaders = (): void => {
    stdoutController.abort();
    stderrController.abort();
  };

  // BUG-13: unlike every git call (routed through gitWithTimeout), a spawn
  // with no deadline can block its caller forever on a hung install
  // (registry/NFS stall).
  const clearDeadline = armDeadline(options, () => {
    timedOut = true;
    // MEM-4: proc.kill() reaches only the direct child, orphaning postinstall
    // grandchildren. killProcessGroup(pid, "SIGKILL") kills the whole group
    // (negative pid), falling back to the single process on ESRCH.
    killGroup();
    stopReaders();
  });

  // US-001: an abort races the timeout. One listener, removed on every settle
  // path so a never-aborted signal never leaks a registration (AC10).
  const onAbort = (): void => {
    aborted = true;
    killGroup();
    stopReaders();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  // Read stdout/stderr concurrently with the exit wait — a process that
  // fills a pipe's OS buffer before being read would otherwise block on the
  // write and never reach `exited`, defeating the timeout's own SIGKILL.
  // Each reader has its own controller so a still-pending one can be forced
  // to settle (via reader.cancel()) after we kill the process group. US-001
  // requires that settlement stay bounded even when a background process
  // inherits the pipe and ignores the SIGKILL.
  let result: ArgvExecResult;
  try {
    const stdoutPromise = drainToEof(proc.stdout, stdoutController.signal, options.onOutput?.bind(undefined, "stdout"));
    const stderrPromise = drainToEof(proc.stderr, stderrController.signal, options.onOutput?.bind(undefined, "stderr"));
    const exitCode = await proc.exited;
    leaderExited = true;

    // Post-exit drain grace. After exit, the streams MUST close — they were
    // owned by the shell, which is now dead. Background processes that
    // inherited the pipe (the `&` case) keep it open: that's the orphan.
    const graceMs = _argvExecDeps.drainGraceMs;
    // Cleared on every settle path: a successful command whose readers close
    // before the grace elapses would otherwise leave a pending timer whose
    // callback fires 500ms later and resolves an orphaned promise. Under load
    // the leaked registrations accumulate in the timer wheel for nothing.
    let graceTimerId: unknown;
    const gracePromise = new Promise<"expired">((resolve) => {
      graceTimerId = _argvExecDeps.setTimeout(() => resolve("expired"), graceMs);
    });
    const stdoutSettled = await Promise.race([
      stdoutPromise,
      gracePromise.then((): StreamDrain | "expired" => "expired"),
    ]);
    const stderrSettled = await Promise.race([
      stderrPromise,
      gracePromise.then((): StreamDrain | "expired" => "expired"),
    ]);
    if (graceTimerId !== undefined) _argvExecDeps.clearTimeout(graceTimerId);

    const stdoutClosed = stdoutSettled !== "expired";
    const stderrClosed = stderrSettled !== "expired";

    if (!stdoutClosed) stdoutController.abort();
    if (!stderrClosed) stderrController.abort();

    // Always await the readers to harvest whatever they captured.
    const stdoutFinal = stdoutClosed ? (stdoutSettled as StreamDrain) : await stdoutPromise;
    const stderrFinal = stderrClosed ? (stderrSettled as StreamDrain) : await stderrPromise;

    result = { exitCode, stdout: stdoutFinal.text, stderr: stderrFinal.text, timedOut, aborted };
  } finally {
    clearDeadline();
    signal?.removeEventListener("abort", onAbort);
  }

  // Cleanup time belongs to the runtime, outside the command deadline.
  const killed = aborted || timedOut;
  if (killed) await sweepKilledGroup(proc.pid, _argvExecDeps.killProcessGroup);
  const processCleanup = killed ? undefined : await cleanupGroup(proc.pid);
  return {
    ...result,
    orphansKilled: processCleanup !== undefined && "signal" in processCleanup,
    ...(processCleanup && { processCleanup }),
  };
}
