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
import { type ForgeKind, type PrRef, prNumberFromUrl, readPrHeadSha, resolvePrRef, viewArgv } from "@/forge";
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
  /**
   * B2: the exact head the green run tested. `finishPr` carries it into the promotion, which reads
   * the live PR head immediately before the ready write and refuses a head that has moved.
   */
  readonly testedHead?: string;
}

/** What a final-mode publish hands the final-run step. */
export interface FinalModeInput {
  readonly fc: FeatureContext;
  /** The forge the publish targets, for the branch read that finds an already-open draft PR. */
  readonly forge: ForgeKind;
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

/** Strict final-mode lookup: only structured evidence of an open PR/MR may start CI. */
function openBranchUrl(stdout: string, forge: ForgeKind): string | undefined {
  const parsed: unknown = JSON.parse(stdout);
  if (typeof parsed !== "object" || parsed === null || !("state" in parsed)) return undefined;
  if (parsed.state !== (forge === "github" ? "OPEN" : "opened")) return undefined;
  const value =
    forge === "github" ? ("url" in parsed ? parsed.url : undefined) : "web_url" in parsed ? parsed.web_url : undefined;
  if (typeof value !== "string") return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const number = prNumberFromUrl(url.pathname);
  return number !== null && number > 0 ? value : undefined;
}

/**
 * The URL of the PR the branch already has, asked of the forge by branch.
 *
 * US-004 AC-2: `openDraftFinishPr` opens nothing for a branch that already has an open PR — a CI
 * repair's second publish, and every publish after the first — so it returns no URL there. The
 * draft this publish is about is that existing PR, and without its URL the repaired head would
 * never get its final run. A forge call that fails, throws or names no URL is `undefined`: the
 * caller reports the missing draft exactly as before.
 *
 * B8: the opener also names no URL when the draft creation itself failed, so the branch's PR is
 * accepted only while the forge reports it open. A closed or merged PR is the branch's history, not
 * a draft to run CI for: its URL would make the final run and its comment land on a dead PR.
 */
async function branchPrUrl(fc: FeatureContext, forge: ForgeKind): Promise<string | undefined> {
  try {
    const result = await _featureDeps.forge.run(viewArgv(forge, fc.branch, "url,state"), { cwd: fc.projectDir });
    if (result.exitCode !== 0) return undefined;
    return openBranchUrl(result.stdout, forge);
  } catch (err) {
    // A forge CLI that cannot run leaves no URL to resolve, exactly as a failed exit does. The
    // unresolvable draft is reported by the caller's own "the draft PR has no URL".
    getSafeLogger()?.debug("workflow", "Could not read the branch's PR URL", {
      storyId: RUN_SCOPE,
      error: errorMessage(err),
    });
    return undefined;
  }
}

/**
 * The PR this publish's final run belongs to, and its URL, or the detail that says why it cannot be
 * resolved. A draft the opener did not name is looked up by branch: the branch's existing PR is
 * still the one the run and the promotion are about.
 */
async function draftRef(
  fc: FeatureContext,
  draftUrl: string | undefined,
  forge: ForgeKind,
): Promise<{ readonly ref: PrRef; readonly url: string } | { readonly detail: string }> {
  const url = draftUrl ?? (await branchPrUrl(fc, forge));
  if (url === undefined) return { detail: "the draft PR has no URL" };
  const number = prNumberFromUrl(url);
  if (number === null) return { detail: `the draft PR URL names no pull request: ${url}` };
  try {
    return { ref: await resolvePrRef(number, _featureDeps.forge, fc.projectDir), url };
  } catch (err) {
    return { detail: `could not resolve the draft PR: ${errorMessage(err)}` };
  }
}

/**
 * B2: the live PR head, when it is no longer the head the final run tested. `finishPr` promotes by
 * branch, so a green run is accepted only while the PR still points at the commit the run tested;
 * a push during the wait moves it, and an unreadable head cannot be tied to the run at all. Both
 * keep the PR a draft, which is the strict exact-head rule.
 */
async function movedHead(input: {
  readonly fc: FeatureContext;
  readonly prRef: PrRef;
  readonly prUrl: string;
  readonly tested: string;
}): Promise<string | undefined> {
  const live = await readPrHeadSha(input.prRef.forge, input.prUrl, _featureDeps.forge, input.fc.projectDir);
  if (live === undefined) return "the PR head could not be read, so the green final CI run cannot be tied to it";
  if (live === input.tested) return undefined;
  return `the PR head is ${live.slice(0, SHORT_HEAD)} but the final CI run tested ${input.tested.slice(0, SHORT_HEAD)}`;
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
  forge: ForgeKind,
  workflow: string | undefined,
  draftUrl: string | undefined,
): Promise<FinalModeCi> {
  const head = await pushedHead(fc);
  if ("detail" in head) return unavailable(workflow, head.detail);
  const pr = await draftRef(fc, draftUrl, forge);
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
  // B2: a push while the final CI ran moves the PR off the head the run tested, so a green run is
  // accepted only for the head the PR still points at. `finishPr` promotes by branch and cannot tell
  // the two apart, so the refusal is here: a moved or unreadable head keeps the PR a draft.
  const moved =
    out.result.outcome === "green"
      ? await movedHead({ fc, prRef: pr.ref, prUrl: pr.url, tested: head.head })
      : undefined;
  if (moved !== undefined) {
    return { ci: { outcome: "unavailable", detail: moved }, ciFinal: ciFinalOf(workflow, out.run) };
  }
  // B2: a green verdict is accepted for one commit only, and that commit rides into the promotion.
  const tested = out.result.outcome === "green" ? { testedHead: head.head } : {};
  return { ci: out.result, ciFinal: ciFinalOf(workflow, out.run), ...tested };
}

/**
 * The final-mode CI of one publish: the run itself when nothing else keeps the PR a draft, and the
 * `deferred` answer — no CI read at all — otherwise.
 */
export async function finalModeCi(input: FinalModeInput): Promise<FinalModeCi> {
  const workflow = input.fc.workflow.ci?.dispatchWorkflow;
  if (input.blocked || input.approval?.approved !== true) return deferred(workflow);
  return await runOnHead(input.fc, input.forge, workflow, input.draftUrl);
}
