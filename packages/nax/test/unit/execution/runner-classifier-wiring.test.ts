/**
 * Run-start wiring of the shadow story classifier (`runClassifierStep`), and its
 * call site in `runExecutionPhase`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  makeMockRuntime,
  makeNaxConfig,
  makePluginRegistry,
  makePRD,
  makeStatusWriter,
  makeStory,
} from "@test/helpers";
import type { NaxConfig } from "@/config";
import { _classifierWiringDeps, runClassifierStep } from "@/execution/classifier-step";
import type { RunnerExecutionOptions } from "@/execution/runner-execution";
import { runExecutionPhase } from "@/execution/runner-execution";
import { _unifiedExecutorDeps } from "@/execution/unified-executor";
import { addSink, initLogger, type LogEntry, resetLogger } from "@/logger";
import type { ClassifierDecision, PRD } from "@/prd";
import type { classifyPendingStories as classifyPending } from "@/routing/classifier";
import type { CostEvent } from "@/runtime";
import { createNoOpCostAggregator } from "@/runtime";
import { COST_ROW_SCHEMA_VERSION } from "@/runtime/middleware";

const origWiring = { ..._classifierWiringDeps };
const origRunIteration = _unifiedExecutorDeps.runIteration;
const origPreflight = _unifiedExecutorDeps.runWorkflowPreflight;

let logEntries: LogEntry[] = [];
let saves: Array<{ prd: PRD; path: string }> = [];

function configWithMode(mode: "off" | "shadow"): NaxConfig {
  return makeNaxConfig({ routing: { classifier: { mode } } });
}

function makeOptions(
  mode: "off" | "shadow",
  dryRun = false,
  costAggregator = createNoOpCostAggregator(),
): RunnerExecutionOptions {
  const runtime = makeMockRuntime({ costAggregator });
  return {
    prdPath: "/tmp/nax-classifier-wiring/prd.json",
    workdir: "/tmp/nax-classifier-wiring",
    config: configWithMode(mode),
    hooks: { hooks: {}, _skipGlobal: false },
    feature: "feat-cls",
    featureDir: undefined,
    dryRun,
    useBatch: false,
    statusWriter: makeStatusWriter(),
    statusFile: "/tmp/nax-classifier-wiring/status.json",
    logFilePath: undefined,
    runId: "run-cls",
    startedAt: new Date().toISOString(),
    startTime: Date.now(),
    formatterMode: "quiet",
    headless: false,
    parallel: undefined,
    abortSignal: new AbortController().signal,
    sessionManager: runtime.sessionManager,
    runtime,
    agentManager: runtime.agentManager,
    pluginProviderCache: undefined,
    providerWeightsCache: undefined,
  };
}

const pendingPRD = (): PRD =>
  makePRD({ feature: "feat-cls", userStories: [makeStory({ id: "US-001", status: "pending", passes: false })] });

beforeEach(() => {
  Object.assign(_classifierWiringDeps, origWiring);
  saves = [];
  _classifierWiringDeps.savePRD = async (prd, path) => {
    saves.push({ prd, path });
  };
  resetLogger();
  logEntries = [];
  initLogger({ level: "debug" });
  addSink((e) => logEntries.push(e));
});

afterEach(() => {
  Object.assign(_classifierWiringDeps, origWiring);
  _unifiedExecutorDeps.runIteration = origRunIteration;
  _unifiedExecutorDeps.runWorkflowPreflight = origPreflight;
  resetLogger();
});

describe("runClassifierStep", () => {
  test("shadow, not dry-run: classifies the ready stories and saves the returned PRD", async () => {
    const prd = pendingPRD();
    const returned: PRD = { ...prd, feature: "changed" };
    const calls: string[][] = [];
    _classifierWiringDeps.classifyPendingStories = async (_p, stories) => {
      calls.push(stories.map((s) => s.id));
      return returned;
    };

    const result = await runClassifierStep(makeOptions("shadow"), prd);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(["US-001"]);
    expect(saves).toEqual([{ prd: returned, path: "/tmp/nax-classifier-wiring/prd.json" }]);
    expect(result).toBe(returned);
  });

  test("every unfinished story is classified, including ones with unmet in-PRD dependencies", async () => {
    const prd = makePRD({
      feature: "feat-cls",
      userStories: [
        makeStory({ id: "US-001", status: "pending", passes: false }),
        makeStory({ id: "US-002", status: "pending", passes: false, dependencies: ["US-001"] }),
        makeStory({ id: "US-003", status: "pending", passes: false, dependencies: ["US-002"] }),
        makeStory({ id: "US-004", status: "passed", passes: true }),
        makeStory({ id: "US-005", status: "skipped", passes: false }),
        makeStory({ id: "US-006", status: "failed", passes: false }),
        makeStory({ id: "US-007", status: "paused", passes: false }),
        makeStory({ id: "US-008", status: "blocked", passes: false }),
      ],
    });
    const calls: string[][] = [];
    _classifierWiringDeps.classifyPendingStories = async (p, stories) => {
      calls.push(stories.map((s) => s.id));
      return p;
    };

    await runClassifierStep(makeOptions("shadow"), prd);

    expect(calls).toEqual([["US-001", "US-002", "US-003", "US-007", "US-008"]]);
  });

  test("an unchanged PRD (same object) is not saved", async () => {
    const prd = pendingPRD();
    _classifierWiringDeps.classifyPendingStories = async (p) => p;
    const result = await runClassifierStep(makeOptions("shadow"), prd);
    expect(saves).toEqual([]);
    expect(result).toBe(prd);
  });

  test("dry-run: the classifier is not called", async () => {
    let called = 0;
    _classifierWiringDeps.classifyPendingStories = async (p) => {
      called++;
      return p;
    };
    const prd = pendingPRD();
    expect(await runClassifierStep(makeOptions("shadow", true), prd)).toBe(prd);
    expect(called).toBe(0);
  });

  test("mode off: the classifier is not called", async () => {
    let called = 0;
    _classifierWiringDeps.classifyPendingStories = async (p) => {
      called++;
      return p;
    };
    const prd = pendingPRD();
    expect(await runClassifierStep(makeOptions("off"), prd)).toBe(prd);
    expect(called).toBe(0);
  });

  test("a throw is logged as a warn and the original PRD is returned", async () => {
    _classifierWiringDeps.classifyPendingStories = async () => {
      throw new Error("boom");
    };
    const prd = pendingPRD();
    expect(await runClassifierStep(makeOptions("shadow"), prd)).toBe(prd);
    const warn = logEntries.find((e) => e.message === "Classifier step failed");
    expect(warn?.level).toBe("warn");
    expect(warn?.stage).toBe("routing");
    expect(saves).toEqual([]);
  });
});

const DECIDED_AT = "2026-12-21T01:02:03.000Z";

function decision(over: Partial<ClassifierDecision> = {}): ClassifierDecision {
  return {
    mode: "shadow",
    model: "openrouter/~typesafe/jev-latest",
    level: 1,
    complexity: "simple",
    usage: { inputTokens: 673, outputTokens: 12 },
    costUsd: 0.00003,
    decidedAt: DECIDED_AT,
    ...over,
  };
}

function recordingAggregator(rows: CostEvent[]) {
  return { ...createNoOpCostAggregator(), record: (e: CostEvent) => void rows.push(e) };
}

/** A classifier that reports `asked` through the step's onAsked seam and returns a changed PRD. */
function askingClassifier(asked: Array<[string, ClassifierDecision]>, changed?: PRD) {
  return async (prd: PRD, _stories: unknown, _config: unknown, deps?: Parameters<typeof classifyPending>[3]) => {
    for (const [id, d] of asked) {
      const story = prd.userStories.find((s) => s.id === id);
      if (story !== undefined) deps?.onAsked?.(story, d);
    }
    return changed ?? { ...prd, feature: "changed" };
  };
}

describe("runClassifierStep cost rows", () => {
  test("an asked decision with usage records one row with the full attribution", async () => {
    const rows: CostEvent[] = [];
    _classifierWiringDeps.classifyPendingStories = askingClassifier([["US-001", decision()]]);

    await runClassifierStep(makeOptions("shadow", false, recordingAggregator(rows)), pendingPRD());

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      runId: "run-cls",
      schemaVersion: COST_ROW_SCHEMA_VERSION,
      agentName: "classifier",
      model: "openrouter/~typesafe/jev-latest",
      stage: "classifier",
      sessionRole: "classifier",
      featureName: "feat-cls",
      storyId: "US-001",
      tokens: { input: 673, output: 12 },
      costUsd: 0.00003,
      estimatedCostUsd: 0.00003,
      exactCostUsd: 0,
      confidence: "estimated",
      pricingSource: "catalog-rates",
      ts: Date.parse(DECIDED_AT),
    });
    expect(typeof rows[0]?.projectKey).toBe("string");
  });

  test("cache token counts are carried on the row", async () => {
    const rows: CostEvent[] = [];
    const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 3 };
    _classifierWiringDeps.classifyPendingStories = askingClassifier([["US-001", decision({ usage })]]);
    await runClassifierStep(makeOptions("shadow", false, recordingAggregator(rows)), pendingPRD());
    expect(rows[0]?.tokens).toEqual({ input: 10, output: 2, cacheRead: 5, cacheWrite: 3 });
  });

  test("a fallback decision that consumed tokens records a row", async () => {
    const rows: CostEvent[] = [];
    _classifierWiringDeps.classifyPendingStories = askingClassifier([["US-001", decision({ fallback: "malformed" })]]);
    await runClassifierStep(makeOptions("shadow", false, recordingAggregator(rows)), pendingPRD());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.storyId).toBe("US-001");
  });

  test("an unpriced decision records a zero-cost row without a pricing source", async () => {
    const rows: CostEvent[] = [];
    const { costUsd: _unused, ...unpriced } = decision();
    _classifierWiringDeps.classifyPendingStories = askingClassifier([["US-001", unpriced]]);
    await runClassifierStep(makeOptions("shadow", false, recordingAggregator(rows)), pendingPRD());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.costUsd).toBe(0);
    expect(rows[0]).not.toHaveProperty("pricingSource");
  });

  test("an asked decision without usage records no row", async () => {
    const rows: CostEvent[] = [];
    const { usage: _unused, ...noUsage } = decision();
    _classifierWiringDeps.classifyPendingStories = askingClassifier([["US-001", noUsage]]);
    await runClassifierStep(makeOptions("shadow", false, recordingAggregator(rows)), pendingPRD());
    expect(rows).toEqual([]);
  });

  test("decisions that were not asked (re-derived or pre-existing) record no row", async () => {
    const rows: CostEvent[] = [];
    const prd = makePRD({
      feature: "feat-cls",
      userStories: [makeStory({ id: "US-001", status: "pending", passes: false, classifierDecision: decision() })],
    });
    // The returned PRD carries decisions with usage, but the classifier asked about no story.
    _classifierWiringDeps.classifyPendingStories = askingClassifier([], {
      ...prd,
      userStories: prd.userStories.map((s) => ({ ...s, classifierDecision: decision({ level: 2 }) })),
    });
    await runClassifierStep(makeOptions("shadow", false, recordingAggregator(rows)), prd);
    expect(rows).toEqual([]);
  });

  test("one row per asked story", async () => {
    const rows: CostEvent[] = [];
    const prd = makePRD({
      feature: "feat-cls",
      userStories: [
        makeStory({ id: "US-001", status: "pending", passes: false }),
        makeStory({ id: "US-002", status: "pending", passes: false }),
      ],
    });
    _classifierWiringDeps.classifyPendingStories = askingClassifier([
      ["US-001", decision()],
      ["US-002", decision()],
    ]);
    await runClassifierStep(makeOptions("shadow", false, recordingAggregator(rows)), prd);
    expect(rows.map((r) => r.storyId)).toEqual(["US-001", "US-002"]);
  });

  test("a throwing aggregator is logged; the decisions are still saved and returned", async () => {
    const returned: PRD = { ...pendingPRD(), feature: "changed" };
    const throwing = {
      ...createNoOpCostAggregator(),
      record: () => {
        throw new Error("ledger down");
      },
    };
    _classifierWiringDeps.classifyPendingStories = askingClassifier([["US-001", decision()]], returned);

    const result = await runClassifierStep(makeOptions("shadow", false, throwing), pendingPRD());

    expect(result).toBe(returned);
    expect(saves).toHaveLength(1);
    const warn = logEntries.find((e) => e.message === "Classifier cost row not recorded");
    expect(warn?.level).toBe("warn");
  });

  test("dry-run and mode off record no rows", async () => {
    const rows: CostEvent[] = [];
    _classifierWiringDeps.classifyPendingStories = askingClassifier([["US-001", decision()]]);
    await runClassifierStep(makeOptions("shadow", true, recordingAggregator(rows)), pendingPRD());
    await runClassifierStep(makeOptions("off", false, recordingAggregator(rows)), pendingPRD());
    expect(rows).toEqual([]);
  });
});

describe("runExecutionPhase classifier call site", () => {
  test("a throwing classifier does not stop the run reaching executeUnified", async () => {
    _classifierWiringDeps.classifyPendingStories = async () => {
      throw new Error("boom");
    };
    _unifiedExecutorDeps.runWorkflowPreflight = async () => {};
    let iterated = 0;
    _unifiedExecutorDeps.runIteration = async () => {
      iterated++;
      return {
        prd: makePRD({
          feature: "feat-cls",
          userStories: [makeStory({ id: "US-001", status: "passed", passes: true })],
        }),
        storiesCompletedDelta: 0,
        costDelta: 0,
        prdDirty: false,
        finalAction: "continue",
      };
    };

    await runExecutionPhase(makeOptions("shadow"), pendingPRD(), makePluginRegistry());

    expect(iterated).toBeGreaterThan(0);
    expect(logEntries.some((e) => e.message === "Classifier step failed")).toBe(true);
  });
});
