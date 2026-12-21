/**
 * Human-friendly logging formatter with verbosity levels
 *
 * Transforms JSONL log entries into readable output with emoji indicators
 * and supports multiple verbosity modes: quiet, normal, verbose, json
 */

import { stripControlChars } from "@nathapp/nax-agent/internal";
import chalk from "chalk";
import type { LogEntry } from "../logger/types.js";
import { type ChalkLike, createNoopChalk } from "./chalk-like.js";
import { EMOJI, type FormatterOptions } from "./types.js";

/**
 * Formatted output entry
 */
export interface FormattedEntry {
  /** Formatted string ready for console output */
  output: string;
  /** Whether this entry should be shown in the current verbosity mode */
  shouldDisplay: boolean;
}

/**
 * Format a timestamp to local timezone HH:MM:SS
 */
export function formatTimestamp(isoTimestamp: string): string {
  const date = new Date(isoTimestamp);
  return date.toLocaleTimeString("en-US", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/**
 * Format duration in milliseconds to human-readable format
 */
export function formatDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }
  if (durationMs < 60000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }
  const minutes = Math.floor(durationMs / 60000);
  const seconds = Math.floor((durationMs % 60000) / 1000);
  return `${minutes}m ${seconds}s`;
}

/**
 * Format cost in dollars
 */
export function formatCost(cost: number): string {
  return `$${cost.toFixed(4)}`;
}

/**
 * Check if entry should be displayed based on verbosity mode
 */
function shouldDisplay(entry: LogEntry, mode: string): boolean {
  if (mode === "json") return true;
  if (mode === "quiet") {
    // Only show critical events: run start/end, story pass/fail
    return (
      entry.stage === "run.start" ||
      entry.stage === "run.end" ||
      entry.stage === "story.complete" ||
      entry.level === "error"
    );
  }
  if (mode === "verbose") return true;

  // Normal mode: filter out debug logs, but always show story.start/iteration.start
  if (entry.stage === "story.start" || entry.stage === "iteration.start") return true;
  return entry.level !== "debug";
}

/**
 * Format a log entry for human-readable output
 *
 * Supports different verbosity modes and styling options
 */
export function formatLogEntry(entry: LogEntry, options: FormatterOptions): FormattedEntry {
  const { mode, useColor = true } = options;

  // JSON mode: pass through raw JSONL
  if (mode === "json") {
    return {
      output: JSON.stringify(entry),
      shouldDisplay: true,
    };
  }

  // Check if should display based on mode
  if (!shouldDisplay(entry, mode)) {
    return {
      output: "",
      shouldDisplay: false,
    };
  }

  const timestamp = formatTimestamp(entry.timestamp);
  const colorize: ChalkLike = useColor ? chalk : createNoopChalk();

  // Handle special stages with custom formatting
  if (entry.stage === "run.start") {
    return formatRunStart(entry, colorize, timestamp, mode);
  }

  if (entry.stage === "story.start" || entry.stage === "iteration.start") {
    return formatStoryStart(entry, colorize, timestamp, mode);
  }

  if (entry.stage === "story.complete" || entry.stage === "agent.complete") {
    return formatStoryComplete(entry, colorize, timestamp, mode);
  }

  if (entry.stage.includes("tdd") && entry.message.startsWith("→ Session:")) {
    return formatTDDSession(entry, colorize, timestamp, mode);
  }

  // Default formatting for other entries
  return formatDefault(entry, colorize, timestamp, mode);
}

/**
 * Format run start event
 */
function formatRunStart(entry: LogEntry, c: ChalkLike, timestamp: string, _mode: string): FormattedEntry {
  const data = entry.data as Record<string, unknown>;
  const lines: string[] = [];

  lines.push("");
  lines.push(c.bold(c.blue("═".repeat(60))));
  lines.push(c.bold(c.blue(`  ${EMOJI.storyStart} NAX RUN STARTED`)));
  lines.push(c.blue("═".repeat(60)));
  lines.push(`  ${c.gray("Time:")}     ${timestamp}`);
  // US-009: feature, runId and workdir are operator/agent-supplied strings — strip
  // terminal controls before colorizing.
  lines.push(`  ${c.gray("Feature:")}  ${c.cyan(stripControlChars(String(data.feature || "unknown")))}`);
  lines.push(`  ${c.gray("Run ID:")}   ${c.dim(stripControlChars(String(data.runId || "unknown")))}`);
  lines.push(`  ${c.gray("Workdir:")}  ${c.dim(stripControlChars(String(data.workdir || ".")))}`);
  lines.push(c.blue("═".repeat(60)));
  lines.push("");

  return {
    output: lines.join("\n"),
    shouldDisplay: true,
  };
}

/** The tier segment of the story header: `fast -> native·model` once the tier has resolved to a model (nax#2491 P6). */
function tierSegment(tier: string, agent: string | undefined, model: string | undefined): string[] {
  if (agent && model) return [`${tier} -> ${agent}·${model}`];
  return agent ? [tier, agent] : [tier];
}

interface StoryStartFields {
  readonly complexity: string;
  readonly tier: string;
  readonly attempt: number;
  readonly agent: string | undefined;
  readonly model: string | undefined;
  readonly progress: string | undefined;
}

function storyStartFields(data: Record<string, unknown>): StoryStartFields {
  // US-009: agent, model, complexity and modelTier are untrusted strings — strip
  // terminal controls here so both the verbose and compact layouts render clean.
  return {
    complexity: typeof data.complexity === "string" ? stripControlChars(data.complexity) : "unknown",
    tier: typeof data.modelTier === "string" ? stripControlChars(data.modelTier) : "unknown",
    attempt: typeof data.attempt === "number" ? data.attempt : 1,
    agent: typeof data.agent === "string" ? stripControlChars(data.agent) : undefined,
    model: typeof data.model === "string" ? stripControlChars(data.model) : undefined,
    progress:
      typeof data.storyNumber === "number" && typeof data.storyTotal === "number"
        ? `${data.storyNumber}/${data.storyTotal}`
        : undefined,
  };
}

function verboseStartLines(f: StoryStartFields, c: ChalkLike): string[] {
  const lines: string[] = [];
  if (f.progress) lines.push(`  ${c.gray("├─")} Story: ${c.cyan(f.progress)}`);
  lines.push(`  ${c.gray("├─")} Complexity: ${c.yellow(f.complexity)}`);
  lines.push(`  ${c.gray("├─")} Tier: ${c.magenta(f.tier)}`);
  if (f.agent) lines.push(`  ${c.gray("├─")} Agent: ${c.cyan(f.model ? `${f.agent}·${f.model}` : f.agent)}`);
  lines.push(
    f.attempt > 1
      ? `  ${c.gray("└─")} Attempt: ${c.yellow(`#${f.attempt}`)} ${EMOJI.retry}`
      : `  ${c.gray("└─")} Status: ${c.green("starting")}`,
  );
  return lines;
}

function compactStartLine(f: StoryStartFields, c: ChalkLike): string {
  const metadata = [
    ...(f.progress ? [f.progress] : []),
    f.complexity,
    ...tierSegment(f.tier, f.agent, f.model),
    ...(f.attempt > 1 ? [`attempt #${f.attempt} ${EMOJI.retry}`] : []),
  ];
  return `  ${c.gray(metadata.join(" • "))}`;
}

/**
 * Format story start event
 */
function formatStoryStart(entry: LogEntry, c: ChalkLike, _timestamp: string, mode: string): FormattedEntry {
  const data = entry.data as Record<string, unknown>;
  // SEC-09: storyId/title are PRD-authored (planner output) — strip
  // ANSI/control chars before interpolating into a chalk-colorized line.
  const storyId = stripControlChars(String(data.storyId || entry.storyId || "unknown"));
  const title = stripControlChars(String(data.storyTitle || data.title || "Untitled story"));
  const fields = storyStartFields(data);

  const lines: string[] = [];
  lines.push("");
  lines.push(c.bold(`${EMOJI.storyStart} ${c.cyan(storyId)}: ${title}`));
  if (mode === "verbose") lines.push(...verboseStartLines(fields, c));
  else lines.push(compactStartLine(fields, c));

  return {
    output: lines.join("\n"),
    shouldDisplay: true,
  };
}

/**
 * Format story completion event
 */
/**
 * Status mark, colour and label for a completion record. A gate-open close (#2879) carries no
 * `success` field, so it is checked first and must not fall through to PASSED.
 */
function storyCompleteStatus(
  c: ChalkLike,
  gateOpen: boolean,
  success: unknown,
  action: unknown,
): { emoji: string; statusColor: (s: string) => string; status: string } {
  if (gateOpen) return { emoji: EMOJI.warning, statusColor: c.yellow, status: "GATE-OPEN" };
  if (success) return { emoji: EMOJI.success, statusColor: c.green, status: "PASSED" };
  if (action === "escalate") return { emoji: EMOJI.retry, statusColor: c.yellow, status: "ESCALATED" };
  return { emoji: EMOJI.failure, statusColor: c.red, status: "FAILED" };
}

function formatStoryComplete(entry: LogEntry, c: ChalkLike, _timestamp: string, mode: string): FormattedEntry {
  const data = entry.data as Record<string, unknown>;
  // SEC-09: storyId is PRD-authored; reason (below) is agent-authored escalation text.
  const storyId = stripControlChars(String(data.storyId || entry.storyId || "unknown"));
  const success = data.success ?? true;
  const cost =
    typeof data.cost === "number" ? data.cost : typeof data.estimatedCostUsd === "number" ? data.estimatedCostUsd : 0;
  const duration = typeof data.durationMs === "number" ? data.durationMs : 0;
  const action = data.finalAction || data.action;

  const { emoji, statusColor, status } = storyCompleteStatus(c, data.gateOpen === true, success, action);

  const lines: string[] = [];
  lines.push(statusColor(`  ${emoji} ${c.bold(storyId)}: ${status}`));

  if (mode === "verbose" || mode === "normal") {
    const metadata: string[] = [];
    if (cost > 0) metadata.push(`${EMOJI.cost} ${formatCost(cost)}`);
    if (duration > 0) metadata.push(`${EMOJI.duration} ${formatDuration(duration)}`);
    if (metadata.length > 0) {
      lines.push(`     ${c.gray(metadata.join("  "))}`);
    }
  }

  if (mode === "verbose" && data.reason) {
    lines.push(`     ${c.gray(`Reason: ${stripControlChars(String(data.reason))}`)}`);
  }

  lines.push("");

  return {
    output: lines.join("\n"),
    shouldDisplay: true,
  };
}

/**
 * Format TDD session start
 */
function formatTDDSession(entry: LogEntry, c: ChalkLike, _timestamp: string, mode: string): FormattedEntry {
  if (mode === "quiet") {
    return { output: "", shouldDisplay: false };
  }

  const data = entry.data as Record<string, unknown>;
  const role = typeof data.role === "string" ? data.role : "unknown";
  const roleLabel = role.replace(/-/g, " ").replace(/\b\w/g, (l: string) => l.toUpperCase());

  return {
    output: `  ${c.gray("│")}  ${EMOJI.tdd} ${c.cyan(roleLabel)}`,
    shouldDisplay: true,
  };
}

/**
 * Format default log entry
 */
function formatDefault(entry: LogEntry, c: ChalkLike, timestamp: string, mode: string): FormattedEntry {
  const levelEmoji = entry.level === "error" ? EMOJI.failure : entry.level === "warn" ? EMOJI.warning : EMOJI.info;
  const levelColor = entry.level === "error" ? c.red : entry.level === "warn" ? c.yellow : c.gray;
  const parts = [c.gray(`[${timestamp}]`), levelColor(`${levelEmoji} ${entry.stage}`)];

  // SEC-09: storyId is PRD-authored; message routinely interpolates agent
  // stderr/output and error text — neither is ANSI/control-char sanitized
  // upstream (the logger's redaction only targets secret-shaped substrings).
  if (entry.storyId) {
    parts.push(c.dim(`[${stripControlChars(entry.storyId)}]`));
  }
  // sessionRole is a first-class LogEntry field (stripped from data by the logger);
  // render it as a tag so per-line provenance is visible without a JSONL cross-reference.
  if (entry.sessionRole) {
    parts.push(c.dim(`(${entry.sessionRole})`));
  }

  parts.push(stripControlChars(entry.message));

  let output = parts.join(" ");

  // Surface key structured fields inline in normal+ modes. The headless console
  // previously dropped agent identity, activity counts, status, and phase
  // progress even though they are already present in the JSONL.
  const data = entry.data;
  if (data && typeof data === "object") {
    const meta = buildDefaultMeta(data, mode, entry.level);
    if (meta.length > 0) {
      output += `  ${c.gray(meta.join("  "))}`;
    }

    const counts = buildNumericTail(data, mode, entry.level);
    if (counts.length > 0) {
      output += `  ${c.gray(counts.join(" "))}`;
    }

    // Full data dump only in verbose mode — exclude fields already surfaced
    // above so they are not printed twice.
    if (mode === "verbose") {
      // `error` is consumed only when it was actually rendered as a failure
      // reason. On an info line it was not, so it must stay in the dump — a
      // blanket entry in CONSUMED_META_KEYS would silently drop it there.
      const alsoConsumed = readFailureReason(data, mode, entry.level) ? ["error"] : [];
      const filtered = stripConsumedMetaFields(data, alsoConsumed);
      if (Object.keys(filtered).length > 0) {
        output += `\n${c.gray(JSON.stringify(filtered, null, 2))}`;
      }
    }
  }

  return {
    output,
    shouldDisplay: true,
  };
}

/** Data keys that {@link buildDefaultMeta} renders inline (excluded from the verbose JSON dump). */
const CONSUMED_META_KEYS = [
  "agentName",
  "model",
  "phaseIndex",
  "totalPhases",
  "status",
  "findingsCount",
  "messageUpdates",
  "toolCallUpdates",
  "thinkingUpdates",
  "idleMs",
  "cost",
  "durationMs",
  "action",
  "reason",
] as const;

/**
 * Build the inline metadata segment for a default log line.
 *
 * Order is fixed for scannability: identity (agent·model) → phase progress →
 * status/findings → agent-stream activity counts → cost/duration → action/reason.
 * Only present, meaningful fields are emitted, so unrelated lines stay terse.
 */
function buildDefaultMeta(data: Record<string, unknown>, mode: string, level: string): string[] {
  const meta: string[] = [];

  // US-009: agentName, model, status and action are untrusted strings — strip
  // terminal controls before they reach the colorized line.
  const identity = [data.agentName, data.model]
    .filter((v): v is string => typeof v === "string")
    .map((v) => stripControlChars(v))
    .filter((v) => v.length > 0);
  if (identity.length > 0) meta.push(`${EMOJI.agent} ${identity.join("·")}`);

  if (typeof data.phaseIndex === "number" && typeof data.totalPhases === "number") {
    meta.push(`${data.phaseIndex}/${data.totalPhases}`);
  }

  if (typeof data.status === "string") meta.push(`status: ${stripControlChars(data.status)}`);
  if (typeof data.findingsCount === "number")
    meta.push(`${data.findingsCount} finding${data.findingsCount === 1 ? "" : "s"}`);

  const activity = buildActivityMeta(data);
  if (activity) meta.push(activity);

  if (typeof data.cost === "number" && data.cost > 0) meta.push(`${EMOJI.cost} ${formatCost(data.cost)}`);
  if (typeof data.durationMs === "number" && data.durationMs > 0)
    meta.push(`${EMOJI.duration} ${formatDuration(data.durationMs)}`);
  if (typeof data.action === "string") meta.push(`action: ${stripControlChars(data.action)}`);
  if (typeof data.reason === "string" && mode !== "quiet") meta.push(stripControlChars(data.reason));

  // Last, because on a failure line it is the thing being read for (nax#1853).
  const failureReason = readFailureReason(data, mode, level);
  if (failureReason) meta.push(failureReason);

  return meta;
}

/** Cap on inline `k=v` pairs, so a wide record cannot swallow the terminal. */
const MAX_NUMERIC_TAIL_FIELDS = 6;

/**
 * Numeric and boolean data fields of a warn/error line, rendered as `k=v`.
 *
 * A warning is the operator's cue to act, so withholding the numbers it was
 * raised about until `--verbose` defeats the point of raising it. `static-rules`
 * warned 19 times in one observed run that rule sections had been truncated and
 * never once said how many were dropped, though `droppedCount` sat in the
 * record throughout.
 *
 * Restricted to numbers and booleans: strings in these payloads are commands,
 * paths and workdirs, which are long and already recoverable from the JSONL.
 * Fields the meta builder consumed are excluded so nothing prints twice.
 */
function buildNumericTail(data: Record<string, unknown>, mode: string, level: string): string[] {
  if (mode === "quiet") return [];
  if (level !== "warn" && level !== "error") return [];

  const out: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (out.length >= MAX_NUMERIC_TAIL_FIELDS) break;
    if (key === "storyId") continue; // already rendered as a tag
    if ((CONSUMED_META_KEYS as readonly string[]).includes(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) out.push(`${key}=${value}`);
    else if (typeof value === "boolean") out.push(`${key}=${value}`);
  }
  return out;
}

/** An error string longer than this is a stack-shaped dump, not a reason. */
const MAX_FAILURE_REASON_CHARS = 240;

/**
 * The `error` field of a warn/error line, rendered for a single terminal line.
 *
 * A run that dies on an adapter error used to print "Agent call failed" and
 * nothing else: the message was already attached at `middleware/logging.ts` and
 * was only reachable by re-running the whole thing with `--verbose` (nax#1853).
 * `classifyCompleteException` routes auth failures, malformed model ids and
 * provider outages to lines that are otherwise identical, so without this an
 * operator cannot tell them apart at default verbosity.
 *
 * Restricted to warn/error levels: `error` on an info line is not a failure
 * reason, and promoting it would surface unrelated payloads. Whitespace is
 * collapsed BEFORE control characters are stripped — stripping first deletes
 * newlines outright and welds the surrounding words together.
 */
function readFailureReason(data: Record<string, unknown>, mode: string, level: string): string | null {
  if (mode === "quiet") return null;
  if (level !== "warn" && level !== "error") return null;
  if (typeof data.error !== "string" || data.error.length === 0) return null;

  const oneLine = stripControlChars(data.error.replace(/\s+/g, " ")).trim();
  if (oneLine.length === 0) return null;
  return oneLine.length > MAX_FAILURE_REASON_CHARS ? `${oneLine.slice(0, MAX_FAILURE_REASON_CHARS)}…` : oneLine;
}

/**
 * Compact agent-stream activity summary (message / tool-call / thinking update
 * counts + idle time). Returns null when no activity field is present so
 * non-agent-stream lines are unaffected.
 */
function buildActivityMeta(data: Record<string, unknown>): string | null {
  const segments: string[] = [];
  if (typeof data.messageUpdates === "number" && data.messageUpdates > 0) segments.push(`msg ${data.messageUpdates}`);
  if (typeof data.toolCallUpdates === "number" && data.toolCallUpdates > 0)
    segments.push(`tools ${data.toolCallUpdates}`);
  if (typeof data.thinkingUpdates === "number" && data.thinkingUpdates > 0)
    segments.push(`think ${data.thinkingUpdates}`);
  if (typeof data.idleMs === "number" && data.idleMs > 0) segments.push(`idle ${formatDuration(data.idleMs)}`);
  return segments.length > 0 ? segments.join(" ") : null;
}

/** Remove fields already rendered inline so the verbose JSON dump shows only the remainder. */
function stripConsumedMetaFields(
  data: Record<string, unknown>,
  alsoConsumed: readonly string[] = [],
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!(CONSUMED_META_KEYS as readonly string[]).includes(key) && !alsoConsumed.includes(key)) {
      filtered[key] = value;
    }
  }
  return filtered;
}
