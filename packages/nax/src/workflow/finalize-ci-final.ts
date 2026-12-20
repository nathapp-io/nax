/**
 * The final-mode branch of `publish` (spec ci-final-head, US-004): in `workflow.ci.mode: "final"`,
 * CI runs once, on the head that is about to be marked ready. It is the last blocker, so the run
 * starts only when no deterministic reason keeps the PR a draft and the advisor approved; otherwise
 * publish reads no CI at all and reports `deferred`, which keeps the PR a draft as every non-green
 * state does.
 *
 * The PR the run belongs to is the draft PR the publish just opened: its number comes from the
 * draft URL and its forge ref from `resolvePrRef`, exactly as the same-head re-run resolves one
 * (`ci-same-head.ts`). Every forge call goes through `_featureDeps` — `runFinalCi`, `postPrComment`
 * and the shared `forge` deps — so no test touches a real forge.
 */
import { errorMessage } from "@nathapp/nax-agent/internal";
import { type PrRef, prNumberFromUrl, resolvePrRef } from "@/forge";
import { getSafeLogger } from "@/logger";
import type { FinalCiOutcome, FinalCiRun, FinalCiTarget } from "./ci-final";
import type { CiWaitResult } from "./ci-wait";
import type { FeatureContext } from "./feature-context";
import { _featureDeps } from "./feature-deps";
import { readHead } from "./git";
import type { ApprovalOutcome, CiFinalRecord } from "./types";

/** The run scope, first in every log line's data (the logger convention). */
const RUN_SCOPE = "_run";

/** How many characters of the pushed head every final-run message names it by. */
const SHORT_HEAD = 12;

/**
 * US-001 (ci-final-head): the detail a deferred CI carries — the same sentence `ciReason("deferred")`
 * falls back to, so the reason reads the same whether or not the detail rides along.
 */
const DEFERRED_CI_DETAIL = "the final CI run starts once nothing else keeps the PR a draft";

/** The final-mode answer when no CI run is started: `deferred`, which blocks readiness. */
const DEFERRED_CI: CiWaitResult = { outcome: "deferred", detail: DEFERRED_CI_DETAIL };

/** True when this run's `workflow.ci.mode` is `final`; an absent block reads as the `per-push` default. */
export function finalCiMode(fc: FeatureContext): boolean {
  return fc.workflow.ci?.mode === "final";
}

/** The CI outcome and the identity a final-mode publish reports for it. */
export interface FinalModeCi {
  readonly ci: CiWaitResult;
  readonly ciFinal: CiFinalRecord;
}

/** What a final-mode publish hands the final-run step. */
export interface FinalModeInput {
  readonly fc: FeatureContext;
  /** The draft PR's URL, when the forge returned one. */
  readonly draftUrl?: string;
  /** True when a deterministic reason already keeps the PR a draft (`plan.base` non-empty). */
  readonly blocked: boolean;
  readonly approval: ApprovalOutcome | null;
}

/** The record `publish` writes and `result.json` keeps: the workflow, plus the run when one was named. */
function ciFinalOf(workflow: string | undefined, run: FinalCiRun | undefined): CiFinalRecord {
  return { ...(workflow === undefined ? {} : { workflow }), ...(run === undefined ? {} : { run }) };
}

/** A deferred answer with no CI read: the run starts once nothing else keeps the PR a draft. */
function deferred(workflow: string | undefined): FinalModeCi {
  return { ci: DEFERRED_CI, ciFinal: ciFinalOf(workflow, undefined) };
}

/** An `unavailable` answer whose reason is the detail, and no run to record. */
function unavailable(workflow: string | undefined, detail: string): FinalModeCi {
  return { ci: { outcome: "unavailable", detail }, ciFinal: ciFinalOf(workflow, undefined) };
}

/** The pushed HEAD, or the detail that says why it could not be read. */
async function pushedHead(fc: FeatureContext): Promise<{ readonly head: string } | { readonly detail: string }> {
  try {
    const head = await readHead(fc.projectDir);
    return head === "" ? { detail: "the pushed HEAD is empty" } : { head };
  } catch (err) {
    return { detail: `could not read the pushed HEAD: ${errorMessage(err)}` };
  }
}

/** The PR the draft URL names, or the detail that says why it cannot be resolved. */
async function draftRef(
  fc: FeatureContext,
  draftUrl: string | undefined,
): Promise<{ readonly ref: PrRef } | { readonly detail: string }> {
  if (draftUrl === undefined) return { detail: "the draft PR has no URL" };
  const number = prNumberFromUrl(draftUrl);
  if (number === null) return { detail: `the draft PR URL names no pull request: ${draftUrl}` };
  try {
    return { ref: await resolvePrRef(number, _featureDeps.forge, fc.projectDir) };
  } catch (err) {
    return { detail: `could not resolve the draft PR: ${errorMessage(err)}` };
  }
}

/** The run URL a final-run comment names, or undefined when the run has none to name. */
function runUrl(out: FinalCiOutcome): string | undefined {
  const url = out.run?.url;
  return url === undefined || url === "" ? undefined : url;
}

/** `nax final CI run on <head-12>: <outcome> - <url>` — the one comment a started run earns. */
function runComment(head: string, outcome: string, url: string): string {
  return `nax final CI run on ${head.slice(0, SHORT_HEAD)}: ${outcome} - ${url}`;
}

/**
 * Post the one PR comment of a final run that started and reached a verdict, if any. Nothing else
 * about the publish depends on it: a comment the forge refuses is a `warn` line alone.
 */
async function announceRun(fc: FeatureContext, target: FinalCiTarget, out: FinalCiOutcome): Promise<void> {
  if (!out.started) return;
  if (out.result.outcome !== "green" && out.result.outcome !== "failed") return;
  const url = runUrl(out);
  if (url === undefined) return;
  const body = runComment(target.head, out.result.outcome, url);
  try {
    await _featureDeps.postPrComment(target.ref, body, _featureDeps.forge, fc.projectDir);
  } catch (err) {
    getSafeLogger()?.warn("workflow", "Could not post the final CI run comment", {
      storyId: RUN_SCOPE,
      error: errorMessage(err),
    });
  }
}

/**
 * Run (or reuse) the one final CI run on the pushed head and report its verdict. A HEAD or PR that
 * cannot be resolved is `unavailable` — CI was never observed, so the PR stays a draft.
 */
async function runOnHead(
  fc: FeatureContext,
  workflow: string | undefined,
  draftUrl: string | undefined,
): Promise<FinalModeCi> {
  const head = await pushedHead(fc);
  if ("detail" in head) return unavailable(workflow, head.detail);
  const pr = await draftRef(fc, draftUrl);
  if ("detail" in pr) return unavailable(workflow, pr.detail);
  const target: FinalCiTarget = {
    ref: pr.ref,
    head: head.head,
    cwd: fc.projectDir,
    ...(workflow === undefined ? {} : { workflow }),
  };
  const out = await _featureDeps.runFinalCi({
    ...target,
    branch: fc.branch,
    timeoutMs: fc.workflow.timeouts.ciWaitMs,
    pollMs: fc.workflow.timeouts.ciPollMs,
    ...(fc.runSignal ? { signal: fc.runSignal } : {}),
  });
  await announceRun(fc, target, out);
  return { ci: out.result, ciFinal: ciFinalOf(workflow, out.run) };
}

/**
 * The final-mode CI of one publish: the run itself when nothing else keeps the PR a draft, and the
 * `deferred` answer — no CI read at all — otherwise.
 */
export async function finalModeCi(input: FinalModeInput): Promise<FinalModeCi> {
  const workflow = input.fc.workflow.ci?.dispatchWorkflow;
  if (input.blocked || input.approval?.approved !== true) return deferred(workflow);
  return await runOnHead(input.fc, workflow, input.draftUrl);
}
