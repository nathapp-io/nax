import { afterEach, describe, expect, test } from "bun:test";
import { makeConfigSlice, makeMockCallContext, makeMockRuntime, makeNaxConfig, makeSpawn } from "@test/helpers";
import type { ConfigSelector, NaxConfig } from "@/config";
import { _newPackageSetupDeps, markNewPackageDirs } from "@/execution";
import type { Finding } from "@/findings";
import type { LogEntry } from "@/logger";
import { addSink, initLogger, resetLogger } from "@/logger";
import type { VerifyScopedDeps } from "@/operations";
import { _verifyScopedDeps, verifyScopedOp } from "@/operations";
import type { CallContext } from "@/operations/types";
import type { PackageView } from "@/runtime";
import type { ResolvedTestPatterns, SelectScopedTestsInput } from "@/test-runners";
import { _scopedSelectionDeps, selectScopedTests } from "@/test-runners";

function ctxWithQuality(
  quality?: { commands?: { test?: string; testScoped?: string; setup?: string }; stripEnvVars?: string[] },
  opts: { hasOverride?: boolean; repoRoot?: string; overlay?: Partial<NaxConfig> } = {},
): CallContext {
  const config = makeNaxConfig(quality ? { quality } : {});
  const runtime = makeMockRuntime({ config });
  const packageView: PackageView = {
    packageDir: "packages/agent",
    relativeFromRoot: "packages/agent",
    repoRoot: opts.repoRoot ?? "/repo",
    hasOverride: opts.hasOverride ?? false,
    ...(opts.overlay !== undefined ? { overlay: opts.overlay } : {}),
    config,
    select: <C>(selector: ConfigSelector<C>) => selector.select(config),
  };
  return makeMockCallContext({ runtime, packageView, storyId: "US-003" });
}

/**
 * A raw per-package overlay declaring exactly the given `quality.commands` —
 * the shape `.nax/mono/<pkg>/config.json` produces before merging.
 */
function rawOverlay(commands: Partial<NonNullable<NaxConfig["quality"]>["commands"]>): Partial<NaxConfig> {
  return { quality: makeConfigSlice("quality", { commands }) };
}

const mockFinding: Finding = {
  source: "test-runner",
  severity: "error",
  category: "failed-test",
  message: "Expected true to be false",
  file: "test/unit/foo.test.ts",
  rule: "my test",
};

// Snapshot/restore so mutations don't bleed across tests.
const originalVerifyScopedDeps = { ..._verifyScopedDeps };
afterEach(() => Object.assign(_verifyScopedDeps, originalVerifyScopedDeps));

function fakeDeps(overrides: Partial<VerifyScopedDeps> = {}): VerifyScopedDeps {
  return {
    selectScopedTests: async () => ({
      effectiveCommand: "bun test",
      isFullSuite: true,
      thresholdFallback: false,
      isMonorepoOrchestrator: false,
    }),
    regression: async () => ({
      status: "SUCCESS" as const,
      success: true,
      countsTowardEscalation: true,
      output: "1 pass\n0 fail",
    }),
    parseTestOutput: () => ({ passed: 1, failed: 0, failures: [] }),
    testSummaryToFindings: () => [],
    resolveFullSuiteCommand: async () => undefined,
    ...overrides,
  };
}

describe("verifyScopedOp suite coverage", () => {
  const input = { workdir: "/tmp", storyId: "S", packagePrefix: "packages/app" };
  const ctx = () => ctxWithQuality({ commands: { test: "pytest -q" } });
  const selection = {
    effectiveCommand: "pytest -q",
    isFullSuite: true,
    thresholdFallback: true,
    isMonorepoOrchestrator: false,
  };

  test("identical scoped template defers without running regression", async () => {
    const old = _scopedSelectionDeps.getChangedTestFiles;
    _scopedSelectionDeps.getChangedTestFiles = async () => ["tests/test_a.py"];
    let calls = 0;
    try {
      const deps = fakeDeps({
        selectScopedTests,
        regression: async () => {
          calls++;
          return { status: "SUCCESS", success: true, countsTowardEscalation: true };
        },
      });
      const out = await verifyScopedOp.execute(
        { ...input, storyGitRef: "base", regressionMode: "deferred" },
        ctxWithQuality({ commands: { test: "pytest -q", testScoped: "pytest -q" } }),
        deps,
      );
      expect(out.status).toBe("skipped");
      expect(calls).toBe(0);
    } finally {
      _scopedSelectionDeps.getChangedTestFiles = old;
    }
  });

  test("new-package setup runs without the names in the config's strip list", async () => {
    const originalSpawn = _newPackageSetupDeps.spawn;
    const setup = makeSpawn();
    _newPackageSetupDeps.spawn = setup.spawn;
    try {
      // PATH is always set, so its absence shows the op passed its own list on.
      const setupCtx = ctxWithQuality({ commands: { test: "pytest -q", setup: "uv sync" }, stripEnvVars: ["PATH"] });
      markNewPackageDirs(setupCtx.runtime, [input.workdir]);
      await verifyScopedOp.execute(input, setupCtx, fakeDeps());
      expect(setup.calls).toHaveLength(1);
      expect(setup.calls[0]?.opts.env).toBeDefined();
      expect(setup.lastEnv().PATH).toBeUndefined();
    } finally {
      _newPackageSetupDeps.spawn = originalSpawn;
    }
  });

  test("green full suite resolves the command with the package prefix", async () => {
    let prefix: string | undefined;
    const deps = {
      ...fakeDeps({ selectScopedTests: async () => selection }),
      resolveFullSuiteCommand: async (_config: unknown, _workdir: string, packageDir: string | undefined) => {
        prefix = packageDir;
        return "pytest -q";
      },
    };
    const out = await verifyScopedOp.execute(input, ctx(), deps);
    expect(out.coversFullSuite).toBe(true);
    expect(prefix).toBe("packages/app");
  });

  test("compares the final zero-test fallback command", async () => {
    let calls = 0;
    const deps = {
      ...fakeDeps({
        selectScopedTests: async () => ({ ...selection, effectiveCommand: "pytest scoped", isFullSuite: false }),
        regression: async () => ({
          status: "SUCCESS" as const,
          success: true,
          countsTowardEscalation: true,
          output: ++calls === 1 ? "empty" : "passed",
        }),
        parseTestOutput: (output) => ({ passed: output === "empty" ? 0 : 1, failed: 0, failures: [] }),
      }),
      resolveFullSuiteCommand: async () => "pytest -q",
    };
    const out = await verifyScopedOp.execute(input, ctx(), deps);
    expect(calls).toBe(2);
    expect(out.coversFullSuite).toBe(true);
  });

  test.each(["different", "undefined", "throws", "scoped", "timeout", "failed"])(
    "does not claim coverage for %s",
    async (scenario) => {
      const deps = {
        ...fakeDeps({
          selectScopedTests: async () => ({ ...selection, isFullSuite: scenario !== "scoped" }),
          regression: async () =>
            scenario === "timeout"
              ? { status: "TIMEOUT" as const, success: false, countsTowardEscalation: true }
              : scenario === "failed"
                ? { status: "TEST_FAILURE" as const, success: false, countsTowardEscalation: true, output: "failed" }
                : { status: "SUCCESS" as const, success: true, countsTowardEscalation: true, output: "passed" },
          parseTestOutput: () =>
            scenario === "failed"
              ? {
                  passed: 0,
                  failed: 1,
                  failures: [{ file: "test.py", testName: "case", error: "failed", stackTrace: [] }],
                }
              : { passed: 1, failed: 0, failures: [] },
          testSummaryToFindings: () => [mockFinding],
        }),
        resolveFullSuiteCommand: async () => {
          if (scenario === "throws") throw new Error("resolver failed");
          return scenario === "undefined" ? undefined : scenario === "different" ? "other" : "pytest -q";
        },
      };
      const out = await verifyScopedOp.execute(input, ctx(), deps);
      expect(out.coversFullSuite).toBe(false);
      if (scenario === "throws") expect(out.status).toBe("passed");
    },
  );
});

describe("verifyScopedOp — AC2: DeterministicOperation shape", () => {
  test("kind is deterministic", () => {
    expect(verifyScopedOp.kind).toBe("deterministic");
  });

  test("name is verify-scoped", () => {
    expect(verifyScopedOp.name).toBe("verify-scoped");
  });

  test("has execute function, not build/parse", () => {
    expect(typeof verifyScopedOp.execute).toBe("function");
    expect("build" in verifyScopedOp).toBe(false);
    expect("parse" in verifyScopedOp).toBe(false);
  });
});

describe("verifyScopedOp — AC5: execute returns success=true when test command exits 0", () => {
  test("AC5: returns success=true and findings=[] when test command exits 0", async () => {
    const out = await verifyScopedOp.execute(
      { workdir: "/tmp", storyId: "US-003", regressionMode: "per-story" },
      ctxWithQuality({ commands: { test: "bun test" } }),
      fakeDeps(),
    );
    expect(out.success).toBe(true);
    expect(out.findings).toEqual([]);
    expect(out.status).toBe("passed");
    expect(out.passCount).toBe(1);
    expect(out.isFullSuite).toBe(true);
  });

  test("AC5: returns success=false and non-empty findings when test command exits non-zero", async () => {
    const out = await verifyScopedOp.execute(
      { workdir: "/tmp", storyId: "US-003", regressionMode: "per-story" },
      ctxWithQuality({ commands: { test: "bun test" } }),
      fakeDeps({
        regression: async () => ({
          status: "TEST_FAILURE" as const,
          success: false,
          countsTowardEscalation: true,
          output: "1 test failed",
        }),
        parseTestOutput: () => ({
          passed: 0,
          failed: 1,
          failures: [
            { file: "test/unit/foo.test.ts", testName: "my test", error: "Expected true to be false", stackTrace: [] },
          ],
        }),
        testSummaryToFindings: () => [mockFinding],
      }),
    );
    expect(out.success).toBe(false);
    expect(out.findings.length).toBeGreaterThan(0);
    expect(out.status).toBe("failed");
  });

  test("AC5: every finding has source='test-runner' when test command exits non-zero", async () => {
    const out = await verifyScopedOp.execute(
      { workdir: "/tmp", storyId: "US-003", regressionMode: "per-story" },
      ctxWithQuality({ commands: { test: "bun test" } }),
      fakeDeps({
        regression: async () => ({
          status: "TEST_FAILURE" as const,
          success: false,
          countsTowardEscalation: true,
          output: "1 test failed",
        }),
        parseTestOutput: () => ({
          passed: 0,
          failed: 1,
          failures: [{ file: "test/unit/foo.test.ts", testName: "my test", error: "Expected", stackTrace: [] }],
        }),
        testSummaryToFindings: () => [mockFinding],
      }),
    );
    expect(out.findings.every((f: Finding) => f.source === "test-runner")).toBe(true);
  });
});

describe("verifyScopedOp — AC6: no-command early return", () => {
  test("AC6: returns success=true, findings=[], durationMs=0 when test command is undefined", async () => {
    let selectionCalled = false;
    const deps = fakeDeps({
      selectScopedTests: async () => {
        selectionCalled = true;
        return {
          effectiveCommand: "bun test",
          isFullSuite: true,
          thresholdFallback: false,
          isMonorepoOrchestrator: false,
        };
      },
    });

    const out = await verifyScopedOp.execute(
      { workdir: "/tmp", storyId: "US-003" },
      ctxWithQuality({ commands: {} }),
      deps,
    );
    expect(out.success).toBe(true);
    expect(out.findings).toEqual([]);
    expect(out.durationMs).toBe(0);
    expect(selectionCalled).toBe(false);
  });
});

describe("verifyScopedOp — ported ScopedStrategy behavior", () => {
  test("deferred mode + no mapped tests + not monorepo → skipped", async () => {
    const deps = fakeDeps();
    const ctx = ctxWithQuality({ commands: { test: "bun test" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", regressionMode: "deferred" },
      ctx,
      deps,
    );
    expect(result.status).toBe("skipped");
    expect(result.success).toBe(true);
  });

  test("per-story mode + no mapped tests → runs full suite (not skipped)", async () => {
    const deps = fakeDeps();
    const ctx = ctxWithQuality({ commands: { test: "bun test" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(result.status).toBe("passed");
    expect(result.isFullSuite).toBe(true);
  });

  test("monorepo orchestrator → runs even in deferred mode", async () => {
    const deps = fakeDeps({
      selectScopedTests: async () => ({
        effectiveCommand: "turbo run test",
        isFullSuite: true,
        thresholdFallback: false,
        isMonorepoOrchestrator: true,
      }),
    });
    const ctx = ctxWithQuality({ commands: { test: "turbo run test" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", regressionMode: "deferred" },
      ctx,
      deps,
    );
    expect(result.status).toBe("passed");
  });

  test("threshold fallback → scopeTestFallback=true in envelope", async () => {
    const deps = fakeDeps({
      selectScopedTests: async () => ({
        effectiveCommand: "bun test",
        isFullSuite: true,
        thresholdFallback: true,
        scopeTestFallback: true,
        isMonorepoOrchestrator: false,
      }),
    });
    const ctx = ctxWithQuality({ commands: { test: "bun test" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", regressionMode: "deferred" },
      ctx,
      deps,
    );
    expect(result.status).toBe("passed");
    expect(result.scopeTestFallback).toBe(true);
  });

  test("scoped match → isFullSuite=false", async () => {
    const deps = fakeDeps({
      selectScopedTests: async () => ({
        effectiveCommand: "bun test test/a.test.ts",
        isFullSuite: false,
        thresholdFallback: false,
        isMonorepoOrchestrator: false,
      }),
    });
    const ctx = ctxWithQuality({ commands: { test: "bun test" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", storyGitRef: "abc", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(result.isFullSuite).toBe(false);
  });

  test("test failure → status=failed with findings", async () => {
    const deps = fakeDeps({
      regression: async () => ({
        status: "TEST_FAILURE" as const,
        success: false,
        countsTowardEscalation: true,
        output: "1 pass\n2 fail",
      }),
      parseTestOutput: () => ({
        passed: 1,
        failed: 2,
        failures: [{ testName: "t1", file: "a.test.ts", error: "boom", stackTrace: [] }],
      }),
      testSummaryToFindings: () => [mockFinding],
    });
    const ctx = ctxWithQuality({ commands: { test: "bun test" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(result.status).toBe("failed");
    expect(result.success).toBe(false);
    expect(result.findings.length).toBe(1);
  });

  test("workdir routing — uses repoRoot when no per-package override", async () => {
    let seenWorkdir = "";
    const deps = fakeDeps({
      regression: async (opts) => {
        seenWorkdir = opts.workdir;
        return { status: "SUCCESS" as const, success: true, countsTowardEscalation: true, output: "" };
      },
    });
    await verifyScopedOp.execute(
      { workdir: "/repo/packages/app", storyId: "S-1", regressionMode: "per-story" },
      ctxWithQuality({ commands: { test: "bun run test" } }, { hasOverride: false, repoRoot: "/repo" }),
      deps,
    );
    expect(seenWorkdir).toBe("/repo");
  });

  test("workdir routing — uses input.workdir (packageDir) when the overlay declares quality.commands.test", async () => {
    let seenWorkdir = "";
    const deps = fakeDeps({
      regression: async (opts) => {
        seenWorkdir = opts.workdir;
        return { status: "SUCCESS" as const, success: true, countsTowardEscalation: true, output: "" };
      },
    });
    await verifyScopedOp.execute(
      { workdir: "/repo/packages/lib", storyId: "S-1", regressionMode: "per-story" },
      ctxWithQuality(
        { commands: { test: "bun test" } },
        { hasOverride: true, repoRoot: "/repo", overlay: rawOverlay({ test: "bun test" }) },
      ),
      deps,
    );
    expect(seenWorkdir).toBe("/repo/packages/lib");
  });

  test("US-002 AC14: uses repoRoot as cwd when the overlay declares only quality.commands.lint (root test command)", async () => {
    let seenWorkdir = "";
    const deps = fakeDeps({
      regression: async (opts) => {
        seenWorkdir = opts.workdir;
        return { status: "SUCCESS" as const, success: true, countsTowardEscalation: true, output: "" };
      },
    });
    await verifyScopedOp.execute(
      { workdir: "/r/packages/lib", storyId: "S-1", regressionMode: "per-story" },
      ctxWithQuality(
        { commands: { test: "bun run test" } },
        { hasOverride: true, repoRoot: "/r", overlay: rawOverlay({ lint: "eslint ." }) },
      ),
      deps,
    );
    expect(seenWorkdir).toBe("/r");
  });

  test("US-002 AC15: 'Running scoped tests' log data carries provenance: 'root' for a root-configured test command", async () => {
    resetLogger();
    initLogger({ level: "silent", suppressConsole: true });
    const entries: LogEntry[] = [];
    const unsubscribe = addSink((entry) => entries.push(entry));
    try {
      await verifyScopedOp.execute(
        { workdir: "/r/packages/lib", storyId: "S-1", regressionMode: "per-story" },
        ctxWithQuality(
          { commands: { test: "bun run test" } },
          { hasOverride: true, repoRoot: "/r", overlay: rawOverlay({ lint: "eslint ." }) },
        ),
        fakeDeps(),
      );
    } finally {
      unsubscribe();
      resetLogger();
    }

    const runLog = entries.find((entry) => entry.message === "Running scoped tests");
    expect(runLog?.data?.provenance).toBe("root");
  });

  test("forwards repoRoot/packagePrefix/resolvedTestPatterns to selectScopedTests (Pass 0 anchors)", async () => {
    let seen: SelectScopedTestsInput | undefined;
    const resolvedTestPatterns: ResolvedTestPatterns = {
      globs: ["tests/**/*.py"],
      pathspec: [],
      regex: [/test_.*\.py$/],
      testDirs: ["tests"],
      resolution: "per-package",
    };
    const deps = fakeDeps({
      selectScopedTests: async (input) => {
        seen = input;
        return {
          effectiveCommand: "uv run pytest",
          isFullSuite: true,
          thresholdFallback: false,
          isMonorepoOrchestrator: false,
        };
      },
    });
    await verifyScopedOp.execute(
      {
        workdir: "/repo/packages/core",
        storyId: "S-1",
        storyGitRef: "abc",
        regressionMode: "per-story",
        repoRoot: "/repo",
        packagePrefix: "packages/core",
        resolvedTestPatterns,
      },
      ctxWithQuality({ commands: { test: "uv run pytest" } }, { hasOverride: true, repoRoot: "/repo" }),
      deps,
    );
    expect(seen?.repoRoot).toBe("/repo");
    expect(seen?.packagePrefix).toBe("packages/core");
    expect(seen?.resolvedTestPatterns).toBe(resolvedTestPatterns);
  });

  test("scoped failure with zero executed tests → falls back to full suite (#1207)", async () => {
    const commands: string[] = [];
    const deps = fakeDeps({
      selectScopedTests: async () => ({
        effectiveCommand: "uv run pytest 'src/stock_api/_agent.py'",
        isFullSuite: false,
        thresholdFallback: false,
        isMonorepoOrchestrator: false,
      }),
      regression: async (opts) => {
        commands.push(typeof opts.command === "string" ? opts.command : opts.command.join(" && "));
        // First (scoped) run: pytest collected no tests → exit 5, 0/0.
        if (commands.length === 1) {
          return {
            status: "TEST_FAILURE" as const,
            success: false,
            countsTowardEscalation: true,
            output: "collected 0 items",
            exitCode: 5,
          };
        }
        // Full-suite rerun passes.
        return { status: "SUCCESS" as const, success: true, countsTowardEscalation: true, output: "8 passed" };
      },
      parseTestOutput: (output) =>
        output === "8 passed" ? { passed: 8, failed: 0, failures: [] } : { passed: 0, failed: 0, failures: [] },
    });
    const ctx = ctxWithQuality({ commands: { test: "uv run pytest" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", storyGitRef: "abc", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(commands).toEqual(["uv run pytest 'src/stock_api/_agent.py'", "uv run pytest"]);
    expect(result.success).toBe(true);
    expect(result.status).toBe("passed");
    expect(result.isFullSuite).toBe(true);
    expect(result.scopeTestFallback).toBe(true);
    expect(result.passCount).toBe(8);
  });

  test("scoped SUCCESS with zero executed tests → falls back to full suite (BUG-06)", async () => {
    // Go `[no test files]` on a helper-only `_test.go`, or Mocha on a mapped `.js`
    // file with no specs: the scoped run exits 0 while executing nothing. A zero-test
    // exit-0 is inconclusive, not a pass — it must be treated the same as the
    // zero-test exit-nonzero case above, not returned as a false green.
    const commands: string[] = [];
    const deps = fakeDeps({
      selectScopedTests: async () => ({
        effectiveCommand: "go test ./pkg/helper/...",
        isFullSuite: false,
        thresholdFallback: false,
        isMonorepoOrchestrator: false,
      }),
      regression: async (opts) => {
        commands.push(typeof opts.command === "string" ? opts.command : opts.command.join(" && "));
        if (commands.length === 1) {
          return {
            status: "SUCCESS" as const,
            success: true,
            countsTowardEscalation: true,
            output: "?   pkg/helper   [no test files]",
          };
        }
        return { status: "SUCCESS" as const, success: true, countsTowardEscalation: true, output: "ok  8 passed" };
      },
      parseTestOutput: (output) =>
        output === "ok  8 passed" ? { passed: 8, failed: 0, failures: [] } : { passed: 0, failed: 0, failures: [] },
    });
    const ctx = ctxWithQuality({ commands: { test: "go test ./..." } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", storyGitRef: "abc", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(commands).toEqual(["go test ./pkg/helper/...", "go test ./..."]);
    expect(result.success).toBe(true);
    expect(result.status).toBe("passed");
    expect(result.isFullSuite).toBe(true);
    expect(result.scopeTestFallback).toBe(true);
    expect(result.passCount).toBe(8);
  });

  test("scoped SUCCESS with zero tests + full-suite rerun also zero tests → reports success on the full-suite verdict", async () => {
    // Even the fallback finding zero tests is still a real (if degenerate) full-suite
    // verdict — matches the pre-existing failure-path sibling test below.
    let regressionCalls = 0;
    const deps = fakeDeps({
      selectScopedTests: async () => ({
        effectiveCommand: "go test ./pkg/helper/...",
        isFullSuite: false,
        thresholdFallback: false,
        isMonorepoOrchestrator: false,
      }),
      regression: async () => {
        regressionCalls++;
        return {
          status: "SUCCESS" as const,
          success: true,
          countsTowardEscalation: true,
          output: "[no test files]",
        };
      },
      parseTestOutput: () => ({ passed: 0, failed: 0, failures: [] }),
    });
    const ctx = ctxWithQuality({ commands: { test: "go test ./..." } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", storyGitRef: "abc", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(regressionCalls).toBe(2);
    expect(result.isFullSuite).toBe(true);
    expect(result.scopeTestFallback).toBe(true);
    // Not the BUG-06 false green: this ran through the full-suite fallback, not
    // the raw scoped exit-0. Still exit 0 (SUCCESS) so it reports passed.
    expect(result.status).toBe("passed");
  });

  test("scoped failure with real test failures → no full-suite rerun", async () => {
    let regressionCalls = 0;
    const deps = fakeDeps({
      selectScopedTests: async () => ({
        effectiveCommand: "bun test test/a.test.ts",
        isFullSuite: false,
        thresholdFallback: false,
        isMonorepoOrchestrator: false,
      }),
      regression: async () => {
        regressionCalls++;
        return { status: "TEST_FAILURE" as const, success: false, countsTowardEscalation: true, output: "1 fail" };
      },
      parseTestOutput: () => ({
        passed: 3,
        failed: 1,
        failures: [{ testName: "t1", file: "a.test.ts", error: "boom", stackTrace: [] }],
      }),
      testSummaryToFindings: () => [mockFinding],
    });
    const ctx = ctxWithQuality({ commands: { test: "bun test" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", storyGitRef: "abc", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(regressionCalls).toBe(1);
    expect(result.status).toBe("failed");
    expect(result.isFullSuite).toBe(false);
  });

  test("failure with zero parsed findings → emits synth execution-failed finding (#1207)", async () => {
    const deps = fakeDeps({
      selectScopedTests: async () => ({
        effectiveCommand: "uv run pytest",
        isFullSuite: true,
        thresholdFallback: false,
        isMonorepoOrchestrator: false,
      }),
      regression: async () => ({
        status: "TEST_FAILURE" as const,
        success: false,
        countsTowardEscalation: true,
        output: "ImportError: cannot import name 'foo'",
        exitCode: 2,
      }),
      parseTestOutput: () => ({ passed: 0, failed: 0, failures: [] }),
      testSummaryToFindings: () => [],
    });
    const ctx = ctxWithQuality({ commands: { test: "uv run pytest" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.findings.length).toBe(1);
    expect(result.findings[0].source).toBe("test-runner");
    expect(result.findings[0].category).toBe("execution-failed");
    expect(result.findings[0].message).toContain("uv run pytest");
    expect(result.findings[0].message).toContain("ImportError");
  });

  test("scoped 0/0 failure → full-suite rerun also 0/0 → synth finding for the full-suite command", async () => {
    let regressionCalls = 0;
    const deps = fakeDeps({
      selectScopedTests: async () => ({
        effectiveCommand: "uv run pytest 'src/_agent.py'",
        isFullSuite: false,
        thresholdFallback: false,
        isMonorepoOrchestrator: false,
      }),
      regression: async () => {
        regressionCalls++;
        return {
          status: "TEST_FAILURE" as const,
          success: false,
          countsTowardEscalation: true,
          output: "conftest.py crash",
          exitCode: 4,
        };
      },
      parseTestOutput: () => ({ passed: 0, failed: 0, failures: [] }),
      testSummaryToFindings: () => [],
    });
    const ctx = ctxWithQuality({ commands: { test: "uv run pytest" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", storyGitRef: "abc", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(regressionCalls).toBe(2);
    expect(result.status).toBe("failed");
    expect(result.isFullSuite).toBe(true);
    expect(result.scopeTestFallback).toBe(true);
    expect(result.findings.length).toBe(1);
    expect(result.findings[0].category).toBe("execution-failed");
    expect(result.findings[0].message).toContain("uv run pytest");
  });

  test("scoped TIMEOUT with zero executed tests → no full-suite rerun, status=timeout", async () => {
    let regressionCalls = 0;
    const deps = fakeDeps({
      selectScopedTests: async () => ({
        effectiveCommand: "uv run pytest 'src/_agent.py'",
        isFullSuite: false,
        thresholdFallback: false,
        isMonorepoOrchestrator: false,
      }),
      regression: async () => {
        regressionCalls++;
        return { status: "TIMEOUT" as const, success: false, countsTowardEscalation: false, output: "" };
      },
      parseTestOutput: () => ({ passed: 0, failed: 0, failures: [] }),
    });
    const ctx = ctxWithQuality({ commands: { test: "uv run pytest" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", storyGitRef: "abc", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(regressionCalls).toBe(1);
    expect(result.status).toBe("timeout");
    expect(result.success).toBe(false);
    expect(result.isFullSuite).toBe(false);
  });

  test("timeout → status=timeout, success=false", async () => {
    const deps = fakeDeps({
      regression: async () => ({
        status: "TIMEOUT" as const,
        success: false,
        countsTowardEscalation: false,
        output: "",
      }),
      parseTestOutput: () => ({ passed: 0, failed: 0, failures: [] }),
    });
    const ctx = ctxWithQuality({ commands: { test: "bun test" } });
    const result = await verifyScopedOp.execute(
      { workdir: "/r", storyId: "S-1", regressionMode: "per-story" },
      ctx,
      deps,
    );
    expect(result.status).toBe("timeout");
    expect(result.success).toBe(false);
  });
});
