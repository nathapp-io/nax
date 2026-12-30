/**
 * Scoped Test Selection (issue #1116)
 *
 * Pure helper: given a story's changed files + smart-runner config + base
 * test command, return the effective command + selection metadata.
 *
 * Extracted from src/verification/strategies/scoped.ts (lines 27-120). No
 * behavior change — every code path is preserved verbatim, just behind a
 * stable `selectScopedTests()` boundary so `verifyScopedOp` can call it.
 *
 * Scope: package-scoped (operates on `workdir` + the story's git ref).
 */

import { type QualityCommandSpec, replaceInCommandSpec } from "@nathapp/nax-agent/internal";
import { getLogger } from "@/logger";
import type { NaxIgnoreIndex } from "@/utils/path-filters";
import { _smartRunnerDeps, MAX_GREP_TEST_FILES } from "../verification/smart-runner";
import { DEFAULT_TEST_FILE_PATTERNS, globsToTestRegex } from "./conventions";
import { isMonorepoOrchestratorCommand } from "./orchestrator-command";
import type { ResolvedTestPatterns } from "./resolver";

export { isMonorepoOrchestratorCommand };

const DEFAULT_SMART_RUNNER_CONFIG = {
  enabled: true,
  testFilePatterns: [...DEFAULT_TEST_FILE_PATTERNS],
  fallback: "import-grep" as const,
  maxScanFiles: MAX_GREP_TEST_FILES,
};

export interface SmartRunnerConfigRaw {
  enabled?: boolean;
  testFilePatterns?: string[];
  fallback?: "import-grep" | "full-suite";
  maxScanFiles?: number;
}

export function coerceSmartRunner(val: unknown) {
  if (val === undefined || val === true) return DEFAULT_SMART_RUNNER_CONFIG;
  if (val === false) return { ...DEFAULT_SMART_RUNNER_CONFIG, enabled: false };
  return { ...DEFAULT_SMART_RUNNER_CONFIG, ...(val as Partial<typeof DEFAULT_SMART_RUNNER_CONFIG>) };
}

export function equalTestCommands(a: QualityCommandSpec, b: QualityCommandSpec | undefined): boolean {
  if (typeof a === "string") return a === b;
  return Array.isArray(b) && a.length === b.length && a.every((command, index) => command === b[index]);
}

export function buildScopedCommand(
  testFiles: string[],
  baseCommand: QualityCommandSpec,
  testScopedTemplate: QualityCommandSpec | undefined,
): QualityCommandSpec {
  if (testScopedTemplate) {
    const quotedFiles = testFiles.map((file) => `'${file.replaceAll("'", "'\\''")}'`);
    return replaceInCommandSpec(testScopedTemplate, "{{files}}", quotedFiles.join(" "));
  }
  if (typeof baseCommand === "string") return _scopedSelectionDeps.buildSmartTestCommand(testFiles, baseCommand);
  const scoped = baseCommand.map((command) => _scopedSelectionDeps.buildSmartTestCommand(testFiles, command));
  // An entry that cannot be scoped runs its whole suite. Its passing tests would hide that another
  // entry ran none, so the list is scoped as a whole or not at all.
  return scoped.some((command, index) => command === baseCommand[index]) ? baseCommand : scoped;
}

export interface SelectScopedTestsInput {
  workdir: string;
  storyId: string;
  storyGitRef?: string;
  testCommand: QualityCommandSpec;
  testScopedTemplate?: QualityCommandSpec;
  smartRunnerConfig: unknown;
  scopeTestThreshold?: number;
  fallbackFullSuiteCommand?: QualityCommandSpec;
  naxIgnoreIndex?: NaxIgnoreIndex;
  /**
   * Absolute repo root — anchor for changed-test detection and path-convention
   * mapping in monorepos. Defaults to `workdir` for single-package layouts.
   */
  repoRoot?: string;
  /** Story workdir relative to repoRoot (e.g. "packages/core") — scopes the git diff. */
  packagePrefix?: string;
  /**
   * ADR-009 resolved test patterns. When present, `.regex` drives changed-file
   * classification and `.globs` drives suffix derivation — language-agnostic and
   * per-package override-aware. Falls back to `smartRunnerConfig.testFilePatterns`.
   */
  resolvedTestPatterns?: ResolvedTestPatterns;
}

export interface SelectScopedTestsResult {
  effectiveCommand: QualityCommandSpec;
  isFullSuite: boolean;
  scopeTestFallback?: boolean;
  thresholdFallback: boolean;
  isMonorepoOrchestrator: boolean;
}

export async function selectScopedTests(input: SelectScopedTestsInput): Promise<SelectScopedTestsResult> {
  const logger = getLogger();
  const smartCfg = coerceSmartRunner(input.smartRunnerConfig);
  const isMonorepoOrchestrator = isMonorepoOrchestratorCommand(input.testCommand);
  const threshold = input.scopeTestThreshold ?? 10;

  const fullSuite = (opts?: { scopeTestFallback?: boolean; thresholdFallback?: boolean }): SelectScopedTestsResult => ({
    effectiveCommand: input.fallbackFullSuiteCommand ?? input.testCommand,
    isFullSuite: true,
    scopeTestFallback: opts?.scopeTestFallback,
    thresholdFallback: opts?.thresholdFallback ?? false,
    isMonorepoOrchestrator,
  });

  const scoped = (files: string[]): SelectScopedTestsResult => {
    const effectiveCommand = buildScopedCommand(files, input.testCommand, input.testScopedTemplate);
    // Tests were mapped, but the command cannot be given files. The suite runs now: a skip would
    // leave the story untested where the later full-suite gate is turned off.
    const unscopable = !input.testScopedTemplate;
    return equalTestCommands(effectiveCommand, input.testCommand)
      ? fullSuite(unscopable ? { scopeTestFallback: true, thresholdFallback: true } : undefined)
      : { effectiveCommand, isFullSuite: false, thresholdFallback: false, isMonorepoOrchestrator };
  };

  if (!smartCfg.enabled || !input.storyGitRef || isMonorepoOrchestrator) {
    return { effectiveCommand: input.testCommand, isFullSuite: true, thresholdFallback: false, isMonorepoOrchestrator };
  }

  // Anchors: prefer the ADR-009 resolved patterns + repo-root/package-prefix when the
  // caller supplies them (language-agnostic, monorepo-correct). Fall back to the raw
  // smart-runner patterns + workdir for single-package callers and unit tests.
  const repoRoot = input.repoRoot ?? input.workdir;
  const classifyRegex = input.resolvedTestPatterns?.regex
    ? [...input.resolvedTestPatterns.regex]
    : globsToTestRegex(smartCfg.testFilePatterns);
  const mappingGlobs = input.resolvedTestPatterns?.globs
    ? [...input.resolvedTestPatterns.globs]
    : smartCfg.testFilePatterns;

  // Pass 0 — changed test files detected directly from the git diff (restored from
  // pre-#1084 verify.ts). A test file that changed in the story commit is already a
  // test: run it directly, no source→test mapping needed. This is the language-agnostic
  // path that catches Python `test_*.py`, Go `_test.go`, etc. (issue: smart-runner
  // scoped selection was TS-centric after the builder-phase unification).
  //
  // NOTE: the threshold gate below is NOT in the historical verify.ts (which ran every
  // changed test unconditionally). It was added here for parity with Pass 1/2 — capping
  // the scoped command size. Side effect: a story changing > threshold test files falls
  // back to the full suite (skipped in deferred mode, deferred to run-end).
  const changedTestFiles = await _scopedSelectionDeps.getChangedTestFiles(
    input.workdir,
    repoRoot,
    input.storyGitRef,
    input.packagePrefix,
    classifyRegex,
    input.naxIgnoreIndex,
  );
  if (changedTestFiles.length > threshold) {
    logger.warn(
      "verify[scoped]",
      `Changed test file count ${changedTestFiles.length} exceeds threshold ${threshold} — falling back to full suite`,
      { storyId: input.storyId },
    );
    return fullSuite({ scopeTestFallback: true, thresholdFallback: true });
  }
  if (changedTestFiles.length > 0) {
    logger.info("verify[scoped]", `Pass 0: ${changedTestFiles.length} changed test file(s) detected directly`, {
      storyId: input.storyId,
    });
    return scoped(changedTestFiles);
  }

  const nonTestFiles = await _scopedSelectionDeps.getChangedNonTestFiles(
    input.workdir,
    input.storyGitRef,
    input.packagePrefix,
    classifyRegex,
    input.naxIgnoreIndex,
    repoRoot,
  );

  const pass1Files = await _scopedSelectionDeps.mapSourceToTests(
    nonTestFiles,
    repoRoot,
    input.packagePrefix,
    mappingGlobs,
  );
  if (pass1Files.length > threshold) {
    logger.warn(
      "verify[scoped]",
      `Scoped test file count ${pass1Files.length} exceeds threshold ${threshold} — falling back to full suite`,
      { storyId: input.storyId },
    );
    return fullSuite({ scopeTestFallback: true, thresholdFallback: true });
  }
  if (pass1Files.length > 0) {
    logger.info("verify[scoped]", `Pass 1: path convention matched ${pass1Files.length} test files`, {
      storyId: input.storyId,
    });
    return scoped(pass1Files);
  }

  if (smartCfg.fallback !== "import-grep") {
    return fullSuite();
  }

  const pass2Files = await _scopedSelectionDeps.importGrepFallback(
    nonTestFiles,
    input.workdir,
    mappingGlobs,
    smartCfg.maxScanFiles,
  );
  if (pass2Files.length > threshold) {
    logger.warn(
      "verify[scoped]",
      `Scoped test file count ${pass2Files.length} exceeds threshold ${threshold} — falling back to full suite`,
      { storyId: input.storyId },
    );
    return fullSuite({ scopeTestFallback: true, thresholdFallback: true });
  }
  if (pass2Files.length > 0) {
    logger.info("verify[scoped]", `Pass 2: import-grep matched ${pass2Files.length} test files`, {
      storyId: input.storyId,
    });
    return scoped(pass2Files);
  }

  return fullSuite();
}

/** Injectable deps for testing. Mirrors `_scopedDeps` from strategies/scoped.ts. */
export const _scopedSelectionDeps = {
  getChangedNonTestFiles: _smartRunnerDeps.getChangedNonTestFiles,
  getChangedTestFiles: _smartRunnerDeps.getChangedTestFiles,
  mapSourceToTests: _smartRunnerDeps.mapSourceToTests,
  importGrepFallback: _smartRunnerDeps.importGrepFallback,
  buildSmartTestCommand: _smartRunnerDeps.buildSmartTestCommand,
};
