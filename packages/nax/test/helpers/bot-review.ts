import { spyOn } from "bun:test";
import { utimes } from "node:fs/promises";
import { _postDeps } from "@/bot/post";
import type { _botReviewDeps } from "@/bot/review-run";
import { type NaxConfig, resolveWorkflowConfig } from "@/config";
import type { PrInfo, PrThread } from "@/forge";
import { makeMockCallContext } from "./call-context";
import type { makeTestRuntime } from "./runtime";

/**
 * Stamp each persisted review artifact one second after the last, for tests that read a head's artifacts
 * back through `loadLatestReview`.
 *
 * That loader picks the newest by mtime, and the kernel stamps `current_time()` from its clock tick
 * (1-4 ms on Linux), so two reviews of one head can tie exactly. The pick then falls to the order
 * `Bun.Glob` lists the run directories — arbitrary, since ext4 returns them in hash order — and a test
 * that asserts on "the newest artifact" reads the older one. The caller's `mock.restore()` undoes it.
 */
export function stampArtifactMtimes(): void {
  let clock = 1_000;
  const write = _postDeps.writeArtifact;
  spyOn(_postDeps, "writeArtifact").mockImplementation(async (path, artifact) => {
    const written = await write(path, artifact);
    await utimes(path, ++clock, clock);
    return written;
  });
}

/** Isolate forge, checkout and runtime I/O while exercising the real bot review graph. */
export function makeBotReviewDeps(input: {
  config: NaxConfig;
  runtime: ReturnType<typeof makeTestRuntime>;
  info: () => PrInfo;
  threads?: () => PrThread[];
  onCheckout?: () => void;
}): Partial<typeof _botReviewDeps> {
  const { config, runtime } = input;
  const ref = { forge: "github", host: "test", repo: "o/r", number: 7 } as const;
  return {
    gitToplevel: async () => "/repo",
    ensureProjectTrusted: async () => {},
    resolvePrRef: async () => ref,
    readPrInfo: async () => input.info(),
    classifyPrTrust: async () => ({ trusted: true, headSha: input.info().headSha, reasons: [] }),
    preparePrCheckout: async () => {
      input.onCheckout?.();
      return {
        worktree: "/checkout",
        snapshotDir: "/snapshot",
        baseSha: "base",
        mergeBase: "merge",
        hasBaseNax: true,
        changedFiles: [],
        dispose: async () => {},
      };
    },
    loadBotConfig: async () => config,
    createRuntime: () => runtime,
    setupBotRuntime: async () => {},
    openBotLog: () => ({ close: async () => {} }),
    buildPrStepContext: async () => ({
      ctx: {
        config,
        workflow: resolveWorkflowConfig(config),
        callCtx: makeMockCallContext({ runtime }),
        projectDir: "/checkout",
        runDir: "/artifacts",
        reportPath: "/report",
        feature: "bot",
        pr: { forge: "github", number: 7, base: "merge", head: input.info().headSha },
        packageDirs: [],
        dryRun: false,
      },
      dispose: async () => {},
    }),
    resolveBotChecks: async () => ({ source: "detected", gates: [], preRun: [] }),
    runPreRunSteps: async () => {},
    hasWriteAccess: async () => true,
    readCurrentUser: async () => ({ login: "bot" }),
    listReviewThreads: async () => input.threads?.() ?? [],
    listPrComments: async () => [],
    readLinkedIssues: async () => [],
    readHeadCi: async () => ({ outcome: "green", detail: "ok" }),
    advanceReviewedHead: async () => ({ kind: "unchanged" }),
    loadLatestCarry: async () => ({ findings: [], widen: false }),
    // Hermetic: no test in this helper's users reaches git to compare patches, so a non-ancestor head
    // keeps the full range it had before US-003.
    patchEquivalent: async () => false,
    writeJson: async () => {},
  };
}
