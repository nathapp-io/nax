/**
 * US-005 — `setupRun` reaches `runPrBaseGuard` on a real repository.
 *
 * The unit suite states what git answers. This one proves the guard is wired
 * into `setupRun` at all, and that it runs with nax's own hardened git runner
 * against a real temp repository: no `origin` remote, so the configured base has
 * no remote-tracking ref. `NAX_PRECHECK` stays unset and `skipPrecheck` is true,
 * which is the point — the precheck cannot carry this refusal.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { basename, join } from "node:path";
import {
  assertNaxError,
  cleanupTempDir,
  makeMockRuntime,
  makeNaxConfig,
  makePRD,
  makeTempDir,
  withDepsRestore,
} from "@test/helpers";
import { NaxError } from "@/errors";
import { releaseFeatureLock } from "@/execution/feature-lock";
import { releaseLock } from "@/execution/helpers";
import { _runSetupDeps, type RunSetupOptions, setupRun } from "@/execution/lifecycle/run-setup";
import type { NaxRuntime } from "@/runtime";

/** Run one git command in `cwd`, failing the test if it does not succeed. */
async function git(cwd: string, ...args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed (${exitCode}): ${stderr}`);
}

describe("setupRun — workflow.prBase guard", () => {
  withDepsRestore(_runSetupDeps);
  const runtimes: NaxRuntime[] = [];
  let workdir: string;
  let options: RunSetupOptions;
  let savedPrecheck: string | undefined;

  beforeEach(async () => {
    // AC-17/AC-18: the precheck opt-in must stay unset — the guard is the whole point.
    savedPrecheck = process.env.NAX_PRECHECK;
    delete process.env.NAX_PRECHECK;

    workdir = makeTempDir("nax-test-pr-base-guard-");
    await git(workdir, "init", "-q", "-b", "main");
    await git(workdir, "config", "user.email", "test@example.com");
    await git(workdir, "config", "user.name", "nax test");
    await Bun.write(join(workdir, "a.ts"), "export const a = 1;\n");
    await git(workdir, "add", ".");
    await git(workdir, "commit", "-qm", "seed");

    const prdPath = join(workdir, "prd.json");
    await Bun.write(prdPath, JSON.stringify(makePRD({ feature: "pr-base-guard", userStories: [] })));
    options = {
      prdPath,
      workdir,
      config: makeNaxConfig({ name: basename(workdir), outputDir: join(workdir, "out") }),
      hooks: { hooks: {} },
      feature: "pr-base-guard",
      dryRun: true,
      statusFile: join(workdir, "status.json"),
      runId: "run-pr-base-guard",
      startedAt: new Date().toISOString(),
      startTime: Date.now(),
      skipPrecheck: true,
      headless: true,
      formatterMode: "quiet",
      getTotalCost: () => 0,
      getIterations: () => 0,
      getStoriesCompleted: () => 0,
      getTotalStories: () => 0,
    };

    _runSetupDeps.initInteractionChain = async () => null;
    _runSetupDeps.installCrashHandlers = () => () => {};
    _runSetupDeps.createRuntime = () => {
      const runtime = makeMockRuntime({ workdir, config: options.config, dryRun: true });
      runtimes.push(runtime);
      return runtime;
    };
    _runSetupDeps.detectProjectProfile = async () => ({});
    _runSetupDeps.createRunMemory = async () => undefined;
    _runSetupDeps.sweepFeatureTranscripts = async () => 0;
    _runSetupDeps.buildApprovalsSeal = async () => async () => {};
  });

  afterEach(async () => {
    if (savedPrecheck === undefined) delete process.env.NAX_PRECHECK;
    else process.env.NAX_PRECHECK = savedPrecheck;

    for (const runtime of runtimes) {
      await releaseFeatureLock({ outputDir: runtime.outputDir, feature: options.feature, runId: options.runId });
      await runtime.close();
    }
    runtimes.length = 0;
    await releaseLock(workdir);
    cleanupTempDir(workdir);
  });

  test("AC-17: a workflow run against a missing origin/<prBase> is refused", async () => {
    const config = makeNaxConfig({
      name: basename(workdir),
      outputDir: join(workdir, "out"),
      execution: { mode: "workflow" },
      workflow: { publish: "pr", prBase: "dev" },
    });
    const err = await setupRun({ ...options, config }).catch((error: unknown) => error);
    assertNaxError(err, "setupRun refusal");
    expect(err.code).toBe("PR_BASE_MISSING");
  });

  test("AC-18: a workflow run with no prBase configured is not refused", async () => {
    const config = makeNaxConfig({
      name: basename(workdir),
      outputDir: join(workdir, "out"),
      execution: { mode: "workflow" },
      workflow: { publish: "pr" },
    });
    const err = await setupRun({ ...options, config }).catch((error: unknown) => error);
    expect(err instanceof NaxError && err.code === "PR_BASE_MISSING").toBe(false);
  });
});
