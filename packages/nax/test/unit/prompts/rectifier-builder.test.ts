/**
 * Tests for RectifierPromptBuilder
 *
 * Covers the regressionFailure() static method which generates prompts for
 * implementers to fix test failures across the full test suite.
 *
 * Migration Note: Removed tests for the old fluent API (.for(), .story(), etc.)
 * which were replaced by direct static method calls in Phase 2.
 */

import { describe, expect, test } from "bun:test";
import { makeFinding, makeStory } from "@test/helpers";
import type { FailureRecord } from "@/prompts";
import { RectifierPromptBuilder } from "@/prompts";
import type { ReviewCheckResult } from "@/review/types";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const STORY = makeStory({
  id: "US-042",
  title: "Add rate limiter",
  description: "Implement rate limiting.",
  acceptanceCriteria: ["Rate limit returns 429"],
  attempts: 1,
});

const FAILURES: FailureRecord[] = [
  {
    test: "returns 429 when limit exceeded",
    file: "test/unit/rate-limiter.test.ts",
    message: "Expected 429, received 200",
    output: "at test/unit/rate-limiter.test.ts:34",
  },
];

const TEST_CMD = "bun test test/unit/";
const CONTEXT = "# Project Context\n\nThis project uses Bun 1.3+.";

// ─── RectifierPromptBuilder.regressionFailure() ────────────────────────────────

describe("RectifierPromptBuilder.regressionFailure()", () => {
  test("includes story title, description, acceptance criteria, failure messages, and test command", () => {
    const result = RectifierPromptBuilder.regressionFailure({
      story: STORY,
      failures: FAILURES,
      testCommand: TEST_CMD,
    });
    expect(result).toContain(STORY.title);
    expect(result).toContain(STORY.description);
    for (const ac of STORY.acceptanceCriteria) expect(result).toContain(ac);
    for (const f of FAILURES) expect(result).toContain(f.message);
    expect(result).toContain(TEST_CMD);
  });

  test("demands FULL test suite explicitly", () => {
    const result = RectifierPromptBuilder.regressionFailure({
      story: STORY,
      failures: FAILURES,
      testCommand: TEST_CMD,
    });
    expect(result).toContain("FULL repo test suite");
    expect(result).toContain("EXACT command");
    expect(result).toContain("cross-story regressions");
  });

  test("includes conventions by default; omits conventions section when disabled", () => {
    const withConventions = RectifierPromptBuilder.regressionFailure({
      story: STORY,
      failures: FAILURES,
      testCommand: TEST_CMD,
    });
    expect(withConventions).toContain("Conventions");
    const noConventions = RectifierPromptBuilder.regressionFailure({
      story: STORY,
      failures: FAILURES,
      testCommand: TEST_CMD,
      conventions: false,
    });
    expect(noConventions.split("\n").some((l) => l.startsWith("# Conventions"))).toBe(false);
  });

  test("includes isolation, context, constitution, and promptPrefix when provided", () => {
    const result = RectifierPromptBuilder.regressionFailure({
      story: STORY,
      failures: FAILURES,
      testCommand: TEST_CMD,
      isolation: "strict",
      context: CONTEXT,
      constitution: "# Constitution\n\nFollow these rules.",
      promptPrefix: "DIAGNOSTIC: Retrying after escalation.",
    });
    expect(result).toContain("Isolation");
    expect(result).toContain("Project Context");
    expect(result).toContain("Follow these rules");
    expect(result).toContain("DIAGNOSTIC: Retrying after escalation.");
  });

  test("snapshot: regressionFailure() with minimal options", () => {
    const result = RectifierPromptBuilder.regressionFailure({
      story: STORY,
      failures: FAILURES,
      testCommand: TEST_CMD,
    });
    expect(result).toMatchSnapshot();
  });

  test("snapshot: regressionFailure() with all options", () => {
    const result = RectifierPromptBuilder.regressionFailure({
      story: STORY,
      failures: FAILURES,
      testCommand: TEST_CMD,
      conventions: true,
      isolation: "strict",
      context: CONTEXT,
      constitution: "# Constitution\n\nRules apply.",
      promptPrefix: "DIAGNOSTIC: Attempt 2",
    });
    expect(result).toMatchSnapshot();
  });
});

// ─── noOpReprompt — language-agnostic guidance ────────────────────────────────

describe("RectifierPromptBuilder.noOpReprompt", () => {
  const FAILED_CHECK = {
    check: "typecheck" as const,
    success: false,
    command: "tsc --noEmit",
    exitCode: 2,
    output: "error TS2688: Cannot find type definition file for 'bun-types'.",
    durationMs: 1234,
  };

  test("contains the core no-op directive, UNRESOLVED escape hatch, and no TS-specific names", () => {
    const result = RectifierPromptBuilder.noOpReprompt([FAILED_CHECK], 0, 1);
    expect(result).toContain("no committed file changes");
    expect(result).toContain("UNRESOLVED");
    expect(result).toContain("commit");
    expect(result).not.toContain("`package.json`");
    expect(result).not.toContain("`tsconfig.json`");
    expect(result).toMatch(/go mod tidy|pip install|cargo/);
  });

  test("emits a warning when the no-op limit is reached", () => {
    const beforeLimit = RectifierPromptBuilder.noOpReprompt([FAILED_CHECK], 0, 1);
    const atLimit = RectifierPromptBuilder.noOpReprompt([FAILED_CHECK], 1, 1);
    expect(beforeLimit).not.toContain("WARNING");
    expect(atLimit).toContain("WARNING");
  });
});

// ─── firstAttemptDelta priority-bucket rendering ─────────────────────────────

const makeReviewCheck = (
  check: ReviewCheckResult["check"],
  overrides: Partial<ReviewCheckResult> = {},
): ReviewCheckResult => {
  return {
    check,
    success: false,
    command: `${check} command`,
    exitCode: 1,
    output: `${check} output`,
    durationMs: 10,
    ...overrides,
  };
};

describe("RectifierPromptBuilder.firstAttemptDelta", () => {
  test("single-category: renders only the matching priority bucket", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta([makeReviewCheck("lint")], 3);

    expect(result).toContain("Order matters: fix Priority 1 first");
    expect(result).toContain("## Priority 2 — Lint/style");
    expect(result).not.toContain("## Priority 1 — Compile/build");
    expect(result).not.toContain("## Priority 3 — Behavior");
    expect(result).not.toContain("## Priority 4 — Semantic");
    expect(result).not.toContain("## Priority 5 — Architectural");
    expect(result).toMatchSnapshot();
  });

  test("two-categories: renders in fixed priority order, not input order", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta(
      [makeReviewCheck("semantic"), makeReviewCheck("typecheck")],
      3,
    );

    expect(result).toContain("## Priority 1 — Compile/build");
    expect(result).toContain("## Priority 4 — Semantic");
    expect(result.indexOf("## Priority 1 — Compile/build")).toBeLessThan(result.indexOf("## Priority 4 — Semantic"));
    expect(result).toMatchSnapshot();
  });

  test("all-categories: renders all five buckets with expected grouping", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta(
      [
        makeReviewCheck("adversarial"),
        makeReviewCheck("build", { exitCode: 2 }),
        makeReviewCheck("semantic", {
          findings: [
            makeFinding({
              rule: "semantic-ac3",
              severity: "error",
              file: "src/foo.ts",
              line: 42,
              message: "Implementation does not satisfy AC#3",
            }),
          ],
        }),
        makeReviewCheck("test"),
        makeReviewCheck("lint"),
        makeReviewCheck("typecheck"),
      ],
      3,
    );

    expect(result).toContain("## Priority 1 — Compile/build");
    expect(result).toContain("### typecheck (exit 1)");
    expect(result).toContain("### build (exit 2)");
    expect(result).toContain("## Priority 2 — Lint/style");
    expect(result).toContain("## Priority 3 — Behavior");
    expect(result).toContain("## Priority 4 — Semantic");
    expect(result).toContain("## Priority 5 — Architectural");
    expect(result).toContain("Structured findings:");
    expect(result).toMatchSnapshot();
  });

  test("unknown structured finding uses the unknown-file location", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta(
      [
        makeReviewCheck("typecheck", {
          findings: [makeFinding({ severity: "error", message: "missing location" })],
        }),
      ],
      1,
    );
    expect(result).toContain("(unknown file) — missing location");
  });

  test("file-only structured finding omits the undefined line", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta(
      [
        makeReviewCheck("typecheck", {
          findings: [makeFinding({ severity: "error", file: "src/only.ts", message: "missing line" })],
        }),
      ],
      1,
    );
    expect(result).toContain("src/only.ts — missing line");
    expect(result).not.toContain("src/only.ts:undefined");
  });

  test("fences check output longer than embedded backtick runs", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta(
      [makeReviewCheck("typecheck", { output: "failure\n```\nend" })],
      1,
    );
    expect(result).toContain("````\nfailure\n```\nend\n````");
  });

  test("preserves file:line and three-backtick output when there are no backticks", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta(
      [
        makeReviewCheck("typecheck", {
          output: "plain output",
          findings: [makeFinding({ severity: "error", file: "src/a.ts", line: 12, message: "bad" })],
        }),
      ],
      1,
    );
    expect(result).toContain("src/a.ts:12");
    expect(result).toContain("```\nplain output\n```");
  });
});

describe("Rectifier prompt location and fence edge cases", () => {
  test("review-failure re-prompt names an unknown finding location", () => {
    const result = RectifierPromptBuilder.noOpReprompt(
      [makeReviewCheck("typecheck", { findings: [makeFinding({ severity: "error", message: "unknown" })] })],
      0,
      1,
    );
    expect(result).toContain("(unknown file) — unknown");
  });

  test("test-file finding with no line prints only the file", () => {
    const result = RectifierPromptBuilder.testWriterRectification(
      [
        makeReviewCheck("lint", {
          findings: [makeFinding({ severity: "error", file: "test/a.test.ts", message: "lint issue" })],
        }),
      ],
      STORY,
    );
    expect(result).toContain("test/a.test.ts — lint issue");
    expect(result).not.toContain("test/a.test.ts:undefined");
  });

  test("review-failure re-prompt fences output containing a three-backtick line", () => {
    const result = RectifierPromptBuilder.noOpReprompt(
      [makeReviewCheck("typecheck", { output: "failure\n```\nend" })],
      0,
      1,
    );
    expect(result).toContain("````\nfailure\n```\nend\n````");
  });

  test("semantic rectification fences raw output with blocking findings", () => {
    const result = RectifierPromptBuilder.reviewRectification(
      [
        makeReviewCheck("semantic", {
          output: "failure\n```\nend",
          findings: [makeFinding({ severity: "error", message: "semantic issue" })],
        }),
      ],
      STORY,
    );
    expect(result).toContain("````\nfailure\n```\nend\n````");
  });

  test("semantic rectification fences raw output without blocking findings", () => {
    const result = RectifierPromptBuilder.reviewRectification(
      [makeReviewCheck("semantic", { output: "failure\n```\nend" })],
      STORY,
    );
    expect(result).toContain("````\nfailure\n```\nend\n````");
  });

  test("failing-test prompt names an unknown finding location", () => {
    const result = RectifierPromptBuilder.testWriterRectification(
      [
        makeReviewCheck("adversarial", {
          findings: [makeFinding({ severity: "error", message: "source bug" })],
        }),
      ],
      STORY,
      { mode: "write-failing-test" },
    );
    expect(result).toContain("(unknown file) — source bug");
    expect(result).not.toContain("unknown:?");
  });
});
