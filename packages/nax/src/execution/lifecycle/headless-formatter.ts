/**
 * Headless Output Formatting
 *
 * The run header, footer and advisory summary a non-interactive run prints.
 * Every `nax run` (and every `nax chat`-launched run) is headless, so this is the
 * run's only stdout output besides the logger. Extracted from runner.ts.
 */

import chalk from "chalk";
import { formatAdvisorySummary, formatRunSummary, type RunSummary, type WorkflowSummaryView } from "@/log-format";
import type { AdvisoryFindingSummaryEntry } from "@/runtime";
import { NAX_VERSION } from "@/version";

export interface RunHeaderOptions {
  feature: string;
  totalStories: number;
  pendingStories: number;
  workdir: string;
  formatterMode: "quiet" | "normal" | "verbose" | "json";
}

export interface RunFooterOptions {
  authRelogins?: readonly string[];
  finalCounts: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    /**
     * This session's `complete-gate-open` closures (#2879). The PRD marks them passed, so they
     * are already inside `passed`; the footer moves them to their own line.
     */
    gateOpen?: number;
  };
  durationMs: number;
  totalCost: number;
  startedAt: string;
  completedAt: string;
  formatterMode: "quiet" | "normal" | "verbose" | "json";
  /** Workflow mode (nax#2491): the split behind `durationMs`. */
  workflowTiming?: { storiesDurationMs: number; featureWorkflowDurationMs: number };
  /** Pipeline mode (nax#2494): the split behind `durationMs` between the story loops and the end phase (finish, ...). */
  endPhaseTiming?: { storiesDurationMs: number; endPhaseDurationMs: number };
  workflowSummary?: WorkflowSummaryView | undefined;
}

/**
 * Output run header in headless mode
 */
export async function outputRunHeader(options: RunHeaderOptions): Promise<void> {
  const { feature, totalStories, pendingStories, workdir, formatterMode } = options;

  if (formatterMode === "json") {
    return;
  }

  console.log("");
  console.log(chalk.bold(chalk.blue("═".repeat(60))));
  console.log(chalk.bold(chalk.blue(`  ▶ NAX v${NAX_VERSION} — RUN STARTED`)));
  console.log(chalk.blue("═".repeat(60)));
  console.log(`  ${chalk.gray("Feature:")}  ${chalk.cyan(feature)}`);
  console.log(`  ${chalk.gray("Stories:")}  ${chalk.cyan(`${totalStories} total, ${pendingStories} pending`)}`);
  console.log(`  ${chalk.gray("Path:")}     ${chalk.dim(workdir)}`);
  console.log(chalk.blue("═".repeat(60)));
  console.log("");
}

/**
 * Output run footer in headless mode
 */
export function outputRunFooter(options: RunFooterOptions): void {
  const {
    finalCounts,
    durationMs,
    totalCost,
    startedAt,
    completedAt,
    formatterMode,
    workflowTiming,
    endPhaseTiming,
    workflowSummary,
  } = options;

  if (formatterMode === "json") {
    return;
  }

  const gateOpen = Math.min(finalCounts.gateOpen ?? 0, finalCounts.passed);
  const runSummary: RunSummary = {
    authRelogins: options.authRelogins,
    total: finalCounts.total,
    passed: finalCounts.passed - gateOpen,
    gateOpen,
    failed: finalCounts.failed,
    skipped: finalCounts.skipped,
    durationMs,
    totalCost,
    startedAt,
    completedAt,
    ...(workflowTiming
      ? {
          storiesDurationMs: workflowTiming.storiesDurationMs,
          featureWorkflowDurationMs: workflowTiming.featureWorkflowDurationMs,
        }
      : {}),
    ...(endPhaseTiming
      ? { storiesDurationMs: endPhaseTiming.storiesDurationMs, endPhaseDurationMs: endPhaseTiming.endPhaseDurationMs }
      : {}),
    ...(workflowSummary ? { workflow: workflowSummary } : {}),
  };

  const summaryOutput = formatRunSummary(runSummary, {
    mode: formatterMode,
    useColor: true,
  });

  console.log(summaryOutput);
}

/**
 * Output the non-blocking (advisory) review findings summary in headless mode.
 * §2.1 — surfaces sub-threshold review findings that would otherwise only exist
 * in the on-disk review-audit trail. No-op when there are none, or in json mode
 * (findings are available via the review-audit JSONL trail instead).
 */
export function outputAdvisoryFindingsSummary(
  findings: readonly AdvisoryFindingSummaryEntry[],
  formatterMode: "quiet" | "normal" | "verbose" | "json",
): void {
  if (findings.length === 0 || formatterMode === "json") {
    return;
  }

  const output = formatAdvisorySummary(findings, { mode: formatterMode, useColor: true });
  if (output) {
    console.log(output);
  }
}
