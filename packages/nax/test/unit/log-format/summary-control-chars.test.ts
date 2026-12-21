/**
 * US-009 (M23): run-end summaries and log-formatter entry points strip terminal
 * control sequences from every interpolated untrusted field — reviewer issue
 * text, story ids, gate names, verdict models, publish reasons/url, flagged
 * rulings, run metadata and re-login hints — before chalk colorization.
 *
 * Assertions run in non-JSON mode with `useColor: false` and read the raw
 * formatter result: no `plain()` postprocessor, so a test can tell a stripped
 * field from an ANSI colour sequence nax itself emitted.
 */
import { describe, expect, test } from "bun:test";
import type { RunSummary, WorkflowSummaryView } from "@/log-format";
import { formatAdvisorySummary, formatLogEntry, formatRunSummary, formatWorkflowSummary } from "@/log-format";
import type { LogEntry } from "@/logger/types";
import type { AdvisoryFindingSummaryEntry } from "@/runtime";

const TS = "2026-11-20T10:00:00.000Z";

const ESC = "\u001b";
const CSI_ERASE = "\u001b[2J";
const CSI_RED = "\u001b[31m";
const OSC_TITLE = "\u001b]0;t\u0007";
const OSC_PWNED = "\u001b]0;pwned\u0007";
const OSC_CLIPBOARD = "\u001b]52;c;Zm9v\u0007";

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    timestamp: TS,
    level: "info",
    stage: "execution",
    message: "Execution step",
    ...overrides,
  };
}

function finding(overrides: Partial<AdvisoryFindingSummaryEntry> = {}): AdvisoryFindingSummaryEntry {
  return {
    storyId: "US-001",
    reviewer: "adversarial",
    severity: "warning",
    category: "correctness",
    file: "src/foo.ts",
    line: 12,
    issue: "ordinary advisory",
    ...overrides,
  };
}

function workflowView(overrides: Partial<WorkflowSummaryView> = {}): WorkflowSummaryView {
  return {
    storiesDurationMs: 1_000,
    featureWorkflowDurationMs: 500,
    roles: [],
    stories: [],
    ...overrides,
  };
}

function runSummary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    total: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    durationMs: 1_000,
    totalCost: 0.1,
    startedAt: TS,
    ...overrides,
  };
}

function lineWith(out: string, needle: string): string {
  const line = out.split("\n").find((l) => l.includes(needle));
  if (line === undefined) throw new Error(`no line containing ${JSON.stringify(needle)}`);
  return line;
}

const PLAIN_OPTS = { mode: "normal" as const, useColor: false };

describe("formatAdvisorySummary — untrusted fields are stripped (US-009)", () => {
  test("AC-1: an issue carrying an OSC sequence keeps its visible text", () => {
    const out = formatAdvisorySummary([finding({ issue: `bad${OSC_PWNED} text` })], PLAIN_OPTS);
    expect(out).toContain("bad text");
  });

  test("AC-2: an issue carrying an OSC sequence leaves no ESC in the output", () => {
    const out = formatAdvisorySummary([finding({ issue: `bad${OSC_PWNED} text` })], PLAIN_OPTS);
    expect(out).not.toContain(ESC);
  });

  test("AC-3: storyId, file and category carrying a CSI clear-screen leave no sequence", () => {
    const out = formatAdvisorySummary(
      [
        finding({
          storyId: `US-001${CSI_ERASE}`,
          file: `src/foo.ts${CSI_ERASE}`,
          category: `correctness${CSI_ERASE}`,
        }),
      ],
      PLAIN_OPTS,
    );
    expect(out).not.toContain(CSI_ERASE);
    expect(out).toContain("US-001");
    expect(out).toContain("src/foo.ts");
    expect(out).toContain("correctness");
  });
});

describe("formatWorkflowSummary — untrusted fields are stripped (US-009)", () => {
  const opts = { useColor: false };

  test("AC-4: a hostile story id leaves no CSI sequence in the Rounds line", () => {
    const out = formatWorkflowSummary(
      workflowView({ stories: [{ id: `US-001${CSI_ERASE}`, rounds: 1, maxRounds: 3 }] }),
      opts,
    );
    const rounds = lineWith(out, "Rounds:");
    expect(rounds).not.toContain(CSI_ERASE);
    expect(rounds).toContain("US-001 1/3");
  });

  test("AC-5: a hostile gate-timeout name leaves no CSI sequence", () => {
    const out = formatWorkflowSummary(
      workflowView({
        stories: [{ id: "US-002", rounds: 0, maxRounds: 5, gateTimeouts: [`lint${CSI_RED}`] }],
      }),
      opts,
    );
    expect(out).not.toContain(CSI_RED);
    expect(out).toContain("US-002 (lint)");
  });

  test("AC-6: a hostile verdict-mismatch model leaves no CSI sequence", () => {
    const out = formatWorkflowSummary(workflowView({ verdictMismatches: [{ model: `m1${CSI_RED}`, count: 2 }] }), opts);
    expect(out).not.toContain(CSI_RED);
    expect(out).toContain("m1 2");
  });

  test("AC-7: hostile publish reasons and url render their visible text", () => {
    const out = formatWorkflowSummary(
      workflowView({
        publish: { outcome: "draft", reasons: [`r${OSC_CLIPBOARD}`], url: `https://x${CSI_RED}` },
      }),
      opts,
    );
    expect(lineWith(out, "Publish:")).toContain("https://x - r");
  });

  test("AC-8: hostile publish reasons and url leave no ESC in the Publish line", () => {
    const out = formatWorkflowSummary(
      workflowView({
        publish: { outcome: "draft", reasons: [`r${OSC_CLIPBOARD}`], url: `https://x${CSI_RED}` },
      }),
      opts,
    );
    expect(lineWith(out, "Publish:")).not.toContain(ESC);
  });

  test("AC-9: hostile flagged ids and hint leave no CSI sequence", () => {
    const out = formatWorkflowSummary(
      workflowView({
        flagged: { ids: [`D-1${CSI_RED}`], hint: `nax advisor list -f f${CSI_RED}` },
      }),
      opts,
    );
    expect(out).not.toContain(CSI_RED);
    expect(out).toContain("D-1");
  });
});

describe("formatWorkflowSummary — benign fixtures are unchanged (US-009 AC-10)", () => {
  /** Today's output for the existing workflow-summary.test.ts fixture, verbatim. */
  const EXPECTED = [
    "  WORKFLOW",
    "  Duration: stories 139m 53s + feature workflow 17m 35s",
    "  Tokens and cost by role:",
    "    implementer      in 120,000  out 18,000  $2.5000  9 calls",
    "    branch-review    in 40,000  out 3,000  $0.5900  1 call",
    "  Rounds: US-001 0/5, US-002 3/5",
    "  Branch findings: 4 found, 3 fixed, 1 left (minors left 2)",
    "  Final gates: green",
    "  Publish:  local-only - no forge (origin is not GitHub or GitLab)",
  ].join("\n");

  const VIEW: WorkflowSummaryView = {
    storiesDurationMs: 8_393_000,
    featureWorkflowDurationMs: 1_055_000,
    roles: [
      { role: "implementer", inputTokens: 120_000, outputTokens: 18_000, costUsd: 2.5, calls: 9 },
      { role: "branch-review", inputTokens: 40_000, outputTokens: 3_000, costUsd: 0.59, calls: 1 },
    ],
    stories: [
      { id: "US-001", rounds: 0, maxRounds: 5, state: "complete" },
      { id: "US-002", rounds: 3, maxRounds: 5, state: "complete-with-rulings" },
    ],
    branch: { found: 4, fixed: 3, left: 1, minorsLeft: 2 },
    finalGates: "green",
    publish: { outcome: "local-only", reasons: ["no forge (origin is not GitHub or GitLab)"] },
  };

  test("AC-10: no control characters means byte-identical output to today's", () => {
    expect(formatWorkflowSummary(VIEW, { useColor: false })).toBe(EXPECTED);
  });
});

describe("formatLogEntry — run.start untrusted fields are stripped (US-009 AC-11)", () => {
  test("AC-11: feature, runId and workdir carrying a CSI clear-screen leave no sequence", () => {
    const { output } = formatLogEntry(
      entry({
        stage: "run.start",
        message: "Run started",
        data: {
          feature: `feat${CSI_ERASE}`,
          runId: `run-1${CSI_ERASE}`,
          workdir: `repo/work${CSI_ERASE}`,
        },
      }),
      PLAIN_OPTS,
    );
    expect(output).not.toContain(CSI_ERASE);
    expect(output).toContain("feat");
    expect(output).toContain("run-1");
    expect(output).toContain("repo/work");
  });
});

describe("formatLogEntry — default-line metadata is stripped (US-009 AC-12)", () => {
  test("AC-12: agentName, model, status and action carrying a CSI sequence leave none", () => {
    const { output } = formatLogEntry(
      entry({
        stage: "agent-stream",
        message: "Agent call started",
        data: {
          storyId: "US-001",
          agentName: `claude${CSI_RED}`,
          model: `m1${CSI_RED}`,
          status: `running${CSI_RED}`,
          action: `continue${CSI_RED}`,
        },
      }),
      PLAIN_OPTS,
    );
    expect(output).not.toContain(CSI_RED);
    expect(output).toContain("claude·m1");
    expect(output).toContain("status: running");
    expect(output).toContain("action: continue");
  });
});

describe("formatLogEntry — story.start fields are stripped in both layouts (US-009 AC-13, AC-14)", () => {
  const storyStart = (): LogEntry =>
    entry({
      stage: "story.start",
      message: "Implement slugify",
      data: {
        storyId: "US-001",
        agent: `claude${CSI_ERASE}`,
        model: `m1${CSI_ERASE}`,
        complexity: `complex${CSI_ERASE}`,
        modelTier: `fast${CSI_ERASE}`,
      },
    });

  test("AC-13: verbose layout leaves no CSI clear-screen", () => {
    const { output } = formatLogEntry(storyStart(), { mode: "verbose", useColor: false });
    expect(output).not.toContain(CSI_ERASE);
    expect(output).toContain("Complexity: complex");
    expect(output).toContain("Tier: fast");
    expect(output).toContain("Agent: claude·m1");
  });

  test("AC-14: compact layout leaves no CSI clear-screen", () => {
    const { output } = formatLogEntry(storyStart(), PLAIN_OPTS);
    expect(output).not.toContain(CSI_ERASE);
    expect(output).toContain("fast -> claude·m1");
  });
});

describe("formatRunSummary — auth relogin hints are stripped (US-009 AC-15, AC-16)", () => {
  const HOSTILE_HINT = `run nax auth login x${OSC_TITLE}`;

  test("AC-15: a relogin hint carrying an OSC title sequence keeps its command text", () => {
    const out = formatRunSummary(runSummary({ authRelogins: [HOSTILE_HINT] }), PLAIN_OPTS);
    expect(out).toContain("run nax auth login x");
  });

  test("AC-16: a relogin hint carrying an OSC title sequence leaves no ESC", () => {
    const out = formatRunSummary(runSummary({ authRelogins: [HOSTILE_HINT] }), PLAIN_OPTS);
    expect(out).not.toContain(ESC);
  });
});
