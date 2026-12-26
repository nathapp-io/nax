/**
 * The default `ForgeDeps`: subprocess execution and file reads for every
 * function in this module.
 *
 * Lifted from `defaultRun` / `defaultReadText` in
 * `src/plugins/builtin/auto-pr/index.ts`, which was the only implementation of
 * this module's own contract. `src/finish/` needs one too and must not import
 * from `@/plugins`, so it lives with the contract instead. stdout and stderr
 * are read concurrently with `proc.exited` so non-trivial output cannot
 * deadlock, under a wall-clock cap so a wedged `gh` / `glab` / `git push`
 * cannot hang a run's completion phase.
 */

import { gitSpawnEnv, hardenedGitArgv } from "@nathapp/nax-agent/internal";
import { injectedForgeIdentity } from "./identity";
import { resolveExplicitForgeKind } from "./kind";
import { runCapped } from "./run-capped";
import type { ForgeDeps } from "./types";

/** Default wall-clock cap for any one subprocess (BUG-8). */
export const DEFAULT_SUBPROCESS_TIMEOUT_MS = 30_000;

/**
 * The variables each forge CLI reads a token from. `gh` reads `GH_TOKEN` and,
 * for a GitHub Enterprise Server host, `GH_ENTERPRISE_TOKEN`; `glab` reads
 * `GITLAB_TOKEN` for whatever host it resolves.
 */
const FORGE_TOKEN_ENV = {
  gh: ["GH_TOKEN", "GH_ENTERPRISE_TOKEN"],
  glab: ["GITLAB_TOKEN"],
} as const satisfies Record<string, readonly string[]>;

/** `gh` or a path ending in `/gh`: the program, as opposed to a wrapper in front of it. */
function isForgeProgram(token: string | undefined, program: string): boolean {
  return token === program || (token?.endsWith(`/${program}`) ?? false);
}

function forgeProgram(cmd: readonly string[]): "gh" | "glab" | undefined {
  const program = cmd[0];
  if (isForgeProgram(program, "gh")) return "gh";
  if (isForgeProgram(program, "glab")) return "glab";
  return undefined;
}

/**
 * The token environment for a `gh` / `glab` spawn — `undefined` for every other
 * program (including `git`, whose credentials are `botGit`'s business), when
 * nothing was injected, and when the captured identity is login-only and so
 * carries no token: the spawn keeps its ambient environment exactly as it would
 * with no identity, leaving the host's own credentials in place. The token goes
 * in the environment, never in `cmd`, so it cannot reach a log line or another
 * process's argv.
 */
function tokenEnv(cmd: readonly string[]): Record<string, string> | undefined {
  const identity = injectedForgeIdentity();
  const program = forgeProgram(cmd);
  const token = identity?.token;
  if (token === undefined || program === undefined) return undefined;
  return Object.fromEntries(FORGE_TOKEN_ENV[program].map((name) => [name, token]));
}

/**
 * Default subprocess runner: `runCapped` with git hardening and the injected
 * forge token. Callers inject a `ForgeDeps` directly instead of a seam.
 */
export async function defaultRun(
  cmd: string[],
  opts: { cwd: string; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  // hardenedGitArgv only changes a git status / diff argv (#2210).
  return runCapped(cmd[0] === "git" ? hardenedGitArgv(cmd) : cmd, {
    cwd: opts.cwd,
    // Hardened for every command, not only argv[0] === "git": gh / glab run
    // git underneath, and the GIT_CONFIG_* entries are inert to anything else.
    // tokenEnv adds the injected forge token for gh / glab only.
    env: gitSpawnEnv(tokenEnv(cmd)),
    timeoutMs: opts.timeoutMs ?? DEFAULT_SUBPROCESS_TIMEOUT_MS,
    label: "forge",
  });
}

/**
 * Default UTF-8 reader — returns `null` on missing files so callers can probe
 * the candidate template paths without try/catch noise.
 */
async function defaultReadText(path: string): Promise<string | null> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  return file.text();
}

export const defaultForgeDeps: ForgeDeps = {
  run: defaultRun,
  readText: defaultReadText,
  // The identity captured at CLI start (US-002), read through the module so a
  // capture that happens after this object is built is still seen.
  identity: injectedForgeIdentity,
  // US-001: the declared forge kind, likewise read through the module so a
  // capture after this object is built is seen.
  explicitKind: resolveExplicitForgeKind,
};
