/**
 * Commands nax waits for must not hold a run when they hang (#3255). Each case
 * puts a program that sleeps for 6 s on PATH and requires its caller to come
 * back at the cap, with the answer it gives for a failed command.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeNaxConfig, makeStory, makeTempDir, withDepsRestore } from "@test/helpers";
import { _versionDetectionDeps, getAgentVersion } from "@/agents/shared/version-detection";
import { _baseConfigDeps } from "@/bot";
import { autoDetectContextFiles } from "@/context/auto-detect";
import { isGreenfieldStory } from "@/context/greenfield";
import { _newPackageSetupDeps, markNewPackageDirs, maybeRunNewPackageSetup } from "@/execution";
import { _deferredReviewDeps, captureRunStartRef } from "@/execution/deferred-review";
import { checkAgentCLI, checkClaudeCLI } from "@/precheck/checks-cli";
import { checkGitRepoExists, checkGitUserConfigured, checkWorkingTreeClean } from "@/precheck/checks-git";
import { checkDiskSpace } from "@/precheck/checks-warnings";
import { _runCappedDeps } from "@/quality/run-capped";
import { _diffUtilsDeps, collectDiffFileList } from "@/review/diff-utils";
import { _treeSnapshotDeps, changedPathsBetween } from "@/review/fix-review/tree-snapshot";
import { _clipboardImageDeps } from "@/tui/chat/clipboard-image";
import { gitWithTimeout } from "@/utils/git";
import { _hardenedGitDeps, runHardenedGit } from "@/utils/hardened-git";

const HANG = "sleep 6";
/** Exits at once, but leaves a process holding its output open. */
const HELD_OUTPUT = `${HANG} &\necho 1.2.3`;

describe("a command that hangs does not hold its caller", () => {
  withDepsRestore(_runCappedDeps);
  withDepsRestore(_newPackageSetupDeps);
  withDepsRestore(_deferredReviewDeps);
  withDepsRestore(_hardenedGitDeps);
  withDepsRestore(_diffUtilsDeps);
  withDepsRestore(_versionDetectionDeps);
  const originalPath = process.env.PATH;
  let bin: string;
  let work: string;

  beforeEach(() => {
    bin = makeTempDir("nax-hang-bin-");
    work = makeTempDir("nax-hang-work-");
    process.env.PATH = `${bin}:${originalPath}`;
    _runCappedDeps.localCommandMs = 200;
    _runCappedDeps.killGraceMs = 200;
    _runCappedDeps.drainMs = 200;
  });
  afterEach(() => {
    process.env.PATH = originalPath;
    cleanupTempDir(bin);
    cleanupTempDir(work);
  });

  function fake(name: string, body: string): void {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }

  async function promptly<T>(run: () => Promise<T>): Promise<T> {
    const started = Date.now();
    const result = await run();
    expect(Date.now() - started).toBeLessThan(4_000);
    return result;
  }

  test("precheck: git rev-parse", async () => {
    fake("git", HANG);
    const check = await promptly(() => checkGitRepoExists(work));
    expect(check.passed).toBe(false);
    expect(check.message).toContain("did not answer");
  }, 15_000);

  test("precheck: git status says it did not answer, not that there are changes", async () => {
    fake("git", HANG);
    const check = await promptly(() => checkWorkingTreeClean(work));
    expect(check.passed).toBe(false);
    expect(check.message).toContain("git status");
    expect(check.message).not.toContain("Uncommitted changes");
  }, 15_000);

  test("precheck: git config", async () => {
    fake("git", HANG);
    const check = await promptly(() => checkGitUserConfigured(work));
    expect(check.passed).toBe(false);
    expect(check.message).toContain("did not answer");
  }, 15_000);

  test("precheck: claude --version says it did not answer, not that it is missing", async () => {
    fake("claude", HANG);
    for (const run of [checkClaudeCLI, () => checkAgentCLI(makeNaxConfig({ agent: { default: "claude" } }))]) {
      const check = await promptly(run);
      expect(check.passed).toBe(false);
      expect(check.message).toContain("did not answer");
    }
  }, 15_000);

  test("precheck: claude is available once it exits 0, whatever it left running", async () => {
    fake("claude", HELD_OUTPUT);
    _runCappedDeps.localCommandMs = 3_000;
    expect((await promptly(checkClaudeCLI)).passed).toBe(true);
  }, 15_000);

  test("precheck: df", async () => {
    fake("df", HANG);
    expect((await promptly(checkDiskSpace)).message).toBe("Unable to check disk space");
  }, 15_000);

  test("context: git grep finds nothing", async () => {
    fake("git", HANG);
    const run = () => autoDetectContextFiles({ workdir: work, storyTitle: "Improve payment retries" });
    expect(await promptly(run)).toEqual([]);
  }, 15_000);

  test("context: git ls-files falls back to walking the tree", async () => {
    fake("git", HANG);
    mkdirSync(join(work, "test"));
    writeFileSync(join(work, "test", "a.test.ts"), "");
    expect(await promptly(() => isGreenfieldStory(makeStory(), work))).toBe(false);
  }, 15_000);

  test("bot: tar fails the base config read", async () => {
    fake("tar", HANG);
    const run = () =>
      _baseConfigDeps.extractTar(join(work, "x.tar"), work).then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(await promptly(run)).toMatchObject({ code: "BOT_BASE_CONFIG_READ_FAILED" });
  }, 15_000);

  test("setup: a new package's setup command", async () => {
    fake("slow-install", `echo started > started\n${HANG}`);
    _newPackageSetupDeps.timeoutMs = 2_000;
    const runtime = {};
    markNewPackageDirs(runtime, [work]);
    await promptly(() =>
      maybeRunNewPackageSetup({ runtime, storyId: "US-001", packageDir: work, setupCommand: "slow-install" }),
    );
    expect(existsSync(join(work, "started"))).toBe(true);
  }, 15_000);

  test("deferred review: git that leaves a process holding its output", async () => {
    fake("git", `${HANG} &\necho abc123`);
    _deferredReviewDeps.timeoutMs = 200;
    expect(await promptly(() => captureRunStartRef(work))).toBe("");
  }, 15_000);

  test("gitWithTimeout: git that leaves a process holding its output", async () => {
    fake("git", HELD_OUTPUT);
    const result = await promptly(() => gitWithTimeout(["status"], work, 1_000));
    expect(result).toMatchObject({ timedOut: true, exitCode: 1 });
  }, 15_000);

  test("reviewer guard: git that leaves a process holding its output", async () => {
    fake("git", HELD_OUTPUT);
    _hardenedGitDeps.timeoutMs = 1_000;
    expect((await promptly(() => runHardenedGit(["status"], work))).timedOut).toBe(true);
  }, 15_000);

  test("fix review: git that leaves a process holding its output", async () => {
    fake("git", HELD_OUTPUT);
    const { gitTimeoutMs } = _treeSnapshotDeps;
    Object.assign(_treeSnapshotDeps, { gitTimeoutMs: 1_000 });
    const run = () =>
      changedPathsBetween(work, "a", "b").then(
        () => undefined,
        (e: unknown) => e,
      );
    try {
      expect(await promptly(run)).toMatchObject({ code: "FIX_REVIEW_GIT_FAILED" });
    } finally {
      Object.assign(_treeSnapshotDeps, { gitTimeoutMs });
    }
  }, 15_000);

  test("review diff: git that leaves a process holding its output", async () => {
    fake("git", HELD_OUTPUT);
    _diffUtilsDeps.timeoutMs = 1_000;
    await promptly(() => collectDiffFileList(work, "HEAD"));
  }, 15_000);

  test("agent version: a binary that leaves a process holding its output", async () => {
    fake("some-agent", HELD_OUTPUT);
    _versionDetectionDeps.timeoutMs = 1_000;
    expect(await promptly(() => getAgentVersion(join(bin, "some-agent")))).toBeNull();
  }, 15_000);

  test("chat clipboard: a reader that leaves a process holding its output", async () => {
    fake("fake-reader", HELD_OUTPUT);
    expect(await promptly(() => _clipboardImageDeps.run([join(bin, "fake-reader")], 1_000))).toEqual({
      kind: "timed-out",
    });
  }, 15_000);
});
