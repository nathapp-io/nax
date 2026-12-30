import { errorMessage, type QualityCommandSpec, renderCommandSpec } from "@nathapp/nax-agent/internal";
import { type NaxConfig, qualityConfigSelector } from "../config";
import type { QualityConfig } from "../config/selectors";
// Leaf import (not the execution barrel) to avoid the execution→operations cycle.
import { maybeRunNewPackageSetup } from "../execution/new-package-setup";
import { executionFailureToFinding, testSummaryToFindings } from "../findings";
import type { Finding } from "../findings/types";
import { getLogger } from "../logger";
import { promoteOrchestratorCommand } from "../quality";
import { appendScratchEntry } from "../session/scratch-writer";
import type { ResolvedTestPatterns, SelectScopedTestsResult, TestSummary } from "../test-runners";
import { equalTestCommands, parseTestOutput, selectScopedTests } from "../test-runners";
import type { GateStopReason } from "../utils/gate-stall";
import type { NaxIgnoreIndex } from "../utils/path-filters";
import { isInterruptedVerification, regression } from "../verification/runners";
import type { VerificationGateOptions, VerificationResult } from "../verification/types";
import { resolveGateCwd } from "./gate-cwd";
import type { CallContext, DeterministicOperation } from "./types";

export interface VerifyScopedInput {
  readonly workdir: string;
  readonly storyId: string;
  readonly packageDir?: string;
  /** Git ref to diff against for smart-runner change detection. Required for change-aware scoping. */
  readonly storyGitRef?: string;
  /** Resolved `.naxignore` index passed through to smart-runner. */
  readonly naxIgnoreIndex?: NaxIgnoreIndex;
  /** Regression-gate mode — controls SKIPPED behavior when no tests are mapped. */
  readonly regressionMode?: "deferred" | "per-story";
  /** Absolute repo root — anchor for changed-test detection / mapping in monorepos. */
  readonly repoRoot?: string;
  /** Story workdir relative to repoRoot (e.g. "packages/core") — scopes the git diff. */
  readonly packagePrefix?: string;
  /** ADR-009 resolved test patterns (language-agnostic, per-package override-aware). */
  readonly resolvedTestPatterns?: ResolvedTestPatterns;
  /**
   * Session scratch dir for verify-result capture (nax#1757). The story loop's
   * plan builder populated it from PipelineContext.sessionScratchDir in
   * production (deleted in B2b-1, so nothing does now); injected tests may omit
   * it and instead set `deps.sessionScratchDir`.
   */
  readonly sessionScratchDir?: string;
}

export type VerifyScopedStatus = "passed" | "failed" | "skipped" | "timeout";

export interface VerifyScopedOutput {
  readonly success: boolean;
  readonly status: VerifyScopedStatus;
  readonly findings: Finding[];
  readonly durationMs: number;
  readonly passCount: number;
  readonly isFullSuite: boolean;
  readonly coversFullSuite: boolean;
  readonly scopeTestFallback?: boolean;
  /**
   * Detector evidence when the run, or one entry of a command list, was stopped
   * (US-004). It rides on a timeout and on a failed verdict alike: a list whose
   * first failing entry failed ordinarily stays `failed`, so its findings are not
   * hidden behind the stop.
   */
  readonly stopReason?: GateStopReason;
}

export interface VerifyScopedDeps {
  resolveFullSuiteCommand: (
    config: NaxConfig,
    workdir: string,
    packageDir: string | undefined,
  ) => Promise<QualityCommandSpec | undefined>;
  selectScopedTests: (input: Parameters<typeof selectScopedTests>[0]) => Promise<SelectScopedTestsResult>;
  regression: (opts: VerificationGateOptions) => Promise<VerificationResult>;
  parseTestOutput: (output: string) => TestSummary;
  testSummaryToFindings: (summary: TestSummary) => Finding[];
  /**
   * Optional scratch dir for verify-result capture (nax#1757). When set
   * (and `config.context.v2.enabled` is true), a scoped-test run writes a
   * `verify-result` scratch entry to this dir using `appendScratchEntry`.
   * Capture is best-effort — errors are swallowed so the verify result is
   * never blocked.
   */
  sessionScratchDir?: string;
  appendScratchEntry?: (scratchDir: string, entry: import("../session/scratch-writer").ScratchEntry) => Promise<void>;
}

export const _verifyScopedDeps: VerifyScopedDeps = {
  resolveFullSuiteCommand: async (config, workdir, packageDir) => {
    const { resolveQualityTestCommands } = await import("../quality/command-resolver");
    return (await resolveQualityTestCommands(config, workdir, packageDir)).testCommand;
  },
  selectScopedTests,
  regression,
  parseTestOutput,
  testSummaryToFindings,
  appendScratchEntry,
};

/**
 * Best-effort capture of the verify-result scratch entry (nax#1757). Only
 * fires when v2 is enabled AND a scratch dir + append fn are wired. Errors
 * are logged at warn and swallowed — capture never blocks the verify result.
 */
async function captureVerifyResult(
  storyId: string,
  writtenByAgent: string,
  v2Enabled: boolean,
  result: { success: boolean; status: VerifyScopedStatus; passCount: number; failCount: number },
  rawOutput: string,
  sessionScratchDir: string | undefined,
  appendScratchEntryDep: VerifyScopedDeps["appendScratchEntry"],
): Promise<void> {
  if (!v2Enabled || !sessionScratchDir || !appendScratchEntryDep) return;
  try {
    await appendScratchEntryDep(sessionScratchDir, {
      kind: "verify-result",
      timestamp: new Date().toISOString(),
      storyId,
      stage: "verify",
      success: result.success,
      status: result.status,
      passCount: result.passCount,
      failCount: result.failCount,
      rawOutputTail: rawOutput.slice(-500),
      writtenByAgent,
    });
  } catch (err) {
    getLogger()?.warn("verify[scoped]", "Failed to write verify-result scratch entry — continuing", {
      storyId,
      error: errorMessage(err),
    });
  }
}

/**
 * Attach detector evidence to an op result only when there is some (US-004), so a
 * result that was not interrupted never grows the key.
 */
function withStopReason<T extends object>(result: T, stopReason: GateStopReason | undefined): T {
  return stopReason === undefined ? result : { ...result, stopReason };
}

/**
 * Apply the shared `{{package}}` resolution + orchestrator promotion to a
 * CONFIGURED test command (US-004). A command detected from the package's
 * manifest is left alone: promotion is about the monorepo orchestrator the
 * project configured, not about the package's own runner.
 *
 * `promoteOrchestratorCommand` never drops a defined command, so the `??`
 * only satisfies the optional return type.
 */
async function promoteConfiguredCommand(
  command: QualityCommandSpec,
  scopedTemplate: QualityCommandSpec | undefined,
  input: VerifyScopedInput,
  detectedFromPackage: boolean,
): Promise<QualityCommandSpec> {
  if (detectedFromPackage) return command;
  const promoted = await promoteOrchestratorCommand(command, scopedTemplate, input.workdir, input.packagePrefix);
  return promoted.testCommand ?? command;
}

async function coversSuite(
  input: VerifyScopedInput,
  ctx: CallContext,
  deps: VerifyScopedDeps,
  run: { command: QualityCommandSpec; isFullSuite: boolean },
): Promise<boolean> {
  if (!run.isFullSuite) return false;
  try {
    return equalTestCommands(
      run.command,
      await deps.resolveFullSuiteCommand(ctx.packageView.config, input.workdir, input.packagePrefix),
    );
  } catch (err) {
    getLogger().warn("verify[scoped]", "Could not resolve full suite command — running suite separately", {
      storyId: input.storyId,
      error: errorMessage(err),
    });
    return false;
  }
}

function fullSuiteReason(selection: { scopeTestFallback?: boolean }): string {
  const reason = selection.scopeTestFallback ? "Tests cannot be scoped" : "No mapped tests";
  return `${reason} — falling back to full suite`;
}

export const verifyScopedOp: DeterministicOperation<
  VerifyScopedInput,
  VerifyScopedOutput,
  QualityConfig,
  VerifyScopedDeps
> = {
  kind: "deterministic",
  name: "verify-scoped",
  stage: "verify",
  config: qualityConfigSelector,
  async execute(
    input: VerifyScopedInput,
    ctx: CallContext,
    deps: VerifyScopedDeps = _verifyScopedDeps,
  ): Promise<VerifyScopedOutput> {
    const logger = getLogger();
    const quality = ctx.packageView.select(qualityConfigSelector);
    let baseCommand = quality.quality?.commands?.test;
    // nax#1757: verify-result scratch capture — gated on v2 being enabled, mirroring
    // the post-run inspection path (deleted, US-003) that captured the same scratch.
    // sessionScratchDir threads via input (production) or deps (tests), matching the
    // lint-check / typecheck-check precedent.
    const v2Enabled = ctx.packageView.config.context?.v2?.enabled === true;
    const scratchDir = input.sessionScratchDir ?? deps.sessionScratchDir;

    // Detection fallback: no command configured (root or per-package) — derive one
    // from the package's manifest (e.g. a new package's scaffolded pyproject.toml).
    // When used, tests run from the package dir since that is where it was detected.
    let detectedFromPackage = false;
    if (!baseCommand) {
      const { resolveDefaultQualityCommands } = await import("../quality/command-defaults");
      // input.workdir is the resolved ABSOLUTE package dir; ctx.packageView.packageDir
      // is the RELATIVE key — never probe the filesystem against it.
      baseCommand = (await resolveDefaultQualityCommands(input.workdir)).test;
      detectedFromPackage = Boolean(baseCommand);
    }

    // No test command configured or detected → skip (deferred run-end gate still covers regressions).
    if (!baseCommand) {
      logger.warn("quality", "No test command configured — skipping scoped verify", {
        storyId: input.storyId,
        packageDir: ctx.packageView.packageDir,
      });
      return {
        success: true,
        status: "skipped",
        findings: [],
        durationMs: 0,
        passCount: 0,
        isFullSuite: true,
        coversFullSuite: false,
      };
    }

    // Configured commands get the same {{package}} resolution + orchestrator
    // promotion the shared resolver applies (US-004): a turbo/nx command scopes
    // natively, so running it unfiltered verifies every package in the monorepo
    // and an unrelated package's failure blocks the story. A command detected
    // from the package is left alone, as are a non-orchestrator command and a
    // setup with no scoped template or no package name.
    baseCommand = await promoteConfiguredCommand(
      baseCommand,
      quality.quality?.commands?.testScoped,
      input,
      detectedFromPackage,
    );

    // One-time init for a newly-created package (e.g. `uv sync` / `bun install`),
    // now that the implementer has scaffolded the manifest. No-op for existing packages.
    await maybeRunNewPackageSetup({
      runtime: ctx.runtime,
      storyId: input.storyId,
      // Absolute package dir — must match the abs dirs registered via markNewPackageDirs.
      packageDir: input.workdir,
      setupCommand: quality.quality?.commands?.setup,
      quality: quality.quality,
    });

    const regressionMode = input.regressionMode ?? "deferred";
    // Note: smart-runner config lives at execution.smartTestRunner (not quality.smartRunner).
    // qualityConfigSelector picks both "quality" and "execution" keys (see src/config/selectors.ts:74).
    const selection = await deps.selectScopedTests({
      workdir: input.workdir,
      storyId: input.storyId,
      storyGitRef: input.storyGitRef,
      testCommand: baseCommand,
      testScopedTemplate: quality.quality?.commands?.testScoped,
      // smartTestRunner lives at execution.smartTestRunner; QualityConfig includes execution
      // via qualityConfigSelector = pickSelector("quality", "quality", "execution").
      smartRunnerConfig: quality.execution?.smartTestRunner,
      scopeTestThreshold: quality.quality?.scopeTestThreshold,
      fallbackFullSuiteCommand: baseCommand,
      naxIgnoreIndex: input.naxIgnoreIndex,
      repoRoot: input.repoRoot,
      packagePrefix: input.packagePrefix,
      resolvedTestPatterns: input.resolvedTestPatterns,
    });

    // Deferred mode + no mapped tests + not a monorepo orchestrator → SKIP.
    if (
      selection.isFullSuite &&
      regressionMode === "deferred" &&
      !selection.isMonorepoOrchestrator &&
      !selection.thresholdFallback
    ) {
      logger.info("verify[scoped]", "No mapped tests — deferring to run-end (mode: deferred)", {
        storyId: input.storyId,
      });
      return {
        success: true,
        status: "skipped",
        findings: [],
        durationMs: 0,
        passCount: 0,
        isFullSuite: true,
        coversFullSuite: false,
        scopeTestFallback: selection.scopeTestFallback,
      };
    }

    if (selection.isFullSuite && !selection.isMonorepoOrchestrator) {
      logger.info("verify[scoped]", fullSuiteReason(selection), { storyId: input.storyId });
    } else if (selection.isMonorepoOrchestrator) {
      logger.info("verify[scoped]", "Monorepo orchestrator detected — delegating scoping to tool", {
        storyId: input.storyId,
        command: selection.effectiveCommand,
      });
    }

    // NOTE: regression() includes a 2s sleep before running tests (src/verification/runners.ts:142-145)
    // for agent-cleanup. The legacy ScopedStrategy also used regression(), so this preserves parity
    // — it is NOT a new perf regression introduced by this port.
    const scopedTimeout = quality.execution?.regressionGate?.timeoutSeconds ?? 600;
    // Route the spawn by the command's provenance, not by whether the package
    // has ANY override (see gate-cwd.ts).
    const { cwd: cmdWorkdir, provenance } = resolveGateCwd({
      commandName: "test",
      detected: detectedFromPackage,
      packageView: ctx.packageView,
      workdir: input.workdir,
    });
    logger.info("verify[scoped]", "Running scoped tests", {
      storyId: input.storyId,
      packageDir: input.packageDir,
      cwd: cmdWorkdir,
      provenance,
      command: selection.effectiveCommand,
      timeoutSeconds: scopedTimeout,
      isFullSuite: selection.isFullSuite,
    });
    const runTests = async (command: QualityCommandSpec) => {
      const result = await deps.regression({
        workdir: cmdWorkdir,
        command,
        // regressionGate.timeoutSeconds lives in execution; QualityConfig includes execution.
        timeoutSeconds: scopedTimeout,
        // acceptOnTimeout is not consumed by runVerificationCore — the runner returns status="TIMEOUT"
        // and the caller (this op) decides accept-on-timeout policy. The op currently does not accept
        // scoped-test timeouts as pass; full-suite gate is the only place that does.
        forceExit: quality.quality?.forceExit,
        detectOpenHandles: quality.quality?.detectOpenHandles,
        detectOpenHandlesRetries: quality.quality?.detectOpenHandlesRetries,
        gracePeriodMs: quality.quality?.gracePeriodMs,
        drainTimeoutMs: quality.quality?.drainTimeoutMs,
        shell: quality.quality?.shell,
        stripEnvVars: quality.quality?.stripEnvVars,
        // The parsed package policy reaches every run this op starts, including the
        // zero-tests rerun below (US-004 AC-9/AC-10).
        stallDetection: quality.quality?.stallDetection,
      });
      const parsed = result.output ? deps.parseTestOutput(result.output) : { passed: 0, failed: 0, failures: [] };
      return { result, parsed };
    };

    const start = Date.now();
    let effectiveCommand = selection.effectiveCommand;
    let isFullSuite = selection.isFullSuite;
    let scopeTestFallback = selection.scopeTestFallback;
    let { result, parsed } = await runTests(effectiveCommand);

    // Scoped run executed no tests — either it failed outright (e.g. pytest exit 5
    // "no tests collected" when the scope probed a non-test file, or a collection
    // error confined to the scoped file), or it exited 0 having run nothing at all
    // (e.g. Go `[no test files]` on a helper-only `_test.go`, Mocha on a mapped
    // `.js` file with no specs — BUG-06). Either way the scope is unusable as a
    // verdict — a zero-test scoped run is inconclusive, not a pass — so rerun the
    // full suite, which is the actual arbiter (#1207). An interrupted run is
    // excluded: a hung or stopped scoped run must not escalate into a second long
    // run, and its own `status` cannot say so (US-004 — a mixed list reports the
    // first failing entry's status, an ordinary `TEST_FAILURE`). Cost note: the
    // rerun pays regression()'s 2s cleanup sleep a second time — accepted, the
    // story genuinely needs the full-suite verdict.
    const ranNoTests = parsed.passed === 0 && parsed.failed === 0 && parsed.failures.length === 0;
    if (!isInterruptedVerification(result) && !isFullSuite && ranNoTests) {
      logger.warn("verify[scoped]", "Scoped run executed no tests — falling back to full suite", {
        storyId: input.storyId,
        command: effectiveCommand,
        exitCode: result.exitCode,
        scopedExitSuccess: result.success,
      });
      effectiveCommand = baseCommand;
      isFullSuite = true;
      scopeTestFallback = true;
      ({ result, parsed } = await runTests(effectiveCommand));
    }
    const durationMs = Date.now() - start;

    if (result.success) {
      logger.info("verify[scoped]", "Scoped tests passed", {
        storyId: input.storyId,
        passCount: parsed.passed,
        durationMs,
        scopeTestFallback: scopeTestFallback ?? false,
        isFullSuite,
      });
      await captureVerifyResult(
        input.storyId,
        ctx.agentName,
        v2Enabled,
        { success: true, status: "passed", passCount: parsed.passed, failCount: parsed.failed },
        result.output ?? "",
        scratchDir,
        deps.appendScratchEntry,
      );
      return {
        success: true,
        status: "passed",
        findings: [],
        durationMs,
        passCount: parsed.passed,
        isFullSuite,
        coversFullSuite: await coversSuite(input, ctx, deps, { command: effectiveCommand, isFullSuite }),
        scopeTestFallback,
      };
    }

    // Only a TIMEOUT aggregate is a timeout verdict. A mixed list whose first failing
    // entry failed ordinarily stays a code failure (below) so its findings reach the
    // fixer, and carries the stopped entry's reason; the rerun guard above already
    // uses the wider interruption predicate.
    if (result.status === "TIMEOUT") {
      logger.warn("verify[scoped]", "Scoped tests timed out", {
        storyId: input.storyId,
        durationMs,
        scopeTestFallback: scopeTestFallback ?? false,
        isFullSuite,
        stopReason: result.stopReason,
      });
      await captureVerifyResult(
        input.storyId,
        ctx.agentName,
        v2Enabled,
        { success: false, status: "timeout", passCount: parsed.passed, failCount: parsed.failed },
        result.output ?? "",
        scratchDir,
        deps.appendScratchEntry,
      );
      return withStopReason(
        {
          success: false,
          status: "timeout" as const,
          findings: [],
          durationMs,
          passCount: parsed.passed,
          isFullSuite,
          coversFullSuite: false,
          scopeTestFallback,
        },
        result.stopReason,
      );
    }

    logger.warn("verify[scoped]", "Scoped tests failed", {
      storyId: input.storyId,
      passCount: parsed.passed,
      failCount: parsed.failed,
      durationMs,
      scopeTestFallback: scopeTestFallback ?? false,
      isFullSuite,
    });
    let findings = deps.testSummaryToFindings(parsed);
    if (findings.length === 0) {
      // Runner exited non-zero but the parser found 0 structured failures
      // (environmental failure: config crash, missing dep, import error).
      // Without a finding, rectification no-ops on 0 findings and the story
      // fails terminally without ever dispatching a fix — mirror the
      // full-suite gate's synth finding (#1207, see full-suite-gate.ts).
      logger.warn("verify[scoped]", "Scoped verify execution-failed — emitting synth finding", {
        storyId: input.storyId,
        command: effectiveCommand,
        exitCode: result.exitCode,
        cwd: cmdWorkdir,
      });
      findings = [
        executionFailureToFinding({
          // Prefer the post-wrap shell command actually executed (parity with
          // full-suite-gate.ts) — falls back to the pre-wrap effective command.
          command: result.command ?? renderCommandSpec(effectiveCommand) ?? "",
          exitCode: result.exitCode,
          output: result.output ?? "",
          packageDir: input.packagePrefix,
          cwd: cmdWorkdir,
        }),
      ];
    }
    await captureVerifyResult(
      input.storyId,
      ctx.agentName,
      v2Enabled,
      { success: false, status: "failed", passCount: parsed.passed, failCount: parsed.failed },
      result.output ?? "",
      scratchDir,
      deps.appendScratchEntry,
    );
    return withStopReason(
      {
        success: false,
        status: "failed" as const,
        findings,
        durationMs,
        passCount: parsed.passed,
        isFullSuite,
        coversFullSuite: false,
        scopeTestFallback,
      },
      result.stopReason,
    );
  },
};
