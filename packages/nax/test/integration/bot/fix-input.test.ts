import { afterEach, describe, expect, mock, test } from "bun:test";
import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { cleanupTempDir, makeMockCallContext, makeNaxConfig, makeScriptedCallOp, makeTempDir } from "@test/helpers";
import * as bot from "@/bot";
import { buildSetupHint } from "@/bot/fix-setup";
import { canonicalChecks, withRanSteps } from "@/bot/install";
import { resolveWorkflowConfig } from "@/config";
import { NaxError } from "@/errors";
import type { runPreRunSteps } from "@/execution/lifecycle/pre-run-steps";
import type { PrRef } from "@/forge";
import { workflowBranchFixOp } from "@/operations";
import * as workflow from "@/workflow";
import { _workflowDeps } from "@/workflow/step-context";

const original = { ..._workflowDeps };
const dirs: string[] = [];
/** The PR every artifact in this file belongs to; the loader matches the whole reference (B4). */
const REF: PrRef = { forge: "github", host: "github.com", repo: "o/r", number: 42 };
afterEach(async () => {
  Object.assign(_workflowDeps, original);
  await Promise.all(dirs.splice(0).map(cleanupTempDir));
});
function temp(): string {
  const dir = makeTempDir("fix-input-");
  dirs.push(dir);
  return dir;
}
function artifact(headSha: string, trusted = true): bot.BotReviewArtifact {
  return {
    version: 1,
    pr: REF,
    headSha,
    trusted,
    intent: "pass",
    quality: "approved",
    agreed: [],
  };
}
async function writeReview(dir: string, run: string, content: unknown, time: number): Promise<void> {
  const path = join(dir, "bot", "pr-42", run, "bot-review.json");
  await Bun.write(path, typeof content === "string" ? content : JSON.stringify(content));
  await utimes(path, time, time);
}

describe("loadLatestReview", () => {
  test.each([1, 2] as const)("US-007 AC-8/9 loads exact-head version %i with fields intact", async (version) => {
    const dir = temp();
    const review = { ...artifact("h1"), version, ...(version === 2 ? { checks: null, events: [] } : {}) };
    await writeReview(dir, "only", review, 100);
    expect(await bot.loadLatestReview(dir, REF, "h1")).toEqual(review);
    expect(await bot.loadLatestReview(dir, REF, "other")).toBeNull();
  });
  test("AC-1 returns the newest exact-head artifact regardless of trusted", async () => {
    const dir = temp();
    await writeReview(dir, "old", artifact("h1"), 100);
    await writeReview(dir, "new", artifact("h1", false), 200);
    expect(await bot.loadLatestReview(dir, REF, "h1")).toEqual(artifact("h1", false));
  });
  test("AC-2 ignores newer mismatched heads", async () => {
    const dir = temp();
    await writeReview(dir, "old", artifact("h1"), 100);
    await writeReview(dir, "new", artifact("h0"), 200);
    expect(await bot.loadLatestReview(dir, REF, "h1")).toEqual(artifact("h1"));
  });
  test.each([
    ["AC-3 malformed JSON", "{bad"],
    ["AC-4 missing version", { headSha: "h1" }],
    ["US-007 AC-10 unsupported version", { version: 4, headSha: "h1" }],
    ["null JSON", "null"],
  ])("ignores %s", async (_label, content) => {
    const dir = temp();
    await writeReview(dir, "only", content, 100);
    expect(await bot.loadLatestReview(dir, REF, "h1")).toBeNull();
  });
  test("AC-5 returns null without the PR directory", async () => {
    expect(await bot.loadLatestReview(temp(), REF, "h1")).toBeNull();
  });
  test("B4 refuses an artifact another repository at the same number and head wrote", async () => {
    const dir = temp();
    const foreign: bot.BotReviewArtifact = {
      ...artifact("h1"),
      pr: { ...REF, repo: "other/repo" },
    };
    await writeReview(dir, "only", foreign, 100);
    expect(await bot.loadLatestReview(dir, REF, "h1")).toBeNull();
    // The artifact of this PR, older, is still the one it loads.
    await writeReview(dir, "mine", artifact("h1"), 50);
    expect(await bot.loadLatestReview(dir, REF, "h1")).toEqual(artifact("h1"));
  });
  test("B4 refuses an artifact that records no reference at all", async () => {
    const dir = temp();
    const anonymous = { version: 1, headSha: "h1", agreed: [] };
    await writeReview(dir, "only", anonymous, 100);
    expect(await bot.loadLatestReview(dir, REF, "h1")).toBeNull();
  });
  test("B3 skips an artifact whose agreed list is not a list", async () => {
    const dir = temp();
    await writeReview(dir, "broken", { ...artifact("h1"), agreed: "leak" }, 200);
    await writeReview(dir, "older", artifact("h1"), 100);
    // The unreadable artifact is skipped, not read as a review that found nothing.
    expect(await bot.loadLatestReview(dir, REF, "h1")).toEqual(artifact("h1"));
    const only = temp();
    await writeReview(only, "broken", { ...artifact("h1"), agreed: "leak" }, 200);
    expect(await bot.loadLatestReview(only, REF, "h1")).toBeNull();
  });
  // B3: what a review persists after a fallback is the *derivation*, not the command that happened to
  // run. The candidate list is the only record of what else is worth trying, so dropping it left the next
  // `nax bot fix` running one command and failing with a working candidate still behind it.
  test("B3 round-trips the candidate set so the next fix reaches the candidate behind the fallback", async () => {
    const dir = temp();
    const primary = { command: "bun install --frozen-lockfile", timeoutSeconds: 600 };
    const second = { command: "npm ci", timeoutSeconds: 600 };
    const third = { command: "pnpm install --frozen-lockfile", timeoutSeconds: 600 };
    const resolved: bot.BotChecks = {
      source: "detected",
      gates: [],
      preRun: [primary],
      install: { lockfile: "bun.lock", reason: "lockfile-order", fallbacks: [second, third] },
    };
    // Exactly what `prepareReviewChecks` resolves, and what the post node persists after `second` ran.
    const persisted = canonicalChecks(withRanSteps(resolved, [second]));
    await writeReview(dir, "only", { ...artifact("h1"), version: 3, checks: persisted }, 100);
    const loaded = await bot.loadLatestReview(dir, REF, "h1");
    const checks = loaded?.checks;
    if (checks == null) throw new Error("expected the review's saved checks");
    // What the earlier run happened to run is not persisted as the next run's starting point.
    expect(checks).not.toHaveProperty("ranInstall");
    expect(checks.preRun).toEqual([primary]);
    // The next fix retries the derivation and still reaches the candidate nobody tried yet.
    const failing = mock<typeof runPreRunSteps>(async ({ steps }) => {
      const failed = steps.find(({ command }) => command === primary.command || command === second.command);
      if (failed !== undefined)
        throw new NaxError("[bot] install failed", "PRE_RUN_FAILED", { stage: "bot", command: failed.command });
    });
    expect(await bot.runBotInstall(checks, dir, failing)).toEqual({ ran: [third] });
    expect(failing).toHaveBeenCalledTimes(3);
    // A setup failure is explained by the derivation that produced it, which is still the one persisted.
    const hint = buildSetupHint({
      checks,
      error: new NaxError("[bot] install failed", "PRE_RUN_FAILED", { stage: "bot", command: primary.command }),
      pr: 42,
    });
    expect(hint).toContain("bun.lock");
    expect(hint).toContain("Set execution.preRun in the base branch's .nax/config.json");
  });
  test("saved-checks round trip keeps a command list with blank entries and the strip list", async () => {
    const dir = temp();
    const review: bot.BotReviewArtifact = {
      ...artifact("h1"),
      version: 2,
      checks: {
        source: "config",
        gates: [{ name: "test", command: ["bun run test", ""], stripEnvVars: ["EXAMPLE_TOKEN"] }],
        preRun: [],
      },
      events: [],
    };
    await writeReview(dir, "only", review, 100);
    expect(await bot.loadLatestReview(dir, REF, "h1")).toEqual(review);
  });
  test.each([
    ["all entries blank", ["", " "]],
    ["empty list", [] as string[]],
  ])("saved-checks round trip rejects a command list with %s", async (_label, command) => {
    const dir = temp();
    await writeReview(
      dir,
      "only",
      {
        ...artifact("h1"),
        version: 2,
        checks: { source: "config", gates: [{ name: "test", command }], preRun: [] },
        events: [],
      },
      100,
    );
    expect(await bot.loadLatestReview(dir, REF, "h1")).toBeNull();
  });
});

describe("runBranchFix model forwarding", () => {
  test.each([true, false])("AC-13/14 includes model only when supplied: %s", async (supplied) => {
    const dir = temp();
    const config = makeNaxConfig();
    const ctx: workflow.BranchStepContext = {
      callCtx: makeMockCallContext(),
      config,
      workflow: resolveWorkflowConfig(config),
      feature: "bot-pr-42",
      projectDir: dir,
      runDir: dir,
      reportPath: join(dir, "report.md"),
      packageDirs: [],
      dryRun: false,
    };
    _workflowDeps.git = async () => ({ exitCode: 0, stdout: "" });
    const seen: unknown[] = [];
    _workflowDeps.callOp = makeScriptedCallOp((op, input) => {
      expect(op).toBe(workflowBranchFixOp);
      seen.push(input);
      return { status: "DONE", commits: [], testSummary: "pass", interrupted: false };
    });
    await workflow.runBranchFix(ctx, { findings: [], ...(supplied ? { model: "fast" as const } : {}) });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ timeoutMs: ctx.workflow.timeouts.fixMs, reportPath: ctx.reportPath });
    if (supplied) expect(seen[0]).toHaveProperty("model", "fast");
    else expect(seen[0]).not.toHaveProperty("model");
  });
});
