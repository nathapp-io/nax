/**
 * US-001 — every `nax run` is headless.
 *
 * AC-1..AC-3 pin the logger contract `initRunLogging` wires: the resolved
 * formatterMode reaches the console and console output is never suppressed, so
 * a terminal `nax run` shows the same formatted lines a piped one does.
 *
 * AC-4/AC-5 pin the run() wiring: `executeSingleAgentRun` forwards
 * `headless: true` and the resolved formatterMode whatever the caller or the
 * environment says. Both are captured through the real
 * `_runnerDeps.runExecutionPhase` seam — the stub records the options object
 * `run()` built and then throws, so the test ends right after setup.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { cleanupTempDir, makeNaxConfig, makePRD, makeStory, makeTempDir, withEnvVars } from "@test/helpers";
import { _runnerDeps, _runnerReentrancyGuard } from "@/execution";
import { getLogger, getSafeLogger, resetLogger } from "@/logger";
import { PipelineEventEmitter } from "@/pipeline/events";
import { getRunsDir } from "@/utils/paths";
// biome-ignore lint/style/noRestrictedImports: CLI entry helpers live in bin/, outside the @/ source alias.
import { type FormatterMode, initRunLogging, type RunLogSetup } from "../../../bin/run-action";
// biome-ignore lint/style/noRestrictedImports: CLI entry helpers live in bin/, outside the @/ source alias.
import { executeSingleAgentRun } from "../../../bin/run-action-execute";

const FEATURE = "feat";
const PROBE_STAGE = "probe.stage";
const PROBE_MESSAGE = "probe message";

/** The options object `run()` hands to its execution phase. */
type ExecutionPhaseOptions = Parameters<typeof _runnerDeps.runExecutionPhase>[0];

describe("nax run logging is always headless", () => {
  let out: string;
  let consoleLines: string[];
  let originalConsoleLog: typeof console.log;

  beforeEach(() => {
    resetLogger();
    out = makeTempDir("run-headless-");
    consoleLines = [];
    originalConsoleLog = console.log;
    console.log = ((line: string) => {
      consoleLines.push(line);
    }) as typeof console.log;
  });

  afterEach(async () => {
    console.log = originalConsoleLog;
    // Await the batched JSONL writes before the temp dir goes away, otherwise an
    // in-flight appendFile lands after cleanup and logs an ENOENT warning.
    await getSafeLogger()?.flush();
    resetLogger();
    cleanupTempDir(out);
  });

  /** The real run-logging helper: no `isTTY`, no `headless` flag, nothing but the resolved mode. */
  function initLogging(formatterMode: FormatterMode): RunLogSetup {
    return initRunLogging({
      options: { feature: FEATURE, dryRun: true, dir: out },
      config: makeNaxConfig({ outputDir: out }),
      workdir: out,
      logLevel: "info",
      formatterMode,
    });
  }

  test("AC-1: normal mode writes the message to the console with no headless flag", async () => {
    await withEnvVars({ NAX_HEADLESS: undefined }, () => {
      initLogging("normal");
      getLogger().info(PROBE_STAGE, PROBE_MESSAGE);
    });

    expect(consoleLines.length).toBeGreaterThan(0);
    expect(consoleLines.join("\n")).toContain(PROBE_MESSAGE);
  });

  test("AC-2: verbose mode writes formatted text, not raw JSONL", async () => {
    await withEnvVars({ NAX_HEADLESS: undefined }, () => {
      initLogging("verbose");
      getLogger().info(PROBE_STAGE, PROBE_MESSAGE);
    });

    const line = consoleLines[0] ?? "";
    expect(line).toContain(PROBE_STAGE);
    expect(line.startsWith("{")).toBe(false);
  });

  test("AC-3: json mode writes one JSONL line carrying the message", async () => {
    await withEnvVars({ NAX_HEADLESS: undefined }, () => {
      initLogging("json");
      getLogger().info(PROBE_STAGE, PROBE_MESSAGE);
    });

    const line = consoleLines[0] ?? "";
    expect(line.startsWith("{")).toBe(true);
    expect(JSON.parse(line).message).toBe(PROBE_MESSAGE);
  });

  /**
   * Drive the real `run()` far enough to capture the options it builds for its
   * execution phase, then stop: the fixture is the one
   * test/integration/execution/run-artifact-registration.test.ts AC-1 uses
   * (written prd.json, dryRun, skipPrecheck, reentrancy guard reset).
   */
  async function captureExecutionPhaseOptions(formatterMode: FormatterMode): Promise<ExecutionPhaseOptions> {
    const logged = initLogging("normal");
    const featureDir = join(out, ".nax", "features", FEATURE);
    const prdPath = join(featureDir, "prd.json");
    await mkdir(featureDir, { recursive: true });
    await writeFile(
      prdPath,
      JSON.stringify(makePRD({ feature: FEATURE, userStories: [makeStory({ id: "US-1", status: "pending" })] })),
    );

    const registryDir = join(getRunsDir(), `${basename(out)}-${FEATURE}-${logged.runId}`);
    const originalDeps = { ..._runnerDeps };
    _runnerReentrancyGuard.inFlight = false;
    let captured: ExecutionPhaseOptions | undefined;
    _runnerDeps.runExecutionPhase = async (options) => {
      captured = options;
      throw new Error("[test] stop after setup");
    };
    try {
      await executeSingleAgentRun({
        options: { feature: FEATURE, dir: out, dryRun: true, batch: false, skipPrecheck: true },
        config: makeNaxConfig({ outputDir: out }),
        hooks: { hooks: {}, _skipGlobal: false },
        prdPath,
        workdir: out,
        featureDir,
        eventEmitter: new PipelineEventEmitter(),
        statusFilePath: join(out, "status.json"),
        logFilePath: logged.logFilePath,
        runId: logged.runId,
        formatterMode,
      }).catch(() => {});
    } finally {
      Object.assign(_runnerDeps, originalDeps);
      _runnerReentrancyGuard.inFlight = false;
      await rm(registryDir, { recursive: true, force: true });
    }

    if (captured === undefined) {
      throw new Error(`[test] run() never reached its execution phase (formatterMode: ${formatterMode})`);
    }
    return captured;
  }

  test("AC-4: verbose formatterMode reaches run() with headless: true", async () => {
    const execution = await withEnvVars({ NAX_HEADLESS: undefined }, () => captureExecutionPhaseOptions("verbose"));

    expect(execution.headless).toBe(true);
    expect(execution.formatterMode).toBe("verbose");
  });

  test("AC-5: quiet formatterMode reaches run() with headless: true", async () => {
    const execution = await withEnvVars({ NAX_HEADLESS: undefined }, () => captureExecutionPhaseOptions("quiet"));

    expect(execution.headless).toBe(true);
    expect(execution.formatterMode).toBe("quiet");
  });
});
