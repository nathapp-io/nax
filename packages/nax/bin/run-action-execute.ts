/**
 * Execution-phase functions for the `nax run` CLI action (bin/nax.ts): the
 * deferred-schedule wait, the bake-off hand-off, the single-agent run() call
 * and the run summary.
 *
 * US-001: every `nax run` is headless — there is no run TUI to mount or
 * unmount, so these helpers only print. See bin/run-action.ts's header for the
 * extraction boundaries (BUG-15/ENH-47 source-signature tests, no back
 * imports). Everything here takes and returns explicit parameters; nothing may
 * import from bin/nax.ts.
 */

import chalk from "chalk";
import type { NaxConfig } from "../src/config";
import { run } from "../src/execution";
import type { LoadedHooksConfig } from "../src/hooks";
import type { PipelineEventEmitter } from "../src/pipeline/events";
import { waitForSchedule } from "../src/schedule";
import type { FormatterMode, ResolvedScheduleGate, RunActionOptions } from "./run-action";

/**
 * Wait out a deferred --schedule start; prints the cancellation and exits 0
 * when the wait is interrupted (Ctrl+C).
 */
export async function waitForScheduledRun(params: {
  scheduleGate: ResolvedScheduleGate;
  feature: string;
  formatterMode: FormatterMode;
  isTTY: boolean;
}): Promise<void> {
  const { scheduleGate, feature, formatterMode, isTTY } = params;
  if (!scheduleGate.target) return;

  const scheduleController = new AbortController();
  const onSigint = () => scheduleController.abort();
  process.once("SIGINT", onSigint);
  const outcome = await waitForSchedule(scheduleGate.target, {
    label: feature,
    // --json needs countdown-free output for clean machine parsing, and a
    // genuinely piped/redirected stdout (no TTY) would just accumulate
    // literal \r characters instead of overwriting a line. A real terminal
    // still gets the live countdown — headless execution says nothing about
    // whether a human is watching stdout.
    quiet: formatterMode === "json" || !isTTY,
    signal: scheduleController.signal,
  });
  process.removeListener("SIGINT", onSigint);
  if (outcome === "cancelled") {
    // BUG-22: nothing is mounted over stdout, so the message is the only output.
    console.log(chalk.dim("\nScheduled run cancelled."));
    process.exit(0);
  }
}

/**
 * Bake-off routing: hand off to the bake-off coordinator and skip the
 * single-agent path. Always terminates the process with the bake-off exit
 * outcome.
 */
export async function runBakeoffMode(params: {
  options: RunActionOptions;
  workdir: string;
  outputDir: string;
  config: NaxConfig;
}): Promise<never> {
  const { options, workdir, outputDir, config } = params;
  const { handleRunAction, _bakeoffCliDeps } = await import("../src/bakeoff");
  const bakeoffResult = await handleRunAction(
    {
      compare: options.compare,
      feature: options.feature,
      projectRoot: workdir,
      outputDir,
      config,
      maxCostUsd: options.maxCost !== undefined ? Number(options.maxCost) : undefined,
    },
    _bakeoffCliDeps,
  );
  const { renderBakeoffReport } = await import("../src/bakeoff");
  const report = renderBakeoffReport(bakeoffResult as import("../src/bakeoff").BakeoffResult);
  console.log(report);
  const exitOutcome =
    typeof (bakeoffResult as { outcome?: number })?.outcome === "number"
      ? (bakeoffResult as { outcome: number }).outcome
      : 0;
  process.exit(exitOutcome);
}

/**
 * The single-agent run() call. US-001: `headless: true` and the resolved
 * `formatterMode` are always forwarded — a `nax run` never has an alternative
 * output mode to fall back to. The runtime builds its own
 * AgentStreamEventBus, so no observer bus is passed here.
 */
export async function executeSingleAgentRun(params: {
  options: RunActionOptions;
  config: NaxConfig;
  hooks: LoadedHooksConfig;
  prdPath: string;
  workdir: string;
  featureDir: string;
  eventEmitter: PipelineEventEmitter;
  statusFilePath: string;
  logFilePath: string;
  runId?: string;
  formatterMode: FormatterMode;
  chatAsksDir?: string;
  chatAskSecret?: Uint8Array;
}): Promise<Awaited<ReturnType<typeof run>>> {
  const {
    options,
    config,
    hooks,
    prdPath,
    workdir,
    featureDir,
    eventEmitter,
    statusFilePath,
    logFilePath,
    runId,
    formatterMode,
  } = params;

  return await run({
    prdPath,
    workdir,
    config,
    hooks,
    feature: options.feature,
    featureDir,
    dryRun: options.dryRun,
    useBatch: options.batch ?? true,
    eventEmitter,
    statusFile: statusFilePath,
    logFilePath,
    ...(runId ? { runId } : {}),
    formatterMode,
    headless: true,
    chatAsksDir: params.chatAsksDir,
    chatAskSecret: params.chatAskSecret,
    skipPrecheck: options.skipPrecheck ?? false,
    resumeMode: options.fresh === true || options.resume === false ? "fresh" : "auto",
    ...(options.publishOnly === true ? { publishOnly: true } : {}),
  });
}

/** The run summary, printed after every `nax run` — `nax chat` is the live view. */
export function printRunSummary(result: Awaited<ReturnType<typeof run>>): void {
  console.log(chalk.dim("\n── Summary ──────────────────────────────────"));
  console.log(chalk.dim(`   Iterations:  ${result.iterations}`));
  console.log(chalk.dim(`   Completed:   ${result.storiesCompleted}`));
  console.log(chalk.dim(`   Cost:        $${result.totalCost.toFixed(4)}`));
  console.log(chalk.dim(`   Duration:    ${(result.durationMs / 1000 / 60).toFixed(1)} min`));
}
