/**
 * Git-related precheck implementations
 */

import { existsSync, statSync } from "node:fs";
import { gitSpawnEnv, hardenedGitArgv } from "@nathapp/nax-agent/internal";
import { localCommandTimeoutMs, type RunCappedResult, runCapped } from "@/quality";
import type { Check } from "./types";

/** Run one git command under the local-command cap (#3255). `argv` is hardened by the caller. */
function precheckGit(argv: string[], cwd?: string): Promise<RunCappedResult> {
  return runCapped(argv, {
    ...(cwd ? { cwd } : {}),
    env: gitSpawnEnv(),
    timeoutMs: localCommandTimeoutMs(),
    label: "precheck",
  });
}

/** Check if directory is a git repository. Uses: git rev-parse --git-dir */
export async function checkGitRepoExists(workdir: string): Promise<Check> {
  // nax-git-env-allow: precheckGit passes the hardened env
  const { exitCode, timedOut } = await precheckGit(["git", "rev-parse", "--git-dir"], workdir);
  let passed = exitCode === 0;

  if (!passed) {
    const gitDir = `${workdir}/.git`;
    if (existsSync(gitDir)) {
      const stats = statSync(gitDir);
      passed = stats.isDirectory();
    }
  }

  return {
    name: "git-repo-exists",
    tier: "blocker",
    passed,
    message: passed
      ? "git repository detected"
      : timedOut
        ? "git rev-parse did not answer in time, so the repository could not be checked"
        : "not a git repository",
  };
}

/**
 * nax runtime files that are allowed to be dirty without blocking the precheck.
 * These are written during nax execution and should be gitignored by `nax init`.
 */
export const NAX_RUNTIME_PATTERNS = [
  /^.{2} nax\.lock$/,
  /^.{2} \.nax\/$/,
  /^.{2} \.nax\/metrics\.json$/,
  /^.{2} \.nax\/features\/$/,
  /^.{2} \.nax\/features\/[^/]+\/$/,
  /^.{2} \.nax\/features\/[^/]+\/status\.json$/,
  /^.{2} \.nax\/features\/[^/]+\/prd\.json$/,
  /^.{2} \.nax\/features\/[^/]+\/runs\//,
  /^.{2} \.nax\/features\/[^/]+\/plan\//,
  /^.{2} \.nax\/features\/[^/]+\/acp-sessions\.json$/,
  /^.{2} \.nax\/features\/[^/]+\/interactions\//,
  /^.{2} \.nax\/features\/[^/]+\/progress\.txt$/,
  /^.{2} \.nax\/features\/[^/]+\/acceptance-refined\.json$/,
  /^.{2} \.nax-verifier-verdict\.json$/,
  /^.{2} \.nax-pids$/,
  /^.{2} \.nax-wt\//,
  /^.{2} .*\.nax-acceptance[^/]*$/,
  /^.{2} .*_nax_acceptance_test\.py$/,
  /^.{2} .*_nax_suggested_test\.py$/,
];

/** Check if working tree is clean. Uses: git status --porcelain */
export async function checkWorkingTreeClean(workdir: string): Promise<Check> {
  // nax-git-env-allow: precheckGit passes the hardened env
  const argv = hardenedGitArgv(["git", "status", "--porcelain"]);
  const { exitCode, stdout: output, timedOut } = await precheckGit(argv, workdir);

  // Split without trimming the full output — porcelain lines start with status chars
  // including leading spaces (e.g. " M file.ts"). trim() would corrupt the first line.
  const lines = output.trim() === "" ? [] : output.split("\n").filter(Boolean);
  const nonNaxDirtyFiles = lines.filter((line) => !NAX_RUNTIME_PATTERNS.some((pattern) => pattern.test(line)));
  const passed = exitCode === 0 && nonNaxDirtyFiles.length === 0;

  return {
    name: "working-tree-clean",
    tier: "blocker",
    passed,
    message: passed
      ? "Working tree is clean"
      : timedOut
        ? "git status did not answer in time, so the working tree could not be checked"
        : `Uncommitted changes detected: ${nonNaxDirtyFiles.map((l) => l.slice(3)).join(", ")}`,
  };
}

/** Check if git user is configured. */
export async function checkGitUserConfigured(workdir?: string): Promise<Check> {
  const [name, email] = await Promise.all([
    // nax-git-env-allow: precheckGit passes the hardened env
    precheckGit(["git", "config", "user.name"], workdir),
    // nax-git-env-allow: precheckGit passes the hardened env
    precheckGit(["git", "config", "user.email"], workdir),
  ]);

  const hasName = name.exitCode === 0 && name.stdout.trim() !== "";
  const hasEmail = email.exitCode === 0 && email.stdout.trim() !== "";
  const passed = hasName && hasEmail;

  return {
    name: "git-user-configured",
    tier: "blocker",
    passed,
    message: passed
      ? "Git user is configured"
      : name.timedOut || email.timedOut
        ? "git config did not answer in time, so the git user could not be checked"
        : !hasName && !hasEmail
          ? "Git user.name and user.email not configured"
          : !hasName
            ? "Git user.name not configured"
            : "Git user.email not configured",
  };
}
