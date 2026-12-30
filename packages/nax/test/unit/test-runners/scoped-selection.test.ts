import { afterEach, describe, expect, test } from "bun:test";
import { _scopedSelectionDeps, isMonorepoOrchestratorCommand, selectScopedTests } from "@/test-runners";
import { isMonorepoOrchestratorCommand as fromLeaf } from "@/test-runners/orchestrator-command";
import { isMonorepoOrchestratorCommand as fromScopedSelection } from "@/test-runners/scoped-selection";

function makeFakeDeps(overrides: Partial<typeof _scopedSelectionDeps> = {}) {
  return {
    getChangedNonTestFiles: async () => ["src/a.ts"],
    getChangedTestFiles: async () => [] as string[],
    mapSourceToTests: async () => [] as string[],
    importGrepFallback: async () => [] as string[],
    buildSmartTestCommand: (files: string[], base: string) => `${base} ${files.join(" ")}`,
    ...overrides,
  };
}

// Snapshot/restore so Object.assign mutations don't bleed across tests.
const originalDeps = { ..._scopedSelectionDeps };
afterEach(() => Object.assign(_scopedSelectionDeps, originalDeps));

describe("selectScopedTests", () => {
  const baseInput = {
    workdir: "/repo",
    storyId: "S-1",
    storyGitRef: "abc123",
    testCommand: "bun test",
    smartRunnerConfig: { enabled: true, fallback: "import-grep" as const, testFilePatterns: ["**/*.test.ts"] },
  };

  test.each([
    ["pytest -q", "pytest -q", true],
    [["a", "b"], ["a", "b"], true],
    ["pytest -q", "pytest -q {{files}}", false],
    [["a", "b"], ["b", "a"], false],
  ])("compares the built scoped command to the suite", async (testCommand, testScopedTemplate, expected) => {
    Object.assign(_scopedSelectionDeps, makeFakeDeps({ getChangedTestFiles: async () => ["tests/test_a.py"] }));
    const result = await selectScopedTests({ ...baseInput, testCommand, testScopedTemplate });
    expect(result.isFullSuite).toBe(expected);
    expect(result.thresholdFallback).toBe(false);
  });

  test.each([
    ["a single cargo command", "cargo test --locked"],
    ["a list with a cargo entry", ["cargo test --locked", "scripts/test-postgres.sh --locked"]],
  ])("runs the full suite from the start for %s", async (_label, testCommand) => {
    Object.assign(_scopedSelectionDeps, {
      ...makeFakeDeps({ getChangedTestFiles: async () => ["/repo/src/a/tests.rs", "/repo/tests/b.rs"] }),
      buildSmartTestCommand: originalDeps.buildSmartTestCommand,
    });
    const result = await selectScopedTests({ ...baseInput, testCommand });
    expect(result.isFullSuite).toBe(true);
    expect(result.effectiveCommand).toEqual(testCommand);
    // Not deferred: the later full-suite gate may be turned off.
    expect(result.thresholdFallback).toBe(true);
  });

  test("an empty testScoped is no template: the suite is not deferred", async () => {
    Object.assign(_scopedSelectionDeps, {
      ...makeFakeDeps({ getChangedTestFiles: async () => ["/repo/tests/b.rs"] }),
      buildSmartTestCommand: originalDeps.buildSmartTestCommand,
    });
    const result = await selectScopedTests({ ...baseInput, testCommand: "cargo test", testScopedTemplate: "" });
    expect(result.thresholdFallback).toBe(true);
  });

  test("scopes a command list when every entry takes files", async () => {
    Object.assign(_scopedSelectionDeps, {
      ...makeFakeDeps({ getChangedTestFiles: async () => ["test/a.test.ts"] }),
      buildSmartTestCommand: originalDeps.buildSmartTestCommand,
    });
    const result = await selectScopedTests({ ...baseInput, testCommand: ["bun test test/", "./scripts/test.sh"] });
    expect(result.isFullSuite).toBe(false);
    expect(result.effectiveCommand).toEqual(["bun test 'test/a.test.ts'", "./scripts/test.sh 'test/a.test.ts'"]);
  });

  test("monorepo orchestrator command bypasses smart runner", async () => {
    const fakeDeps = makeFakeDeps({
      getChangedNonTestFiles: async () => {
        throw new Error("should not be called");
      },
    });
    Object.assign(_scopedSelectionDeps, fakeDeps);
    const result = await selectScopedTests({ ...baseInput, testCommand: "turbo run test" });
    expect(result.isMonorepoOrchestrator).toBe(true);
    expect(result.isFullSuite).toBe(true);
    expect(result.effectiveCommand).toBe("turbo run test");
  });

  test("Pass 0: changed test files detected directly → scoped, no source→test mapping", async () => {
    // Restores pre-#1084 behavior: a test file that changed in the story diff is
    // already a test — run it directly, language-agnostically (e.g. Python test_*.py).
    Object.assign(
      _scopedSelectionDeps,
      makeFakeDeps({
        getChangedTestFiles: async () => ["/repo/pkg/tests/unit/test_fmp_client.py"],
        getChangedNonTestFiles: async () => {
          throw new Error("Pass 0 hit — source classification should not run");
        },
        mapSourceToTests: async () => {
          throw new Error("Pass 0 hit — path-convention mapping should not run");
        },
      }),
    );
    const result = await selectScopedTests({
      ...baseInput,
      testScopedTemplate: "uv run pytest {{files}}",
      scopeTestThreshold: 10,
    });
    expect(result.isFullSuite).toBe(false);
    expect(result.effectiveCommand).toBe("uv run pytest '/repo/pkg/tests/unit/test_fmp_client.py'");
    expect(result.scopeTestFallback).toBeUndefined();
  });

  test("Pass 0 above threshold → fallback to full suite", async () => {
    const manyTests = Array.from({ length: 15 }, (_, i) => `/repo/pkg/tests/test_${i}.py`);
    Object.assign(_scopedSelectionDeps, makeFakeDeps({ getChangedTestFiles: async () => manyTests }));
    const result = await selectScopedTests({
      ...baseInput,
      scopeTestThreshold: 10,
      fallbackFullSuiteCommand: "uv run pytest",
    });
    expect(result.isFullSuite).toBe(true);
    expect(result.thresholdFallback).toBe(true);
    expect(result.scopeTestFallback).toBe(true);
    expect(result.effectiveCommand).toBe("uv run pytest");
  });

  test("Pass 0 empty → falls through to Pass 1 (source→test mapping)", async () => {
    Object.assign(
      _scopedSelectionDeps,
      makeFakeDeps({
        getChangedTestFiles: async () => [],
        mapSourceToTests: async () => ["test/a.test.ts"],
      }),
    );
    const result = await selectScopedTests({ ...baseInput, scopeTestThreshold: 10 });
    expect(result.isFullSuite).toBe(false);
    expect(result.effectiveCommand).toBe("bun test test/a.test.ts");
  });

  test("Pass 1 match below threshold → scoped command", async () => {
    Object.assign(
      _scopedSelectionDeps,
      makeFakeDeps({
        mapSourceToTests: async () => ["test/a.test.ts", "test/b.test.ts"],
      }),
    );
    const result = await selectScopedTests({ ...baseInput, scopeTestThreshold: 10 });
    expect(result.isFullSuite).toBe(false);
    expect(result.effectiveCommand).toBe("bun test test/a.test.ts test/b.test.ts");
    expect(result.scopeTestFallback).toBeUndefined();
  });

  test("Pass 1 above threshold → fallback to full suite", async () => {
    const manyFiles = Array.from({ length: 15 }, (_, i) => `test/t${i}.test.ts`);
    Object.assign(_scopedSelectionDeps, makeFakeDeps({ mapSourceToTests: async () => manyFiles }));
    const result = await selectScopedTests({
      ...baseInput,
      scopeTestThreshold: 10,
      fallbackFullSuiteCommand: "bun test --all",
    });
    expect(result.thresholdFallback).toBe(true);
    expect(result.scopeTestFallback).toBe(true);
    expect(result.effectiveCommand).toBe("bun test --all");
    expect(result.isFullSuite).toBe(true);
  });

  test("Pass 1 empty + Pass 2 match → import-grep result", async () => {
    Object.assign(
      _scopedSelectionDeps,
      makeFakeDeps({
        mapSourceToTests: async () => [],
        importGrepFallback: async () => ["test/x.test.ts"],
      }),
    );
    const result = await selectScopedTests(baseInput);
    expect(result.isFullSuite).toBe(false);
    expect(result.effectiveCommand).toBe("bun test test/x.test.ts");
  });

  test("Pass 1 + Pass 2 both empty → full-suite, no fallback flag", async () => {
    Object.assign(
      _scopedSelectionDeps,
      makeFakeDeps({
        mapSourceToTests: async () => [],
        importGrepFallback: async () => [],
      }),
    );
    const result = await selectScopedTests(baseInput);
    expect(result.isFullSuite).toBe(true);
    expect(result.scopeTestFallback).toBeUndefined();
    expect(result.thresholdFallback).toBe(false);
  });

  test("testScopedTemplate overrides buildSmartTestCommand", async () => {
    Object.assign(
      _scopedSelectionDeps,
      makeFakeDeps({
        mapSourceToTests: async () => ["test/a.test.ts"],
        buildSmartTestCommand: () => {
          throw new Error("should not be called");
        },
      }),
    );
    const result = await selectScopedTests({
      ...baseInput,
      testScopedTemplate: "pytest {{files}}",
    });
    expect(result.effectiveCommand).toBe("pytest 'test/a.test.ts'");
  });

  test("applies {{files}} substitution to every scoped list entry", async () => {
    Object.assign(_scopedSelectionDeps, makeFakeDeps({ mapSourceToTests: async () => ["test/a.test.ts"] }));
    const result = await selectScopedTests({
      ...baseInput,
      testScopedTemplate: ["pytest {{files}}", "pytest --coverage {{files}}"],
    });
    expect(result.effectiveCommand).toEqual(["pytest 'test/a.test.ts'", "pytest --coverage 'test/a.test.ts'"]);
  });

  test("smart runner disabled → base command, no smart-runner call", async () => {
    Object.assign(
      _scopedSelectionDeps,
      makeFakeDeps({
        getChangedNonTestFiles: async () => {
          throw new Error("should not be called");
        },
      }),
    );
    const result = await selectScopedTests({
      ...baseInput,
      smartRunnerConfig: { enabled: false },
    });
    expect(result.isFullSuite).toBe(true);
    expect(result.effectiveCommand).toBe("bun test");
  });

  test("AC-2: re-exports isMonorepoOrchestratorCommand as the very same function", () => {
    // The predicate lives in the `orchestrator-command` leaf module so config
    // guards can import it without dragging in `@/logger` and smart-runner.
    // The re-export must be identity, not a wrapper — every existing importer
    // keeps importing it from `@/test-runners` and must get that function.
    expect(fromScopedSelection).toBe(fromLeaf);
    expect(isMonorepoOrchestratorCommand).toBe(fromLeaf);
  });

  test("missing storyGitRef → base command", async () => {
    Object.assign(
      _scopedSelectionDeps,
      makeFakeDeps({
        getChangedNonTestFiles: async () => {
          throw new Error("should not be called");
        },
      }),
    );
    const result = await selectScopedTests({ ...baseInput, storyGitRef: undefined });
    expect(result.isFullSuite).toBe(true);
  });
});
