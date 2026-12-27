/**
 * Agent version detection utilities
 *
 * Extracts version information from installed agent binaries
 * by running `<agent> --version` and parsing the output.
 */

import { getSafeLogger } from "@/logger";
import { typedSpawn } from "@/utils/bun-deps";
import { getAllAgents, getInstalledAgents } from "../registry";

/**
 * Information about an installed agent including its version
 */
export interface AgentVersionInfo {
  /** Agent name (e.g., "codex", "aider") */
  name: string;
  /** Human-readable display name */
  displayName: string;
  /** The binary the agent spawns — "" for adapterless agents (native). */
  binary: string;
  /** Agent version or null if not installed/unable to detect */
  version: string | null;
  /** Whether the agent binary is installed */
  installed: boolean;
}

/** Default deadline for `<agent> --version` — most binaries respond in <1s. */
const VERSION_DETECTION_TIMEOUT_MS = 5_000;

/**
 * Dependency injection for testability.
 *
 * `timeoutMs` is injectable (mirrors `_gitDeps.timeoutRetryGitTimeoutMs` in
 * `src/utils/git.ts`) so the hang-path test can assert the SIGKILL contract
 * with a short deadline instead of burning the full 5s production timeout
 * in wall-clock on every test run.
 */
export const _versionDetectionDeps = {
  spawn: typedSpawn,
  getInstalledAgents,
  getAllAgents,
  timeoutMs: VERSION_DETECTION_TIMEOUT_MS,
};

/**
 * Get version for a single agent binary
 *
 * Runs `<agent> --version` and extracts version string.
 * Returns null if agent not found or version detection fails.
 */
export async function getAgentVersion(binaryName: string): Promise<string | null> {
  let proc: ReturnType<typeof typedSpawn>;
  try {
    // spawn-deadline: killed by the timer below
    // nax-git-env-allow: not git: agent binary --version probe
    proc = _versionDetectionDeps.spawn([binaryName, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    // Bun.spawn throws ENOENT if binary not found
    return null;
  }

  // PERF-32: bound the wait. A wedged wrapper script (or a non-existent
  // binary masquerading as one on PATH) used to hang the multi-agent
  // health precheck indefinitely. Race proc.exited against a SIGKILL
  // deadline; on timeout, return null rather than block.
  type TimeoutResult = { kind: "timeout" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<TimeoutResult>((resolve) => {
    timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process may have already exited
      }
      resolve({ kind: "timeout" });
    }, _versionDetectionDeps.timeoutMs);
  });

  // Drain stderr concurrently — >64KB on stderr would otherwise deadlock
  // the pipe buffer even after exit. .catch handles a SIGKILLed process
  // erroring its pipes.
  const stderrPromise = new Response(proc.stderr).text().catch(() => "");
  const stdoutPromise = new Response(proc.stdout).text().catch(() => "");

  // The output is under the deadline too: a process the wrapper left behind can hold the pipes open (#3255).
  const exitPromise = Promise.all([proc.exited, stdoutPromise, stderrPromise]).then(([code, stdout, stderr]) => ({
    kind: "exit" as const,
    code,
    stdout,
    stderr,
  }));
  const result = await Promise.race([exitPromise, timeoutPromise]);
  clearTimeout(timer);

  if (result.kind === "timeout") {
    return null;
  }

  const exitCode = result.code;
  if (exitCode !== 0) {
    return null;
  }

  const { stdout, stderr } = result;
  // Surface stderr at debug level for diagnosability — a version-detection
  // failure that produces a non-empty stderr is otherwise silent.
  if (stderr.trim().length > 0) {
    getSafeLogger()?.debug("version-detection", `${binaryName} --version stderr`, {
      binaryName,
      stderr: stderr.trim(),
    });
  }

  const versionLine = stdout.trim().split("\n")[0];

  // Extract version from common formats:
  // "tool version 1.2.3"
  // "v1.2.3"
  // "1.2.3"
  const versionMatch = versionLine.match(/v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?)/);
  if (versionMatch) {
    return versionMatch[0];
  }

  // If no version pattern matched, return the first line as-is
  return versionLine || null;
}

/**
 * Get version information for all configured agents
 *
 * Returns list of agents with their installation status and version info.
 */
export async function getAgentVersions(): Promise<AgentVersionInfo[]> {
  // BUG-19: previously called getInstalledAgents() twice and mapped over
  // that result alone — collapsing "all known agents" and "installed
  // agents" into the same set means `installed` is always true, silently
  // dropping the "available but not installed" report (multi-agent-health
  // precheck's second section). getAllAgents() is the full candidate set;
  // getInstalledAgents() is the (possibly smaller) subset actually on PATH.
  const allAgents = _versionDetectionDeps.getAllAgents();
  const installedAgents = await _versionDetectionDeps.getInstalledAgents();
  const installedByName = new Map(installedAgents.map((a) => [a.name, a]));

  const versions = await Promise.all(
    allAgents.map(async (agent): Promise<AgentVersionInfo> => {
      const installed = installedByName.has(agent.name);
      const version = installed ? await getAgentVersion(agent.binary) : null;

      return {
        name: agent.name,
        displayName: agent.displayName,
        binary: agent.binary,
        version,
        installed,
      };
    }),
  );

  return versions;
}
