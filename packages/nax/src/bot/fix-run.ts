/** Repo-scoped trusted, exact-head fix orchestration with optional saved-commit reuse. */
import { join } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { resolveDefaultAgent } from "@/agents";
import type { ConfiguredModel } from "@/config";
import { NaxError } from "@/errors";
import { hasNaxWorkflowMarker, ownComments } from "@/forge";
import type { InteractionChain } from "@/interaction";
import { getLogger } from "@/logger";
import { defineStepGraph, runStepGraph, type StepGraph } from "@/step-graph";
// Import lifecycle/workflow leaves, never their orchestration barrels.
import { runPreRunSteps } from "../execution/lifecycle/pre-run-steps";
import { withCurrentStripEnvVars } from "../finish/gates/quality";
import { botRunDir } from "../workflow/paths";
import { withChainRulings } from "./chain-advise";
import { initBotInteractionChain } from "./chat-asks";
import { checkLocalCommits } from "./checkout-in-place";
import { type BotChecks, buildStripEnvVars, resolveBotChecks, reviewBuildSteps } from "./checks";
import { botCostEnv } from "./cost";
import { withCarriedFixFindings } from "./fix-carried";
import { checkPushAccess, loadLatestReview } from "./fix-input";
import { readyStep, replyStep, reportStep } from "./fix-report";
import { buildSetupHint, failedCommand, resolveFixChecks, retrySavedInstall, savedFixChecks } from "./fix-setup";
import {
  type BotFixEnv,
  type BotFixState,
  type BotFixStep,
  checkStep,
  fixStep,
  gatesStep,
  pushStep,
} from "./fix-steps";
import { botGit } from "./git";
import { runBotInstall, withRanSteps } from "./install";
import { commitInPlaceAppend, ledgerStep } from "./ledger-carry";
import { type BotLog, openBotLog } from "./log";
import { checkBotModelOverride } from "./models";
import { repairStep } from "./repair-step";
import { _botReviewDeps } from "./review-run";
import { rulingModelReader } from "./ruling-reader";
import { recordPrRulings } from "./rulings";
import { clearSavedFix, persistSavedFix, readSavedFix, reuseSavedFix, saveFix } from "./saved-fix";
import { basePinScope } from "./session-pin";

export const _botFixDeps = {
  basePinScope,
  initInteractionChain: _botReviewDeps.initInteractionChain,
  gitToplevel: _botReviewDeps.gitToplevel,
  ensureProjectTrusted: _botReviewDeps.ensureProjectTrusted,
  forge: _botReviewDeps.forge,
  resolvePrRef: _botReviewDeps.resolvePrRef,
  readPrInfo: _botReviewDeps.readPrInfo,
  classifyPrTrust: _botReviewDeps.classifyPrTrust,
  preparePrCheckout: _botReviewDeps.preparePrCheckout,
  prepareInPlaceCheckout: _botReviewDeps.prepareInPlaceCheckout,
  runGit: botGit,
  loadBotConfig: _botReviewDeps.loadBotConfig,
  createRuntime: _botReviewDeps.createRuntime,
  setupBotRuntime: _botReviewDeps.setupBotRuntime,
  openBotLog,
  buildPrStepContext: _botReviewDeps.buildPrStepContext,
  readCurrentUser: _botReviewDeps.readCurrentUser,
  listReviewThreads: _botReviewDeps.listReviewThreads,
  listPrComments: _botReviewDeps.listPrComments,
  randomSuffix: _botReviewDeps.randomSuffix,
  writeJson: _botReviewDeps.writeJson,
  fileExists: (path: string): Promise<boolean> => Bun.file(path).exists(),
  copyFile: async (from: string, to: string): Promise<void> => {
    await Bun.write(to, Bun.file(from));
  },
  loadLatestReview,
  withChainRulings,
  savedFix: { read: readSavedFix, save: saveFix, clear: clearSavedFix },
  resolveBotChecks,
  checkPushAccess,
  runPreRunSteps,
  recordPrRulings,
  fixStep,
  repairStep,
  checkStep,
  gatesStep,
  ledgerStep,
  pushStep,
  replyStep,
  readyStep,
  reportStep,
};

export const BOT_FIX_DETECTED_REFUSAL =
  "the base branch has no nax config and no AGENTS.md or CLAUDE.md checks; run nax setup, or pass --trust to run the package scripts nax detected";

export interface BotFixInput {
  readonly chatAsksDir?: string;
  readonly chatAskSecret?: Uint8Array;
  readonly trust?: boolean;
  readonly inPlace?: boolean;
  readonly readyOnly?: boolean;
  readonly fresh?: boolean;
  readonly costLimitUsd?: number;
  /** The reason `nax bot fix --waive-starved` already validated (US-007). */
  readonly waiveStarved?: string;
  readonly dir: string;
  readonly pr: number;
  readonly profiles: readonly string[];
  readonly model?: ConfiguredModel;
  readonly interactive: boolean;
}
export type BotFixResult = { readonly logPath?: string } & (
  | { readonly outcome: "refused"; readonly reason: string }
  | (BotFixState & {
      readonly outcome: NonNullable<BotFixState["outcome"]>;
      readonly spentUsd?: number;
      readonly limitUsd?: number;
    })
);

export const BOT_FIX_GRAPH: StepGraph<BotFixState, BotFixEnv, BotFixStep> = defineStepGraph({
  start: "fix",
  end: ["done"],
  costStopProduces: ["outcome", "costSpentUsd", "costLimitUsd"],
  costStop: async (node, _state, env) =>
    node === "fix" || node === "repair"
      ? {
          patch: { outcome: "cost-limit", costSpentUsd: env.cost.spentUsd(), costLimitUsd: env.cost.limitUsd },
          to: "report",
        }
      : undefined,
  nodes: {
    fix: {
      kind: "agent",
      commits: true,
      produces: ["agreedCount", "outcome", "followUps", "fixFailure", "fixDirty", "fixSha"],
      exits: ["nothing", "ran"],
      transitions: [
        { on: "nothing", to: "ledger" },
        { on: "ran", to: "check" },
      ],
      run: (env, state) => _botFixDeps.fixStep(env, state),
    },
    repair: {
      kind: "agent",
      commits: true,
      produces: [
        "gateRepairRounds",
        "repairMode",
        "outcome",
        "fixFailure",
        "fixDirty",
        "fixSha",
        "prepareTreeUnreadable",
      ],
      exits: ["ran", "out-of-scope"],
      transitions: [
        { on: "ran", to: "check" },
        { on: "out-of-scope", to: "report" },
      ],
      run: (env, state) => _botFixDeps.repairStep(env, state),
    },
    check: {
      kind: "git",
      produces: ["changed", "protectedFiles", "outcome", "recoveryPath"],
      exits: ["no-change", "fix-failed", "protected", "changed", "dirty"],
      transitions: [{ on: "changed", to: "gates" }, { to: "report" }],
      run: (env, state) => _botFixDeps.checkStep(env, state),
    },
    gates: {
      kind: "gate",
      produces: [
        "outcome",
        "failingGates",
        "baselineFailing",
        "ciOutcome",
        "recoveryPath",
        "fixSha",
        "gateTails",
        "repairSkippedForCost",
      ],
      exits: ["no-gates", "failed", "passed", "dirty", "repair"],
      transitions: [{ on: "passed", to: "ledger" }, { on: "repair", to: "repair" }, { to: "report" }],
      run: (env, state) => _botFixDeps.gatesStep(env, state),
    },
    ledger: {
      kind: "git",
      produces: ["ledgerCarried"],
      exits: ["push", "skip"],
      transitions: [
        { on: "push", to: "push" },
        { on: "skip", to: "ready" },
      ],
      run: (env, state) => _botFixDeps.ledgerStep(env, state),
    },
    push: {
      kind: "git",
      produces: ["pushedSha", "outcome", "recoveryPath"],
      exits: ["rejected", "pushed", "dirty"],
      transitions: [{ on: "pushed", to: "reply" }, { to: "report" }],
      run: (env, state) => _botFixDeps.pushStep(env, state),
    },
    reply: {
      kind: "forge",
      needs: ["pushedSha"],
      produces: ["replied", "resolved"],
      exits: ["ready"],
      transitions: [{ to: "ready" }],
      run: (env, state) => _botFixDeps.replyStep(env, state),
    },
    ready: {
      kind: "forge",
      produces: ["markedReady", "readyHeld", "ciWaived"],
      exits: ["report"],
      transitions: [{ to: "done", when: (state) => state.readyOnly === true }, { to: "report" }],
      run: (env, state) => _botFixDeps.readyStep(env, state),
    },
    report: {
      kind: "forge",
      needs: ["outcome"],
      produces: [],
      exits: ["done"],
      transitions: [{ to: "done" }],
      run: (env, state) => _botFixDeps.reportStep(env, state),
    },
  },
});

type PreparedFix = Pick<BotFixEnv, "repoRoot" | "ref" | "info" | "checkout">;

async function triage(
  prepared: PreparedFix,
): Promise<
  Pick<BotFixEnv, "user" | "threads" | "own"> & { comments: Awaited<ReturnType<typeof _botFixDeps.listPrComments>> }
> {
  const deps = _botFixDeps;
  const { ref, repoRoot } = prepared;
  const [user, threads, comments] = await Promise.all([
    deps.readCurrentUser(ref, deps.forge, repoRoot),
    deps.listReviewThreads(ref, deps.forge, repoRoot),
    deps.listPrComments(ref, deps.forge, repoRoot),
  ]);
  const own = [
    ...threads.flatMap((thread) => ownComments(thread.comments, user.login, thread.id)),
    ...ownComments(comments, user.login),
  ];
  return { user, threads, own, comments };
}

async function recordFixRulings(
  env: BotFixEnv,
  comments: Awaited<ReturnType<typeof _botFixDeps.listPrComments>>,
): Promise<void> {
  if (!hasNaxWorkflowMarker(env.info.body)) return;
  try {
    await _botFixDeps.recordPrRulings({
      ref: env.ref,
      info: env.info,
      login: env.user.login,
      threads: env.threads,
      comments,
      deps: env.forge,
      cwd: env.repoRoot,
      readModel: rulingModelReader(env.ctx, env.config),
    });
  } catch (error) {
    getLogger()?.warn("bot-fix", "Could not record PR rulings", { pr: env.ref.number, error: errorMessage(error) });
  }
}

/**
 * US-003: a fresh checkout is built after its install, so the checks the fix runs can import the
 * workspace packages a build produces. A build that stops with `PRE_RUN_FAILED` is a warning — the
 * fix still runs, and its own gates report the checkout's real state. Anything else (a spawn failure,
 * an unrelated error) propagates rather than reading as a setup warning.
 */
async function runFixBuild(env: BotFixEnv): Promise<void> {
  const steps = reviewBuildSteps(env.checks);
  if (steps.length === 0) return;
  try {
    await _botFixDeps.runPreRunSteps({
      steps,
      workdir: env.checkout.worktree,
      stripEnvVars: withCurrentStripEnvVars({ stripEnvVars: buildStripEnvVars(env.checks) }, env.config).stripEnvVars,
    });
  } catch (error) {
    if (!(error instanceof NaxError) || error.code !== "PRE_RUN_FAILED") throw error;
    const command = typeof error.context?.command === "string" ? error.context.command : "unknown";
    getLogger()?.warn("bot-fix", "Fix build step failed", {
      pr: env.ref.number,
      command,
      error: errorMessage(error),
    });
  }
}

interface FixSetup {
  /** The state to start the graph from; absent when the setup succeeded. */
  readonly failed?: BotFixState;
  /** The checks the graph runs with — the install that actually ran. */
  readonly checks: BotChecks;
}

function setupFailedState(setupFailed: string, setupHint?: string): BotFixState {
  return {
    step: "report",
    timings: {},
    outcome: "setup-failed",
    setupFailed,
    ...(setupHint === undefined ? {} : { setupHint }),
  };
}

/** The `--in-place` checkout must be as clean after the install as before it. */
async function inPlaceDirty(env: BotFixEnv): Promise<boolean> {
  const { worktree } = env.checkout;
  const status = await _botFixDeps.runGit(["status", "--porcelain", "--untracked-files=all"], worktree);
  return status.exitCode !== 0 || status.stdout !== "";
}

/**
 * What runs once an install succeeded: the `--in-place` cleanliness check, or the fresh checkout's
 * build. The install that ran is the one the fix reports (US-001).
 */
async function afterInstall(env: BotFixEnv, checks: BotChecks): Promise<FixSetup> {
  if (!env.checkout.inPlace) {
    await runFixBuild({ ...env, checks });
    return { checks };
  }
  if (!(await inPlaceDirty(env))) return { checks };
  // No hint: the install did not fail, the tree it left is what failed.
  return { failed: setupFailedState("in-place checkout not clean after setup"), checks: env.checks };
}

/** US-002: a setup failure explains what the install was derived from and how to choose another. */
function failedSetup(env: BotFixEnv, checks: BotChecks, failure: NaxError): FixSetup {
  const command = failedCommand(failure, checks);
  getLogger()?.warn("bot-fix", "Fix setup failed", { pr: env.ref.number, command, error: errorMessage(failure) });
  return {
    failed: setupFailedState(command, buildSetupHint({ checks, error: failure, pr: env.ref.number })),
    // A failed setup keeps the checks it resolved: nothing derived from a fallback ran.
    checks: env.checks,
  };
}

/**
 * US-001: the derived install, then the build. A `PRE_RUN_FAILED` setup fails the run as before; a
 * successful one reports the install that ran, which may be a frozen-lockfile fallback.
 *
 * US-002: a failed install of *saved* checks gets one retry with the install the current base tip
 * resolves — a saved review can name an install the base has since replaced.
 */
async function fixSetup(env: BotFixEnv): Promise<FixSetup> {
  try {
    const { ran } = await runBotInstall(env.checks, env.checkout.worktree, _botFixDeps.runPreRunSteps);
    return await afterInstall(env, withRanSteps(env.checks, ran));
  } catch (error) {
    if (!(error instanceof NaxError) || error.code !== "PRE_RUN_FAILED") throw error;
    const retried = await retrySavedInstall({ env, deps: _botFixDeps });
    if (retried.kind === "none") return failedSetup(env, env.checks, error);
    if (retried.kind === "failed") return failedSetup(env, retried.checks, retried.error);
    return afterInstall(env, retried.checks);
  }
}

async function initialFixState(
  env: BotFixEnv,
  outputDir: string,
  input: BotFixInput,
): Promise<{ state: BotFixState; checks: BotChecks }> {
  if (input.readyOnly)
    return { state: { step: "ready", timings: {}, readyOnly: true, outcome: "ready-pass" }, checks: env.checks };
  const initial: BotFixState = env.checkout.inPlace
    ? { step: "fix", timings: {} }
    : await reuseSavedFix({ env, outputDir, fresh: input.fresh, savedFix: _botFixDeps.savedFix });
  const setup = await fixSetup(env);
  return { state: setup.failed ?? initial, checks: setup.checks };
}

async function executeFix(
  prepared: BotFixEnv,
  runtime: ReturnType<typeof _botFixDeps.createRuntime>,
  input: BotFixInput,
): Promise<BotFixResult> {
  let env = prepared;
  if (prepared.checkout.inPlace && prepared.advisorLedger) {
    if (!(await commitInPlaceAppend(prepared, prepared.advisorLedger))) {
      return {
        outcome: "refused",
        reason: "Advisor ledger persistence pending; inspect and commit the ledger before retrying.",
      };
    }
    // Only ledger-only local commits may advance the baseline for the fixer's protected-path check.
    const startHead = await checkLocalCommits(
      prepared.checkout.worktree,
      prepared.checkout.startHead ?? prepared.info.headSha,
    );
    env = { ...prepared, checkout: { ...prepared.checkout, startHead } };
  }
  const { state: initial, checks } = await initialFixState(env, runtime.outputDir, input);
  const stateDir = botRunDir(runtime.outputDir, env.ref.number, runtime.runId);
  const state = await runStepGraph(
    BOT_FIX_GRAPH,
    { ...env, checks },
    initial,
    { persist: (value) => _botFixDeps.writeJson(join(stateDir, "bot-state.json"), value) },
    {
      aborted: () => runtime.signal.aborted,
      now: () => Date.now(),
      costExceeded: () => env.cost.spentUsd() >= env.cost.limitUsd,
    },
  );
  if (!state.outcome)
    throw new NaxError("[bot-fix] Missing graph outcome", "BOT_FIX_OUTCOME_MISSING", { stage: "bot-fix" });
  return { ...state, outcome: state.outcome, spentUsd: env.cost.spentUsd(), limitUsd: env.cost.limitUsd };
}

const SHORT_SHA_LENGTH = 7;

async function fixChecks(
  env: Pick<BotFixEnv, "repoRoot" | "checkout" | "config" | "ctx" | "review">,
): Promise<BotChecks> {
  // Saved checks belong to this reviewed head, even if the base has since moved.
  const saved = savedFixChecks(env.review);
  if (saved !== undefined) return saved;
  return resolveFixChecks(env, _botFixDeps);
}

function finishFix(result: BotFixResult, log: BotLog): BotFixResult {
  getLogger().info("bot", "Bot fix finished", {
    outcome: result.outcome,
    ...(result.outcome === "refused" ? { reason: result.reason } : {}),
  });
  return log.path === undefined ? result : { ...result, logPath: log.path };
}

async function preserveFixReport(reportPath: string, stateDir: string): Promise<void> {
  try {
    if (!(await _botFixDeps.fileExists(reportPath))) return;
    await _botFixDeps.copyFile(reportPath, join(stateDir, "fix-report.md"));
  } catch (error) {
    getLogger()?.warn("bot-fix", "Could not preserve fix session report", {
      reportPath,
      stateDir,
      error: errorMessage(error),
    });
  }
}

async function fixCheckout(input: BotFixInput, prepared: PreparedFix): Promise<BotFixResult> {
  const deps = _botFixDeps;
  const { repoRoot, ref, info, checkout } = prepared;
  const config = await deps.loadBotConfig({ snapshotDir: checkout.snapshotDir, profiles: input.profiles });
  // US-003 (#2999): the tiers live in the config read from the base snapshot, so the override is
  // checked here — before the runtime, the run log and every install/build step exist.
  const modelRefusal = checkBotModelOverride(config, input.model);
  if (modelRefusal !== undefined) return { outcome: "refused", reason: modelRefusal };
  const runtime = deps.createRuntime(config, repoRoot, { featureName: `bot-pr-${ref.number}` });
  const stateDir = botRunDir(runtime.outputDir, ref.number, runtime.runId);
  let interactionChain: InteractionChain | null = null;
  let log: BotLog | undefined;
  let context: Awaited<ReturnType<typeof deps.buildPrStepContext>> | undefined;
  try {
    log = deps.openBotLog(join(stateDir, "bot.jsonl"));
    await deps.setupBotRuntime(runtime, config, checkout.worktree);
    getLogger().info("bot", "Bot fix started", { pr: ref.number, headSha: info.headSha });
    interactionChain = await initBotInteractionChain({ input, config, init: deps.initInteractionChain });
    context = await deps.buildPrStepContext({
      ...(interactionChain ? { interactionChain } : {}),
      runtime,
      config,
      repoRoot: checkout.worktree,
      agentName: resolveDefaultAgent(config),
      pr: { forge: ref.forge, number: ref.number, base: checkout.mergeBase, head: info.headSha },
    });
    const review = await deps.loadLatestReview(runtime.outputDir, ref, info.headSha);
    if (!review)
      return finishFix(
        {
          outcome: "refused",
          reason: `no nax bot review of head ${info.headSha.slice(0, SHORT_SHA_LENGTH)}; run nax bot review ${ref.number} first`,
        },
        log,
      );
    // A conversation-only review reads no code; the head's readiness findings live in its code review.
    const codeReview = await deps.loadLatestReview(runtime.outputDir, ref, info.headSha, { codeOnly: true });
    if (!input.readyOnly) {
      const access = await deps.checkPushAccess(checkout.worktree, info.headRef);
      if (!access.ok)
        return finishFix({ outcome: "refused", reason: `cannot push to ${info.headRef}: ${access.reason}` }, log);
    }
    const checks = await fixChecks({ ...prepared, ctx: context.ctx, config, review });
    if (checks.source === "none")
      return finishFix(
        {
          outcome: "refused",
          reason:
            "no check commands found on the base branch; add quality.commands to .nax/config.json, or list the commands in AGENTS.md or CLAUDE.md, then merge it",
        },
        log,
      );
    if (checks.source === "detected" && input.trust !== true)
      return finishFix({ outcome: "refused", reason: BOT_FIX_DETECTED_REFUSAL }, log);
    const items = await triage(prepared);
    const env: BotFixEnv = {
      ...prepared,
      ...items,
      checks,
      ctx: {
        ...context.ctx,
        runGit: botGit,
        ...(checkout.inPlace ? {} : { sessionScope: deps.basePinScope(checkout.worktree, checkout.baseSha) }),
      },
      config,
      review,
      ...(codeReview === null ? {} : { codeReview }),
      model: input.model,
      forge: deps.forge,
      cost: botCostEnv(config, runtime, input.costLimitUsd),
      ...(input.waiveStarved === undefined ? {} : { waiveStarved: input.waiveStarved }),
    };
    await recordFixRulings(env, items.comments);
    try {
      const fixEnv = input.readyOnly ? env : await deps.withChainRulings(await withCarriedFixFindings(env));
      const result = await executeFix(fixEnv, runtime, input);
      if (!checkout.inPlace && !input.readyOnly && result.outcome !== "refused")
        await persistSavedFix({ env: fixEnv, state: result, outputDir: runtime.outputDir, savedFix: deps.savedFix });
      return finishFix(result, log);
    } finally {
      await preserveFixReport(env.ctx.reportPath, stateDir);
    }
  } finally {
    try {
      try {
        await context?.dispose();
      } finally {
        await interactionChain?.destroy();
      }
    } finally {
      try {
        await log?.close();
      } finally {
        await runtime.close();
      }
    }
  }
}

export async function runBotFix(input: BotFixInput): Promise<BotFixResult> {
  const deps = _botFixDeps;
  const repoRoot = await deps.gitToplevel(input.dir);
  await deps.ensureProjectTrusted(repoRoot, { interactive: input.interactive });
  const ref = await deps.resolvePrRef(input.pr, deps.forge, repoRoot);
  const info = await deps.readPrInfo(ref, deps.forge, repoRoot);
  if (info.state !== "open") return { outcome: "refused", reason: `PR #${ref.number} is ${info.state}` };
  if (info.crossRepo)
    return { outcome: "refused", reason: "head branch is in another repository; nax bot fix cannot push to it" };
  const trust = await deps.classifyPrTrust(ref, info, deps.forge, repoRoot);
  if (!trust.trusted) return { outcome: "refused", reason: `untrusted PR: ${trust.reasons.join("; ")}` };
  const prepare = input.inPlace ? deps.prepareInPlaceCheckout : deps.preparePrCheckout;
  const checkout = await prepare({
    repoRoot,
    ref,
    info,
    suffix: deps.randomSuffix(),
    pinBaseFiles: false,
  });
  try {
    return await fixCheckout(input, { repoRoot, ref, info, checkout });
  } finally {
    await checkout.dispose();
  }
}
