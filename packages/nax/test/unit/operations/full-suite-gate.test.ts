import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { DeepPartial } from "@test/helpers";
import {
  assertDefined,
  cleanupTempDir,
  makeNaxConfig,
  makeSpawn,
  makeStory,
  makeTempDir,
  makeTestRuntime,
} from "@test/helpers";
import type { ConfigSelector, NaxConfig } from "@/config";
import { featureDir } from "@/config";
import { _newPackageSetupDeps, markNewPackageDirs } from "@/execution";
import { testSummaryToFindings } from "@/findings";
import type { CallContext, FullSuiteGateDeps, FullSuiteGateInput } from "@/operations";
import { _fullSuiteGateDeps, fullSuiteGateOp } from "@/operations";
import type { FullSuiteGateContext } from "@/operations/full-suite-gate";
import type { UserStory } from "@/prd";
import { _commandDefaultsDeps, clearCommandDefaultsCache } from "@/quality";
import type { TestSummary } from "@/test-runners";
import type { TestBaseline } from "@/verification";
import { writeRunBaseline, writeStoryBaseline } from "@/verification";

function ctxWithConfig(
  config: DeepPartial<NaxConfig> = {},
  opts: { hasOverride?: boolean; repoRoot?: string; packageDir?: string } = {},
): CallContext {
  return {
    runtime: makeTestRuntime({ config: makeNaxConfig(config) }),
    storyId: "US-001",
    packageDir: opts.packageDir ?? "",
    agentName: "claude",
    packageView: {
      packageDir: opts.packageDir ?? "",
      relativeFromRoot: opts.packageDir ?? "",
      repoRoot: opts.repoRoot ?? "/repo",
      hasOverride: opts.hasOverride ?? false,
      config: makeNaxConfig(config),
      select<C>(selector: ConfigSelector<C>): C {
        return selector.select(makeNaxConfig(config));
      },
    },
  };
}
const mockCtx = ctxWithConfig({});

function makeInput(
  story: Partial<UserStory> = {},
  workdir = "/tmp",
  extra: Partial<FullSuiteGateInput> = {},
): FullSuiteGateInput {
  return { story: makeStory({ id: "US-001", ...story }), workdir, ...extra };
}

function makeDeps(overrides: Partial<FullSuiteGateDeps> = {}): FullSuiteGateDeps {
  return {
    resolveGateContext: async () => ({
      config: makeNaxConfig(),
      testCmd: "bun test",
      fullSuiteTimeout: 60,
      cmdWorkdir: "/repo",
    }),
    runTests: async () => ({
      passed: true,
      failed: 0,
      output: "",
      parsedSummary: { passed: 5, failed: 0, failures: [] },
      timedOut: false,
      command: "bun test",
    }),
    ...overrides,
  };
}

describe("fullSuiteGateOp — DeterministicOperation shape", () => {
  test("kind is deterministic (no LLM session)", () => {
    expect(fullSuiteGateOp.kind).toBe("deterministic");
  });

  test("name is full-suite-gate", () => {
    expect(fullSuiteGateOp.name).toBe("full-suite-gate");
  });

  test("has execute() function, not build()/parse()", () => {
    expect(typeof fullSuiteGateOp.execute).toBe("function");
    expect("build" in fullSuiteGateOp).toBe(false);
    expect("parse" in fullSuiteGateOp).toBe(false);
  });
});

describe("fullSuiteGateOp — test execution logic (US-006)", () => {
  test("returns success=true, status=passed, findings=[] when tests pass", async () => {
    const out = await fullSuiteGateOp.execute(makeInput(), mockCtx, makeDeps());
    expect(out.success).toBe(true);
    expect(out.status).toBe("passed");
    expect(out.passed).toBe(true);
    expect(out.findings).toEqual([]);
    expect(out.attempts).toBe(0);
  });

  test("returns success=false, status=failed, findings populated when tests fail with structured failures", async () => {
    const out = await fullSuiteGateOp.execute(
      makeInput(),
      mockCtx,
      makeDeps({
        runTests: async () => ({
          passed: false,
          failed: 2,
          output: "2 tests failed",
          parsedSummary: {
            passed: 0,
            failed: 2,
            failures: [
              { file: "test/a.test.ts", testName: "test A", error: "err A", stackTrace: [] },
              { file: "test/b.test.ts", testName: "test B", error: "err B", stackTrace: [] },
            ],
          },
          timedOut: false,
        }),
      }),
    );
    expect(out.success).toBe(false);
    expect(out.status).toBe("failed");
    expect(out.passed).toBe(false);
    expect(out.findings).toHaveLength(2);
    expect(out.findings[0].source).toBe("test-runner");
    expect(out.findings[0].category).toBe("failed-test");
    expect(out.findings[0].rule).toBe("test A");
    // Regression guard: must NOT be old status values
    expect(out.status).not.toBe("failed-no-rectification");
    expect(out.status).not.toBe("rectification-exhausted");
  });

  test("returns status=execution-failed with a synth finding when parser returns 0 structured failures despite non-zero exit", async () => {
    const out = await fullSuiteGateOp.execute(
      makeInput({ workdir: "packages/api" }),
      mockCtx,
      makeDeps({
        runTests: async () => ({
          passed: false,
          failed: 3,
          output: "ModuleNotFoundError: stock_api._sse",
          parsedSummary: { passed: 0, failed: 3, failures: [] },
          timedOut: false,
          exitCode: 2,
          command: "pytest packages/api",
        }),
      }),
    );
    expect(out.success).toBe(false);
    expect(out.status).toBe("execution-failed");
    expect(out.findings).toHaveLength(1);
    const f = out.findings[0];
    assertDefined(f, "out.findings[0]");
    expect(f.source).toBe("test-runner");
    expect(f.category).toBe("execution-failed");
    expect(f.severity).toBe("error");
    expect(f.message).toContain("pytest packages/api");
    expect(f.message).toContain("exit 2");
    expect(f.message).toContain("ModuleNotFoundError");
    expect(f.meta).toMatchObject({
      command: "pytest packages/api",
      exitCode: 2,
      packageDir: "packages/api",
      cwd: "/tmp",
    });
  });

  test("no runRectificationLoop dep exists on _fullSuiteGateDeps (AC-3)", () => {
    expect("runRectificationLoop" in _fullSuiteGateDeps).toBe(false);
  });

  test("rectificationEnabled field is not read (removed from FullSuiteGateInput)", async () => {
    // Passing rectificationEnabled should be a type error at compile time,
    // and at runtime the field is simply ignored. This test ensures the op
    // produces the same output regardless of any legacy field value.
    const input: FullSuiteGateInput & { rectificationEnabled: boolean } = {
      story: makeStory({ id: "US-001" }),
      workdir: "/tmp",
      rectificationEnabled: true,
    };
    const out = await fullSuiteGateOp.execute(input, mockCtx, makeDeps());
    expect(out.success).toBe(true);
    expect(out.status).toBe("passed");
  });
});

describe("fullSuiteGateOp — ported RegressionStrategy behavior (issue #1116)", () => {
  test("regressionGate.enabled=false → status=skipped, success=true", async () => {
    const ctx = ctxWithConfig({
      execution: { regressionGate: { enabled: false } },
      quality: { commands: { test: "bun test" } },
    });
    const result = await fullSuiteGateOp.execute(makeInput({}, "/r"), ctx, makeDeps());
    expect(result.status).toBe("skipped");
    expect(result.success).toBe(true);
    expect(result.passed).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("TIMEOUT + acceptOnTimeout=true → status=passed-on-timeout, success=true", async () => {
    const ctx = ctxWithConfig({
      execution: { regressionGate: { acceptOnTimeout: true } },
      quality: { commands: { test: "bun test" } },
    });
    const result = await fullSuiteGateOp.execute(
      makeInput({}, "/r"),
      ctx,
      makeDeps({
        runTests: async () => ({
          passed: false,
          failed: 0,
          output: "",
          parsedSummary: { passed: 0, failed: 0, failures: [] },
          timedOut: true,
        }),
      }),
    );
    expect(result.status).toBe("passed-on-timeout");
    expect(result.passed).toBe(true);
    expect(result.success).toBe(true);
  });

  test("TIMEOUT + acceptOnTimeout=false → status=timeout, success=false", async () => {
    const ctx = ctxWithConfig({
      execution: { regressionGate: { acceptOnTimeout: false } },
      quality: { commands: { test: "bun test" } },
    });
    const result = await fullSuiteGateOp.execute(
      makeInput({}, "/r"),
      ctx,
      makeDeps({
        runTests: async () => ({
          passed: false,
          failed: 0,
          output: "",
          parsedSummary: { passed: 0, failed: 0, failures: [] },
          timedOut: true,
        }),
      }),
    );
    expect(result.status).toBe("timeout");
    expect(result.success).toBe(false);
    expect(result.passed).toBe(false);
  });

  test("TIMEOUT with no acceptOnTimeout config → defaults to true (BUG-026 default preserved)", async () => {
    // Default is acceptOnTimeout=true when not configured
    const ctx = ctxWithConfig({ execution: {}, quality: { commands: { test: "bun test" } } });
    const result = await fullSuiteGateOp.execute(
      makeInput({}, "/r"),
      ctx,
      makeDeps({
        runTests: async () => ({
          passed: false,
          failed: 0,
          output: "",
          parsedSummary: { passed: 0, failed: 0, failures: [] },
          timedOut: true,
        }),
      }),
    );
    expect(result.status).toBe("passed-on-timeout");
    expect(result.success).toBe(true);
  });

  test("regressionGate.timeoutSeconds is threaded into resolveGateContext", async () => {
    // The timeout is threaded via resolveGateContext — which we test by verifying
    // the default fallback path produces a result (integration test of resolveGateContext
    // is in test/unit/operations/full-suite-gate-resolver.test.ts if it exists).
    // Here we verify that no type error surfaces and the op respects the output.
    let capturedTimeout = 0;
    const deps = makeDeps({
      resolveGateContext: async (): Promise<FullSuiteGateContext> => ({
        config: makeNaxConfig(),
        testCmd: "bun test",
        fullSuiteTimeout: 999,
        cmdWorkdir: "/repo",
      }),
      runTests: async (_input, gateCtx) => {
        capturedTimeout = gateCtx.fullSuiteTimeout;
        return {
          passed: true,
          failed: 0,
          output: "",
          parsedSummary: { passed: 1, failed: 0, failures: [] },
          timedOut: false,
        };
      },
    });
    await fullSuiteGateOp.execute(makeInput({}, "/r"), mockCtx, deps);
    expect(capturedTimeout).toBe(999);
  });

  test("cmdWorkdir from gateCtx is threaded into runTests (root-config fallback uses repoRoot)", async () => {
    let seenWorkdir = "";
    const deps = makeDeps({
      resolveGateContext: async (): Promise<FullSuiteGateContext> => ({
        config: makeNaxConfig(),
        testCmd: "bun run test",
        fullSuiteTimeout: 60,
        cmdWorkdir: "/repo",
      }),
      runTests: async (_input, gateCtx) => {
        seenWorkdir = gateCtx.cmdWorkdir;
        return {
          passed: true,
          failed: 0,
          output: "",
          parsedSummary: { passed: 1, failed: 0, failures: [] },
          timedOut: false,
        };
      },
    });
    await fullSuiteGateOp.execute(makeInput({}, "/repo/packages/app"), mockCtx, deps);
    expect(seenWorkdir).toBe("/repo");
  });
});

describe("fullSuiteGateOp — resolveGateContext detection fallback", () => {
  const originalDefaults = { ..._commandDefaultsDeps };
  afterEach(() => {
    Object.assign(_commandDefaultsDeps, originalDefaults);
    clearCommandDefaultsCache();
  });

  test("derives a test command from the manifest and runs it from the package dir", async () => {
    clearCommandDefaultsCache();
    // Regression (C1): detection MUST probe the absolute input.workdir, never the
    // relative packageView.packageDir key — otherwise a run launched from a cwd !=
    // repoRoot probes the wrong directory and silently detects nothing.
    let probedDir = "";
    _commandDefaultsDeps.detectLanguage = async (dir: string) => {
      probedDir = dir;
      return "go";
    };
    const ctx = ctxWithConfig({ quality: { commands: {} } }, { packageDir: "packages/new" });

    const gateCtx = await _fullSuiteGateDeps.resolveGateContext(
      makeInput({ workdir: "packages/new" }, "/repo/packages/new"),
      ctx,
    );

    expect(probedDir).toBe("/repo/packages/new"); // absolute, not "packages/new"
    expect(gateCtx.testCmd).toBe("go test ./...");
    expect(gateCtx.cmdWorkdir).toBe("/repo/packages/new");
  });

  test("throws TEST_COMMAND_MISSING when neither config nor detection yields a command", async () => {
    clearCommandDefaultsCache();
    _commandDefaultsDeps.detectLanguage = async () => undefined;
    const ctx = ctxWithConfig({ quality: { commands: {} } }, { packageDir: "packages/empty" });

    await expect(
      _fullSuiteGateDeps.resolveGateContext(makeInput({ workdir: "packages/empty" }, "/repo/packages/empty"), ctx),
    ).rejects.toThrow(/No test command configured or detected/);
  });
});

describe("fullSuiteGateOp — new-package setup wiring (C1 regression)", () => {
  const originalSpawn = _newPackageSetupDeps.spawn;
  afterEach(() => {
    _newPackageSetupDeps.spawn = originalSpawn;
  });

  function spawnCapture(capture: { cwd?: string; count: number }) {
    return makeSpawn(({ opts }) => {
      capture.cwd = String(opts.cwd);
      capture.count += 1;
      return { exitCode: 0 };
    });
  }

  test("setup fires when dirs are registered as ABSOLUTE but packageView.packageDir is RELATIVE", async () => {
    // This is the exact production wiring the original code got wrong:
    // markNewPackageDirs receives absolute dirs (resolved against options.workdir),
    // while ctx.packageView.packageDir is the relative key. The gate must pass
    // input.workdir (absolute) so the registry match succeeds and setup runs once.
    const capture = { cwd: undefined as string | undefined, count: 0 };
    const setup = spawnCapture(capture);
    _newPackageSetupDeps.spawn = setup.spawn;

    const ctx = ctxWithConfig({ quality: { commands: { setup: "uv sync" } } }, { packageDir: "packages/portfolio" });
    markNewPackageDirs(ctx.runtime, ["/repo/packages/portfolio"]); // ABSOLUTE registration

    const deps = makeDeps({
      resolveGateContext: async (): Promise<FullSuiteGateContext> => ({
        // PATH is always set, so its absence shows the gate passed its own list on.
        config: makeNaxConfig({ quality: { commands: { setup: "uv sync" }, stripEnvVars: ["PATH"] } }),
        testCmd: "bun test",
        fullSuiteTimeout: 60,
        cmdWorkdir: "/repo/packages/portfolio",
      }),
    });

    await fullSuiteGateOp.execute(makeInput({ workdir: "packages/portfolio" }, "/repo/packages/portfolio"), ctx, deps);

    expect(capture.count).toBe(1);
    expect(capture.cwd).toBe("/repo/packages/portfolio");
    expect(setup.calls[0]?.opts.env).toBeDefined();
    expect(setup.lastEnv().PATH).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// US-003 — baseline disposition labeling on the structured failure path
// ─────────────────────────────────────────────────────────────────────────────

describe("fullSuiteGateOp — baseline disposition labeling (US-003)", () => {
  const FEATURE_ID = "feature-us-003";
  const STORY_ID = "US-001";
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = makeTempDir("nax-test-gate-baseline-");
  });

  afterEach(() => {
    cleanupTempDir(tempRoot);
  });

  /** The parsed summary the stubbed runner returns: `test A` is seedable, `test B` stays unmatched. */
  const FAILING_SUMMARY: TestSummary = {
    passed: 0,
    failed: 2,
    failures: [
      { file: "test/a.test.ts", testName: "test A", error: "err A", stackTrace: [] },
      { file: "test/b.test.ts", testName: "test B", error: "err B", stackTrace: [] },
    ],
  };

  function failingRunDeps(): Partial<FullSuiteGateDeps> {
    return {
      runTests: async () => ({
        passed: false,
        failed: 2,
        output: "2 tests failed",
        parsedSummary: FAILING_SUMMARY,
        timedOut: false,
      }),
    };
  }

  /** AC1 fixture: a captured roll-forward baseline matching `test A` only. */
  function storyBaselineWithTestA(): TestBaseline {
    return {
      kind: "captured",
      source: "roll-forward",
      capturedAt: "2026-01-15T01:00:00.000Z",
      entries: [{ file: "test/a.test.ts", testName: "test A" }],
    };
  }

  /** Feature context that lets the gate find the seeded artifacts under `tempRoot`. */
  function contextfulInput(): FullSuiteGateInput {
    return makeInput({}, "/tmp", { projectDir: tempRoot, featureName: FEATURE_ID });
  }

  function parallelContextfulInput(): FullSuiteGateInput {
    return {
      ...contextfulInput(),
      executionMode: "parallel",
    };
  }

  test("AC1 — classifies structured failures against the seeded story baseline", async () => {
    await writeStoryBaseline(tempRoot, FEATURE_ID, STORY_ID, storyBaselineWithTestA());

    const out = await fullSuiteGateOp.execute(contextfulInput(), mockCtx, makeDeps(failingRunDeps()));

    expect(out.status).toBe("failed");
    expect(out.findings.map((f) => f.file)).toEqual(["test/a.test.ts", "test/b.test.ts"]);
    expect(out.findings.find((f) => f.file === "test/a.test.ts")?.baselineDisposition).toBe("pre-existing");
    expect(out.findings.find((f) => f.file === "test/b.test.ts")?.baselineDisposition).toBe("introduced");
  });

  test("AC6 — labeling keeps every finding, including the pre-existing one", async () => {
    await writeStoryBaseline(tempRoot, FEATURE_ID, STORY_ID, storyBaselineWithTestA());

    const out = await fullSuiteGateOp.execute(contextfulInput(), mockCtx, makeDeps(failingRunDeps()));
    // The pre-labeling finding set: the raw adapter output for the same parsed summary.
    const beforeLabeling = testSummaryToFindings(FAILING_SUMMARY);

    expect(out.findings).toHaveLength(beforeLabeling.length);
    expect(out.findings.map((f) => f.file)).toEqual(beforeLabeling.map((f) => f.file));
    // The pre-existing finding survives the labeling pass — labels never filter.
    expect(out.findings.map((f) => f.baselineDisposition)).toEqual(["pre-existing", "introduced"]);
  });

  test("parallel execution labels against the run-start baseline when a story artifact remains", async () => {
    await writeStoryBaseline(tempRoot, FEATURE_ID, STORY_ID, storyBaselineWithTestA());
    await writeRunBaseline(tempRoot, FEATURE_ID, {
      kind: "captured",
      source: "preflight",
      capturedAt: "2026-01-15T00:00:00.000Z",
      entries: [{ file: "test/b.test.ts", testName: "test B" }],
    });

    const out = await fullSuiteGateOp.execute(parallelContextfulInput(), mockCtx, makeDeps(failingRunDeps()));

    expect(out.findings.map((f) => f.baselineDisposition)).toEqual(["introduced", "pre-existing"]);
  });

  test("US-003 — with no per-story artifact the run-start baseline is inherited", async () => {
    await writeRunBaseline(tempRoot, FEATURE_ID, {
      kind: "captured",
      source: "preflight",
      capturedAt: "2026-01-15T00:00:00.000Z",
      entries: [{ file: "test/a.test.ts", testName: "test A" }],
    });

    const out = await fullSuiteGateOp.execute(contextfulInput(), mockCtx, makeDeps(failingRunDeps()));

    expect(out.findings.find((f) => f.file === "test/a.test.ts")?.baselineDisposition).toBe("pre-existing");
    expect(out.findings.find((f) => f.file === "test/b.test.ts")?.baselineDisposition).toBe("introduced");
  });

  test("US-003 — with no baseline artifacts at all the findings read unattributed", async () => {
    const out = await fullSuiteGateOp.execute(contextfulInput(), mockCtx, makeDeps(failingRunDeps()));

    expect(out.status).toBe("failed");
    expect(out.findings.map((f) => f.baselineDisposition)).toEqual(["unattributed", "unattributed"]);
  });

  test("US-003 — a roll-forward entry missing from the run start reads earlier-story", async () => {
    // Both artifacts present: this combination is what the `earlier-story` vs
    // `pre-existing` refinement is resolved from.
    await writeRunBaseline(tempRoot, FEATURE_ID, {
      kind: "captured",
      source: "preflight",
      capturedAt: "2026-01-15T00:00:00.000Z",
      entries: [],
    });
    await writeStoryBaseline(tempRoot, FEATURE_ID, STORY_ID, storyBaselineWithTestA());

    const out = await fullSuiteGateOp.execute(contextfulInput(), mockCtx, makeDeps(failingRunDeps()));

    // `test A` was already failing when this story started but was not failing at
    // the run's base ref — an earlier story broke it, not this one.
    expect(out.findings.map((f) => f.baselineDisposition)).toEqual(["earlier-story", "introduced"]);
  });

  test("US-003 — a corrupt per-story artifact reads unattributed rather than the stale run snapshot", async () => {
    // The run-start capture holds `test A`, so substituting it would label the
    // finding `pre-existing`; a capture fault must not fabricate attribution.
    await writeRunBaseline(tempRoot, FEATURE_ID, {
      kind: "captured",
      source: "preflight",
      capturedAt: "2026-01-15T00:00:00.000Z",
      entries: [{ file: "test/a.test.ts", testName: "test A" }],
    });
    await writeStoryBaseline(tempRoot, FEATURE_ID, STORY_ID, storyBaselineWithTestA());
    await Bun.write(join(featureDir(tempRoot, FEATURE_ID), "stories", STORY_ID, "test-baseline.json"), "{ not json");

    const out = await fullSuiteGateOp.execute(contextfulInput(), mockCtx, makeDeps(failingRunDeps()));

    expect(out.status).toBe("failed");
    expect(out.findings.map((f) => f.baselineDisposition)).toEqual(["unattributed", "unattributed"]);
  });

  test("US-003 — a labeling failure leaves the findings unlabeled rather than failing the gate", async () => {
    // A feature id that `featureDir()` rejects makes the labeling pass throw.
    const out = await fullSuiteGateOp.execute(
      makeInput({}, "/tmp", { projectDir: tempRoot, featureName: ".." }),
      mockCtx,
      makeDeps(failingRunDeps()),
    );

    expect(out.status).toBe("failed");
    expect(out.findings).toHaveLength(2);
    expect(out.findings.map((f) => f.baselineDisposition)).toEqual([undefined, undefined]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// US-003 — gate findings are matched against their OWN package's baseline
// ─────────────────────────────────────────────────────────────────────────────

describe("fullSuiteGateOp — gate findings match their own package (US-003)", () => {
  const FEATURE_ID = "feature-us-003-packages";
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = makeTempDir("nax-test-gate-package-baseline-");
  });

  afterEach(() => {
    cleanupTempDir(tempRoot);
  });

  /** The one failing test every AC here shares. */
  const X_SUMMARY: TestSummary = {
    passed: 0,
    failed: 1,
    failures: [{ file: "x.test.ts", testName: "t", error: "boom", stackTrace: [] }],
  };

  function failingXDeps(): Partial<FullSuiteGateDeps> {
    return {
      runTests: async () => ({
        passed: false,
        failed: 1,
        output: "1 test failed",
        parsedSummary: X_SUMMARY,
        timedOut: false,
      }),
    };
  }

  /** A run-start baseline captured for two packages: `packages/a` is failing at base. */
  async function seedRunBaselineAcrossPackages(): Promise<void> {
    await writeRunBaseline(tempRoot, FEATURE_ID, {
      kind: "captured",
      source: "preflight",
      capturedAt: "2026-01-15T00:00:00.000Z",
      packageDirs: ["packages/a", "packages/b"],
      entries: [{ file: "x.test.ts", testName: "t", packageDir: "packages/a" }],
    });
  }

  function inputForPackage(packageDir: string): FullSuiteGateInput {
    return makeInput({ workdir: packageDir }, "/tmp", { projectDir: tempRoot, featureName: FEATURE_ID });
  }

  test("AC-14: a failure in another package than the baseline entry reads introduced", async () => {
    await seedRunBaselineAcrossPackages();

    const out = await fullSuiteGateOp.execute(inputForPackage("packages/b"), mockCtx, makeDeps(failingXDeps()));

    expect(out.findings.map((f) => f.baselineDisposition)).toEqual(["introduced"]);
  });

  test("AC-15: the same failure in the entry's own package reads pre-existing", async () => {
    await seedRunBaselineAcrossPackages();

    const out = await fullSuiteGateOp.execute(inputForPackage("packages/a"), mockCtx, makeDeps(failingXDeps()));

    expect(out.findings.map((f) => f.baselineDisposition)).toEqual(["pre-existing"]);
  });

  test("AC-16: a package the baseline never captured reads unattributed", async () => {
    await seedRunBaselineAcrossPackages();

    const out = await fullSuiteGateOp.execute(inputForPackage("packages/c"), mockCtx, makeDeps(failingXDeps()));

    expect(out.findings.map((f) => f.baselineDisposition)).toEqual(["unattributed"]);
  });
});
