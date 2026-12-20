/**
 * US-005 (spec ci-final-head): the bot side of `workflow.ci.mode: "final"`. The bot fix ready pass
 * starts the head's final CI run (`runFinalCi`) instead of waiting for per-push checks, and posts
 * the one comment a started run earns; the bot review and the bot fix gate baseline read that same
 * final run through `readHeadCi`.
 *
 * The final run is the last blocker: `runBotFix` already evaluates every other readiness condition
 * before its CI wait, so this module only branches at the existing call — no new ordering. Every
 * forge call goes through `_ciFinalReadyDeps` (the run, the comment, the logger), so a test stubs
 * the final CI without touching a real forge.
 */
import { errorMessage } from "@nathapp/nax-agent/internal";
import { resolveWorkflowConfig, type WorkflowCiConfig, type WorkflowConfig } from "@/config";
import { type ForgeDeps, type ForgeKind, type PrRef, postPrComment } from "@/forge";
import { getSafeLogger } from "@/logger";
import { type FinalCiOutcome, runFinalCi } from "../workflow/ci-final";
import type { CiWaitResult } from "../workflow/ci-wait";

/** How many characters of the head the final-run comment names it by. */
const SHORT_HEAD = 12;

/** The head CI read's target without the mode: what both the bot review and the gate baseline read. */
export interface HeadCiBaseInput {
  readonly forge: ForgeKind;
  readonly url: string;
  readonly repoRoot: string;
  readonly headSha: string;
}

/**
 * US-005: with `workflow.ci.mode: "final"` a caller adds the PR ref and the dispatch workflow to
 * read the head's final run; in per-push mode neither part is present and `readHeadCi` is unchanged.
 */
export type HeadCiFinalPart =
  | { readonly ciMode?: undefined; readonly ref?: undefined; readonly workflow?: undefined }
  | { readonly ciMode: "final"; readonly ref: PrRef; readonly workflow?: string };

/** What `readHeadCi` accepts: today's per-push read, plus the optional final-mode part. */
export type HeadCiInput = HeadCiBaseInput & HeadCiFinalPart;

/** What the bot fix ready pass hands the final CI run: the exact head, its branch and the config. */
export interface FinalReadyCiInput {
  readonly config: { readonly workflow?: WorkflowConfig } | undefined;
  readonly forge: ForgeDeps;
  readonly ref: PrRef;
  readonly repoRoot: string;
  /** The pushed head or the reviewed head — the exact commit the run must test. */
  readonly head: string;
  /** The PR branch the run is dispatched on. */
  readonly branch: string;
  readonly signal?: AbortSignal;
}

export const _ciFinalReadyDeps = {
  runFinalCi,
  postPrComment,
  getLogger: getSafeLogger,
};

/** The configured final CI block, or undefined in per-push mode (an absent `ci` reads as per-push). */
function finalCiConfig(config: { readonly workflow?: WorkflowConfig } | undefined): WorkflowCiConfig | undefined {
  const ci = resolveWorkflowConfig(config).ci;
  return ci?.mode === "final" ? ci : undefined;
}

/** True when this config's `workflow.ci.mode` is `final`; absent reads as the `per-push` default. */
export function isFinalCiMode(config: { readonly workflow?: WorkflowConfig } | undefined): boolean {
  return finalCiConfig(config) !== undefined;
}

/**
 * The input `readHeadCi` takes for a caller at `ref`: `base` unchanged in per-push mode, and `base`
 * plus the final-mode part (`ciMode`, the PR ref and the configured workflow) in final mode. One
 * helper so every caller names the mode part the same way and a per-push call keeps today's shape.
 */
export function headCiInput(
  config: { readonly workflow?: WorkflowConfig } | undefined,
  ref: PrRef,
  base: HeadCiBaseInput,
): HeadCiInput {
  const ci = finalCiConfig(config);
  if (ci === undefined) return base;
  return {
    ...base,
    ciMode: "final",
    ref,
    ...(ci.dispatchWorkflow === undefined ? {} : { workflow: ci.dispatchWorkflow }),
  };
}

/** `nax final CI run on <head-12>: <outcome> - <url>` — the one comment a started run earns. */
function finalRunComment(head: string, outcome: string, url: string): string {
  return `nax final CI run on ${head.slice(0, SHORT_HEAD)}: ${outcome} - ${url}`;
}

/**
 * Post the one comment of a final run that started and reached a verdict, if any. Nothing about
 * readiness depends on it: a comment the forge refuses is a `warn` line alone.
 */
async function announceFinalRun(input: FinalReadyCiInput, out: FinalCiOutcome): Promise<void> {
  if (!out.started) return;
  const outcome = out.result.outcome;
  if (outcome !== "green" && outcome !== "failed") return;
  const url = out.run?.url;
  if (url === undefined || url === "") return;
  try {
    await _ciFinalReadyDeps.postPrComment(
      input.ref,
      finalRunComment(input.head, outcome, url),
      input.forge,
      input.repoRoot,
    );
  } catch (err) {
    _ciFinalReadyDeps.getLogger()?.warn("bot-fix", "Could not post the final CI run comment", {
      pr: input.ref.number,
      error: errorMessage(err),
    });
  }
}

/**
 * The bot fix ready pass's CI wait in `final` mode: run (or reuse) the final run on `head` and
 * report its verdict, posting the one comment a started run earns. The timeouts come from
 * `workflow.timeouts`, as the per-push wait's do.
 */
export async function waitForFinalCi(input: FinalReadyCiInput): Promise<CiWaitResult> {
  const workflow = resolveWorkflowConfig(input.config);
  const out = await _ciFinalReadyDeps.runFinalCi({
    ref: input.ref,
    head: input.head,
    cwd: input.repoRoot,
    branch: input.branch,
    timeoutMs: workflow.timeouts.ciWaitMs,
    pollMs: workflow.timeouts.ciPollMs,
    ...(workflow.ci?.dispatchWorkflow === undefined ? {} : { workflow: workflow.ci.dispatchWorkflow }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  await announceFinalRun(input, out);
  return out.result;
}
