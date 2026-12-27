/**
 * Hook Runner
 *
 * Loads hooks.json and executes hooks at lifecycle events.
 */

import { join } from "node:path";
import { killProcessGroup } from "@nathapp/nax-agent/internal";
import { buildAllowedEnv } from "../agents/shared/env";
import { NaxError } from "../errors";
import { getLogger } from "../logger";
import { type CommandLifecycleDeps, reapSurvivingGroup } from "../quality";
import { assertTrusted } from "../trust";
import { createBoundedText } from "../utils/bounded-text";
import { parseCommandToArgv } from "../utils/command-argv";
import { loadJsonFile } from "../utils/json-file";
import type { HookContext, HookDef, HookEvent, HooksConfig } from "./types";

const DEFAULT_TIMEOUT = 5000;
const STREAM_DRAIN_TIMEOUT_MS = 2000;
/** Grace period after SIGTERM before escalating to SIGKILL for a hook that ignores it. */
const HOOK_KILL_GRACE_MS = 5000;

/** The timers and group signal {@link reapSurvivingGroup} drives, on the real clock. */
const HOOK_LIFECYCLE_DEPS: CommandLifecycleDeps = {
  killProcessGroup,
  // setTimeout, not Bun.sleep: the reap polls the group on a cancellable timer.
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Injectable seams for tests: how long output may keep draining after the hook
 * process exits or is killed, the kill grace period, and the process-group reap
 * run once it has exited.
 */
export const _hookRunnerDeps = {
  streamDrainTimeoutMs: STREAM_DRAIN_TIMEOUT_MS,
  /** Grace between SIGTERM and SIGKILL, for the hook and for whatever it left behind. */
  killGraceMs: HOOK_KILL_GRACE_MS,
  /** Stop whatever the hook left in its process group, however it ended (L74, #3252). */
  reapGroup: (pid: number): Promise<boolean> =>
    reapSurvivingGroup(HOOK_LIFECYCLE_DEPS, { pid, gracePeriodMs: _hookRunnerDeps.killGraceMs }),
};

/** A stream read incrementally, so what arrived before a deadline is kept. */
interface StreamCapture {
  /** Resolves at EOF (or on a read error). */
  done: Promise<void>;
  /** The bounded window's text: head, dropped marker and tail. */
  text: () => string;
  /** Stop reading; releases a pending read. */
  cancel: () => void;
}

function captureStream(stream: ReadableStream<Uint8Array>): StreamCapture {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const output = createBoundedText();
  const done = (async () => {
    try {
      for (;;) {
        const { done: eof, value } = await reader.read();
        if (eof) break;
        output.append(decoder.decode(value, { stream: true }));
      }
    } catch {
      // A read error ends the capture; what arrived before it is still returned.
    }
    output.append(decoder.decode());
  })();
  return {
    done,
    text: () => output.text(),
    cancel: () => {
      reader.cancel().catch(() => {});
    },
  };
}

/** Wait for EOF or the deadline, whichever is first; the caller reads `capture.text()` afterwards. */
async function waitForDrain(capture: StreamCapture, deadlineMs: number): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timeoutId = setTimeout(resolve, deadlineMs);
  });
  try {
    await Promise.race([capture.done, deadline]);
  } finally {
    clearTimeout(timeoutId);
  }
}

/** A plain JSON object: an object that is neither `null` nor an array. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalise whatever the global hooks file parsed to into a `HooksConfig`.
 *
 * `loadJsonFile` casts JSON without validating it, so a global file holding
 * only an `agent` section (or a bare array or string) reached `fireHook`
 * verbatim, where `config._global.hooks[event]` threw — before the project
 * branch, which skipped every project lifecycle hook for the run (M18).
 * Anything that is not a plain `hooks` map becomes `{}`; the rest of the
 * global object is kept, and a global file that is not an object at all
 * becomes `{ hooks: {} }`.
 */
function normalizeGlobalHooks(data: unknown): HooksConfig {
  if (!isPlainObject(data)) return { hooks: {} };
  const hooks = isPlainObject(data.hooks) ? data.hooks : {};
  return { ...data, hooks } as HooksConfig;
}

/** Extended hooks config that tracks global vs project hooks */
export interface LoadedHooksConfig extends HooksConfig {
  /** Global hooks (loaded from ~/.nax/hooks.json) */
  _global?: HooksConfig;
  /** Whether global hooks were skipped */
  _skipGlobal?: boolean;
}

/**
 * Load hooks config from global and project paths.
 *
 * Both global and project hooks are preserved independently (not merged).
 * The skipGlobal flag in project config disables global hook loading.
 *
 * @param projectDir - Project nax directory path
 * @param globalDir - Global nax directory path (optional)
 * @returns Merged hooks config with both global and project hooks
 */
export async function loadHooksConfig(projectDir: string, globalDir?: string): Promise<LoadedHooksConfig> {
  let globalHooks: HooksConfig = { hooks: {} };
  let projectHooks: HooksConfig = { hooks: {} };
  let skipGlobal = false;

  // Load project hooks first to check skipGlobal flag
  const projectPath = join(projectDir, "hooks.json");
  const projectData = await loadJsonFile<HooksConfig & { skipGlobal?: boolean }>(projectPath, "hooks");
  if (projectData) {
    projectHooks = projectData;
    // Check if project config has skipGlobal flag
    skipGlobal = projectData.skipGlobal ?? false;
  }

  // Load global hooks only if not skipped
  if (!skipGlobal && globalDir) {
    const globalPath = join(globalDir, "hooks.json");
    const globalData = await loadJsonFile<unknown>(globalPath, "hooks");
    if (globalData) {
      globalHooks = normalizeGlobalHooks(globalData);
    }
  }

  // Return project hooks as the main config, with global hooks stored separately
  return {
    ...projectHooks,
    _global: skipGlobal ? undefined : globalHooks,
    _skipGlobal: skipGlobal,
  };
}

/**
 * Escape environment variable values to prevent injection
 * @param value - Raw value to escape
 * @returns Escaped value safe for subprocess environment
 */
function escapeEnvValue(value: string): string {
  // Remove null bytes and newlines that could cause issues
  return value.replace(/\0/g, "").replace(/\n/g, " ").replace(/\r/g, "");
}

/**
 * Build environment variables from hook context
 * All values are escaped to prevent injection attacks
 */
function buildEnv(ctx: HookContext): Record<string, string> {
  const env: Record<string, string> = {
    NAX_EVENT: escapeEnvValue(ctx.event),
    NAX_FEATURE: escapeEnvValue(ctx.feature),
  };

  if (ctx.storyId) env.NAX_STORY_ID = escapeEnvValue(ctx.storyId);
  if (ctx.status) env.NAX_STATUS = escapeEnvValue(ctx.status);
  if (ctx.reason) env.NAX_REASON = escapeEnvValue(ctx.reason);
  if (ctx.cost !== undefined) env.NAX_COST = ctx.cost.toFixed(4);
  if (ctx.model) env.NAX_MODEL = escapeEnvValue(ctx.model);
  if (ctx.agent) env.NAX_AGENT = escapeEnvValue(ctx.agent);
  if (ctx.iteration !== undefined) env.NAX_ITERATION = String(ctx.iteration);
  if (ctx.pluginName) env.NAX_PLUGIN_NAME = escapeEnvValue(ctx.pluginName);
  if (ctx.actionName) env.NAX_ACTION_NAME = escapeEnvValue(ctx.actionName);
  if (ctx.url) env.NAX_RESULT_URL = escapeEnvValue(ctx.url);
  if (ctx.step) env.NAX_STEP = escapeEnvValue(ctx.step);
  if (ctx.ci) env.NAX_CI = escapeEnvValue(ctx.ci);

  return env;
}

/**
 * Detect shell operators that indicate shell interpolation
 * @param command - Command string to check
 * @returns true if shell operators detected
 */
export function hasShellOperators(command: string): boolean {
  // Check for common shell operators that require shell interpretation
  const shellOperators = /[|&;$`<>(){}]/;
  return shellOperators.test(command);
}

/**
 * Validate hook command for injection patterns
 * @param command - Command string to validate
 * @throws Error if obvious injection pattern detected
 */
export function validateHookCommand(command: string): void {
  // Reject commands with obvious injection patterns
  const dangerousPatterns = [
    /\$\([^)]*\)/, // Command substitution $(...) — bounded to avoid ReDoS
    /`[^`]*`/, // Backtick command substitution — bounded to avoid ReDoS
    /\|\s*bash/, // Piping to bash
    /\|\s*sh/, // Piping to sh
    /;\s*rm\s+-rf/, // Dangerous deletion
    /&&\s*rm\s+-rf/, // Dangerous deletion after success
    /\beval\s+/, // SEC-3 fix: eval command
    /curl\s+[^|]*\|\s*/, // SEC-3 fix: curl piping
    /python\s+-c/, // SEC-3 fix: python -c execution
  ];

  for (const pattern of dangerousPatterns) {
    if (pattern.test(command)) {
      throw new NaxError(`Hook command contains dangerous pattern: ${pattern.source}`, "HOOK_DANGEROUS_PATTERN", {
        stage: "hooks",
      });
    }
  }
}

export { parseCommandToArgv };

/**
 * Execute a single hook
 *
 * SECURITY WARNING: Hook commands are executed as subprocesses.
 * - Commands are parsed into argv arrays to avoid shell injection
 * - Shell operators (|, &&, ;, $, etc.) trigger a security warning
 * - Obvious injection patterns are rejected
 * - Environment variables are escaped
 * - Only configure hooks from trusted sources
 *
 * @param hookDef - Hook definition from config
 * @param ctx - Hook context with environment variables
 * @param workdir - Working directory for command execution
 * @returns Promise with success status and output
 */
export async function executeHook(
  hookDef: HookDef,
  ctx: HookContext,
  workdir: string,
): Promise<{ success: boolean; output: string }> {
  if (hookDef.enabled === false) {
    return { success: true, output: "(disabled)" };
  }

  // Validate command for injection patterns. ENH-45 (D-28): reword the
  // message — "Security validation failed" implied more than this
  // best-effort pattern list delivers. The argv-mode execution at
  // hasShellOperators() below is the real safety guarantee; this check
  // is a partial speed bump, not a security boundary. Treat it as such.
  try {
    validateHookCommand(hookDef.command);
  } catch (err) {
    return {
      success: false,
      output: `Hook command matched a known-risky pattern (best-effort lint — see argv-mode note below): ${err}`,
    };
  }

  // Warn if shell operators detected.
  // @design: hooks are spawned via Bun.spawn(argv) — no shell interpretation.
  // Operators like | ; & are passed as literal arguments, not metacharacters.
  // The warning exists to surface likely misconfiguration (e.g. user expecting
  // pipe behavior) rather than an active injection risk.
  const logger = getLogger();
  if (hasShellOperators(hookDef.command)) {
    logger.warn("hooks", "[SECURITY] Hook command contains shell operators", {
      command: hookDef.command,
      warning:
        "Hook runs in argv mode (no shell). Operators like | ; & are treated as literal arguments, not metacharacters. If you need shell features, wrap the hook in a shell script.",
    });
  }

  const timeout = hookDef.timeout ?? DEFAULT_TIMEOUT;
  const env = buildEnv(ctx);

  // Pass full context as JSON via stdin
  const contextJson = JSON.stringify(ctx);

  // Parse command to argv array (no shell interpolation)
  const argv = parseCommandToArgv(hookDef.command);
  if (argv.length === 0) {
    return { success: false, output: "Empty command" };
  }

  // detached: the hook leads its own process group, so the timeout's
  // killProcessGroup(-pid) reaches every process it started (quality/runner.ts does the same).
  // spawn-deadline: the hook's timeout, below
  // nax-git-env-allow: not git: hook argv (hooks.*.command)
  const proc = Bun.spawn(argv, {
    cwd: workdir,
    stdin: new Response(contextJson),
    stdout: "pipe",
    stderr: "pipe",
    env: buildAllowedEnv({ env }),
    detached: true,
  });

  // Timeout handling. A single SIGTERM is not a deadline — a hook that traps or
  // ignores it (or a daemon it spawned) leaves `proc.exited` unresolved forever,
  // hanging the run's completion phase indefinitely. Escalate to SIGKILL if the
  // process hasn't exited within the grace period.
  let timedOut = false;
  let killTimeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    killProcessGroup(proc.pid, "SIGTERM");
    killTimeoutId = setTimeout(() => killProcessGroup(proc.pid, "SIGKILL"), _hookRunnerDeps.killGraceMs);
  }, timeout);

  const stdoutCapture = captureStream(proc.stdout);
  const stderrCapture = captureStream(proc.stderr);
  const exitCode = await proc.exited;
  clearTimeout(timeoutId);
  clearTimeout(killTimeoutId);

  // The hook's exit does not end its process group: it is spawned `detached`, so
  // a background child it started keeps running (re-parented to pid 1) and still
  // holds the pipes the drain below reads. That includes a timed-out hook whose
  // child ignored the SIGTERM, since the hook's exit just cancelled the pending
  // SIGKILL. Reap before draining.
  await reapHookGroup(proc.pid);

  // Bounded on BOTH paths: a hook that exits 0 but left a background child (`notify &`, a daemon)
  // leaves that child holding the pipes, and the kill timer is already cleared, so an unbounded
  // drain would wait as long as the child lives and hang the run's completion. Output is read
  // incrementally, so whatever the hook wrote before the deadline is kept.
  await Promise.all([
    waitForDrain(stdoutCapture, _hookRunnerDeps.streamDrainTimeoutMs),
    waitForDrain(stderrCapture, _hookRunnerDeps.streamDrainTimeoutMs),
  ]);
  stdoutCapture.cancel();
  stderrCapture.cancel();
  const stdout = stdoutCapture.text();
  const stderr = stderrCapture.text();

  const output = (stdout + stderr).trim();

  // Check if process was killed by timeout
  if (timedOut) {
    return {
      success: false,
      output: `Hook timed out after ${timeout}ms`,
    };
  }

  return {
    success: exitCode === 0,
    output,
  };
}

/**
 * Stop whatever an exited or timed-out hook left in its process group (L74, #3252).
 *
 * Best effort by design: reaping a failed or already-empty group must not throw
 * and must not change the hook's own result.
 */
async function reapHookGroup(pid: number): Promise<void> {
  try {
    await _hookRunnerDeps.reapGroup(pid);
  } catch (err) {
    getLogger().warn("hooks", "Reaping the hook's process group failed", { pid, error: String(err) });
  }
}

/**
 * Fire a hook event for both global and project hooks.
 *
 * Both hooks fire independently - global failure doesn't block project hook.
 *
 * @param config - Loaded hooks config (contains both global and project hooks)
 * @param event - Hook event name
 * @param ctx - Hook context
 * @param workdir - Working directory
 */
export async function fireHook(
  config: LoadedHooksConfig,
  event: HookEvent,
  ctx: HookContext,
  workdir: string,
): Promise<void> {
  const logger = getLogger();

  // Fire global hook first (if present and not skipped)
  if (config._global && !config._skipGlobal) {
    // `hooks?.[event]`: defence for a LoadedHooksConfig built without the loader,
    // which normalises the global map (a malformed global file no longer throws,
    // and a caller-assembled config cannot throw here either).
    const globalHookDef = config._global.hooks?.[event];
    if (globalHookDef && globalHookDef.enabled !== false) {
      try {
        const result = await executeHook(globalHookDef, { ...ctx, event }, workdir);
        if (!result.success) {
          logger.warn("hooks", `Global hook ${event} failed`, { event, output: result.output });
        }
      } catch (err) {
        logger.warn("hooks", `Global hook ${event} error`, { event, error: String(err) });
      }
    }
  }

  // Fire project hook (independent of global hook result)
  const projectHookDef = config.hooks?.[event];
  if (projectHookDef && projectHookDef.enabled !== false) {
    // Trust backstop (US-005): a project hook is repository-controlled code.
    // Asserted outside the try below — executeHook failures are logged and
    // swallowed, and a trust refusal must propagate to the caller. The global
    // hook branch above is exempt (operator-machine controlled, not the repo).
    await assertTrusted(workdir, "hooks");
    try {
      const result = await executeHook(projectHookDef, { ...ctx, event }, workdir);
      if (!result.success) {
        logger.warn("hooks", `Project hook ${event} failed`, { event, output: result.output });
      }
    } catch (err) {
      logger.warn("hooks", `Project hook ${event} error`, { event, error: String(err) });
    }
  }
}
