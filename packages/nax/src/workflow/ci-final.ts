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

/** A run object's id and URL as its forge names them; a partial reply keeps the run a wait knows. */
function runIdentity(object: Record<string, unknown>, urlKey: string, known?: FinalCiRun): FinalCiRun {
  const id = object.id === undefined || object.id === null ? "" : String(object.id);
  const raw = object[urlKey];
  const url = typeof raw === "string" ? raw : "";
  return { id: id || known?.id || "", url: url || known?.url || "" };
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
 * One run object as the API returned it, classified; a run on another head is never this head's
 * verdict. `known` is the run a wait is polling, standing in for the fields a partial reply omits.
 */
function classifyGithubRun(object: Record<string, unknown>, head: string, known?: FinalCiRun): RunVerdict {
  const run = runIdentity(object, "html_url", known);
  const sha = typeof object.head_sha === "string" ? object.head_sha : undefined;
  if (sha !== undefined && sha !== head) return { result: mismatchRead(sha, head, run), run, pending: false };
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

/** One GitLab pipeline, classified: a pipeline on another head is never this head's verdict. */
function classifyGitlabRun(object: Record<string, unknown>, head: string, known?: FinalCiRun): RunVerdict {
  const run = runIdentity(object, "web_url", known);
  const sha = typeof object.sha === "string" ? object.sha : undefined;
  if (sha !== undefined && sha !== head) return { result: mismatchRead(sha, head, run), run, pending: false };
  return gitlabStatusVerdict(typeof object.status === "string" ? object.status : "", run);
}

/** One run object as its forge's API returned it, classified. */
function classifyRun(forge: RunForge, object: Record<string, unknown>, head: string, known?: FinalCiRun): RunVerdict {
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
  return { kind: "run", verdict: classifyRun(forge, first, head) };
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
  return { kind: "verdict", verdict: classifyRun(w.forge, parsed.value, w.target.head, run) };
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
 * they are after a GitHub dispatch.
 */
async function awaitStarted(w: Waiter, reply: Record<string, unknown>): Promise<FinalCiRead> {
  const run = runIdentity(reply, "web_url");
  if (run.id === "") return awaitAppearance(w);
  const verdict = classifyGitlabRun(reply, w.target.head, run);
  if (!verdict.pending) return { result: verdict.result, run: verdict.run };
  return awaitRun(w, verdict.run);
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
 * `runFinalCi`'s own order (spec): (1) GitHub with no `workflow` is refused with no forge call —
 * GitLab needs none; (2) read the newest final run on the head — a finished run is returned as it
 * is and an unfinished one is waited on, both `started: false`, and a read that exits non-zero is
 * `unavailable`; (3) start a run, because the head has none; (4) GitHub alone re-reads until the
 * dispatched run appears, while GitLab takes the run from the start reply; (5) poll that run until
 * it is classified or the deadline passes. A failed final run is therefore never re-started on the
 * same head: only a head with no run at all is started.
 */
async function runFinalCiInner(target: RunFinalTarget): Promise<FinalCiOutcome> {
  const gate = forgeOrRefusal(target);
  if ("refusal" in gate) return { result: gate.refusal, started: false };
  const w: Waiter = { target, forge: gate, deadline: _ciFinalDeps.now() + target.timeoutMs, errors: 0, lastError: "" };
  const newest = await readNewest(target, gate);
  if (newest.kind === "unreadable") return { result: unavailable(newest.detail), started: false };
  if (newest.kind === "run") {
    const read = newest.verdict.pending ? await awaitRun(w, newest.verdict.run) : newestRead(newest, target.head);
    return { ...read, started: false };
  }
  const start = await startRun(w);
  if (start.kind === "refused") {
    return { result: unavailable(`could not start the final CI run: ${start.detail}`), started: false };
  }
  const read = start.reply === undefined ? await awaitAppearance(w) : await awaitStarted(w, start.reply);
  return { ...read, started: true };
}
