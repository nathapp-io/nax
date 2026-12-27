/**
 * pipeline-result-handler.ts — handlePipelineFailure worktree removal +
 * pause-reason persistence
 *
 * Two concerns, each previously its own satellite, merged per
 * test-architecture.md (split by concern, never by ticket):
 *
 *   BUG-12: worktree removal must drain stdout/stderr and surface non-zero
 *   exits. removeWorktreeDirectory previously awaited `proc.exited` without
 *   consuming stdout/stderr — a git error emitting >64KB fills the pipe
 *   buffer, the child blocks writing, and the handler hangs. Non-zero exits
 *   were also invisible. (BUG-3: the stdout/stderr destructure was swapped;
 *   the regression below asserts the stderr content is what gets logged.)
 *
 *   nax#1582: on a `pause` finalAction, the pipeline reason is appended to the
 *   story's priorErrors as "PAUSED: <reason>" (with the nax#930 fabricated-quote
 *   scrub) instead of leaving priorErrors empty.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { join } from "node:path";
import {
  cleanupTempDir,
  makeAgentResult,
  makeDispatchContext,
  makeLogger,
  makeMockRuntime,
  makePRD,
  makeSpawn,
  makeSpawnResult,
  makeStory,
  makeTempDir,
  makeTestContext,
  type SpawnResult,
} from "@test/helpers";
import { DEFAULT_CONFIG } from "@/config";
import { _resultHandlerDeps, handlePipelineFailure, type PipelineHandlerContext } from "@/execution";
import * as loggerModule from "@/logger";
import type { PipelineRunResult } from "@/pipeline";
import { PluginRegistry } from "@/plugins";
import { loadPRD, type UserStory } from "@/prd";
import { _runCappedDeps } from "@/quality/run-capped";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCtx(story: UserStory, overrides: Partial<PipelineHandlerContext> = {}): PipelineHandlerContext {
  const prd = makePRD({ userStories: [story] });
  return {
    config: DEFAULT_CONFIG,
    prd,
    prdPath: join(fixtureWorkdir, "prd.json"),
    workdir: fixtureWorkdir,
    hooks: { hooks: {} },
    feature: "test-feature",
    totalCost: 0,
    startTime: Date.now(),
    runId: "run-001",
    pluginRegistry: new PluginRegistry([]),
    story,
    storiesToExecute: [story],
    routing: { complexity: "simple", modelTier: "standard", testStrategy: "test-after", reasoning: "" },
    isBatchExecution: false,
    allStoryMetrics: [],
    storyGitRef: "abc123",
    ...makeDispatchContext(),
    ...overrides,
  };
}

const failResult: PipelineRunResult = {
  success: false,
  finalAction: "fail",
  reason: "Tests failed",
  context: makeTestContext({ agentResult: makeAgentResult() }),
};

// The fixture's workdir/prdPath: a real dir under `$TMPDIR`, because the
// handler persists the PRD there (`savePRD` writes `<path>.tmp-<uuid>`), and a
// confined run may not write a literal `/tmp/...`.
let fixtureWorkdir: string;

let origResultSpawn: typeof _resultHandlerDeps.spawn;
let origExistsSync: typeof _resultHandlerDeps.existsSync;

beforeEach(() => {
  fixtureWorkdir = makeTempDir("nax-result-handler-bug12-");
  origResultSpawn = _resultHandlerDeps.spawn;
  origExistsSync = _resultHandlerDeps.existsSync;
  // MEM-6: cleanup now keys off real worktree existence rather than config
  // mode — simulate "exists" so these worktree-mode removal tests don't
  // depend on real disk state at the fixture workdir.
  _resultHandlerDeps.existsSync = (() => true) as typeof _resultHandlerDeps.existsSync;
});

afterEach(() => {
  _resultHandlerDeps.spawn = origResultSpawn;
  _resultHandlerDeps.existsSync = origExistsSync;
  cleanupTempDir(fixtureWorkdir);
  mock.restore();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handlePipelineFailure — worktree removal drains streams (BUG-12)", () => {
  test("consumes stdout and stderr so >64KB git output cannot stall the child", async () => {
    const story = makeStory({ id: "US-bug12", status: "pending", passes: false, attempts: 2 });
    const ctx = makeCtx(story, {
      config: {
        ...DEFAULT_CONFIG,
        execution: {
          ...DEFAULT_CONFIG.execution,
          rectification: { ...DEFAULT_CONFIG.execution.rectification, maxAttemptsTotal: 1 },
        },
      },
    });

    // BUG-12: the handler awaited `proc.exited` without consuming stdout or
    // stderr. A git error emitting >64KB fills the pipe; the child can never
    // finish writing, and the handler hangs. Reproduce that contract: `exited`
    // only resolves after both streams have been fully read, so an undrained
    // handler trips the deadline race below.
    const encoder = new TextEncoder();
    const bigOutput = "fatal: path is in use\n".repeat(16_384); // ~330KB
    const onRead = (() => {
      let resolveRead!: () => void;
      const promise = new Promise<void>((res) => {
        resolveRead = res;
      });
      return { promise, resolveRead };
    })();
    // Typed via an overload wrapper (the test/helpers/spawn.ts pattern): the
    // literal is what the fake really builds, and the public signature says
    // `SpawnResult` so the dep-slot assignment needs no assertion.
    function drainProbeProc(): SpawnResult;
    function drainProbeProc(): unknown {
      return {
        stdout: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode("warning: dirty worktree\n"));
          },
          pull(c) {
            onRead.resolveRead();
            c.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode(bigOutput));
          },
          pull(c) {
            onRead.resolveRead();
            c.close();
          },
        }),
        // Resolves only once BOTH streams have been read to completion.
        exited: Promise.all([onRead.promise, onRead.promise]).then(() => 0),
        kill: mock(() => {}),
      };
    }
    _resultHandlerDeps.spawn = () => drainProbeProc();

    await Promise.race([
      handlePipelineFailure(ctx, failResult),
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error("BUG-12: worktree removal hung on undrained streams")), 3000),
      ),
    ]);
  });

  test("#3255: a git that hangs does not hold the failure path", async () => {
    const original = { ..._runCappedDeps };
    const originalRemoveMs = _resultHandlerDeps.worktreeRemoveMs;
    _resultHandlerDeps.worktreeRemoveMs = 200;
    Object.assign(_runCappedDeps, { localCommandMs: 200, killGraceMs: 200, drainMs: 200 });
    const story = makeStory({ id: "US-hang", status: "pending", passes: false, attempts: 2 });
    const ctx = makeCtx(story, {
      config: {
        ...DEFAULT_CONFIG,
        execution: {
          ...DEFAULT_CONFIG.execution,
          rectification: { ...DEFAULT_CONFIG.execution.rectification, maxAttemptsTotal: 1 },
        },
      },
    });
    let calls = 0;
    _resultHandlerDeps.spawn = ((_cmd: string[], opts: Parameters<typeof Bun.spawn>[1]) => {
      calls += 1;
      return Bun.spawn(["sleep", "6"], opts);
    }) as typeof _resultHandlerDeps.spawn;
    try {
      const started = Date.now();
      await handlePipelineFailure(ctx, failResult);
      expect(calls).toBeGreaterThan(0);
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      Object.assign(_runCappedDeps, original);
      _resultHandlerDeps.worktreeRemoveMs = originalRemoveMs;
    }
  }, 20_000);

  test("logs a warning when git worktree remove exits non-zero", async () => {
    const logger = makeLogger();
    const loggerSpy = spyOn(loggerModule, "getSafeLogger").mockReturnValue(logger);

    const story = makeStory({ id: "US-bug12", status: "pending", passes: false, attempts: 2 });
    const ctx = makeCtx(story, {
      config: {
        ...DEFAULT_CONFIG,
        execution: {
          ...DEFAULT_CONFIG.execution,
          rectification: { ...DEFAULT_CONFIG.execution.rectification, maxAttemptsTotal: 1 },
        },
      },
    });

    _resultHandlerDeps.spawn = () =>
      makeSpawnResult({ stdout: "", stderr: "fatal: worktree is dirty\n", exitCode: 128 });

    await handlePipelineFailure(ctx, failResult);

    const warnCall = logger.calls.find((c) => c.level === "warn" && String(c.message).includes("worktree"));
    expect(warnCall).toBeDefined();
    expect(warnCall?.data?.exitCode ?? warnCall?.data?.exit ?? warnCall?.data?.code).toBe(128);
    loggerSpy.mockRestore();
  });

  // BUG-3: stdout/stderr were swapped in the destructure — a 3-element tuple
  // bound to 2 names drops the third and aliases `stderr` to stdout. The
  // existing BUG-12 test only checked exitCode + warn-call presence, so the
  // swap didn't surface. This regression asserts the *content* of stderr is
  // what gets logged (not stdout, which is empty for `git worktree remove`).
  test("logs the actual stderr content from git (BUG-3 stdout/stderr swap)", async () => {
    const logger = makeLogger();
    const loggerSpy = spyOn(loggerModule, "getSafeLogger").mockReturnValue(logger);

    const story = makeStory({ id: "US-bug3", status: "pending", passes: false, attempts: 2 });
    const ctx = makeCtx(story, {
      config: {
        ...DEFAULT_CONFIG,
        execution: {
          ...DEFAULT_CONFIG.execution,
          rectification: { ...DEFAULT_CONFIG.execution.rectification, maxAttemptsTotal: 1 },
        },
      },
    });

    // Distinctive markers so the swap is unambiguous in the assertion below.
    const STDOUT_MARKER = "stdout-marker-ignore-me\n";
    const STDERR_MARKER = "stderr-marker-include-me\n";
    _resultHandlerDeps.spawn = makeSpawn(() => ({
      stdout: STDOUT_MARKER,
      stderr: STDERR_MARKER,
      exitCode: 128,
    })).spawn;

    await handlePipelineFailure(ctx, failResult);

    const warnCall = logger.calls.find((c) => c.level === "warn" && String(c.message).includes("worktree"));
    expect(warnCall).toBeDefined();
    const loggedStderr = warnCall?.data?.stderr;
    expect(typeof loggedStderr).toBe("string");
    // The logged stderr must contain the real stderr content, NOT stdout.
    expect(loggedStderr).toContain("stderr-marker-include-me");
    expect(loggedStderr).not.toContain("stdout-marker-ignore-me");
    loggerSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// pause-reason persistence (pipeline-result-handler-pause-reason.test.ts)
//
// Split out of pipeline-result-handler.test.ts to stay under the 800-line test
// file cap; merged back here now that the combined failure-side file fits.
// ---------------------------------------------------------------------------

function makePauseCtx(story: UserStory, overrides: Partial<PipelineHandlerContext> = {}): PipelineHandlerContext {
  const prd = makePRD({ userStories: [story] });
  return {
    config: DEFAULT_CONFIG,
    prd,
    prdPath: join(fixtureWorkdir, "prd.json"),
    workdir: fixtureWorkdir,
    hooks: { hooks: {} },
    feature: "test-feature",
    totalCost: 0,
    startTime: Date.now(),
    runId: "run-001",
    pluginRegistry: new PluginRegistry([]),
    story,
    storiesToExecute: [story],
    routing: { complexity: "simple", modelTier: "standard", testStrategy: "test-after", reasoning: "" },
    isBatchExecution: false,
    allStoryMetrics: [],
    storyGitRef: "abc123",
    runtime: makeMockRuntime(),
    ...overrides,
  } as PipelineHandlerContext;
}

describe("handlePipelineFailure — pause-reason persistence (nax#1582)", () => {
  let tempDir: string;
  let prdPath: string;
  let origExistsSync: typeof _resultHandlerDeps.existsSync;

  beforeEach(() => {
    tempDir = makeTempDir("nax-pause-reason-");
    prdPath = join(tempDir, "prd.json");
    origExistsSync = _resultHandlerDeps.existsSync;
    // MEM-6: ctx.workdir here is the file-level fixture workdir (shared by
    // every test in this file), so force "no worktree" rather than letting a
    // real, unmocked existsSync/spawn depend on whatever happens to exist on disk.
    _resultHandlerDeps.existsSync = (() => false) as typeof _resultHandlerDeps.existsSync;
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
    _resultHandlerDeps.existsSync = origExistsSync;
  });

  test("appends the pipeline reason to priorErrors instead of leaving it empty", async () => {
    const story = makeStory({ id: "US-001", status: "in-progress", passes: false, attempts: 1 });
    const ctx = makePauseCtx(story, { prdPath });

    const pauseResult: PipelineRunResult = {
      success: false,
      finalAction: "pause",
      reason: "Semantic review failed: 1 findings",
      context: makeTestContext({ agentResult: makeAgentResult() }),
    };

    await handlePipelineFailure(ctx, pauseResult);

    const onDisk = await loadPRD(prdPath);
    const pausedStory = onDisk.userStories.find((s) => s.id === "US-001");
    expect(pausedStory?.status).toBe("paused");
    expect(pausedStory?.priorErrors).toEqual(["PAUSED: Semantic review failed: 1 findings"]);
  });

  test("leaves priorErrors empty when the pipeline result carries no reason", async () => {
    const story = makeStory({ id: "US-002", status: "in-progress", passes: false, attempts: 1 });
    const ctx = makePauseCtx(story, { prdPath });

    const pauseResult: PipelineRunResult = {
      success: false,
      finalAction: "pause",
      context: makeTestContext({ agentResult: makeAgentResult() }),
    };

    await handlePipelineFailure(ctx, pauseResult);

    const onDisk = await loadPRD(prdPath);
    const pausedStory = onDisk.userStories.find((s) => s.id === "US-002");
    expect(pausedStory?.status).toBe("paused");
    expect(pausedStory?.priorErrors ?? []).toHaveLength(0);
  });

  test("scrubs a fabricated quote in the pipeline reason before persisting (nax#930 convention)", async () => {
    const story = makeStory({ id: "US-003", status: "in-progress", passes: false, attempts: 1 });
    const ctx = makePauseCtx(story, { prdPath });

    const pauseResult: PipelineRunResult = {
      success: false,
      finalAction: "pause",
      reason: "src/does-not-exist.ts:1 says `this quote is fabricated`",
      context: makeTestContext({ agentResult: makeAgentResult() }),
    };

    await handlePipelineFailure(ctx, pauseResult);

    const onDisk = await loadPRD(prdPath);
    const pausedStory = onDisk.userStories.find((s) => s.id === "US-003");
    expect(pausedStory?.priorErrors?.[0]).toContain("<UNVERIFIED_QUOTE>");
    expect(pausedStory?.priorErrors?.[0]).not.toContain("this quote is fabricated");
  });
});
