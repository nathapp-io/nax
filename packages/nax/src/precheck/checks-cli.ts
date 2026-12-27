/**
 * CLI availability precheck implementations
 */

import { NATIVE_AGENT } from "@nathapp/nax-agent";
import { localCommandTimeoutMs, type RunCappedResult, runCapped } from "@/quality";
import { spawn } from "@/utils/bun-deps";
import { resolveDefaultAgent } from "../agents";
import type { PrecheckConfig } from "../config/selectors";
import type { Check } from "./types";

/** Dependency injection for testability */
export const _checkCliDeps = {
  spawn,
};

/** `<binary> --version` under the local-command cap: a wedged wrapper must not hold the precheck (#3255). */
function probeVersion(binary: string): Promise<RunCappedResult> {
  return runCapped([binary, "--version"], {
    timeoutMs: localCommandTimeoutMs(),
    label: "precheck",
    untilExit: true,
    // nax-git-env-allow: not git: agent CLI --version probe
    spawn: (cmd, opts) => _checkCliDeps.spawn(cmd, opts),
  });
}

/** Check if Claude CLI is available. Uses: claude --version */
export async function checkClaudeCLI(): Promise<Check> {
  try {
    const { exitCode, timedOut } = await probeVersion("claude");
    const passed = exitCode === 0;

    return {
      name: "claude-cli-available",
      tier: "blocker",
      passed,
      message: passed
        ? "Claude CLI is available"
        : timedOut
          ? "Claude CLI did not answer `claude --version` in time"
          : "Claude CLI not found. Install from https://claude.ai/download",
    };
  } catch {
    return {
      name: "claude-cli-available",
      tier: "blocker",
      passed: false,
      message: "Claude CLI not found in PATH. Install from https://claude.ai/download",
    };
  }
}

/** Check if configured agent binary is available. Reads agent from config (default: native).
 * Supports: claude, codex, opencode, gemini, aider; native needs no binary. */
export async function checkAgentCLI(config: PrecheckConfig): Promise<Check> {
  // MED-03: config.execution.agent doesn't exist in ExecutionConfigSchema —
  // this always read undefined and silently fell back to "claude", greenlighting
  // runs whose real default agent (config.agent.default) was missing, and
  // falsely blocking when claude wasn't installed but the configured agent was.
  const agent = resolveDefaultAgent(config);

  // The native agent runs in-process over nax-ai (ADR-027): there is no binary
  // to probe, and spawning `native --version` would block every default run.
  // Its model ids are checked by checkModelResolution and its providers'
  // credentials by native-credentials (also enforced at run start by setupRun).
  if (agent === NATIVE_AGENT) {
    return {
      name: "agent-cli-available",
      tier: "blocker",
      passed: true,
      message: "native agent runs in-process; no CLI binary required",
    };
  }

  try {
    const { exitCode, timedOut } = await probeVersion(agent);
    const passed = exitCode === 0;

    return {
      name: "agent-cli-available",
      tier: "blocker",
      passed,
      message: passed
        ? `${agent} CLI is available`
        : timedOut
          ? `${agent} CLI did not answer \`${agent} --version\` in time`
          : `${agent} CLI not found. Install the ${agent} binary.`,
    };
  } catch {
    return {
      name: "agent-cli-available",
      tier: "blocker",
      passed: false,
      message: `${agent} CLI not found in PATH. Install the ${agent} binary.`,
    };
  }
}
