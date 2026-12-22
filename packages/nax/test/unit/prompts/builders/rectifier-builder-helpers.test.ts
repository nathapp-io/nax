/**
 * Tests for rectifier-builder-helpers — buildEscapeHatch + exceptionCountWord
 *
 * Verifies that the escape-hatch section dynamically matches the story's TDD strategy:
 * - TDD path: 4 exceptions, "four" in count text, includes Exception 4 with both cases
 * - Non-TDD path: 3 exceptions, "three" in count text, excludes Exception 4
 */

import { describe, expect, test } from "bun:test";
import { makeStory } from "@test/helpers";
import type { Finding } from "@/findings";
import { RectifierPromptBuilder } from "@/prompts";
import {
  buildEscapeHatch,
  capTail,
  escapeHatchFor,
  exceptionCountWord,
  formatBaselineDispositionTag,
  formatCheckFinding,
  formatFailingTestsList,
  implementerOwnsTests,
  testEditHeadline,
} from "@/prompts/builders/rectifier-builder-helpers";
import { applyProtocolRegions } from "@/prompts/sections/protocol-region";
import type { ReviewCheckResult } from "@/review/types";
import { UNKNOWN_TEST_FILE } from "@/test-runners";

const TDD_STORY = makeStory({
  id: "US-TDD",
  title: "TDD story",
  description: "A story with three-session TDD.",
  acceptanceCriteria: ["AC1"],
  routing: { testStrategy: "three-session-tdd", complexity: "simple", reasoning: "test" },
});

const NO_TEST_STORY = makeStory({
  id: "US-NT",
  title: "No-test story",
  description: "A story without test generation.",
  acceptanceCriteria: ["AC1"],
  routing: { testStrategy: "no-test", complexity: "simple", reasoning: "test" },
});

const TDD_LITE_STORY = makeStory({
  id: "US-LITE",
  title: "TDD-lite story",
  description: "A story with three-session-tdd-lite.",
  acceptanceCriteria: ["AC1"],
  routing: { testStrategy: "three-session-tdd-lite", complexity: "simple", reasoning: "test" },
});

const TDD_SIMPLE_STORY = makeStory({
  id: "US-SIMPLE",
  title: "Single-session story",
  description: "A story where one agent writes tests AND implementation.",
  acceptanceCriteria: ["AC1"],
  routing: { testStrategy: "tdd-simple", complexity: "medium", reasoning: "test" },
});

const TEST_AFTER_STORY = makeStory({
  id: "US-AFTER",
  title: "Test-after story",
  description: "A story where the implementer writes tests after implementation.",
  acceptanceCriteria: ["AC1"],
  routing: { testStrategy: "test-after", complexity: "simple", reasoning: "test" },
});

// ─── capTail ──────────────────────────────────────────────────────────────────

describe("capTail", () => {
  test("AC-7: keeps the failure summary at the end of oversized output", () => {
    const result = capTail(`${"A".repeat(3000)}\nSUMMARY: 2 errors`, 1000);
    expect(result.endsWith("SUMMARY: 2 errors")).toBe(true);
    expect(result).toContain("truncated");
    expect(result).toContain("3018 chars total");
  });

  test("AC-8: returns output at or below the limit unchanged", () => {
    expect(capTail("short", 1000)).toBe("short");
  });

  test("does not retain source text when the cap is zero", () => {
    expect(capTail("short", 0).split("\n").at(-1)).toBe("");
  });

  test("AC-9: drops a partial leading line from the retained tail", () => {
    const result = capTail("aaaa\nbbbb\ncccc", 7);
    expect(result.slice(result.indexOf("\n") + 1)).toBe("cccc");
  });

  test("AC-13: preserves a trailing newline without dropping the retained Q tail", () => {
    const result = capTail(`${"Q".repeat(5000)}\n`, 1000);
    expect(result.slice(result.indexOf("\n") + 1)).toBe(`${"Q".repeat(999)}\n`);
  });
});

// ─── buildEscapeHatch ─────────────────────────────────────────────────────────

describe("buildEscapeHatch", () => {
  describe("TDD path (includeMockHandoff: true)", () => {
    const hatch = buildEscapeHatch({ includeMockHandoff: true });

    test.each([
      ["says 'four narrow escape valves'", "four narrow escape valves"],
      ["'Outside these four cases the rule is absolute'", "Outside these four cases the rule is absolute"],
      ["'Exceptions 1–4' line present", "Exceptions 1–4"],
      ["includes Exception 4 heading", "### Exception 4 — Mock-structure handoff"],
      ["Exception 4 case (a): wrong mocks", "mocks reference primitives the new code bypasses"],
      [
        "Exception 4 case (b): required test-infrastructure",
        "Required test-infrastructure does not yet exist and must be introduced",
      ],
      ["case (b) hermetic language", "hermetic/fixture-backed test surface"],
    ])("%s", (_label, needle) => {
      expect(hatch).toContain(needle);
    });

    test("includes all four exception headings", () => {
      expect(hatch).toContain("### Exception 1 — Lint-only edit");
      expect(hatch).toContain("### Exception 2 — PRD-contract mismatch");
      expect(hatch).toContain("### Exception 3 — Unrelated sibling spillover");
      expect(hatch).toContain("### Exception 4 — Mock-structure handoff");
    });

    test("snapshot: full TDD escape hatch", () => {
      expect(hatch).toMatchSnapshot();
    });
  });

  describe("non-TDD path (includeMockHandoff: false)", () => {
    const hatch = buildEscapeHatch({ includeMockHandoff: false });

    test.each([
      ["says 'three narrow escape valves'", "three narrow escape valves"],
      ["'Outside these three cases the rule is absolute'", "Outside these three cases the rule is absolute"],
      ["'Exceptions 1–3' line present", "Exceptions 1–3"],
    ])("%s", (_label, needle) => {
      expect(hatch).toContain(needle);
    });

    test("excludes Exception 4", () => {
      expect(hatch).not.toContain("### Exception 4 — Mock-structure handoff");
      expect(hatch).not.toContain("mock_structure");
    });

    test("includes three exception headings only", () => {
      expect(hatch).toContain("### Exception 1 — Lint-only edit");
      expect(hatch).toContain("### Exception 2 — PRD-contract mismatch");
      expect(hatch).toContain("### Exception 3 — Unrelated sibling spillover");
    });

    test("snapshot: full non-TDD escape hatch", () => {
      expect(hatch).toMatchSnapshot();
    });
  });
});

// ─── nax-artifact disqualifier (universal, both paths) ───────────────────────

describe("buildEscapeHatch — nax-artifact disqualifier", () => {
  test.each([
    ["TDD path", buildEscapeHatch({ includeMockHandoff: true })],
    ["non-TDD path", buildEscapeHatch({ includeMockHandoff: false })],
  ])("%s includes the .nax/ coverage disqualifier", (_label, hatch) => {
    expect(hatch).toContain("never a false positive because a `.nax/` file exists");
    expect(hatch).toContain("NOT source-tree test coverage");
    expect(hatch).toContain("author a real test under the package's resolved test path");
  });
});

// ─── exceptionCountWord ───────────────────────────────────────────────────────

describe("exceptionCountWord", () => {
  test.each([
    ["three-session-tdd", TDD_STORY, "four" as const],
    ["three-session-tdd-lite", TDD_LITE_STORY, "four" as const],
    ["no-test", NO_TEST_STORY, "three" as const],
  ])("%s → '%s'", (_strategy, story, expected) => {
    expect(exceptionCountWord(story)).toBe(expected);
  });

  test("no routing → 'three'", () => {
    const story = makeStory({ id: "US-X", routing: undefined });
    expect(exceptionCountWord(story)).toBe("three");
  });
});

// ─── Integration: prompt strings embed correct count ─────────────────────────

const makeCheck = (check: ReviewCheckResult["check"] = "lint"): ReviewCheckResult => ({
  check,
  success: false,
  command: `${check}`,
  exitCode: 1,
  output: `${check} output`,
  durationMs: 10,
});

describe("RectifierPromptBuilder.reviewRectification — story-aware escape hatch", () => {
  test("TDD story: escape hatch has 'four narrow escape valves' and Exceptions 1–4", () => {
    const result = RectifierPromptBuilder.reviewRectification([makeCheck("lint")], TDD_STORY);
    expect(result).toContain("four narrow escape valves");
    expect(result).toContain("Exceptions 1–4");
    expect(result).toContain("### Exception 4 — Mock-structure handoff");
  });

  test("non-TDD story: escape hatch has 'three narrow escape valves', no Exception 4", () => {
    const result = RectifierPromptBuilder.reviewRectification([makeCheck("lint")], NO_TEST_STORY);
    expect(result).toContain("three narrow escape valves");
    expect(result).toContain("Exceptions 1–3");
    expect(result).not.toContain("### Exception 4 — Mock-structure handoff");
  });

  test("TDD story: inline text says 'three' for mechanical checks (mechanicalRectification)", () => {
    // mechanicalRectification uses exceptionCountWord — TDD story should say "four" inline
    const result = RectifierPromptBuilder.reviewRectification([makeCheck("typecheck")], TDD_STORY);
    expect(result).toContain("four narrow exceptions appended below");
  });

  test("non-TDD story: inline text says 'three' for mechanical checks", () => {
    const result = RectifierPromptBuilder.reviewRectification([makeCheck("typecheck")], NO_TEST_STORY);
    expect(result).toContain("three narrow exceptions appended below");
  });
});

describe("RectifierPromptBuilder.firstAttemptDelta — story-aware escape hatch", () => {
  test("TDD story: says 'four' and includes Exception 4", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta([makeCheck()], 3, undefined, TDD_STORY);
    expect(result).toContain("four narrow exceptions appended below");
    expect(result).toContain("four narrow escape valves");
    expect(result).toContain("### Exception 4 — Mock-structure handoff");
  });

  test("non-TDD story: says 'three', no Exception 4", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta([makeCheck()], 3, undefined, NO_TEST_STORY);
    expect(result).toContain("three narrow exceptions appended below");
    expect(result).toContain("three narrow escape valves");
    expect(result).not.toContain("### Exception 4 — Mock-structure handoff");
  });

  test("no story (backward compat): falls back to three-exception safe-default hatch", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta([makeCheck()], 3);
    // Backward compat: no story → "three" in both inline text and the hatch (safe default)
    expect(result).toContain("three narrow exceptions appended below");
    expect(result).toContain("three narrow escape valves");
    expect(result).not.toContain("### Exception 4 — Mock-structure handoff");
  });
});

// ─── Single-session implementer test-edit policy ──────────────────────────────
//
// In single-session strategies (tdd-simple, test-after) ONE agent writes both the
// tests and the implementation. No separate test-writer owns the test contract, so
// the implementer MAY edit test files during rectification (permit-with-guard) —
// unlike three-session TDD where the prohibition is absolute. See US-003 in the
// 2026-06-01 run: a single-session implementer punted with UNRESOLVED because the
// rectification prompt forbade the test edit needed to resolve an AC contradiction.

describe("implementerOwnsTests", () => {
  test("tdd-simple → true (single-session, implementer authors tests)", () => {
    expect(implementerOwnsTests(TDD_SIMPLE_STORY)).toBe(true);
  });

  test("test-after → true (single-session, implementer authors tests)", () => {
    expect(implementerOwnsTests(TEST_AFTER_STORY)).toBe(true);
  });

  test("three-session-tdd → false (separate test-writer owns tests)", () => {
    expect(implementerOwnsTests(TDD_STORY)).toBe(false);
  });

  test("three-session-tdd-lite → false (separate test-writer owns tests)", () => {
    expect(implementerOwnsTests(TDD_LITE_STORY)).toBe(false);
  });

  test("no-test → false (no tests to own)", () => {
    expect(implementerOwnsTests(NO_TEST_STORY)).toBe(false);
  });

  test("no routing → false (safe default: keep prohibition)", () => {
    expect(implementerOwnsTests(makeStory({ id: "US-X", routing: undefined }))).toBe(false);
  });
});

describe("testEditHeadline", () => {
  const PROHIBITION = "Do NOT change test files or test behavior — see the three narrow exceptions appended below.";

  test("single-session story → permit headline (MAY edit), not the prohibition", () => {
    const headline = testEditHeadline(TDD_SIMPLE_STORY, PROHIBITION);
    expect(headline).toContain("MAY edit test files");
    expect(headline).not.toContain("Do NOT change test files");
  });

  test("test-after story → permit headline", () => {
    expect(testEditHeadline(TEST_AFTER_STORY, PROHIBITION)).toContain("MAY edit test files");
  });

  test("three-session story → returns the prohibition text verbatim (unchanged)", () => {
    expect(testEditHeadline(TDD_STORY, PROHIBITION)).toBe(PROHIBITION);
  });

  test("no-test story → returns the prohibition text verbatim (unchanged)", () => {
    expect(testEditHeadline(NO_TEST_STORY, PROHIBITION)).toBe(PROHIBITION);
  });
});

describe("escapeHatchFor — single-session permit block", () => {
  test("tdd-simple: emits permit-with-guard guidance, not the absolute prohibition", () => {
    const hatch = escapeHatchFor(TDD_SIMPLE_STORY);
    expect(hatch).toContain("Test-edit guidance (single-session implementer)");
    expect(hatch).toContain("MAY edit test files");
    expect(hatch).toContain("NEVER weaken, delete, loosen");
    // The absolute-prohibition framing and Exception 4 handoff must NOT appear.
    expect(hatch).not.toContain("the rule is absolute");
    expect(hatch).not.toContain("### Exception 4 — Mock-structure handoff");
  });

  test("test-after: emits permit-with-guard guidance", () => {
    expect(escapeHatchFor(TEST_AFTER_STORY)).toContain("Test-edit guidance (single-session implementer)");
  });

  test("three-session-tdd: unchanged — four-exception prohibition hatch", () => {
    const hatch = escapeHatchFor(TDD_STORY);
    expect(hatch).toContain("four narrow escape valves");
    expect(hatch).toContain("the rule is absolute");
    expect(hatch).toContain("### Exception 4 — Mock-structure handoff");
    expect(hatch).not.toContain("Test-edit guidance (single-session implementer)");
  });

  test("no-test: unchanged — three-exception prohibition hatch", () => {
    const hatch = escapeHatchFor(NO_TEST_STORY);
    expect(hatch).toContain("three narrow escape valves");
    expect(hatch).not.toContain("Test-edit guidance (single-session implementer)");
  });
});

describe("rectification prompts — single-session permits test edits (US-003 regression)", () => {
  test("reviewRectification(semantic) for tdd-simple: permits edits, drops the prohibition", () => {
    const result = RectifierPromptBuilder.reviewRectification([makeCheck("semantic")], TDD_SIMPLE_STORY);
    expect(result).toContain("MAY edit test files");
    expect(result).toContain("Test-edit guidance (single-session implementer)");
    expect(result).not.toContain("Do NOT change test files or test behavior");
    expect(result).not.toContain("the rule is absolute");
  });

  test("reviewRectification(semantic) for three-session: still forbids test edits", () => {
    const result = RectifierPromptBuilder.reviewRectification([makeCheck("semantic")], TDD_STORY);
    expect(result).toContain("Do NOT change test files or test behavior");
    expect(result).toContain("the rule is absolute");
    expect(result).not.toContain("MAY edit test files");
  });

  test("firstAttemptDelta for tdd-simple: permits edits", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta([makeCheck("semantic")], 3, undefined, TDD_SIMPLE_STORY);
    expect(result).toContain("MAY edit test files");
    expect(result).not.toContain("Do NOT change test files or test behavior");
  });

  test("regressionFailure for tdd-simple: permits edits", () => {
    const result = RectifierPromptBuilder.regressionFailure({
      story: TDD_SIMPLE_STORY,
      failures: [],
      testCommand: "bun test",
    });
    expect(result).toContain("MAY edit test files");
    expect(result).not.toContain("Do NOT modify test files");
  });

  test("mechanicalRectification(typecheck) for tdd-simple: permits edits", () => {
    const result = RectifierPromptBuilder.reviewRectification([makeCheck("typecheck")], TDD_SIMPLE_STORY);
    expect(result).toContain("MAY edit test files");
    expect(result).not.toContain("Do NOT change test files or test behavior except via those exceptions");
  });

  test("dialogueAwareRectification for tdd-simple: permits edits; three-session still forbids", () => {
    const opts = { findingReasoning: new Map<string, string>(), history: [] };
    const permitted = RectifierPromptBuilder.dialogueAwareRectification(
      [makeCheck("semantic")],
      TDD_SIMPLE_STORY,
      opts,
    );
    expect(permitted).toContain("MAY edit test files");
    expect(permitted).not.toContain("Do NOT change test files or test behavior");

    const forbidden = RectifierPromptBuilder.dialogueAwareRectification([makeCheck("semantic")], TDD_STORY, opts);
    expect(forbidden).toContain("Do NOT change test files or test behavior");
    expect(forbidden).not.toContain("MAY edit test files");
  });
});

// ─── AC-9: .nax/ immutability text composed into every RectifierPromptBuilder
// output (via buildEscapeHatch). The existing .nax/ citation paragraph at
// helpers.ts:130-135 stays unchanged — the new section is appended alongside it.

describe("AC-9: RectifierPromptBuilder includes .nax/ immutability text", () => {
  test("buildEscapeHatch (TDD path) returns the .nax/ immutability text", () => {
    const hatch = buildEscapeHatch({ includeMockHandoff: true });
    const lower = hatch.toLowerCase();
    expect(hatch).toContain(".nax/");
    expect(lower).toContain("moved");
    expect(lower).toContain("renamed");
    expect(lower).toContain("deleted");
  });

  test("buildEscapeHatch (non-TDD path) returns the .nax/ immutability text", () => {
    const hatch = buildEscapeHatch({ includeMockHandoff: false });
    const lower = hatch.toLowerCase();
    expect(hatch).toContain(".nax/");
    expect(lower).toContain("moved");
    expect(lower).toContain("renamed");
    expect(lower).toContain("deleted");
  });

  test("existing .nax/ citation paragraph at helpers.ts:130-135 is left unchanged", () => {
    // The pre-existing disqualifier paragraph must still be present verbatim.
    const hatch = buildEscapeHatch({ includeMockHandoff: true });
    expect(hatch).toContain("never a false positive because a `.nax/` file exists");
    expect(hatch).toContain("NOT source-tree test coverage");
    expect(hatch).toContain("author a real test under the package's resolved test path");
  });

  test("reviewRectification output includes the .nax/ immutability text", () => {
    const result = RectifierPromptBuilder.reviewRectification([makeCheck("lint")], TDD_STORY);
    const lower = result.toLowerCase();
    expect(result).toContain(".nax/");
    expect(lower).toContain("moved");
    expect(lower).toContain("renamed");
    expect(lower).toContain("deleted");
  });

  test("firstAttemptDelta output includes the .nax/ immutability text", () => {
    const result = RectifierPromptBuilder.firstAttemptDelta([makeCheck()], 3, undefined, NO_TEST_STORY);
    const lower = result.toLowerCase();
    expect(result).toContain(".nax/");
    expect(lower).toContain("moved");
    expect(lower).toContain("renamed");
    expect(lower).toContain("deleted");
  });
});

// ─── formatFailingTestsList ───────────────────────────────────────────────────
//
// `testFailureToFinding` folds up to two stack frames onto subsequent lines of
// the Finding message (`Message: line\n  at frame 1\n  at frame 2` shape from
// the prompt's perspective). Without re-indenting those lines, the frames
// appear at column 0 in the rendered prompt, breaking the indentation contract
// the rectifier-builder expects (`  Error:` alignment).

describe("formatFailingTestsList", () => {
  test("returns the unmapped header when no findings are present", () => {
    expect(formatFailingTestsList([])).toBe(
      "The full test suite has failing tests. Fix the implementation to make all tests pass.",
    );
  });

  test("a single-line message renders with the `Error:` prefix and no extra padding", () => {
    const f: Finding = {
      source: "test-runner",
      severity: "error",
      category: "failed-test",
      rule: "computes the median",
      file: "test/unit/stats.test.ts",
      message: "AssertionError: expected 3 to be 4",
    };
    const out = formatFailingTestsList([f]);
    expect(out).toContain("  Error: AssertionError: expected 3 to be 4");
    // No stray lines from a multi-line re-indent pass.
    expect(out).not.toMatch(/^at </m);
  });

  test("each follow-on line of a multi-line message stays indented under `  Error:`", () => {
    // Mirrors the shape produced by testFailureToFinding: error + up to two frames.
    const f: Finding = {
      source: "test-runner",
      severity: "error",
      category: "failed-test",
      rule: "computes the median",
      file: "test/unit/stats.test.ts",
      message:
        "expect(received).toBe(expected) Expected: 3 Received: 4\nat <anonymous> (test/unit/stats.test.ts:42:9)\nat run (bun:test:1:1)",
    };
    const out = formatFailingTestsList([f]);
    const indentedFrames = out.split("\n").filter((line) => line.startsWith("  at "));
    expect(indentedFrames).toEqual(["  at <anonymous> (test/unit/stats.test.ts:42:9)", "  at run (bun:test:1:1)"]);
  });

  test("frames do not leak at column 0 (the off-by-one rendering the regression guards against)", () => {
    const f: Finding = {
      source: "test-runner",
      severity: "error",
      category: "failed-test",
      rule: "preserves handle",
      file: "test/unit/runtime/session-run-hop.test.ts",
      message: "AssertionError: got X\nat <anonymous> (test/unit/runtime/session-run-hop.test.ts:84:20)",
    };
    const out = formatFailingTestsList([f]);
    // No frame should sit at column 0 — every frame rendered should carry the two-space indent.
    const linesStartingAtColumnZero = out.split("\n").filter((line) => /^at /.test(line));
    expect(linesStartingAtColumnZero).toEqual([]);
  });
});

// ─── formatFailingTestsList — baseline disposition tags (US-003) ──────────────
//
// `applyBaselineDispositions` (src/verification/test-baseline.ts) stamps a
// `baselineDisposition` onto full-suite gate findings. The listing must surface
// that attribution as a bracketed tag on the finding's own bullet — and must
// leave findings that carry no disposition byte-identical to the pre-US-003
// rendering, since every other producer (verifier, TDD, review) still emits
// unclassified findings.

describe("formatFailingTestsList — baseline disposition tags (US-003)", () => {
  const DISPOSITIONS = ["introduced", "pre-existing", "earlier-story", "unattributed"] as const;

  type Disposition = (typeof DISPOSITIONS)[number];

  function taggedFinding(disposition: Disposition, index: number): Finding {
    return {
      source: "test-runner",
      severity: "error",
      category: "failed-test",
      rule: `test ${index}`,
      file: `test/unit/disposition-${index}.test.ts`,
      message: `AssertionError: failing ${index}`,
      baselineDisposition: disposition,
    };
  }

  /** The bracketed tag carried by the bullet for `file`, or undefined when the bullet has none. */
  function tagOf(rendered: string, file: string): string | undefined {
    const bullet = rendered.split("\n").find((line) => line.startsWith(`- ${file}`));
    return bullet?.match(/\[[^\]]+\]/)?.[0];
  }

  test("formatBaselineDispositionTag — empty for an unclassified finding, bracketed tag otherwise", () => {
    const unclassified: Finding = {
      source: "test-runner",
      severity: "error",
      category: "failed-test",
      file: "test/unit/plain.test.ts",
      message: "AssertionError: plain",
    };

    // The empty string is what keeps unclassified findings byte-identical (AC3).
    expect(formatBaselineDispositionTag(unclassified)).toBe("");
    expect(formatBaselineDispositionTag({ ...unclassified, baselineDisposition: "earlier-story" })).toBe(
      " [caused by an earlier story in this run]",
    );
  });

  test("formatCheckFinding — omits the line segment when the finding carries none (gate shape)", () => {
    const gateShaped: Finding = {
      source: "test-runner",
      severity: "error",
      category: "failed-test",
      rule: "test A",
      file: "test/unit/a.test.ts",
      message: "err A",
      baselineDisposition: "pre-existing",
    };

    expect(formatCheckFinding(gateShaped)).toBe("- [error] test/unit/a.test.ts [pre-existing at baseRef] — err A");
    expect(formatCheckFinding({ ...gateShaped, line: 42 })).toBe(
      "- [error] test/unit/a.test.ts:42 [pre-existing at baseRef] — err A",
    );
  });

  test("AC2 — each disposition renders a distinct bracketed tag inside its own bullet", () => {
    const findings = DISPOSITIONS.map((disposition, i) => taggedFinding(disposition, i));
    const rendered = formatFailingTestsList(findings);

    const files = DISPOSITIONS.map((_disposition, i) => `test/unit/disposition-${i}.test.ts`);
    const tags = files.map((file) => tagOf(rendered, file));

    // Every bullet carries a bracketed tag...
    for (const tag of tags) {
      expect(tag).toBeDefined();
      expect(tag?.startsWith("[")).toBe(true);
      expect(tag?.endsWith("]")).toBe(true);
    }
    // ...the four dispositions render four distinct tags (design §5.1 wording)...
    expect(tags).toEqual([
      "[introduced by your changes]",
      "[pre-existing at baseRef]",
      "[caused by an earlier story in this run]",
      "[unattributed — no baseline available]",
    ]);
  });

  test("AC3 — findings without a disposition render byte-identically to the pre-change output", () => {
    const f: Finding = {
      source: "test-runner",
      severity: "error",
      category: "failed-test",
      rule: "computes the median",
      file: "test/unit/stats.test.ts",
      message: "AssertionError: expected 3 to be 4",
    };

    expect(formatFailingTestsList([f])).toBe(
      "Fix the following 1 failing test:\n\n" +
        "- test/unit/stats.test.ts\n" +
        "  Test: computes the median\n" +
        "  Error: AssertionError: expected 3 to be 4\n",
    );
  });

  test("AC5 — five findings with mixed dispositions render five bullets and a count line of five", () => {
    const dispositions: Disposition[] = ["introduced", "pre-existing", "earlier-story", "unattributed", "introduced"];
    const findings = dispositions.map((disposition, i) => taggedFinding(disposition, i));

    const rendered = formatFailingTestsList(findings);

    expect(rendered).toContain("Fix the following 5 failing tests:");
    const bullets = rendered.split("\n").filter((line) => line.startsWith("- "));
    expect(bullets).toHaveLength(5);
    for (const [i] of dispositions.entries()) {
      expect(bullets[i]?.startsWith(`- test/unit/disposition-${i}.test.ts`)).toBe(true);
    }
  });
});

// ─── #27: {{files}} substitution is literal, not a $-expanding RegExp replacement ─

describe("failingTestRectification — per-file scoped commands", () => {
  test("substitutes every {{files}} with the path verbatim, $ characters included", () => {
    const finding: Finding = {
      source: "test-runner",
      severity: "error",
      category: "failed-test",
      rule: "should work",
      file: "test/unit/a$$b.test.ts",
      message: "AssertionError",
    };
    const prompt = RectifierPromptBuilder.failingTestRectification([finding], TDD_STORY, {
      testCommand: "bun test",
      testScopedTemplate: "bun test {{files}} && echo {{files}}",
    });
    expect(prompt).toContain("bun test test/unit/a$$b.test.ts && echo test/unit/a$$b.test.ts");
  });
});

// ─── US-006 — a template with no {{files}} cannot be scoped per file ─────────

describe("failingTestRectification — unscopable template (US-006)", () => {
  const failingFinding = (file: string): Finding => ({
    source: "test-runner",
    severity: "error",
    category: "failed-test",
    rule: "should pass",
    file,
    message: "AssertionError: expected true to be false",
  });

  /** Every `<!--nax:<kind>:<nonce> {...}-->` spec in `prompt`, parsed. */
  function regionSpecs(kind: string, prompt: string): Record<string, unknown>[] {
    const marker = new RegExp(`<!--nax:${kind}:[a-f0-9]+ (\\{.*?\\})-->`, "g");
    // JSON.parse answers `any`; the declared return type is what narrows it, so
    // no cast is needed (or counted) here.
    return Array.from(prompt.matchAll(marker)).map((m) => JSON.parse(m[1] ?? "{}"));
  }

  test("AC-1: a {{files}} template yields a run-test region whose spec names the failing file", () => {
    const prompt = RectifierPromptBuilder.failingTestRectification([failingFinding("test/unit/a.test.ts")], TDD_STORY, {
      testCommand: "bun test",
      testScopedTemplate: "bun test {{files}}",
      fileScopeCommandName: "testScoped",
    });

    expect(regionSpecs("run-test", prompt)).toEqual([{ command: "testScoped", files: "test/unit/a.test.ts" }]);
  });

  test("AC-2: a template with no {{files}} emits no run-test region", () => {
    const prompt = RectifierPromptBuilder.failingTestRectification(
      [failingFinding("test/unit/a.test.ts"), failingFinding("test/unit/b.test.ts")],
      TDD_STORY,
      {
        testCommand: "bun test",
        testScopedTemplate: "npx turbo test --filter=[HEAD^1]",
        fileScopeCommandName: "testScoped",
      },
    );

    expect(regionSpecs("run-test", prompt)).toEqual([]);
    expect(prompt).not.toContain("<!--nax:run-test:");
  });

  test("a failure whose file the parser could not name gets no run line", () => {
    const opts = { testCommand: "bun test" };
    const mixed = RectifierPromptBuilder.failingTestRectification(
      [failingFinding(UNKNOWN_TEST_FILE), failingFinding("test/unit/a.test.ts")],
      TDD_STORY,
      opts,
    );
    const unnamed = RectifierPromptBuilder.failingTestRectification(
      [failingFinding(UNKNOWN_TEST_FILE)],
      TDD_STORY,
      opts,
    );

    expect(mixed).toContain("bun test test/unit/a.test.ts");
    expect(mixed).not.toContain(`bun test ${UNKNOWN_TEST_FILE}`);
    expect(unnamed).not.toContain("## Per-failing-file run");
  });

  test("AC-3: a template with no {{files}} renders one run-check region instead of one line per file", () => {
    const template = "npx turbo test --filter=[HEAD^1]";
    const prompt = RectifierPromptBuilder.failingTestRectification(
      [failingFinding("test/unit/a.test.ts"), failingFinding("test/unit/b.test.ts")],
      TDD_STORY,
      {
        testCommand: "bun test",
        testScopedTemplate: template,
        fileScopeCommandName: "testScoped",
      },
    );

    expect(regionSpecs("run-check", prompt)).toEqual([{ command: "testScoped" }]);

    // Exactly one line, holding the template — not one per failing file. Read
    // through the ACP dispatch so the assertion is about what the agent reads
    // once the region markers are resolved.
    const acp = applyProtocolRegions(prompt, { protocol: "acp" });
    const blockStart = acp.indexOf("## Per-failing-file run") + "## Per-failing-file run".length;
    const blockEnd = acp.indexOf("Do NOT change test files", blockStart);
    const lines = acp
      .slice(blockStart, blockEnd)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");

    expect(lines).toEqual([template]);
    expect(prompt.split(template)).toHaveLength(2);
  });
});
