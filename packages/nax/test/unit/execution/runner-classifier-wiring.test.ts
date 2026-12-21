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
import type { PRD } from "@/prd";

const origWiring = { ..._classifierWiringDeps };
const origRunIteration = _unifiedExecutorDeps.runIteration;
const origPreflight = _unifiedExecutorDeps.runWorkflowPreflight;

let logEntries: LogEntry[] = [];
let saves: Array<{ prd: PRD; path: string }> = [];

function configWithMode(mode: "off" | "shadow"): NaxConfig {
  return makeNaxConfig({ routing: { classifier: { mode } } });
}

function makeOptions(mode: "off" | "shadow", dryRun = false): RunnerExecutionOptions {
  const runtime = makeMockRuntime();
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
