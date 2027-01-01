/**
 * New-Package Setup
 *
 * When a story targets a package that did not exist at run start (new feature on
 * a new package), ensureStoryPackageDirs creates the directory but it is empty —
 * no manifest, no installed dependencies. The implementer scaffolds the manifest
 * (pyproject.toml / package.json / go.mod / Cargo.toml) during its phase, after
 * which the package may need a one-time init step (`uv sync`, `bun install`,
 * `go mod download`) before its tests can run.
 *
 * This module runs `quality.commands.setup` (per-package layerable) exactly once
 * per newly-created package per run, lazily, right before that package's first
 * verify/test gate — which is after the implementer has produced the manifest.
 * Existing packages are never touched: only directories registered via
 * markNewPackageDirs (i.e. created this run) are eligible.
 *
 * The runtime instance is the per-run key for the idempotency registry, so the
 * setup command fires once even though a package may pass through multiple gates
 * (full-suite-gate and verify-scoped) across iterations.
 */

import path from "node:path";
import { normalizeCommandSpec, type QualityCommandSpec } from "@nathapp/nax-agent/internal";
import { DEFAULT_CONFIG, type NaxConfig } from "@/config";
import { type CappedSpawnOptions, runCapped } from "@/quality";
import { spawn } from "@/utils/bun-deps";
import { gitWithTimeout } from "@/utils/git";
import { UNTRACKED_STATUS_ARGS, untrackedPaths } from "@/utils/porcelain";
import { getSafeLogger } from "../logger";
import { keepAsWork, type StrayFiles } from "../runtime/stray-files";
import { assertTrusted } from "../trust";
import { parseCommandToArgv } from "../utils/command-argv";

/** Per-run registry: which package dirs are newly created, and which have had setup run. */
const registry = new WeakMap<object, { pending: Set<string>; done: Set<string> }>();

const MAX_SETUP_OUTPUT_CHARS = 2000;

function normalize(dir: string): string {
  return path.resolve(dir);
}

/**
 * Record package directories created this run as eligible for one-time setup.
 * Keyed by the run's runtime instance.
 */
export function markNewPackageDirs(runtime: object | undefined, absDirs: readonly string[]): void {
  if (!runtime || absDirs.length === 0) return;
  let slot = registry.get(runtime);
  if (!slot) {
    slot = { pending: new Set<string>(), done: new Set<string>() };
    registry.set(runtime, slot);
  }
  for (const dir of absDirs) slot.pending.add(normalize(dir));
}

/**
 * Claim the one-time setup for a package. Returns true exactly once for a
 * pending (newly-created), not-yet-setup package; false otherwise. Marks the
 * package done on claim so concurrent/repeat gate calls do not re-run setup.
 */
function claimSetup(runtime: object, absPackageDir: string): boolean {
  const slot = registry.get(runtime);
  if (!slot) return false;
  const key = normalize(absPackageDir);
  if (!slot.pending.has(key) || slot.done.has(key)) return false;
  slot.done.add(key);
  return true;
}

/** Kept for setup although they are on the default strip list: an install may read a private registry. */
const REGISTRY_TOKEN_NAMES: ReadonlySet<string> = new Set(["NPM_TOKEN", "NPM_AUTH_TOKEN", "YARN_NPM_AUTH_TOKEN"]);

type SetupStripConfig = Pick<NaxConfig["quality"], "stripEnvVars" | "extraStripEnvVars">;

/**
 * The environment setup runs in: nax's own, without the names in
 * `quality.stripEnvVars`. Registry tokens stay, unless
 * `quality.extraStripEnvVars` names them, which only a user's own choice does.
 */
function setupEnv(quality: Partial<SetupStripConfig> | undefined): Record<string, string | undefined> {
  const { stripEnvVars = DEFAULT_CONFIG.quality.stripEnvVars, extraStripEnvVars = [] } = quality ?? {};
  const removed = new Set([...stripEnvVars.filter((name) => !REGISTRY_TOKEN_NAMES.has(name)), ...extraStripEnvVars]);
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !removed.has(name)));
}

/** Cap for one setup command: a package install over a slow network fits, a stuck one does not hold the run (#3255). */
const SETUP_TIMEOUT_MS = 600_000;

/** Injectable process spawn and cap for testability. */
export const _newPackageSetupDeps = { spawn, timeoutMs: SETUP_TIMEOUT_MS, git: gitWithTimeout };

async function untrackedIn(packageDir: string): Promise<readonly string[] | undefined> {
  try {
    const { exitCode, stdout } = await _newPackageSetupDeps.git([...UNTRACKED_STATUS_ARGS], packageDir);
    return exitCode === 0 ? untrackedPaths(stdout) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Runs `setup` and keeps the files it makes as work (nax#3298). It runs between two implementer turns,
 * so a lockfile it writes would otherwise be taken for something a gate left behind.
 */
async function keepingNewFiles(
  strayFiles: StrayFiles | undefined,
  packageDir: string,
  setup: () => Promise<void>,
): Promise<void> {
  if (!strayFiles) return setup();
  const before = new Set(await untrackedIn(packageDir));
  await setup();
  // An unreadable "before" makes every file count as work, which can only commit too much.
  keepAsWork(
    strayFiles,
    ((await untrackedIn(packageDir)) ?? []).filter((path) => !before.has(path)),
  );
}

/**
 * Run `quality.commands.setup` for a newly-created package, once. No-op when the
 * package was not created this run, setup is already done, or no command is
 * configured. Failures are logged (warn) and swallowed — the subsequent verify
 * gate surfaces the real impact rather than this helper changing gate control flow.
 */
export async function maybeRunNewPackageSetup(opts: {
  runtime: (object & { readonly strayFiles?: StrayFiles }) | undefined;
  storyId: string;
  packageDir: string;
  setupCommand: QualityCommandSpec | undefined;
  /** The package's resolved `quality` config; absent means the default strip list. */
  quality?: Partial<SetupStripConfig>;
}): Promise<void> {
  const { runtime, storyId, packageDir, setupCommand } = opts;
  if (!runtime || !setupCommand) return;
  if (!claimSetup(runtime, packageDir)) return;

  // US-006: the setup command comes from merged quality config and runs
  // unsandboxed — refuse before the command loop and outside the per-command
  // catch, so an untrusted package fails the gate instead of being swallowed
  // as one failed setup entry.
  await assertTrusted(packageDir, "package-setup");
  await keepingNewFiles(runtime.strayFiles, packageDir, () =>
    runSetup(storyId, packageDir, setupCommand, opts.quality),
  );
}

async function runSetup(
  storyId: string,
  packageDir: string,
  setupCommand: QualityCommandSpec,
  quality: Partial<SetupStripConfig> | undefined,
): Promise<void> {
  const logger = getSafeLogger();
  const env = setupEnv(quality);
  for (const command of normalizeCommandSpec(setupCommand)) {
    const argv = parseCommandToArgv(command);
    if (argv.length === 0) continue;
    logger?.info("setup", "Running setup for newly-created package", { storyId, packageDir, command });
    try {
      const { exitCode, stdout, stderr } = await runCapped(argv, {
        cwd: packageDir,
        env,
        timeoutMs: _newPackageSetupDeps.timeoutMs,
        label: "setup",
        // nax-git-env-allow: not git: new-package setup command
        spawn: (cmd: string[], opts: CappedSpawnOptions) => _newPackageSetupDeps.spawn(cmd, opts),
      });
      if (exitCode !== 0) {
        const output = [stdout, stderr].filter(Boolean).join("\n").slice(-MAX_SETUP_OUTPUT_CHARS);
        logger?.warn("setup", "Package setup command failed — continuing; verification will surface the impact", {
          storyId,
          packageDir,
          exitCode,
          output,
        });
        continue;
      }
      logger?.debug("setup", "Package setup complete", { storyId, packageDir });
    } catch (err) {
      logger?.warn("setup", "Package setup command threw — continuing", {
        storyId,
        packageDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
