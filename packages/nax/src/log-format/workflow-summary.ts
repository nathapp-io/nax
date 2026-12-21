/**
 * The workflow-mode section of the run summary (nax#2491 P5): where the time went, what each
 * role cost, how many rounds each story took, and what became of the branch findings.
 * Pure presentation over a plain view; src/workflow builds the view from result.json.
 */

import { stripControlChars } from "@nathapp/nax-agent/internal";
import chalk from "chalk";
import { type ChalkLike, createNoopChalk } from "./chalk-like.js";
import { formatCost, formatDuration } from "./formatter.js";
import type { WorkflowSummaryView } from "./types.js";

const ROLE_WIDTH = 16;

/** `stories 139m 53s + feature workflow 17m 35s`. */
export function formatDurationSplit(storiesMs: number, featureWorkflowMs: number): string {
  return `stories ${formatDuration(storiesMs)} + feature workflow ${formatDuration(featureWorkflowMs)}`;
}

/** `stories 139m 53s + end phase 17m 35s` (pipeline mode: finish, ...). */
export function formatEndPhaseSplit(storiesMs: number, endPhaseMs: number): string {
  return `stories ${formatDuration(storiesMs)} + end phase ${formatDuration(endPhaseMs)}`;
}

const count = (n: number): string => n.toLocaleString("en-US");

function roleLine(r: WorkflowSummaryView["roles"][number]): string {
  const calls = `${r.calls} ${r.calls === 1 ? "call" : "calls"}`;
  const reads = r.cacheReadTokens ?? 0;
  const writes = r.cacheWriteTokens ?? 0;
  // US-005 (nax#2525): the cache columns are additive telemetry — a role with no cache traffic
  // renders exactly the line it always did.
  const cache = reads !== 0 || writes !== 0 ? `  cache r ${count(reads)} w ${count(writes)}` : "";
  return `    ${r.role.padEnd(ROLE_WIDTH)} in ${count(r.inputTokens)}  out ${count(r.outputTokens)}  ${formatCost(r.costUsd)}  ${calls}${cache}`;
}

function mismatchLines(view: WorkflowSummaryView, c: ChalkLike): string[] {
  if (!view.verdictMismatches?.length) return [];
  return [
    `  ${c.gray("Inconsistent review verdicts:")} ${view.verdictMismatches
      .map((m) => `${stripControlChars(m.model)} ${m.count}`)
      .join(", ")}`,
  ];
}

function timeoutLines(view: WorkflowSummaryView, c: ChalkLike): string[] {
  const held = view.stories.filter((s) => s.gateTimeouts?.length);
  return held.length
    ? [
        `  ${c.gray("Held on a gate timeout:")} ${held
          .map((s) => `${stripControlChars(s.id)} (${s.gateTimeouts?.map((t) => stripControlChars(t)).join(", ")})`)
          .join(", ")}`,
      ]
    : [];
}

function branchLines(branch: WorkflowSummaryView["branch"], c: ChalkLike): string[] {
  if (!branch) return [];
  const lines = [
    `  ${c.gray("Branch findings:")} ${branch.found} found, ${branch.fixed} fixed, ${branch.left} left (minors left ${branch.minorsLeft}${branch.fixRounds ? `, fix rounds ${branch.fixRounds}` : ""})`,
  ];
  if (branch.minors) {
    const m = branch.minors;
    lines.push(
      `  ${c.gray("Deferred minors:")} ${m.found} found, ${m.promoted} promoted, ${m.fixNow} fix-now, ${m.left} left`,
    );
  }
  return lines;
}

export function formatWorkflowSummary(view: WorkflowSummaryView, options: { useColor?: boolean } = {}): string {
  const c: ChalkLike = options.useColor === false ? createNoopChalk() : chalk;
  const lines: string[] = [];
  lines.push(c.bold(c.blue("  WORKFLOW")));
  lines.push(`  ${c.gray("Duration:")} ${formatDurationSplit(view.storiesDurationMs, view.featureWorkflowDurationMs)}`);
  if (view.reviewOverlapMs) {
    lines.push(`  ${c.gray("Review overlap with the full suite:")} ${formatDuration(view.reviewOverlapMs)}`);
  }
  if (view.roles.length > 0) {
    lines.push(`  ${c.gray("Tokens and cost by role:")}`);
    lines.push(...view.roles.map(roleLine));
  }
  if (view.stories.length > 0) {
    lines.push(
      `  ${c.gray("Rounds:")} ${view.stories
        .map((s) => `${stripControlChars(s.id)} ${s.rounds}/${s.maxRounds}`)
        .join(", ")}`,
    );
  }
  lines.push(...timeoutLines(view, c));
  lines.push(...mismatchLines(view, c));
  lines.push(...branchLines(view.branch, c));
  if (view.branchReviewSkipped) {
    const left = view.branchReviewSkipped.minorsLeft;
    lines.push(`  ${c.gray("Branch findings:")} branch review skipped (minors left ${left})`);
  }
  if (view.finalGates) {
    const n = view.gateRepairRounds ?? 0;
    const repaired = n > 0 ? ` (after ${n} repair round${n === 1 ? "" : "s"})` : "";
    lines.push(`  ${c.gray("Final gates:")} ${view.finalGates}${repaired}`);
  }
  if (view.publish) {
    const reasons = view.publish.reasons.map((r) => stripControlChars(r));
    const why = reasons.length > 0 ? ` - ${reasons.join("; ")}` : "";
    const url = view.publish.url ? ` ${stripControlChars(view.publish.url)}` : "";
    lines.push(`  ${c.gray("Publish: ")} ${view.publish.outcome}${url}${why}`);
  }
  if (view.flagged) {
    lines.push(
      `  ${c.gray("Flagged for a human:")} ${view.flagged.ids.map((id) => stripControlChars(id)).join(", ")} (${stripControlChars(view.flagged.hint)})`,
    );
  }
  return lines.join("\n");
}
