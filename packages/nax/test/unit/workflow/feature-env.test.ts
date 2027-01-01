import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertDefined, cleanupTempDir, makeFeatureContext, makeScriptedCallOp, makeTempDir } from "@test/helpers";
import type { Advisor } from "@/advisor";
import type { ForgeDeps, PrRef } from "@/forge";
import { addSink, initLogger, type LogEntry, resetLogger } from "@/logger";
import type { CallContext } from "@/operations";
import { type PipelineEvent, pipelineEventBus } from "@/pipeline/event-bus";
import { _ciFailuresDeps } from "@/workflow/ci-failures";
import { buildFeatureEnv } from "@/workflow/feature-env";
import { newFeatureRecord } from "@/workflow/feature-record";
import { readResult } from "@/workflow/result";
import { _workflowDeps } from "@/workflow/step-context";
import { startTokenMeter } from "@/workflow/tokens";
import { resetToolErrorClaims } from "@/workflow/tool-error-outcome";

const original = { ..._workflowDeps };
const originalCi = { ..._ciFailuresDeps };
const dirs: string[] = [];
afterEach(async () => {
  Object.assign(_workflowDeps, original);
  Object.assign(_ciFailuresDeps, originalCi);
  await Promise.all(dirs.map(cleanupTempDir));
  dirs.length = 0;
});

const noDecisions: Advisor = {
  advise: async () => ({ decision: null, fallbackReason: "off" }),
  recordReuse: async () => null,
  adviseBatch: async () => ({ kind: "residual", items: [], diagnoses: {} }),
};

function setup(
  over: (runDir: string) => Parameters<typeof makeFeatureContext>[0] = () => ({}),
  advisor: Advisor = noDecisions,
) {
  const runDir = makeTempDir("wf-env-");
  dirs.push(runDir);
  _workflowDeps.createAdvisor = () => advisor;
  const fc = makeFeatureContext({ runDir, ...over(runDir) });
  const blocks: unknown[] = [];
  const env = buildFeatureEnv(
    fc,
    {
      runtime: fc.callCtx.runtime,
      config: fc.config,
      prd: fc.prd,
      feature: fc.feature,
      workdir: fc.projectDir,
      branch: fc.branch,
      runId: fc.runId,
      agentName: "claude",
      statusWriter: { setWorkflowStatus: (b) => blocks.push(b) },
    },
    {
      stories: [{ id: "US-001", title: "A", state: "complete", rounds: 2, unreviewed: false, flagged: 0 }],
      ledgerItems: { deferredMinors: [], cannotVerify: [], parked: [] },
      record: {
        ...newFeatureRecord({ now: "t", seed: "s", minors: [] }),
        tokensByRole: { "wf-implementer": { inputTokens: 1, outputTokens: 1, costUsd: 1, calls: 1 } },
      },
      meter: startTokenMeter(undefined),
      preflight: null,
      specPath: "",
    },
  );
  return { fc, env, blocks };
}

describe("buildFeatureEnv step wiring (nax#2491 P6, P8)", () => {
  test("the branch fix reports repeated tool errors after the step, and names its model", async () => {
    resetLogger();
    resetToolErrorClaims();
    const logs: LogEntry[] = [];
    initLogger({ level: "silent" });
    addSink((entry) => logs.push(entry));
    try {
      const { fc, env } = setup((runDir) => ({
        outputDir: join(runDir, "out"),
        reportPath: join(runDir, "feature-report.md"),
      }));
      const audit = join(fc.outputDir, "tool-audit", fc.feature);
      _workflowDeps.git = async () => ({ stdout: "", exitCode: 0 });
      _workflowDeps.callOp = makeScriptedCallOp(() => {
        const edit = { tool: "Edit", outcome: "error", input: { file_path: "src/a.ts" } };
        mkdirSync(audit, { recursive: true });
        writeFileSync(
          join(audit, `${fc.runId}-${Date.now() + 5}-s.json`),
          JSON.stringify({ calls: [edit, edit, edit] }),
        );
        return { status: "DONE", commits: [], testSummary: "", interrupted: false };
      });
      await env.steps.branchFix([{ id: "B1", kind: "quality", severity: "important", issue: "x" }]);
      expect(env.steps.modelFor?.("branch-fix")).toMatchObject({
        agentName: expect.any(String),
        model: expect.any(String),
      });
      expect(logs.map((e) => e.message)).toContain("branch-fix: 3 Edit errors on src/a.ts, then gave up");
    } finally {
      resetLogger();
    }
  });
});

describe("buildFeatureEnv", () => {
  test("sink.update writes featureWorkflow into this run's result.json, keeping prior tokens", async () => {
    const { fc, env } = setup();
    await env.sink.update({ ...env.record, step: "branch-review" });
    const file = await readResult(fc.runDir);
    expect(file?.featureWorkflow?.step).toBe("branch-review");
    expect(file?.featureWorkflow?.tokensByRole["wf-implementer"]?.calls).toBe(1);
  });

  // nax#2547 / nax#2548: the machine's round caps come from the run's workflow config.
  test("limits carry workflow.maxBranchFixRounds and workflow.finalGateRepairRounds", () => {
    const { env } = setup(() => ({
      workflow: { ...makeFeatureContext().workflow, maxBranchFixRounds: 4, finalGateRepairRounds: 0 },
    }));
    expect(env.limits).toEqual({ maxBranchFixRounds: 4, finalGateRepairRounds: 0, ciRepairRounds: 1 });
  });

  // US-008: the CI repair cap is a workflow config value, like the other two.
  test("AC-1: limits carry the configured workflow.ciRepairRounds", () => {
    const { env } = setup(() => ({
      workflow: { ...makeFeatureContext().workflow, ciRepairRounds: 3 },
    }));
    expect(env.limits).toEqual({ maxBranchFixRounds: 2, finalGateRepairRounds: 1, ciRepairRounds: 3 });
  });

  test("sink.step sets the status.json workflow block", () => {
    const { env, blocks } = setup();
    env.sink.step("publish", { ...env.record, outcome: "draft", url: "u" });
    expect(blocks).toEqual([
      { step: "publish", stories: { "US-001": { state: "complete", round: 2 } }, outcome: "draft", url: "u" },
    ]);
  });

  test("AC-11: an aborted feature's adjudicator rethrows the advisor error", async () => {
    const error = new Error("advisor interrupted");
    const controller = new AbortController();
    controller.abort();
    const { env } = setup((runDir) => ({ runDir, runSignal: controller.signal }), {
      ...noDecisions,
      adviseBatch: async () => {
        throw error;
      },
    });
    await expect(
      env.steps.adjudicate([{ id: "B1", kind: "quality", severity: "important", issue: "drift" }]),
    ).rejects.toBe(error);
  });

  test("adjudicate is feature-scoped: default holds land as _run ledger lines (P4-R18)", async () => {
    const { fc, env } = setup();
    const rulings = await env.steps.adjudicate([{ id: "B1", kind: "quality", severity: "important", issue: "drift" }]);
    expect(rulings).toHaveLength(1);
    expect(rulings[0]?.action).toBe("hold");
    expect(await Bun.file(join(fc.runDir, "ledger.md")).text()).toContain("_run: Ruling: hold B1: drift");
  });
});

// US-003: the real sink emits `workflow:step` for every step but the terminal `done`, alongside the
// status block it already wrote. No hook is wired yet (US-004), so these read the singleton bus.
describe("buildFeatureEnv sink step events (US-003)", () => {
  let events: PipelineEvent[] = [];
  let off: (() => void) | undefined;

  beforeEach(() => {
    pipelineEventBus.clear();
    events = [];
    off = pipelineEventBus.onAll((event) => {
      events.push(event);
    });
  });

  afterEach(() => {
    off?.();
    off = undefined;
    pipelineEventBus.clear();
  });

  const stepEvents = (): PipelineEvent[] => events.filter((e) => e.type === "workflow:step");

  test("AC-9: sink.step('branch-review', record) emits exactly one workflow:step", () => {
    const { env } = setup();
    env.sink.step("branch-review", env.record);
    expect(stepEvents()).toEqual([{ type: "workflow:step", step: "branch-review" }]);
  });

  test("AC-10: sink.step('done', record) emits no workflow:step", () => {
    const { env } = setup();
    // The control: the same sink does emit for a real step, so the single event below is that one —
    // the terminal `done` call added nothing.
    env.sink.step("branch-review", env.record);
    env.sink.step("done", env.record);
    expect(stepEvents()).toEqual([{ type: "workflow:step", step: "branch-review" }]);
  });

  test("AC-15: sink.step('publish', record) keeps the status-block update alongside the step event", () => {
    const { env, blocks } = setup();
    env.sink.step("publish", { ...env.record, outcome: "draft", url: "u" });
    expect(blocks).toEqual([
      { step: "publish", stories: { "US-001": { state: "complete", round: 2 } }, outcome: "draft", url: "u" },
    ]);
    expect(stepEvents()).toEqual([{ type: "workflow:step", step: "publish" }]);
  });
});

// US-002: `opts.repair` is what routes a repair session's dispatch to `workflow-repair`. These go
// through the real `buildFeatureEnv` seam so the option -> `kind` -> op mapping is the production one.
describe("buildFeatureEnv repair routing (US-002)", () => {
  const findings = [{ id: "B1", kind: "quality", severity: "important", issue: "drift" }] as const;

  /** The op names and call contexts of every dispatch the step made, in order. */
  function dispatched(): { ops: string[]; contexts: CallContext[] } {
    const ops: string[] = [];
    const contexts: CallContext[] = [];
    _workflowDeps.git = async () => ({ stdout: "", exitCode: 0 });
    _workflowDeps.callOp = makeScriptedCallOp((op, _input, ctx) => {
      ops.push(op.name);
      contexts.push(ctx);
      return { status: "DONE", commits: [], testSummary: "", interrupted: false };
    });
    return { ops, contexts };
  }

  const setupWithReport = () =>
    setup((runDir) => ({ outputDir: join(runDir, "out"), reportPath: join(runDir, "feature-report.md") }));

  test("AC-1: branchFix(findings, { repair: true }) dispatches workflow-repair", async () => {
    const { ops } = dispatched();
    const { env } = setupWithReport();
    await env.steps.branchFix(findings, { repair: true });
    expect(ops).toEqual(["workflow-repair"]);
  });

  test("AC-2: branchFix(findings) dispatches workflow-branch-fix", async () => {
    const { ops } = dispatched();
    const { env } = setupWithReport();
    await env.steps.branchFix(findings);
    expect(ops).toEqual(["workflow-branch-fix"]);
  });

  test.each([{}, { repair: true }])(
    "leaves files untracked before the session uncommitted: %j (#3295)",
    async (opts) => {
      dispatched();
      const { env, fc } = setup((runDir) => ({ projectDir: runDir, reportPath: join(runDir, "feature-report.md") }));
      writeFileSync(join(fc.projectDir, "litter.txt"), "x");
      _workflowDeps.git = async (args) => ({
        stdout: args[0] === "rev-parse" ? fc.projectDir : args.includes("-z") ? "?? litter.txt\0" : "?? litter.txt\n",
        exitCode: 0,
      });
      let commits = 0;
      _workflowDeps.autoCommitIfDirty = async () => {
        commits += 1;
      };
      expect(await env.steps.branchFix(findings, opts)).toMatchObject({ autoCommitted: false, dirty: false });
      expect(commits).toBe(0);
    },
  );

  test("AC-3: a repair with a PR URL keeps the one forge read provider", async () => {
    const { ops, contexts } = dispatched();
    const { env } = setupWithReport();
    await env.steps.branchFix(findings, { repair: true, prUrl: "https://github.com/o/r/pull/7" });
    expect(ops).toEqual(["workflow-repair"]);
    expect(contexts[0]?.toolProviders).toHaveLength(1);
  });
});

// US-004: the repair round reaches `runBranchFix`, which builds the CI repair's own brief. These go
// through the real `buildFeatureEnv` seam, so the option -> prompt selection is the production one.
describe("buildFeatureEnv CI repair prompt (US-004)", () => {
  const findings = [{ id: "C1", kind: "gate", severity: "important", issue: "CI check e2e failed:\nboom" }] as const;

  /** The prompts of every dispatch the step made, in order, plus the op names. */
  function dispatched(): { ops: string[]; prompts: string[] } {
    const ops: string[] = [];
    const prompts: string[] = [];
    _workflowDeps.git = async () => ({ stdout: "", exitCode: 0 });
    _workflowDeps.callOp = makeScriptedCallOp((op, input) => {
      ops.push(op.name);
      if (typeof input === "object" && input !== null && "prompt" in input && typeof input.prompt === "string") {
        prompts.push(input.prompt);
      }
      return { status: "DONE", commits: [], testSummary: "", interrupted: false };
    });
    return { ops, prompts };
  }

  const setupWithReport = () =>
    setup((runDir) => ({ outputDir: join(runDir, "out"), reportPath: join(runDir, "feature-report.md") }));

  test("AC-11: a repair round dispatches the CI repair's brief, labelled with its round", async () => {
    const { ops, prompts } = dispatched();
    const { env } = setupWithReport();
    await env.steps.branchFix(findings, {
      repair: true,
      ciRound: 2,
      prUrl: "https://github.com/o/r/pull/7",
    });
    expect(ops).toEqual(["workflow-repair"]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("CI repair r2");
    expect(prompts[0]).toContain("You are repairing the CI of pull request https://github.com/o/r/pull/7.");
  });

  test("AC-12: a repair with no round keeps the branch-fix brief", async () => {
    const { prompts } = dispatched();
    const { env } = setupWithReport();
    await env.steps.branchFix(findings, { repair: true });
    expect(prompts[0]).toContain("You are fixing a feature branch after its whole-branch review");
    expect(prompts[0]).not.toContain("CI repair");
  });

  test("an ordinary branch fix keeps the branch-fix brief", async () => {
    const { prompts } = dispatched();
    const { env } = setupWithReport();
    await env.steps.branchFix(findings);
    expect(prompts[0]).toContain("You are fixing a feature branch after its whole-branch review");
  });
});

// US-006: the repair review is the live branch re-review over the repair's own committed diff. This
// goes through the real `buildFeatureEnv` seam, so the op, its openIds and the base the package is
// built from are the production ones.
describe("buildFeatureEnv repair review wiring (US-006)", () => {
  const findings = [{ id: "G1", kind: "gate", severity: "important", issue: "lint failed" }] as const;
  const VERDICT = { verdicts: [{ id: "G1", addressed: true, note: "lint is clean now" }], newFindings: [] };

  /** Every dispatch's op name and input, plus every git range the re-review package was built from. */
  function dispatched(): { ops: string[]; inputs: unknown[]; ranges: string[] } {
    const ops: string[] = [];
    const inputs: unknown[] = [];
    const ranges: string[] = [];
    _workflowDeps.git = async (args) => {
      const range = args.find((arg) => arg.endsWith("..HEAD"));
      if (range !== undefined) ranges.push(range);
      return { stdout: "", exitCode: 0 };
    };
    _workflowDeps.callOp = makeScriptedCallOp((op, input) => {
      ops.push(op.name);
      inputs.push(input);
      return VERDICT;
    });
    return { ops, inputs, ranges };
  }

  const setupWithReport = () =>
    setup((runDir) => ({ outputDir: join(runDir, "out"), reportPath: join(runDir, "feature-report.md") }));

  test("AC-4: repairReview([G1], 'h1') dispatches workflow-re-review with openIds ['G1'] over h1..HEAD", async () => {
    const { ops, inputs, ranges } = dispatched();
    const { env } = setupWithReport();
    assertDefined(env.steps.repairReview, "steps.repairReview");
    const outcome = await env.steps.repairReview(findings, "h1");
    expect(ops).toEqual(["workflow-re-review"]);
    expect(inputs[0]).toMatchObject({ openIds: ["G1"], timeoutMs: expect.any(Number) });
    expect(ranges).toContain("h1..HEAD");
    expect(outcome).toEqual({ ran: true, verdict: VERDICT });
  });
});

// US-008: the production seam. The publish step reads the failed CI checks of the PR it opened, and
// the reader is the real forge reader — so these go through `buildFeatureEnv(...).steps`.
describe("buildFeatureEnv CI failure reader (US-008)", () => {
  const REF: PrRef = { forge: "github", host: "github.com", repo: "o/r", number: 9 };
  const PR_URL = "https://github.com/o/r/pull/9";
  const forgeDeps = (): ForgeDeps => ({
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    readText: async () => null,
  });

  test("AC-2: the PR number, the forge deps and the project dir resolve the PR ref", async () => {
    const forge = forgeDeps();
    const calls: unknown[][] = [];
    _ciFailuresDeps.forge = forge;
    _ciFailuresDeps.resolvePrRef = async (number, deps, cwd) => {
      calls.push([number, deps, cwd]);
      return REF;
    };
    _ciFailuresDeps.readFailedChecks = async () => [];
    const { env } = setup();
    assertDefined(env.steps.readCiFailures, "steps.readCiFailures");
    await env.steps.readCiFailures({ url: PR_URL, head: "abc" });
    expect(calls).toEqual([[9, forge, "/repo"]]);
  });

  test("AC-3: the resolved ref, the head, the forge deps and the project dir read the failed checks", async () => {
    const forge = forgeDeps();
    const calls: unknown[][] = [];
    _ciFailuresDeps.forge = forge;
    _ciFailuresDeps.resolvePrRef = async () => REF;
    _ciFailuresDeps.readFailedChecks = async (ref, head, deps, cwd) => {
      calls.push([ref, head, deps, cwd]);
      return [];
    };
    const { env } = setup();
    assertDefined(env.steps.readCiFailures, "steps.readCiFailures");
    await env.steps.readCiFailures({ url: PR_URL, head: "abc" });
    expect(calls).toEqual([[REF, "abc", forge, "/repo"]]);
  });

  test("AC-4: the failed checks the forge read are what the step returns", async () => {
    const checks = [{ name: "e2e", url: "u", excerpt: "boom" }];
    _ciFailuresDeps.forge = forgeDeps();
    _ciFailuresDeps.resolvePrRef = async () => REF;
    _ciFailuresDeps.readFailedChecks = async () => checks;
    const { env } = setup();
    assertDefined(env.steps.readCiFailures, "steps.readCiFailures");
    expect(await env.steps.readCiFailures({ url: PR_URL, head: "abc" })).toEqual(checks);
  });
});
