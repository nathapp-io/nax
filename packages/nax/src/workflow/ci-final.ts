/**
 * The final-head CI run (spec ci-final-head). In `workflow.ci.mode: "final"` nax starts CI itself,
 * once, on the head that is about to be marked ready, and waits on that run alone.
 *
 * `readFinalCiOnce` is one read of the newest final run on the head — never a wait, and no progress
 * lines. `runFinalCi` reuses that run when the head already has one and starts a new run only when
 * the head has none, so a failed final run is never re-started on the same head; a CI repair or a
 * bot fix push makes a new head, which gets its own run. Every forge call goes through the injected
 * `_ciFinalDeps`, so no test touches a real forge.
 *
 * US-002 builds the GitHub column; US-003 adds GitLab to both functions. GitLab needs no `workflow`
 * — the pipeline is started by ref, and its id, url and sha come back in the start reply — so a
 * GitLab target is read and started without one.
 */
import { errorMessage } from "@nathapp/nax-agent/internal";
import { defaultForgeDeps, encodeProjectPath, type ForgeRunResult, type PrRef } from "@/forge";
import { getSafeLogger } from "@/logger";
import { cancellableDelay } from "@/utils/bun-deps";
import { CI_ERROR_POLL_LIMIT, type CiWaitResult } from "./ci-wait";
import { isRecord, parseJson } from "./ci-wait-checks";

/** One final CI run, as the forge names it. */
export interface FinalCiRun {
  readonly id: string;
  readonly url: string;
}

/** What a final CI read or wait is about: one PR, one exact head, the GitHub workflow to dispatch. */
export interface FinalCiTarget {
  readonly ref: PrRef;
  /** The exact head the run must test. */
  readonly head: string;
  /** GitHub only: `workflow.ci.dispatchWorkflow`. */
  readonly workflow?: string;
  readonly cwd: string;
}

export interface FinalCiRead {
  readonly result: CiWaitResult;
  readonly run?: FinalCiRun;
}

export interface FinalCiOutcome extends FinalCiRead {
  readonly started: boolean;
}

export const _ciFinalDeps = {
  run: (cmd: string[], opts: { cwd: string }): Promise<ForgeRunResult> => defaultForgeDeps.run(cmd, opts),
  sleep: (ms: number, signal?: AbortSignal): Promise<void> => cancellableDelay(ms, signal).catch(() => undefined),
  now: (): number => Date.now(),
};

/** The exact refusal a GitHub target without `workflow.ci.dispatchWorkflow` gets. */
const NO_WORKFLOW = "workflow.ci.dispatchWorkflow is not set";

/** The run scope, first in every progress line's data (the logger convention). */
const RUN_SCOPE = "_run";

/** GitHub conclusions that mean the run failed. */
const GH_FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure", "action_required", "cancelled"]);

/** GitHub conclusions that leave the run with no verdict nax may call green: `unavailable`. */
const GH_UNAVAILABLE_CONCLUSIONS = new Set(["skipped", "neutral", "stale"]);

/** GitLab pipeline states that mean the run is unfinished: a wait keeps polling. */
const GL_PENDING_STATES = new Set(["created", "waiting_for_resource", "preparing", "pending", "running"]);

/** GitLab pipeline states that mean the run failed. */
const GL_FAILED_STATES = new Set(["failed", "canceled"]);

/** The forge a final run is read and started on: a GitHub target names the workflow it dispatches. */
type RunForge = { readonly kind: "github"; readonly workflow: string } | { readonly kind: "gitlab" };

/** The first 12 characters of a head — the form every final-run message names it in. */
function shortHead(head: string): string {
  return head.slice(0, 12);
}

function unavailable(detail: string): CiWaitResult {
  return { outcome: "unavailable", detail };
}

/** What a failed forge call said, or its exit code when it said nothing. */
function stderrDetail(raw: ForgeRunResult): string {
  return raw.stderr.trim() || `exit ${raw.exitCode}`;
}

function runsArgv(ref: PrRef, forge: RunForge, head: string): string[] {
  if (forge.kind === "gitlab") {
    const project = encodeProjectPath(ref.repo);
    return ["glab", "api", "--hostname", ref.host, `projects/${project}/pipelines?sha=${head}&source=api&per_page=1`];
  }
  const path = `repos/${ref.repo}/actions/workflows/${forge.workflow}/runs`;
  return ["gh", "api", "--hostname", ref.host, `${path}?head_sha=${head}&event=workflow_dispatch&per_page=1`];
}

function dispatchArgv(ref: PrRef, forge: RunForge, branch: string): string[] {
  if (forge.kind === "gitlab") {
    const project = encodeProjectPath(ref.repo);
    return [
      "glab",
      "api",
      "--hostname",
      ref.host,
      "-X",
      "POST",
      `projects/${project}/pipeline?ref=${encodeURIComponent(branch)}`,
    ];
  }
  return [
    "gh",
    "api",
    "--hostname",
    ref.host,
    "-X",
    "POST",
    `repos/${ref.repo}/actions/workflows/${forge.workflow}/dispatches`,
    "-f",
    `ref=${branch}`,
  ];
}

function runArgv(ref: PrRef, id: string): string[] {
  if (ref.forge === "gitlab") {
    return ["glab", "api", "--hostname", ref.host, `projects/${encodeProjectPath(ref.repo)}/pipelines/${id}`];
  }
  return ["gh", "api", "--hostname", ref.host, `repos/${ref.repo}/actions/runs/${id}`];
}

/** The forge CLI a final-run message names, and the key its run URL and head sha come in. */
function cliName(forge: RunForge): string {
  return forge.kind === "gitlab" ? "glab" : "gh";
}

/** One run's verdict, `pending` while a wait keeps polling. */
interface RunVerdict {
  readonly result: CiWaitResult;
  readonly run: FinalCiRun;
  readonly pending: boolean;
}

/**
 * A run id as the forge names it: a positive integer, or the digits of one. The id is used to build
 * an authenticated API path, so any other value — a missing id, `"1/../2"`, `"77; rm -rf"` — is not
 * a run identity at all and never reaches `runArgv`.
 */
function runIdOf(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? value : undefined;
}

/**
 * A run object's id and URL as its forge names them. The id is the reply's own and nothing else
 * (B4): a reply that omits it — or sends null — names no run, so a poll is never attributed to the
 * run it happened to ask about, and a partial reply only keeps the run's URL a wait already knows.
 */
function runIdentity(object: Record<string, unknown>, urlKey: string, known?: FinalCiRun): FinalCiRun | undefined {
  const id = runIdOf(object.id);
  if (id === undefined) return undefined;
  const rawUrl = object[urlKey];
  const url = typeof rawUrl === "string" ? rawUrl : "";
  return { id, url: url || known?.url || "" };
}

/** One run's verdict, or the reason a reply whose identity cannot be trusted has none (B4). */
type RunClass = RunVerdict | { readonly malformed: string };

/**
 * A reply naming no usable run id: nothing in it is trusted, and no path is built from its fields.
 * A poll names the run it asked about, so the detail says which one went unconfirmed.
 */
function malformedIdentity(object: Record<string, unknown>, urlKey: string, known?: FinalCiRun): RunClass {
  const raw = object[urlKey];
  const where = typeof raw === "string" && raw !== "" ? raw : JSON.stringify(object).slice(0, 200);
  const polled = known === undefined ? "" : ` (run ${known.id} was polled)`;
  return { malformed: `final CI run reply names no valid run id${polled}: ${where}` };
}

/** A poll reply naming another run is not the run that was polled, so it says nothing about it. */
function otherRun(named: FinalCiRun, known: FinalCiRun): RunClass {
  const where = named.url || known.url;
  return {
    malformed: `final CI run reply names run ${named.id} but ${known.id} was polled${where === "" ? "" : `: ${where}`}`,
  };
}

/** A run that names no head sha is never this head's verdict: exact-head green cannot be shown. */
function missingSha(run: FinalCiRun): RunVerdict {
  return {
    result: unavailable(`final CI run names no head sha${run.url === "" ? "" : `: ${run.url}`}`),
    run,
    pending: false,
  };
}

/** A run's head sha, when the reply names one; an absent or non-string value is no sha at all. */
function shaOf(object: Record<string, unknown>, key: string): string | undefined {
  const value = object[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A run on another head is never this head's verdict: it names both shas. */
function mismatchRead(sha: string, head: string, run: FinalCiRun): CiWaitResult {
  return unavailable(`final CI run is on ${sha} but the head is ${head}: ${run.url}`);
}

/** A finished run's conclusion, classified (spec, Classification of one run). */
function completedVerdict(conclusion: string, run: FinalCiRun): CiWaitResult {
  if (conclusion === "success") return { outcome: "green", detail: `final CI run passed: ${run.url}` };
  if (GH_FAILED_CONCLUSIONS.has(conclusion)) {
    return { outcome: "failed", detail: `final CI run failed (${conclusion}): ${run.url}` };
  }
  if (GH_UNAVAILABLE_CONCLUSIONS.has(conclusion)) {
    return unavailable(`final CI run finished ${conclusion}: ${run.url}`);
  }
  return unavailable(`final CI run finished ${conclusion || "with no conclusion"}: ${run.url}`);
}

/**
 * One run object as the API returned it, classified; a run on another head — or one that names no
 * head at all — is never this head's verdict. `known` is the run a wait is polling, standing in for
 * the fields a partial reply omits, and a reply naming a different run is rejected outright.
 */
function classifyGithubRun(object: Record<string, unknown>, head: string, known?: FinalCiRun): RunClass {
  const identity = runIdentity(object, "html_url", known);
  if (identity === undefined) return malformedIdentity(object, "html_url", known);
  if (known !== undefined && identity.id !== known.id) return otherRun(identity, known);
  const run = identity;
  const sha = shaOf(object, "head_sha");
  if (sha === undefined) return missingSha(run);
  if (sha !== head) return { result: mismatchRead(sha, head, run), run, pending: false };
  const status = typeof object.status === "string" ? object.status : "";
  if (status !== "completed") {
    return {
      result: { outcome: "pending", detail: `final CI run is ${status || "not completed"}: ${run.url}` },
      run,
      pending: true,
    };
  }
  const conclusion = typeof object.conclusion === "string" ? object.conclusion : "";
  return { result: completedVerdict(conclusion, run), run, pending: false };
}

/** A GitLab pipeline's `status`, classified (spec, Classification of one run). */
function gitlabStatusVerdict(status: string, run: FinalCiRun): RunVerdict {
  if (status === "success") {
    return { result: { outcome: "green", detail: `final CI run passed: ${run.url}` }, run, pending: false };
  }
  if (GL_FAILED_STATES.has(status)) {
    return {
      result: { outcome: "failed", detail: `final CI run failed (${status}): ${run.url}` },
      run,
      pending: false,
    };
  }
  if (GL_PENDING_STATES.has(status)) {
    return { result: { outcome: "pending", detail: `final CI run is ${status}: ${run.url}` }, run, pending: true };
  }
  return {
    result: unavailable(`final CI run finished ${status || "with no status"}: ${run.url}`),
    run,
    pending: false,
  };
}

/** One GitLab pipeline, classified: a pipeline on another head — or with no head — is no verdict. */
function classifyGitlabRun(object: Record<string, unknown>, head: string, known?: FinalCiRun): RunClass {
  const identity = runIdentity(object, "web_url", known);
  if (identity === undefined) return malformedIdentity(object, "web_url", known);
  if (known !== undefined && identity.id !== known.id) return otherRun(identity, known);
  const run = identity;
  const sha = shaOf(object, "sha");
  if (sha === undefined) return missingSha(run);
  if (sha !== head) return { result: mismatchRead(sha, head, run), run, pending: false };
  return gitlabStatusVerdict(typeof object.status === "string" ? object.status : "", run);
}

/** One run object as its forge's API returned it, classified. */
function classifyRun(forge: RunForge, object: Record<string, unknown>, head: string, known?: FinalCiRun): RunClass {
  if (forge.kind === "gitlab") return classifyGitlabRun(object, head, known);
  return classifyGithubRun(object, head, known);
}

/** What one read of the head's newest final run found. */
type NewestRead =
  | { readonly kind: "run"; readonly verdict: RunVerdict }
  | { readonly kind: "none" }
  | { readonly kind: "unreadable"; readonly detail: string };

/** One poll of one run: its classification, or the detail that could not be read. */
type RunPoll =
  | { readonly kind: "verdict"; readonly verdict: RunVerdict }
  | { readonly kind: "unreadable"; readonly detail: string };

function unreadable(detail: string): NewestRead {
  return { kind: "unreadable", detail };
}

/** The runs a listing reply carries: GitHub wraps them, GitLab sends the list itself. */
function listedRuns(reply: unknown, forge: RunForge): unknown {
  if (forge.kind === "gitlab") return reply;
  return isRecord(reply) ? reply.workflow_runs : undefined;
}

/** The head's newest final run, from the listing reply; `none` when the head has no final run. */
function newestFromListing(reply: unknown, head: string, forge: RunForge): NewestRead {
  const runs = listedRuns(reply, forge);
  if (!Array.isArray(runs))
    return unreadable(`unparseable ${cliName(forge)} output: ${JSON.stringify(reply).slice(0, 200)}`);
  const first: unknown = runs[0];
  if (first === undefined) return { kind: "none" };
  if (!isRecord(first))
    return unreadable(`unparseable ${cliName(forge)} output: ${JSON.stringify(first).slice(0, 200)}`);
  const classified = classifyRun(forge, first, head);
  if ("malformed" in classified) return unreadable(classified.malformed);
  return { kind: "run", verdict: classified };
}

/** One read of the newest final run on the head — the listing call, never a wait. */
async function readNewest(target: FinalCiTarget, forge: RunForge): Promise<NewestRead> {
  let raw: ForgeRunResult;
  try {
    raw = await _ciFinalDeps.run(runsArgv(target.ref, forge, target.head), { cwd: target.cwd });
  } catch (err) {
    return unreadable(`final CI run read failed: ${errorMessage(err)}`);
  }
  if (raw.exitCode !== 0) return unreadable(`final CI run read failed: ${stderrDetail(raw)}`);
  const parsed = parseJson(raw.stdout.trim());
  if (!parsed.ok) return unreadable(`unparseable ${cliName(forge)} output: ${raw.stdout.trim().slice(0, 200)}`);
  return newestFromListing(parsed.value, target.head, forge);
}

/** A newest-run read as a `FinalCiRead`: `deferred` when the head has no final run. */
function newestRead(newest: NewestRead, head: string): FinalCiRead {
  if (newest.kind === "none") {
    return { result: { outcome: "deferred", detail: `no final CI run on ${shortHead(head)}` } };
  }
  if (newest.kind === "unreadable") return { result: unavailable(newest.detail) };
  return { result: newest.verdict.result, run: newest.verdict.run };
}

/**
 * The forge a target reads and starts its final run on, or the refusal it gets before any forge
 * call: GitHub needs `workflow.ci.dispatchWorkflow`; GitLab starts a pipeline by ref, so it needs
 * no workflow.
 */
function forgeOrRefusal(target: FinalCiTarget): RunForge | { readonly refusal: CiWaitResult } {
  if (target.ref.forge === "gitlab") return { kind: "gitlab" };
  return target.workflow === undefined
    ? { refusal: unavailable(NO_WORKFLOW) }
    : { kind: "github", workflow: target.workflow };
}

/**
 * One read of the head's newest final run: the verdict it already has, `pending` while it is
 * unfinished, or `deferred` when the head has none. Never waits, and logs nothing.
 */
export async function readFinalCiOnce(target: FinalCiTarget): Promise<FinalCiRead> {
  const gate = forgeOrRefusal(target);
  if ("refusal" in gate) return { result: gate.refusal };
  return newestRead(await readNewest(target, gate), target.head);
}

export async function runFinalCi(
  target: FinalCiTarget & {
    readonly branch: string;
    readonly timeoutMs: number;
    readonly pollMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<FinalCiOutcome> {
  const outcome = await runFinalCiInner(target);
  getSafeLogger()?.info("workflow", `CI final run done: ${outcome.result.outcome}`, { storyId: RUN_SCOPE });
  return outcome;
}

/** A run target plus the wait's bounds; the type of `runFinalCi`'s one argument. */
type RunFinalTarget = Parameters<typeof runFinalCi>[0];

/**
 * One wait's bookkeeping, threaded through every poll of one final run: the error run
 * (`CI_ERROR_POLL_LIMIT` in a row ends the wait), and the last readable pending verdict the
 * deadline reports.
 */
interface Waiter {
  readonly target: RunFinalTarget;
  readonly forge: RunForge;
  readonly deadline: number;
  errors: number;
  lastError: string;
  lastPending?: CiWaitResult;
}

function aborted(): CiWaitResult {
  return { outcome: "pending", detail: "aborted" };
}

/** `CI final run: <url> (timeout <ms>ms)` — the wait's one start line, once it has a run to wait on. */
function logStart(url: string, timeoutMs: number): void {
  getSafeLogger()?.info("workflow", `CI final run: ${url} (timeout ${timeoutMs}ms)`, { storyId: RUN_SCOPE });
}

/**
 * An unreadable read as an `unavailable` result, naming the run it could not read when the wait
 * knows one: every outcome's detail carries the run URL when a run is known.
 */
function unavailableDetail(detail: string, run?: FinalCiRun): string {
  const message = `final CI run unavailable: ${detail}`;
  return run === undefined ? message : `${message} (${run.url})`;
}

/** One unreadable poll; at `CI_ERROR_POLL_LIMIT` in a row the wait ends `unavailable` with that error. */
function noteUnreadable(w: Waiter, detail: string, run?: FinalCiRun): FinalCiRead | undefined {
  w.errors += 1;
  w.lastError = detail;
  getSafeLogger()?.warn("workflow", "CI final run unavailable", {
    storyId: RUN_SCOPE,
    forge: w.target.ref.forge,
    error: detail,
    attempt: w.errors,
    limit: CI_ERROR_POLL_LIMIT,
  });
  return w.errors >= CI_ERROR_POLL_LIMIT ? { result: unavailable(unavailableDetail(detail, run)) } : undefined;
}

/** A readable poll resets the error run, so one blip never accumulates with a later one. */
function noteReadable(w: Waiter): void {
  w.errors = 0;
  w.lastError = "";
}

/** One read of one run by id: its classification, or the detail that could not be read. */
async function pollRunOnce(w: Waiter, run: FinalCiRun): Promise<RunPoll> {
  let raw: ForgeRunResult;
  try {
    raw = await _ciFinalDeps.run(runArgv(w.target.ref, run.id), { cwd: w.target.cwd });
  } catch (err) {
    return { kind: "unreadable", detail: errorMessage(err) };
  }
  if (raw.exitCode !== 0) return { kind: "unreadable", detail: stderrDetail(raw) };
  const parsed = parseJson(raw.stdout.trim());
  if (!parsed.ok || !isRecord(parsed.value)) {
    return { kind: "unreadable", detail: `unparseable ${cliName(w.forge)} output: ${raw.stdout.trim().slice(0, 200)}` };
  }
  const classified = classifyRun(w.forge, parsed.value, w.target.head, run);
  if ("malformed" in classified) return { kind: "unreadable", detail: classified.malformed };
  return { kind: "verdict", verdict: classified };
}

/** The deadline's verdict: the last error, else the last readable pending verdict. */
function deadlineRead(w: Waiter, run: FinalCiRun): FinalCiRead {
  if (w.lastError !== "") return { result: unavailable(unavailableDetail(w.lastError, run)), run };
  return { result: w.lastPending ?? { outcome: "pending", detail: `final CI run is not finished: ${run.url}` }, run };
}

/** Polls one known run until it is classified, the poll errors run out, or the deadline passes. */
async function awaitRun(w: Waiter, run: FinalCiRun): Promise<FinalCiRead> {
  logStart(run.url, w.target.timeoutMs);
  for (;;) {
    if (w.target.signal?.aborted) return { result: aborted(), run };
    const poll = await pollRunOnce(w, run);
    // A cancellation that lands during the read wins over its answer: the caller has cancelled.
    if (w.target.signal?.aborted) return { result: aborted(), run };
    if (poll.kind === "unreadable") {
      const stopped = noteUnreadable(w, poll.detail, run);
      if (stopped) return { ...stopped, run };
    } else {
      noteReadable(w);
      if (!poll.verdict.pending) return { result: poll.verdict.result, run: poll.verdict.run };
      w.lastPending = poll.verdict.result;
    }
    if (_ciFinalDeps.now() + w.target.pollMs > w.deadline) return deadlineRead(w, run);
    await _ciFinalDeps.sleep(w.target.pollMs, w.target.signal);
  }
}

/** What starting a final run gave back: the reply GitLab parsed, or why it could not start. */
type StartAttempt =
  | { readonly kind: "started"; readonly reply?: Record<string, unknown> }
  | { readonly kind: "refused"; readonly detail: string };

/** Starts a final run on the branch; GitLab names the run in its reply, a GitHub dispatch returns no id. */
async function startRun(w: Waiter): Promise<StartAttempt> {
  let raw: ForgeRunResult;
  try {
    raw = await _ciFinalDeps.run(dispatchArgv(w.target.ref, w.forge, w.target.branch), { cwd: w.target.cwd });
  } catch (err) {
    return { kind: "refused", detail: errorMessage(err) };
  }
  if (raw.exitCode !== 0) return { kind: "refused", detail: stderrDetail(raw) };
  if (w.forge.kind !== "gitlab") return { kind: "started" };
  const parsed = parseJson(raw.stdout.trim());
  if (!parsed.ok || !isRecord(parsed.value)) return { kind: "started" };
  return { kind: "started", reply: parsed.value };
}

/**
 * The run a GitLab start reply names, waited on. A reply that names no run (no id, or a body that
 * is not a pipeline object) leaves nothing to poll, so the head's pipelines are listed for it, as
 * they are after a GitHub dispatch. An id that is not a run id is refused rather than followed: no
 * request path is ever built from it.
 */
async function awaitStarted(w: Waiter, reply: Record<string, unknown>): Promise<FinalCiRead> {
  if (reply.id === undefined || reply.id === null) return awaitAppearance(w);
  const classified = classifyGitlabRun(reply, w.target.head);
  if ("malformed" in classified) return { result: unavailable(classified.malformed) };
  if (!classified.pending) return { result: classified.result, run: classified.run };
  return awaitRun(w, classified.run);
}

/**
 * The deadline's verdict for a dispatched run that never appeared on the head. No run is known
 * here — the dispatch reply carries no id and the listing named none — so the detail names no URL.
 */
function absenceRead(w: Waiter): FinalCiRead {
  if (w.lastError !== "") return { result: unavailable(unavailableDetail(w.lastError)) };
  const detail = `the dispatched final CI run did not appear on ${shortHead(w.target.head)} within ${w.target.timeoutMs}ms`;
  return { result: unavailable(detail) };
}

/**
 * After a dispatch there is no run id yet (the dispatch call returns none): re-read the head's
 * newest final run each poll until one appears, then wait on it. A run that never appears before
 * the deadline is `unavailable`, naming that absence.
 */
async function awaitAppearance(w: Waiter): Promise<FinalCiRead> {
  for (;;) {
    if (w.target.signal?.aborted) return { result: aborted() };
    const newest = await readNewest(w.target, w.forge);
    if (w.target.signal?.aborted) return { result: aborted() };
    if (newest.kind === "unreadable") {
      const stopped = noteUnreadable(w, newest.detail);
      if (stopped) return stopped;
    } else {
      noteReadable(w);
    }
    if (newest.kind === "run") {
      return newest.verdict.pending ? await awaitRun(w, newest.verdict.run) : newestRead(newest, w.target.head);
    }
    if (_ciFinalDeps.now() + w.target.pollMs > w.deadline) return absenceRead(w);
    await _ciFinalDeps.sleep(w.target.pollMs, w.target.signal);
  }
}

/**
 * A cancellation that has not reached the dispatch yet spends no CI: nax starts nothing and reports
 * the wait as `aborted`, which blocks readiness exactly as a cancelled wait does.
 */
function cancelledBeforeStart(target: RunFinalTarget): FinalCiOutcome | undefined {
  return target.signal?.aborted ? { result: aborted(), started: false } : undefined;
}

/**
 * `runFinalCi`'s own order (spec): (1) GitHub with no `workflow` is refused with no forge call —
 * GitLab needs none; (2) read the newest final run on the head — a finished run is returned as it
 * is and an unfinished one is waited on, both `started: false`, and a read that exits non-zero is
 * `unavailable`; (3) start a run, because the head has none; (4) GitHub alone re-reads until the
 * dispatched run appears, while GitLab takes the run from the start reply; (5) poll that run until
 * it is classified or the deadline passes. A failed final run is therefore never re-started on the
 * same head: only a head with no run at all is started.
 *
 * A cancelled call is checked before the listing, after it, immediately before the dispatch, and
 * again when the dispatch resolves (US-002 AC-20, B6): a signal that is already aborted must
 * neither start a run nor turn the listing's or the start's answer into a terminal verdict.
 */
async function runFinalCiInner(target: RunFinalTarget): Promise<FinalCiOutcome> {
  const gate = forgeOrRefusal(target);
  if ("refusal" in gate) return { result: gate.refusal, started: false };
  const w: Waiter = { target, forge: gate, deadline: _ciFinalDeps.now() + target.timeoutMs, errors: 0, lastError: "" };
  const early = cancelledBeforeStart(target);
  if (early) return early;
  const newest = await readNewest(target, gate);
  // The listing is the last thing awaited before the dispatch: a cancellation that landed while it
  // ran stops here, whichever verdict it brought back.
  const cancelled = cancelledBeforeStart(target);
  if (cancelled) return cancelled;
  if (newest.kind === "unreadable") return { result: unavailable(newest.detail), started: false };
  if (newest.kind === "run") {
    const read = newest.verdict.pending ? await awaitRun(w, newest.verdict.run) : newestRead(newest, target.head);
    return { ...read, started: false };
  }
  const start = await startRun(w);
  // B6: a cancellation that lands while the dispatch is awaited wins over its answer, and the answer
  // still says whether a run was started — a refused dispatch is aborted, not unavailable.
  if (target.signal?.aborted) return { result: aborted(), started: start.kind === "started" };
  if (start.kind === "refused") {
    return { result: unavailable(`could not start the final CI run: ${start.detail}`), started: false };
  }
  const read = start.reply === undefined ? await awaitAppearance(w) : await awaitStarted(w, start.reply);
  return { ...read, started: true };
}
