/**
 * Unit tests for src/prompts/builders/plan-builder.ts
 *
 * Verifies new PlanPromptBuilder().build() produces the correct planning prompt
 * structure, including the 3-step format, monorepo handling, spec anchor
 * rules, and the taskContext/outputFormat split.
 */

import { describe, expect, test } from "bun:test";
import type { AgentRoutingProfile } from "@/config";
import type { PackageSummary } from "@/prompts";
import { PlanPromptBuilder } from "@/prompts";

const SPEC = "Refactor auth module to use @nathapp/nestjs-auth";
const CTX = "## Codebase Structure\nsrc/auth/auth.module.ts";

/** Concatenate both parts into a single string for content assertions. */
function fullPrompt(...args: Parameters<InstanceType<typeof PlanPromptBuilder>["build"]>): string {
  const { taskContext, outputFormat } = new PlanPromptBuilder().build(...args);
  return `${taskContext}\n\n${outputFormat}`;
}

// ─── 3-step structure (ENH-006) ───────────────────────────────────────────────

describe("PlanPromptBuilder.build — 3-step structure (ENH-006)", () => {
  test.each([
    ["Step 1", "Understand the Spec"],
    ["Step 2", "Analyze"],
    ["Step 3", "Generate Implementation Stories"],
  ])("prompt has %s", (step, text) => {
    const prompt = fullPrompt(SPEC, CTX);
    expect(prompt).toContain(step);
    expect(prompt).toContain(text);
  });

  test("prompt includes greenfield guidance and testStrategy list in correct order", () => {
    const prompt = fullPrompt(SPEC, CTX);
    expect(prompt).toContain("greenfield project");
    expect(prompt).toContain("tdd-simple | three-session-tdd-lite | three-session-tdd | test-after");
  });

  test("asks for paths relative to the repository root in the analysis (nax#3278)", () => {
    expect(new PlanPromptBuilder().build(SPEC, CTX).taskContext).toContain(
      "Write every path relative to the repository root",
    );
  });

  test.each(['"analysis"', '"contextFiles"'])("output schema includes %s field", (field) => {
    expect(fullPrompt(SPEC, CTX)).toContain(field);
  });
});

// ─── taskContext / outputFormat split ─────────────────────────────────────────

describe("PlanPromptBuilder.build — taskContext/outputFormat split", () => {
  test.each(['"createdAt"', '"updatedAt"'])("output schema omits %s", (field) => {
    expect(new PlanPromptBuilder().build(SPEC, CTX).outputFormat).not.toContain(field);
  });
  test("taskContext excludes Output Schema; outputFormat contains schema and format but not spec steps", () => {
    const { taskContext, outputFormat } = new PlanPromptBuilder().build(SPEC, CTX);
    expect(taskContext).not.toContain("Output Schema");
    expect(taskContext).not.toContain('"analysis": "string');
    expect(outputFormat).toContain("Output Schema");
    expect(outputFormat).toContain('"analysis"');
    expect(outputFormat).not.toContain("Step 1");
  });

  test.each([
    ["with outputFilePath", "/tmp/prd.json" as string | undefined, true],
    ["without outputFilePath", undefined, false],
  ] as const)("outputFormat %s: writes-to-file=%s", (_label, outputFilePath, writesToFile) => {
    const { outputFormat } = new PlanPromptBuilder().build(SPEC, CTX, outputFilePath);
    if (writesToFile) {
      expect(outputFormat).toContain("/tmp/prd.json");
      expect(outputFormat).toContain("Write the PRD JSON directly to this file path");
      expect(outputFormat).not.toContain("Output ONLY the JSON");
    } else {
      expect(outputFormat).toContain("Output ONLY the JSON object");
      expect(outputFormat).not.toContain("Write the PRD JSON directly");
    }
  });
});

// ─── Monorepo handling (MW-007) ───────────────────────────────────────────────

describe("PlanPromptBuilder.build — monorepo handling (MW-007)", () => {
  test.each([
    ["includes workdir when packages provided", ["apps/api", "apps/web"] as string[] | undefined, true],
    ["no workdir for non-monorepo", undefined, false],
  ] as const)("%s", (_label, packages, shouldInclude) => {
    const prompt = fullPrompt(SPEC, CTX, undefined, packages);
    if (shouldInclude) expect(prompt).toContain('"workdir"');
    else expect(prompt).not.toContain('"workdir"');
  });

  test("includes monorepo context section with package list and tech stacks table when packageDetails provided", () => {
    const prompt = fullPrompt(SPEC, CTX, undefined, ["apps/api", "apps/web"]);
    expect(prompt).toContain("Monorepo Context");
    expect(prompt).toContain("- apps/api");
    expect(prompt).toContain("- apps/web");

    const details: PackageSummary[] = [
      {
        path: "apps/api",
        name: "@acme/api",
        runtime: "bun",
        framework: "Hono",
        testRunner: "bun:test",
        keyDeps: ["zod"],
      },
    ];
    const promptWithDetails = fullPrompt(SPEC, CTX, undefined, ["apps/api"], details);
    expect(promptWithDetails).toContain("Package Tech Stacks");
    expect(promptWithDetails).toContain("apps/api");
    expect(promptWithDetails).toContain("Hono");
  });
});

// ─── Spec anchor rules (fix #346) ─────────────────────────────────────────────

describe("PlanPromptBuilder.build — spec anchor rules (fix #346)", () => {
  const SPEC_WITH_AC = "## Acceptance Criteria\n- AC-1: Returns 200 when project exists";
  const CTX2 = "## Codebase Structure\nsrc/projects/projects.service.ts";

  test.each([
    ["included when non-empty spec", SPEC_WITH_AC, true],
    ["NOT included when empty spec", "", false],
  ] as const)("spec anchor rules: %s", (_label, spec, shouldInclude) => {
    const { taskContext } = new PlanPromptBuilder().build(spec, CTX2);
    if (shouldInclude) expect(taskContext).toContain("Preserve spec ACs");
    else expect(taskContext).not.toContain("Preserve spec ACs");
  });

  test.each([["suggestedCriteria"], ["Never silently drop"], ["story scope"]])(
    "taskContext with spec contains '%s'",
    (text) => {
      const { taskContext } = new PlanPromptBuilder().build(SPEC_WITH_AC, CTX2);
      expect(taskContext).toContain(text);
    },
  );

  test.each([
    ["includes suggestedCriteria when spec provided", SPEC_WITH_AC, true],
    ["does NOT include suggestedCriteria when spec empty", "", false],
  ] as const)("outputFormat schema: %s", (_label, spec, shouldInclude) => {
    const { outputFormat } = new PlanPromptBuilder().build(spec, CTX2);
    if (shouldInclude) expect(outputFormat).toContain("suggestedCriteria");
    else expect(outputFormat).not.toContain("suggestedCriteria");
  });
});

// ─── fileReadAccess gate (AC-6) ───────────────────────────────────────────────

describe("PlanPromptBuilder.build — fileReadAccess gate (AC-6)", () => {
  test("output is byte-equivalent when fileReadAccess is false or proposers is omitted", () => {
    const withFalse = new PlanPromptBuilder().build(SPEC, CTX, undefined, undefined, undefined, undefined, {
      fileReadAccess: false,
    });
    const withUndefined = new PlanPromptBuilder().build(SPEC, CTX);
    expect(withFalse.taskContext).toBe(withUndefined.taskContext);
    expect(withFalse.outputFormat).toBe(withUndefined.outputFormat);

    const withProposers = new PlanPromptBuilder().build(
      SPEC,
      CTX,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    expect(withProposers.taskContext).toBe(withUndefined.taskContext);
  });

  test("fileReadAccess true: removes file-names-only restriction and adds file-read instruction", () => {
    const { taskContext } = new PlanPromptBuilder().build(SPEC, CTX, undefined, undefined, undefined, undefined, {
      fileReadAccess: true,
    });
    expect(taskContext).not.toContain("file names and structure only");
    expect(taskContext).toContain("file-read");
  });

  test.each([
    ["includes 'up to N' when budget set", 5 as number | undefined, true],
    ["no 'up to N' when budget not set", undefined, false],
  ] as const)("fileReadBudget: %s", (_label, fileReadBudget, shouldInclude) => {
    const { taskContext } = new PlanPromptBuilder().build(SPEC, CTX, undefined, undefined, undefined, undefined, {
      fileReadAccess: true,
      fileReadBudget,
    });
    if (shouldInclude) expect(taskContext).toContain("up to 5 file reads");
    else expect(taskContext).not.toContain("up to");
  });
});

// ─── PlanPromptBuilder.jsonRepair() static method ─────────────────────────────

describe("PlanPromptBuilder.jsonRepair() — US-002", () => {
  test("AC1: method exists and returns a non-empty string", () => {
    expect(typeof PlanPromptBuilder.jsonRepair).toBe("function");
    const result = PlanPromptBuilder.jsonRepair(0, "Invalid JSON");
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
  });

  test.each([
    ["the word 'JSON'", "JSON"],
    ["'re-write' instruction", "re-write"],
    ["output file path instruction", "output file path"],
  ])("returned prompt contains %s", (_label, expected) => {
    const result = PlanPromptBuilder.jsonRepair(0, "Invalid JSON");
    expect(result).toContain(expected);
  });

  test("AC2: output includes the parseError string passed as argument", () => {
    const parseError = "Unexpected token } at position 42";
    const result = PlanPromptBuilder.jsonRepair(0, parseError);
    expect(result).toContain(parseError);
  });

  test("different parseError values produce different outputs", () => {
    const result1 = PlanPromptBuilder.jsonRepair(0, "Error type A");
    const result2 = PlanPromptBuilder.jsonRepair(0, "Error type B");
    expect(result1).not.toEqual(result2);
  });

  test("static method exists and returns a string; returns non-empty string; output contains the word JSON", () => {
    const result = PlanPromptBuilder.jsonRepair(0, "Invalid JSON");
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
    expect(result).toContain("JSON");
  });

  test("output includes the parseError string passed as argument", () => {
    const parseError = "JSON parse error: expected { at position 42";
    const result = PlanPromptBuilder.jsonRepair(0, parseError);
    expect(result).toContain(parseError);
  });

  test("output includes parseError with special characters", () => {
    const parseError = "Unexpected token } at line 5, column 12 — expected ]";
    const result = PlanPromptBuilder.jsonRepair(1, parseError);
    expect(result).toContain(parseError);
  });

  test("output includes parseError with empty string (should still work)", () => {
    const result = PlanPromptBuilder.jsonRepair(0, "");
    expect(result).toContain("JSON");
  });

  test("with different attempt numbers", () => {
    const error = "test error";
    const result0 = PlanPromptBuilder.jsonRepair(0, error);
    const result1 = PlanPromptBuilder.jsonRepair(1, error);
    const result2 = PlanPromptBuilder.jsonRepair(2, error);

    // All should contain the error
    expect(result0).toContain(error);
    expect(result1).toContain(error);
    expect(result2).toContain(error);

    // All should contain JSON
    expect(result0).toContain("JSON");
    expect(result1).toContain("JSON");
    expect(result2).toContain("JSON");
  });

  test("can be used in a prompt template", () => {
    const repair = PlanPromptBuilder.jsonRepair(0, "Trailing comma at line 20");
    expect(repair.length).toBeGreaterThan(50); // Long enough to be a real prompt
    expect(repair).toContain("complete PRD JSON");
  });
});

// ─── PlanPromptBuilder.buildRefineContinuation() ─────────────────────────────

describe("PlanPromptBuilder.buildRefineContinuation()", () => {
  test("returns an adversarial continuation prompt with the expected checklist sections", () => {
    const outputFilePath = "/path/to/prd.json";
    const result = new PlanPromptBuilder().buildRefineContinuation(outputFilePath);

    expect(result.length).toBeGreaterThan(200);
    expect(result).toContain("ac-testable");
    expect(result).toContain("failure-modes-considered");
    expect(result).toContain("description-ac-contradiction");
    expect(result).toContain("codebase-fit");
    expect(result).toContain("dependency-minimization");
    expect(result).toContain("routing-realism");
    expect(result).toContain("regression-coverage");
    expect(result).toContain("scope-consistency");
    expect(result).toContain(outputFilePath);
    expect(result.toLowerCase()).toMatch(/flaws|adversarial/);
    expect(result).not.toContain("```json");
  });

  test("spec-ac-preservation audit item calls out qualifying-clause phrasing by name (#1667)", () => {
    const result = new PlanPromptBuilder().buildRefineContinuation("/path/to/prd.json");
    expect(result).toContain("spec-ac-preservation");
    expect(result).toContain("qualifying clause");
    expect(result).toContain("regression anchor");
    for (const phrase of ["matching", "unchanged", "existing", "as before", "already", "preserving"]) {
      expect(result).toContain(phrase);
    }
  });
});

// ─── AC qualifying-clause preservation in schema guidance (#1667) ────────────

describe("PlanPromptBuilder.build — AC qualifying-clause preservation (#1667)", () => {
  test("outputFormat schema softens 'One assertion per AC' to spare a trailing qualifying clause", () => {
    const { outputFormat } = new PlanPromptBuilder().build(SPEC, CTX);
    expect(outputFormat).toContain("One assertion per AC");
    expect(outputFormat).toContain("not a second assertion");
  });
});

// ─── Source Roots section (wireSourceRoots story) ─────────────────────────────

describe("PlanPromptBuilder.build — Source Roots section", () => {
  const SOURCE_ROOTS_CTX = `## Source Roots

You have Read, Grep, and Glob tools — explore on demand. Cite findings as \`path:line\`.
Budget: aim for ≤ 10 file reads per story.

- packages/api  (typescript, framework: NestJS, tests: jest)`;

  // ──────────────────────────────────────────────────────────────────────────
  // AC-4: taskContext does NOT contain "## Codebase Structure"
  // ──────────────────────────────────────────────────────────────────────────

  test.each([["## Source Roots"], ["You have Read, Grep, and Glob tools"], ["≤ 10 file reads per story"]])(
    "taskContext contains '%s' (AC-5/7/8)",
    (text) => {
      const { taskContext } = new PlanPromptBuilder().build(SPEC, SOURCE_ROOTS_CTX);
      expect(taskContext).toContain(text);
    },
  );

  test.each([["## Codebase Structure"], ["file names and structure only"], ["## Dependencies"], ["## Test Setup"]])(
    "taskContext does NOT contain '%s' (AC-4/6/9/10)",
    (text) => {
      const { taskContext } = new PlanPromptBuilder().build(SPEC, SOURCE_ROOTS_CTX);
      expect(taskContext).not.toContain(text);
    },
  );

  test("AC-11: with fileReadAccess: true, taskContext section contains 'File Read Permission:'", () => {
    const { taskContext } = new PlanPromptBuilder().build(
      SPEC,
      SOURCE_ROOTS_CTX,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        fileReadAccess: true,
      },
    );
    expect(taskContext).toContain("File Read Permission:");
  });
});

// ─── buildSharedQualityRules content propagation (Step 2A) ────────────────────

describe("PlanPromptBuilder — shared quality rules", () => {
  test.each([
    ["failure-handling enumeration rule", "Enumerate failure-mode tables"],
    ["description self-check rule", "Self-check before emitting"],
    ["contradiction-resolution rule", "Resolve internal spec contradictions toward the AC"],
  ])("build() includes %s when spec provided", (_label, expected) => {
    const { taskContext } = new PlanPromptBuilder().build(SPEC, CTX);
    expect(taskContext).toContain(expected);
  });
});

// ─── PlanPromptBuilder.schemaRepair() static method ────────────────────────

describe("PlanPromptBuilder.schemaRepair() — US-003", () => {
  test("AC-19: method exists, returns non-empty string containing the message", () => {
    expect(typeof PlanPromptBuilder.schemaRepair).toBe("function");
    const message = "Missing required field: feature";
    const result = PlanPromptBuilder.schemaRepair(message);
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
    expect(result).toContain(message);
  });

  test.each([
    ["rewrite PRD JSON", "prd"],
    ["complete PRD", "complete"],
  ])("AC-19: instructs agent to %s", (_label, keyword) => {
    const result = PlanPromptBuilder.schemaRepair("error");
    expect(result.toLowerCase()).toContain(keyword);
  });
});

// ─── Repo-rooted path frame (single-frame redesign) ────────────────────────

describe("PlanPromptBuilder — repo-rooted path frame (single-frame redesign)", () => {
  test("build() states contextFiles/expectedFiles are repo-rooted, not workdir-relative", () => {
    const builder = new PlanPromptBuilder();
    const { taskContext } = builder.build("spec content", "codebase context", "/tmp/out.json", ["packages/api"]);
    expect(taskContext).toContain("relative to the REPO ROOT");
    expect(taskContext).not.toContain("relative to this story's `workdir` when it has one");
  });

  test("build() workdirField no longer tells the planner paths are workdir-relative", () => {
    const builder = new PlanPromptBuilder();
    const { outputFormat } = builder.build("spec", "ctx", "/tmp/out.json", ["packages/api"]);
    expect(outputFormat).not.toContain("Paths in contextFiles and expectedFiles are relative to THIS workdir");
    expect(outputFormat).toContain("Paths in contextFiles and expectedFiles are relative to the REPO ROOT");
  });
});

// ─── Conditional repair turns on the refine path ──────────────────────────

/**
 * `buildSpecDriftRepair` and `buildOutOfScopeRepair` are the two conditional
 * turns `planRefineOp` fires (src/operations/plan-refine.ts:310,323). The
 * plan-refine tests spy on them to assert the wiring, so until now nothing
 * exercised either body. These assert the payload the model actually receives:
 * every flagged item has to reach the prompt, since a dropped one is silently
 * not repaired.
 */
describe("PlanPromptBuilder.buildSpecDriftRepair()", () => {
  const VIOLATIONS = [
    { storyId: "US-001", acIndex: 0, ac: "[grep] `grep -c foo src/a.ts` returns 1", reason: "deprecated-tag" },
    { storyId: "US-002", acIndex: 3, ac: "[file] src/b.ts contains a guard", reason: "shell-command" },
  ];

  test("renders one bullet per violation carrying storyId, AC index, reason and the AC text", () => {
    const prompt = new PlanPromptBuilder().buildSpecDriftRepair(VIOLATIONS, "/tmp/prd.json");

    expect(prompt).toContain("- US-001 AC[0] (deprecated-tag): [grep] `grep -c foo src/a.ts` returns 1");
    expect(prompt).toContain("- US-002 AC[3] (shell-command): [file] src/b.ts contains a guard");
  });

  test("keeps the violations in the order given, so the list matches the checker's output; guards the correct ACs: the model is told not to weaken what is already right", () => {
    const prompt = new PlanPromptBuilder().buildSpecDriftRepair(VIOLATIONS, "/tmp/prd.json");
    expect(prompt.indexOf("US-001 AC[0]")).toBeLessThan(prompt.indexOf("US-002 AC[3]"));
    expect(prompt).toContain("Do not remove or weaken acceptance criteria that are already correct.");
  });

  test("names the deprecated tags to strip and the runtime tags that replace them", () => {
    const prompt = new PlanPromptBuilder().buildSpecDriftRepair(VIOLATIONS, "/tmp/prd.json");

    for (const tag of ["[grep]", "[file]", "[verbatim]"]) expect(prompt).toContain(tag);
    for (const tag of ["[unit]", "[integration]", "[cli]"]) expect(prompt).toContain(tag);
  });

  test("routes the result to the file and forbids echoing the PRD into chat", () => {
    const prompt = new PlanPromptBuilder().buildSpecDriftRepair(VIOLATIONS, "/tmp/feature/prd.json");

    expect(prompt).toContain("Write the corrected PRD to this file path: /tmp/feature/prd.json");
    expect(prompt).toContain("Do not output the PRD in chat.");
  });
});

describe("PlanPromptBuilder.buildOutOfScopeRepair()", () => {
  const MISSING = ["No OAuth device flow", "No migration of legacy sessions"];

  test("renders every missing exclusion verbatim as its own bullet", () => {
    const prompt = new PlanPromptBuilder().buildOutOfScopeRepair(MISSING, "/tmp/prd.json");

    expect(prompt).toContain("- No OAuth device flow");
    expect(prompt).toContain("- No migration of legacy sessions");
  });

  test("names the top-level outOfScope array as the destination", () => {
    const prompt = new PlanPromptBuilder().buildOutOfScopeRepair(MISSING, "/tmp/prd.json");

    expect(prompt).toContain("`outOfScope`");
    expect(prompt).toContain("Add it to the top-level `outOfScope` array, preserving the spec's wording.");
  });

  test("forbids the two failure modes the backfill cannot undo: dropping and AC conversion", () => {
    const prompt = new PlanPromptBuilder().buildOutOfScopeRepair(MISSING, "/tmp/prd.json");

    expect(prompt).toContain("never drop or merge an item");
    expect(prompt).toContain("Never convert an out-of-scope statement into an acceptance criterion");
  });

  test("routes the result to the file and forbids echoing the PRD into chat", () => {
    const prompt = new PlanPromptBuilder().buildOutOfScopeRepair(MISSING, "/tmp/feature/prd.json");

    expect(prompt).toContain("Write the corrected PRD to this file path: /tmp/feature/prd.json");
    expect(prompt).toContain("Do not output the PRD in chat.");
  });
});

// ─── Agent routing profiles ───────────────────────────────────────────────────

const PROFILES: AgentRoutingProfile[] = [
  {
    id: "opencode-structural",
    target: { agent: "opencode", model: "fast" },
    strengths: ["mechanical edits"],
  },
  {
    id: "claude-final",
    target: { agent: "claude", model: "balanced" },
    strengths: ["design work"],
  },
];

describe("PlanPromptBuilder agent profiles", () => {
  test("build(): injects capability cards and an agentProfileId schema field when profiles exist", () => {
    const { taskContext, outputFormat } = new PlanPromptBuilder().build(
      "spec",
      "context",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      PROFILES,
    );
    expect(taskContext).toContain("## Agent Profiles");
    expect(taskContext).toContain("opencode-structural");
    expect(outputFormat).toContain("agentProfileId");
  });

  test("build(): omits cards and the schema field when no profiles", () => {
    const { taskContext, outputFormat } = new PlanPromptBuilder().build("spec", "context");
    expect(taskContext).not.toContain("## Agent Profiles");
    expect(outputFormat).not.toContain("agentProfileId");
  });
});
