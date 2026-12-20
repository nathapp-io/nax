/**
 * US-005: in `workflow.ci.mode: "final"` the bot fix ready pass runs the final-head CI (never the
 * per-push wait) and posts the one final-run comment; per-push keeps today's wait.
 */

import type { Mock } from "bun:test";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  makeBotFixDeps,
  makeBotFixDraftEnv,
  makeBotFixEnv,
  makeBotReviewDeps,
  makeLogger,
  makeNaxConfig,
  makeTestRuntime,
  withTempDir,
} from "@test/helpers";
import {
  _botFixDeps,
  _botReviewDeps,
  _gateBaselineDeps,
  type AgreedItem,
  type BotFixEnv,
  type BotFixInput,
  type BotFixResult,
  type BotFixState,
  gatesStep,
  readHeadCi,
  runBotFix,
  runBotReview,
} from "@/bot";
import { _ciFinalReadyDeps } from "@/bot/ci-final-ready";
import { _fixReportDeps } from "@/bot/fix-report";
import { _fixStepsDeps } from "@/bot/fix-steps";
import type { RecordRulingsOutcome } from "@/bot/rulings";
import { resolveWorkflowConfig } from "@/config";
import type { ForgeDeps } from "@/forge";
import { NAX_WORKFLOW_PR_MARKER, type postPrComment } from "@/forge";
import type { FinalCiOutcome, FinalCiRead, FinalCiTarget, runFinalCi } from "@/workflow/ci-final";
import type { CiWaitResult, waitForChecks } from "@/workflow/ci-wait";
import { markReadyArgv } from "@/workflow/promote";

const HEAD = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
const RUN_URL = "https://github.com/o/r/actions/runs/77";
const FINDING_KEY = "f-0123456789abcdef";

const READY_INPUT: BotFixInput = {
  dir: "/repo",
  pr: 42,
  profiles: [],
  interactive: false,
  readyOnly: true,
};

/** Every item ruled and nothing open: the preflight the workflow path requires before CI. */
const ALL_RULED: RecordRulingsOutcome = {
  index: { keys: [] },
  recorded: [],
  settled: [],
  open: [],
  asked: 0,
  failed: 0,
};

const blockingFinding: AgreedItem = {
  kind: "finding",
  key: FINDING_KEY,
  issue: "Lock leaks",
  severity: "important",
  trigger: "normal",
};

type TestCiMode = { readonly mode: "per-push" } | { readonly mode: "final"; readonly dispatchWorkflow?: string };

/** A draft PR whose config carries `workflow.ci`, with the exact head the CI run expects. */
function draftEnv(
  mode: TestCiMode,
  opts: { readonly body?: string; readonly agreed?: readonly AgreedItem[] } = {},
): BotFixEnv {
  const config = makeNaxConfig({ workflow: { ci: mode } });
  const base = makeBotFixDraftEnv({ body: opts.body ?? NAX_WORKFLOW_PR_MARKER });
  return {
    ...base,
    config,
    info: { ...base.info, headSha: HEAD },
    ctx: { ...base.ctx, config, workflow: resolveWorkflowConfig(config) },
    review: { ...base.review, headSha: HEAD, agreed: opts.agreed ?? [] },
  };
}

function finalOutcome(outcome: "green" | "failed" | "pending", started = true): FinalCiOutcome {
  return {
    result: { outcome, detail: `final CI run ${outcome}: ${RUN_URL}` },
    started,
    ...(outcome === "pending" ? {} : { run: { id: "77", url: RUN_URL } }),
  };
}

function fixState(result: BotFixResult): BotFixState {
  if (result.outcome === "refused") throw new Error(`bot fix refused: ${result.reason}`);
  return result;
}

interface ReadyFixture {
  readonly runFinal: Mock<typeof runFinalCi>;
  readonly waitForChecks: Mock<typeof waitForChecks>;
  readonly postFinal: Mock<typeof postPrComment>;
  readonly markReady: Mock<ForgeDeps["run"]>;
}

const originalBotFix = { ..._botFixDeps };
const originalBotReview = { ..._botReviewDeps };
const originalFixReport = { ..._fixReportDeps };
const originalFixSteps = { ..._fixStepsDeps };
const originalGateBaseline = { ..._gateBaselineDeps };
const originalCiFinalReady = { ..._ciFinalReadyDeps };
const runtimes: ReturnType<typeof makeTestRuntime>[] = [];

afterEach(async () => {
  Object.assign(_botFixDeps, originalBotFix);
  Object.assign(_botReviewDeps, originalBotReview);
  Object.assign(_fixReportDeps, originalFixReport);
  Object.assign(_fixStepsDeps, originalFixSteps);
  Object.assign(_gateBaselineDeps, originalGateBaseline);
  Object.assign(_ciFinalReadyDeps, originalCiFinalReady);
  mock.restore();
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
});

/** Wire the ready pass's readability reads and the two CI seams for one `runBotFix` call. */
function readyFixture(env: BotFixEnv, outcome: FinalCiOutcome = finalOutcome("green")): ReadyFixture {
  const runtime = makeTestRuntime({ config: env.config });
  runtimes.push(runtime);
  Object.assign(_botFixDeps, makeBotFixDeps(env, runtime), {
    forge: env.forge,
    recordPrRulings: mock(async () => ({})),
  });
  const runFinal = spyOn(_ciFinalReadyDeps, "runFinalCi").mockResolvedValue(outcome);
  const waitForChecks = spyOn(_fixReportDeps, "waitForChecks").mockResolvedValue({
    outcome: "green",
    detail: "all checks passed",
  } satisfies CiWaitResult);
  const postFinal = spyOn(_ciFinalReadyDeps, "postPrComment").mockResolvedValue({ id: "final-run" });
  spyOn(_fixReportDeps, "postPrComment").mockResolvedValue({ id: "comment" });
  spyOn(_fixReportDeps, "editComment").mockResolvedValue();
  spyOn(_fixReportDeps, "readPrInfo").mockResolvedValue(env.info);
  spyOn(_fixReportDeps, "readCurrentUser").mockResolvedValue(env.user);
  spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([...env.threads]);
  spyOn(_fixReportDeps, "listPrComments").mockResolvedValue([]);
  spyOn(_fixReportDeps, "recordPrRulings").mockResolvedValue(ALL_RULED);
  spyOn(_fixReportDeps, "readHeadGateNames").mockResolvedValue([]);
  spyOn(_fixReportDeps, "readSettledKeys").mockResolvedValue(new Set<string>());
  spyOn(_fixReportDeps, "readConfirmedKeys").mockResolvedValue(new Set<string>());
  const markReady = spyOn(env.forge, "run").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  return { runFinal, waitForChecks, postFinal, markReady };
}

describe("runBotFix ready pass CI source (US-005)", () => {
  test("AC-1 per-push mode waits for checks and never runs a final CI run", async () => {
    const env = draftEnv({ mode: "per-push" });
    const fx = readyFixture(env);

    await runBotFix(READY_INPUT);

    expect(fx.waitForChecks).toHaveBeenCalledTimes(1);
    expect(fx.runFinal).not.toHaveBeenCalled();
  });

  test("AC-2 final mode runs final CI on the expected head, branch and workflow, never waits for checks", async () => {
    const env = draftEnv({ mode: "final", dispatchWorkflow: "ci.yml" });
    const fx = readyFixture(env);
    const timeouts = resolveWorkflowConfig(env.config).timeouts;

    await runBotFix(READY_INPUT);

    expect(fx.runFinal).toHaveBeenCalledTimes(1);
    expect(fx.runFinal).toHaveBeenCalledWith(
      expect.objectContaining({
        ref: env.ref,
        head: HEAD,
        branch: env.info.headRef,
        workflow: "ci.yml",
        cwd: env.repoRoot,
        timeoutMs: timeouts.ciWaitMs,
        pollMs: timeouts.ciPollMs,
      }),
    );
    expect(fx.waitForChecks).not.toHaveBeenCalled();
  });

  test.each([
    ["green", true],
    ["failed", false],
  ] as const)("AC-3 a %s final run sets markedReady %s", async (outcome, ready) => {
    const env = draftEnv({ mode: "final", dispatchWorkflow: "ci.yml" });
    const fx = readyFixture(env, finalOutcome(outcome));

    const state = fixState(await runBotFix(READY_INPUT));

    expect(state.markedReady).toBe(ready);
    if (ready) {
      expect(fx.markReady).toHaveBeenCalledWith(markReadyArgv("github", env.info.url), { cwd: env.repoRoot });
    } else {
      expect(state.readyHeld).toContain("failed");
      expect(fx.markReady).not.toHaveBeenCalled();
    }
  });

  test("AC-4 final mode runs final CI on a draft without the nax workflow marker", async () => {
    const env = draftEnv({ mode: "final", dispatchWorkflow: "ci.yml" }, { body: "" });
    const fx = readyFixture(env);

    const state = fixState(await runBotFix(READY_INPUT));

    expect(state.markedReady).toBe(true);
    expect(fx.runFinal).toHaveBeenCalledTimes(1);
    expect(fx.waitForChecks).not.toHaveBeenCalled();
  });

  test("AC-5 final mode holds an open blocking finding before any final CI run", async () => {
    const env = draftEnv({ mode: "final", dispatchWorkflow: "ci.yml" }, { agreed: [blockingFinding] });
    const fx = readyFixture(env);

    const state = fixState(await runBotFix(READY_INPUT));

    expect(state.markedReady).toBe(false);
    expect(state.readyHeld).toContain(FINDING_KEY);
    expect(fx.runFinal).not.toHaveBeenCalled();
    expect(fx.waitForChecks).not.toHaveBeenCalled();
  });

  test.each(["green", "failed"] as const)(
    "AC-6 a started %s final run posts one final-run comment naming head, outcome and url",
    async (outcome) => {
      const env = draftEnv({ mode: "final", dispatchWorkflow: "ci.yml" });
      const fx = readyFixture(env, finalOutcome(outcome));

      await runBotFix(READY_INPUT);

      expect(fx.postFinal).toHaveBeenCalledTimes(1);
      const call = fx.postFinal.mock.calls[0];
      expect(call?.[0]).toEqual(env.ref);
      expect(call?.[1]).toBe(`nax final CI run on ${HEAD.slice(0, 12)}: ${outcome} - ${RUN_URL}`);
      expect(call?.[2]).toBe(env.forge);
      expect(call?.[3]).toBe(env.repoRoot);
    },
  );

  test("AC-6 a read that started no run posts no final-run comment", async () => {
    const env = draftEnv({ mode: "final", dispatchWorkflow: "ci.yml" });
    const fx = readyFixture(env, { ...finalOutcome("green"), started: false });

    const state = fixState(await runBotFix(READY_INPUT));

    expect(state.markedReady).toBe(true);
    expect(fx.postFinal).not.toHaveBeenCalled();
  });

  test("AC-13 a refused final-run comment warns and keeps the green final-CI readiness", async () => {
    const env = draftEnv({ mode: "final", dispatchWorkflow: "ci.yml" });
    const fx = readyFixture(env);
    fx.postFinal.mockRejectedValue(new Error("comment denied"));
    const logger = makeLogger();
    _ciFinalReadyDeps.getLogger = () => logger;

    const state = fixState(await runBotFix(READY_INPUT));

    expect(state.markedReady).toBe(true);
    expect(fx.markReady).toHaveBeenCalledWith(markReadyArgv("github", env.info.url), { cwd: env.repoRoot });
    const warning = logger.calls.find(
      (call) => call.level === "warn" && call.stage === "bot-fix" && call.message.includes("final CI run"),
    );
    expect(warning).toBeDefined();
  });
});

describe("readHeadCi in final mode (US-005)", () => {
  test("AC-7 the final-mode part reads the head's final run and never the per-push checks", async () => {
    const ciResult: CiWaitResult = { outcome: "green", detail: "final CI run passed: https://x/run/1" };
    const readFinal = mock(
      async (_target: FinalCiTarget): Promise<FinalCiRead> => ({
        result: ciResult,
        run: { id: "1", url: "https://x/run/1" },
      }),
    );
    const readChecks = mock(async (): Promise<CiWaitResult> => ({ outcome: "unavailable", detail: "per-push" }));
    _gateBaselineDeps.readFinalCiOnce = readFinal;
    _gateBaselineDeps.readChecksOnce = readChecks;
    const ref = { forge: "github" as const, host: "github.com", repo: "o/r", number: 7 };

    const result = await readHeadCi({
      forge: "github",
      url: "https://github.com/o/r/pull/7",
      repoRoot: "/repo",
      headSha: "abcdef123456",
      ciMode: "final",
      ref,
      workflow: "ci.yml",
    });

    expect(result).toBe(ciResult);
    expect(readFinal).toHaveBeenCalledWith({
      ref,
      head: "abcdef123456",
      workflow: "ci.yml",
      cwd: "/repo",
    });
    expect(readChecks).not.toHaveBeenCalled();
  });
});

describe("runBotReview final CI read (US-005)", () => {
  test("AC-8 runBotReview reads CI through the final-mode part from its config", async () => {
    await withTempDir(async (dir) => {
      const config = makeNaxConfig({
        outputDir: dir,
        workflow: { ci: { mode: "final", dispatchWorkflow: "ci.yml" } },
      });
      const runtime = makeTestRuntime({ config });
      runtimes.push(runtime);
      const info = makeBotFixEnv().info;
      const read = mock(
        async (_input: Parameters<typeof readHeadCi>[0]): Promise<CiWaitResult> => ({
          outcome: "green",
          detail: "final CI run passed",
        }),
      );
      const forgeRun = mock(async () => ({ exitCode: 0, stdout: '{"id":42}', stderr: "" }));
      Object.assign(_botReviewDeps, makeBotReviewDeps({ config, runtime, info: () => info }), {
        readHeadCi: read,
        hasWriteAccess: async () => true,
        listPrComments: async () => [],
        forge: { run: forgeRun, readText: async () => null },
        runPrReview: async () => ({
          ran: true,
          verdict: {
            intent: "pass",
            quality: "pass",
            findings: [],
            threads: [],
            comments: [],
            cannotVerify: [],
            inspectedFiles: [],
          },
        }),
      });

      await runBotReview({ dir, pr: 7, profiles: [], interactive: false });

      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({
          ciMode: "final",
          ref: { forge: "github", host: "test", repo: "o/r", number: 7 },
          workflow: "ci.yml",
        }),
      );
    });
  });
});

describe("the bot fix gate baseline in final mode (US-005)", () => {
  test("AC-9 a red gate run reads the head's final run and records its outcome", async () => {
    const base = makeBotFixEnv();
    const config = makeNaxConfig({
      workflow: { ci: { mode: "final", dispatchWorkflow: "ci.yml" } },
      bot: { gateRepairRounds: 0 },
    });
    const env: BotFixEnv = {
      ...base,
      config,
      info: { ...base.info, headSha: HEAD },
      checks: { source: "config", gates: [{ name: "test", command: "bun test" }], preRun: [] },
      ctx: { ...base.ctx, config, workflow: resolveWorkflowConfig(config) },
      review: { ...base.review, headSha: HEAD },
    };
    const runtime = makeTestRuntime({ config });
    runtimes.push(runtime);
    Object.assign(_botFixDeps, makeBotFixDeps(env, runtime), {
      forge: env.forge,
      recordPrRulings: mock(async () => ({})),
      fixStep: async () => ({ patch: { agreedCount: 1, fixSha: "fixed-head" }, exit: "ran" }),
      checkStep: async () => ({ patch: { changed: ["src/a.ts"] }, exit: "changed" }),
      gatesStep,
      reportStep: async () => ({ patch: {}, exit: "done" }),
    });
    _fixStepsDeps.runGit = async () => ({ exitCode: 0, stdout: "", stderr: "" });
    _fixStepsDeps.runQualityGates = async () => ({
      passed: false,
      failing: ["test"],
      ran: ["test"],
      output: "red",
    });
    _fixStepsDeps.readHead = async () => "fixed-head";
    _fixStepsDeps.failingOnHead = async () => [];
    const ciResult: CiWaitResult = { outcome: "green", detail: "final CI run passed: https://x/run/1" };
    const readFinal = mock(
      async (_target: FinalCiTarget): Promise<FinalCiRead> => ({
        result: ciResult,
        run: { id: "1", url: "https://x/run/1" },
      }),
    );
    _gateBaselineDeps.readFinalCiOnce = readFinal;
    const readChecks = mock(async (): Promise<CiWaitResult> => ({ outcome: "unavailable", detail: "per-push" }));
    _gateBaselineDeps.readChecksOnce = readChecks;
    const readHead = spyOn(_fixStepsDeps, "readHeadCi");

    const state = fixState(await runBotFix({ dir: "/repo", pr: 42, profiles: [], interactive: false }));

    expect(state.outcome).toBe("gates-failed");
    expect(readHead).toHaveBeenCalledWith(
      expect.objectContaining({
        ciMode: "final",
        ref: env.ref,
        workflow: "ci.yml",
        headSha: HEAD,
        repoRoot: env.repoRoot,
      }),
    );
    expect(readFinal).toHaveBeenCalledWith({
      ref: env.ref,
      head: HEAD,
      workflow: "ci.yml",
      cwd: env.repoRoot,
    });
    expect(readChecks).not.toHaveBeenCalled();
    expect(state.ciOutcome).toBe(ciResult.outcome);
  });
});
