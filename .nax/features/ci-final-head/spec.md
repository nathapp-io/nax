# SPEC: ci-final-head — run CI once, on the final head, instead of on every nax push (opt-in)

Closes: #3185

## Summary

An opt-in CI mode, `workflow.ci.mode: "final"`, in which nax starts CI itself, once, on the head that
is about to be marked ready, and waits on that run alone. In the default mode (`"per-push"`) nothing
changes. In `"final"` mode the repository's CI does not run on draft PRs/MRs, nax never waits for CI
after an intermediate push, and the final run starts only when CI is the last thing that keeps the
PR a draft: in `nax run`'s publish once every other readiness condition holds and the advisor
approved, and in `nax bot fix`'s ready pass once every item is settled and no finding is open. On
GitHub the final run is a `workflow_dispatch` of the configured workflow; on GitLab it is an
API-created pipeline on the branch. Strict green is unchanged: a PR is marked ready only after a green
final run on its exact head. A red final run goes to the existing CI repair.

## Motivation

On a repository with a limited CI budget, one nax feature spends several full CI runs: every push
starts one, and nax pushes at publish, at each CI repair and at each `nax bot fix` push. Observed on a
private repository with a 12 to 20 minute pipeline: 3 to 5 runs and 30 to 67 CI minutes per feature,
and every run but the last tested a head the next round changed (nax#3185).

Turning CI off for drafts in the repository's workflow does not work today, and is unsafe. A probe on
GitHub Actions (recorded on nax#3185) showed:

- A job gated on `github.event.pull_request.draft == false` reports as one `skipping` check in
  `gh pr checks`. `GH_OK` holds `"skipping"` (`packages/nax/src/workflow/ci-wait-checks.ts:10`), so
  every nax CI read classifies that draft head as `green` — publish would mark the PR ready with no
  real run, and the bot review prompt is told every check passed. GitLab's pipeline status `skipped`
  is `green` too (`packages/nax/src/workflow/ci-wait.ts:165`).
- A `workflow_dispatch` run on the PR head never appears in `gh pr checks` or in
  `statusCheckRollup`; only `GET repos/{repo}/actions/runs?head_sha=…&event=workflow_dispatch` (about
  6 s after the dispatch) and the commit's check runs list it. So no existing CI read can judge a
  dispatched run: the final run must be followed by its own run id.
- The commit's check runs (`commits/{sha}/check-runs?filter=latest`, which the CI repair's failure read
  uses) list the dispatched run's jobs, so the GitHub CI repair reads a failed final run unchanged.

## Design

### Approach

One new module, `packages/nax/src/workflow/ci-final.ts`, owns the final run on both forges and exposes
two functions: `readFinalCiOnce` (one read, never a wait) and `runFinalCi` (reuse, or start, then wait).
Every consumer in final mode calls one of the two instead of `waitForChecks` / `readChecksOnce`; in
final mode nax never reads the PR's own checks, so a skipped draft check can never be read as green.

`runFinalCi` keeps at most one final run per head: it first reads the newest final run on the head and
reuses it (a finished one is returned as it is, an unfinished one is waited on); it starts a new run
only when the head has none. A failed final run is therefore never re-started on the same head; a CI
repair or a bot fix push makes a new head, which gets its own run.

The final mode's readiness rule is "CI runs only when it is the last blocker". Both callers already
evaluate every other condition before CI, so the rule needs no new ordering, only a branch at the
existing CI call: publish asks the advisor before the push (`prMode` in `finalize.ts`); the bot fix
`readyStep` returns the `openFindingHold(env)` hold (`fix-report.ts:449`) and the head-gate hold before
it reaches `workflowReadyHold` / `plainReadyHold`, and `workflowReadyHold` runs its item preflight
before its CI wait. The finding reads inside those two functions after the CI wait are re-checks for
rulings that changed while CI ran, and stay as they are.

A head with no final run reads as the new CI state `deferred`, which blocks readiness like every other
non-green state (`ciAllowsReady` stays green-only).

Repository side (documented in US-006, never written by nax):

- GitHub: the CI workflow keeps its `pull_request` trigger, adds `workflow_dispatch`, and gates its
  jobs with `if: github.event_name != 'pull_request' || github.event.pull_request.draft == false`. It
  must not add `ready_for_review` to the `pull_request` types: nax marks the PR ready after the green
  final run, and that event would start a second full run.
- GitLab: `workflow:rules` let `$CI_PIPELINE_SOURCE == "api"` run, and stop merge-request pipelines on
  draft MRs.

### Integration (extends existing code)

Read-only symbols (verified on `main` 981d64cde):

- `waitForChecks(forge, prRef: string, opts)` and `readChecksOnce(forge, prRef: string, opts)`, where
  `prRef` is the PR URL or branch string, not a `PrRef` object —
  `packages/nax/src/workflow/ci-wait.ts`. Return `CiWaitResult { outcome, detail, starvedChecks?, sameHeadReruns? }`.
- `CI_ERROR_POLL_LIMIT = 3` — `packages/nax/src/workflow/ci-wait.ts`.
- `PrRef { forge, host, repo, number }`, `encodeProjectPath(repo)`, `prNumberFromUrl(url)`,
  `resolvePrRef(number, deps, cwd)`, `postPrComment(ref, body, deps, cwd)`, `defaultForgeDeps` — `@/forge`.
- `sameHeadRerunFor` / `refResolver` — `packages/nax/src/workflow/ci-same-head.ts`: the pattern for
  resolving a `PrRef` from a PR URL and calling `gh api --hostname` / `glab api --hostname`.
- `ciAllowsReady(outcome, options?)` — `packages/nax/src/workflow/ci-wait.ts`; unchanged.
- `workflowReadyHold`, `plainReadyHold`, `readyStep` — `packages/nax/src/bot/fix-report.ts`; their
  order (finding and item holds before the CI wait) is unchanged.
- `finishPr(fc, parts, ci, reasons, approval)` — `packages/nax/src/workflow/finalize.ts`: promotes when
  `approval?.approved === true && reasons.length === 0`.

Mutated symbols. The baseline exists only to locate the code; it is never the interface to implement.

- `WorkflowConfigObjectSchema` (`packages/nax/src/config/schemas-workflow.ts`)
  - Baseline: no `ci` key.
  - Target: `ci: z.object({ mode: z.enum(["per-push", "final"]).default("per-push"), dispatchWorkflow: z.string().refine(isValidDispatchWorkflow).optional() }).prefault({})`,
    with `isValidDispatchWorkflow(value)` true exactly for a non-empty string of `[A-Za-z0-9._/-]` that
    does not start with `-`. The runtime type `WorkflowConfig["ci"]` in
    `packages/nax/src/config/runtime-types-workflow.ts` mirrors it.
- `CiWaitOutcome` (`ci-wait.ts`) and `FeatureCiState` (`packages/nax/src/workflow/types.ts`)
  - Baseline: no `"deferred"`.
  - Target: both include `"deferred"`.
- `ciReason(ci, detail?)` (`packages/nax/src/workflow/approval.ts`)
  - Target: `"deferred"` returns `CI deferred: ${detail}` when a detail is given, else
    `CI deferred: the final CI run starts once nothing else keeps the PR a draft`.
- `WorkflowFeatureRecord` (`types.ts`) and `PublishOutcome` (`finalize.ts`)
  - Target: both gain `ciFinal?: CiFinalRecord`, `CiFinalRecord = { readonly workflow?: string; readonly run?: FinalCiRun }`.
    Present exactly when the publish ran in final mode.
- `readFailedChecks(ref, headSha, deps, cwd)` (`packages/nax/src/forge/ci-failures.ts`)
  - Target: `readFailedChecks(ref, headSha, deps, cwd, options?: { readonly pipelineId?: string })`.
    On GitLab with a `pipelineId`, the MR pipelines listing is skipped and that pipeline's failed jobs
    are read. GitHub ignores the option.
- `readCiFailuresFor(fc, input)` (`packages/nax/src/workflow/ci-failures.ts`), `FeatureSteps.readCiFailures`
  (`packages/nax/src/workflow/feature-machine.ts`)
  - Target: `input` gains `pipelineId?: string`, forwarded to `readFailedChecks`.
- `CiRepairRead` and its two reader calls (`packages/nax/src/workflow/ci-repair-steps.ts`)
  - Baseline: `reader({ url: input.url, head })` in `readCiFailuresForRepair` and
    `reader({ url: out.url, head })` in `ciRemainingAfterRepair`; `CiRepairRead` has no `pipelineId`.
  - Target: `CiRepairRead` gains `pipelineId?: string`, set by `ciRepairPlan` from
    `out.ciFinal?.run?.id`; both reader calls add `pipelineId` only when it is set, so an input without
    one has no `pipelineId` key. `ciRemainingAfterRepair` takes it from `out.ciFinal?.run?.id` too.
- `readHeadCi(input)` (`packages/nax/src/bot/gate-baseline.ts`)
  - Baseline: `input` is `{ forge, url, repoRoot, headSha }`.
  - Target: `input` gains an optional final-mode part `{ ciMode: "final", ref: PrRef, workflow?: string }`.
    With it, `readHeadCi` returns `readFinalCiOnce({ ref, head: headSha, workflow, cwd: repoRoot }).result`
    instead of `readChecksOnce`. Callers add the part only in final mode, so a per-push call passes
    exactly today's `{ forge, url, repoRoot, headSha }`.
- `_gateBaselineDeps` (`gate-baseline.ts`)
  - Target: gains `readFinalCiOnce`.
- `WorkflowForgeDeps` (`packages/nax/src/cli/workflow-forge.ts`)
  - Target: gains `readFinalCiOnce`.
- `PublishOutcome`, `DETAILED_CI_STATES`, `ciDetailFields` (`packages/nax/src/workflow/finalize.ts`)
  - Target: moved to the new `packages/nax/src/workflow/publish-outcome.ts` and re-exported from
    `finalize.ts` under the same names, so `finalize.ts` stays within the 600-line source limit
    (`packages/repo-tooling/scripts/check-file-sizes.ts`) after it gains the final-mode branch.
    `"deferred"` is not added to `DETAILED_CI_STATES`: its reason is the fixed `ciReason("deferred")`.

New code (`packages/nax/src/workflow/ci-final.ts`):

```ts
export interface FinalCiRun { readonly id: string; readonly url: string }
export interface FinalCiTarget {
  readonly ref: PrRef;          // forge, host, repo of the PR
  readonly head: string;        // the exact head the run must test
  readonly workflow?: string;   // GitHub only: workflow.ci.dispatchWorkflow
  readonly cwd: string;
}
export interface FinalCiRead { readonly result: CiWaitResult; readonly run?: FinalCiRun }
export interface FinalCiOutcome extends FinalCiRead { readonly started: boolean }

export const _ciFinalDeps = { run, sleep, now };   // same shape and defaults as `_ciWaitDeps`
export function readFinalCiOnce(target: FinalCiTarget): Promise<FinalCiRead>;
export function runFinalCi(
  target: FinalCiTarget & {
    readonly branch: string;
    readonly timeoutMs: number;
    readonly pollMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<FinalCiOutcome>;
```

Forge calls (`<repo>` is `ref.repo`; `<p>` is `encodeProjectPath(ref.repo)`; `<b>` is
`encodeURIComponent(branch)`):

| Call | GitHub argv | GitLab argv |
|:---|:---|:---|
| newest final run on the head | `gh api --hostname <host> repos/<repo>/actions/workflows/<workflow>/runs?head_sha=<head>&event=workflow_dispatch&per_page=1` | `glab api --hostname <host> projects/<p>/pipelines?sha=<head>&source=api&per_page=1` |
| start | `gh api --hostname <host> -X POST repos/<repo>/actions/workflows/<workflow>/dispatches -f ref=<branch>` | `glab api --hostname <host> -X POST projects/<p>/pipeline?ref=<b>` |
| one run | `gh api --hostname <host> repos/<repo>/actions/runs/<id>` | `glab api --hostname <host> projects/<p>/pipelines/<id>` |

Classification of one run (GitHub fields `id`, `html_url`, `head_sha`, `status`, `conclusion`; GitLab
fields `id`, `web_url`, `sha`, `status`):

| Run state | Outcome |
|:---|:---|
| GitHub `status` not `completed`; GitLab `created`, `waiting_for_resource`, `preparing`, `pending`, `running` | `pending` (wait keeps polling) |
| GitHub `conclusion` `success`; GitLab `success` | `green` |
| GitHub `failure`, `timed_out`, `startup_failure`, `action_required`, `cancelled`; GitLab `failed`, `canceled` | `failed` |
| GitHub `skipped`, `neutral`, `stale`; GitLab `skipped`, `manual`, `scheduled` | `unavailable`, detail names the state |
| the run's sha differs from `head` | `unavailable`, detail names both shas |

Every outcome's `detail` contains the run URL when a run is known. A `deferred` read (no final run on
the head) has the detail `no final CI run on <first 12 chars of head>`.

`readFinalCiOnce` for GitHub with no `workflow` returns `unavailable`, detail
`workflow.ci.dispatchWorkflow is not set`, and runs no command; GitLab never needs a `workflow`.

`runFinalCi` order: (1) GitHub with no `workflow` → `unavailable`, no forge call; (2) read the newest
final run on the head — `green`/`failed`/`unavailable` from a finished run are returned with
`started: false`, an unfinished run is waited on (`started: false`), a read that exits non-zero returns
`unavailable`; (3) start a run; (4) GitHub only: re-read the newest final run on the head each poll
until one appears (the dispatch call returns no id); GitLab takes `id`/`web_url`/`sha` from the start
reply; (5) poll the run until it is classified or the deadline. `CI_ERROR_POLL_LIMIT` consecutive
unreadable polls end the wait `unavailable`. It logs `CI final run: <url> (timeout <ms>ms)` at start and
`CI final run done: <outcome>` at the end, stage `workflow`, `storyId: "_run"` first.

Publish in final mode (`packages/nax/src/workflow/finalize-ci-final.ts`, new; `finalize.ts` is at its
600-line limit and gains only the branch that calls it): in `prMode`, after the draft is opened, when
`plan.base` is empty and `approval?.approved === true`, it calls `runFinalCi` for the pushed HEAD,
with `timeoutMs` `fc.workflow.timeouts.ciWaitMs` and `pollMs` `fc.workflow.timeouts.ciPollMs`, and
hands its `result` to `readinessReasons` and `finishPr` exactly as the per-push wait result is handed
today. Otherwise it calls no CI read and uses the `CiWaitResult`
`{ outcome: "deferred", detail: "the final CI run starts once nothing else keeps the PR a draft" }`
in the same place, so `readinessReasons` adds `ciReason("deferred")` and `finishPr` keeps the PR a
`draft` (`PublishOutcome.outcome` stays a `FeatureOutcome`; `deferred` appears only in `ci`). The
publish outcome carries `ciFinal`. When `runFinalCi` returned `started: true` with `green` or `failed`,
publish posts one PR comment: `nax final CI run on <first 12 chars of head>: <outcome> - <run url>`.
The publish step writes `ciFinal: out.ciFinal` into the record unconditionally, as it writes
`ciReruns`, so a per-push publish after a final-mode one clears the stale value.

Bot in final mode (`packages/nax/src/bot/ci-final-ready.ts`, new): the bot fix CI wait
(`waitForCi` in `fix-report.ts`) calls `runFinalCi` for `expectedSha` on `env.info.headRef`, and posts
the same comment under the same condition, with `timeoutMs`/`pollMs` from
`resolveWorkflowConfig(env.config).timeouts`. `readHeadCi` callers add the final-mode part
`{ ciMode: "final", ref, workflow }` only when the loaded config's `workflow.ci.mode` is `"final"`
(in `runBotReview`'s env build, `ctx.config` from `const { ctx, stateDir } = context` and the
`ref` from `prepared`, both in scope at `review-run.ts:306`; `env.config` and `env.ref` in `classifyRedGates`).
`review-run.ts` is at the 600-line limit, so both callers build the input with one helper exported
from `ci-final-ready.ts`, `headCiInput(config, ref, base)`, which returns `base` unchanged in per-push
mode and `base` plus the final-mode part in final mode; the call at `review-run.ts:306` becomes
`readHeadCi(headCiInput(ctx.config, ref, { forge: ref.forge, url: info.url, repoRoot, headSha: info.headSha }))`
and the file gains no line. `nax workflow promote`
reads `record.ciFinal`: when present, its `ci-green` check uses `forgeDeps.readFinalCiOnce` with
`record.ciFinal.workflow`, with the `PrRef` resolved from the draft URL as `ci-same-head.ts` does.

### CLI Behavior

No new command or flag. `nax workflow status` and `nax workflow promote` print the `deferred` reason
through `ciReason`, for example `ci deferred: CI deferred: the final CI run starts once nothing else
keeps the PR a draft` as the failed `ci-green` check detail.

### Failure Handling

| Failure | Behaviour |
|:---|:---|
| GitHub final mode with `workflow.ci.dispatchWorkflow` unset | `unavailable`, detail `workflow.ci.dispatchWorkflow is not set`; draft kept; no forge call |
| The start call exits non-zero (no `workflow_dispatch` trigger, no permission) | `unavailable`, detail `could not start the final CI run: <stderr>`; draft kept |
| GitHub: the dispatched run never appears on the head before the deadline | `unavailable`, detail says the dispatched run did not appear |
| GitLab: the started pipeline's sha is not the head | `unavailable`, detail names both shas; no wait |
| `CI_ERROR_POLL_LIMIT` consecutive unreadable run polls | `unavailable` with the last error |
| Deadline with the run unfinished | `pending` |
| The run signal aborts the wait | `pending`, detail `aborted` |
| The PR comment cannot be posted | a `warn` line; the outcome and the readiness decision are unchanged |
| GitLab CI repair after a red final pipeline | the failed jobs are read from the final pipeline by id; the sibling-pipeline success read is skipped, because the final pipeline is the only pipeline nax judges |

## Out of Scope

- The cancel-then-rerun fallback for repositories whose CI workflow cannot change is not built; nax#3185 records it as an alternative, not a requirement, and closes with this feature.
- In `"per-push"` mode a head whose every check is skipped still reads as `green`; whether that should change is a separate issue.
- `workflow.publish: "push"` keeps the per-push CI wait in final mode: it opens no draft, so there is nothing to defer.
- nax never writes or edits the repository's CI configuration; the snippets are documentation.
- Updating the nax-setup skill (repository `nax-toolkit-skills`) to offer the workflow snippets is a manual follow-up outside this run.
- A final run that never gets a runner is not classed as `starved` and is not re-run; it reads `pending` at the deadline, and `--waive-starved` has no effect on it.
- On GitHub, a branch that moves between the dispatch and the run's start produces a run on another head; nax reports `unavailable` at the deadline and does not detect it sooner.
- A failed final run is never re-started on the same head; only a new head gets a new run.
- Two callers starting a final run on the same head at the same moment (for example a publish and a `nax bot fix` ready pass) are not serialised: the read-then-start in `runFinalCi` is not atomic, so both may start a run.
- `nax workflow promote` and `nax bot review` never start a final run; they only read one.
- No `workflow_dispatch` inputs and no GitLab pipeline variables are passed to the final run.
- The final-run PR comment is never edited or de-duplicated; each started run posts at most one.
- The GitLab path is not verified against a live GitLab instance before this run; a live check after merge is a manual follow-up.

## Stories

### US-001 — `workflow.ci` config and the `deferred` CI state

Workdir: packages/nax. No dependencies.

Add the `workflow.ci` object (`mode`, `dispatchWorkflow`) with `isValidDispatchWorkflow`, its runtime
type and its two `FIELD_DESCRIPTIONS` entries; add `"deferred"` to `CiWaitOutcome` and
`FeatureCiState`; give `ciReason` the `deferred` reason. `ciAllowsReady` is unchanged and must keep
`deferred` blocked.

### US-002 — the GitHub final run

Workdir: packages/nax. Depends on US-001.

Create `packages/nax/src/workflow/ci-final.ts` with `FinalCiRun`, `FinalCiTarget`, `FinalCiRead`,
`FinalCiOutcome`, `_ciFinalDeps`, `readFinalCiOnce` and `runFinalCi`, implementing the GitHub column of
the forge-call table, the classification table and the `runFinalCi` order from Design. Tests go in the
new `packages/nax/test/unit/workflow/ci-final-github.test.ts` and stub `_ciFinalDeps.run`, `sleep` and
`now`.

### US-003 — the GitLab final run and the final pipeline's failed jobs

Workdir: packages/nax. Depends on US-002.

Add the GitLab column to `readFinalCiOnce` and `runFinalCi` in `ci-final.ts` (GitLab needs no
`workflow`), and the `pipelineId` option to `readFailedChecks`. Tests go in the new
`packages/nax/test/unit/workflow/ci-final-gitlab.test.ts` and
`packages/nax/test/unit/forge/ci-failures-pipeline-id.test.ts`.

### US-004 — `nax run` publish in final mode

Workdir: packages/nax. Depends on US-001, US-002, US-003.

Create `packages/nax/src/workflow/finalize-ci-final.ts` and branch `prMode` on `workflow.ci.mode`: the
final run starts only when `plan.base` is empty and the advisor approved, otherwise CI is the
`deferred` `CiWaitResult` with no CI read, and the PR stays a `draft`. Move `PublishOutcome`,
`DETAILED_CI_STATES` and `ciDetailFields` to the new `packages/nax/src/workflow/publish-outcome.ts`,
re-exported from `finalize.ts`, so `finalize.ts` stays within 600 lines. Add `runFinalCi` and
`postPrComment` to `_featureDeps`; add `ciFinal` to `PublishOutcome`, `WorkflowFeatureRecord`, the
publish step's record patch (written unconditionally) and the `publish` node's `produces`.
`CiRepairRead` gains `pipelineId`; `ciRepairPlan` and `ciRemainingAfterRepair` pass
`out.ciFinal?.run?.id` to their reader calls, and `readCiFailuresFor` forwards it. Tests go in the new
`packages/nax/test/unit/workflow/finalize-ci-final.test.ts`.

### US-005 — `nax bot fix`, `nax bot review` and `nax workflow promote` in final mode

Workdir: packages/nax. Depends on US-001, US-002, US-004.

Create `packages/nax/src/bot/ci-final-ready.ts`; in final mode the bot fix CI wait runs `runFinalCi` and
posts the comment. `readHeadCi` takes `ciMode` and `workflow`, and `runBotReview` and the bot fix gate
baseline pass them from config. `nax workflow promote` uses `readFinalCiOnce` when the record carries
`ciFinal`. Tests go in the new `packages/nax/test/unit/bot/ci-final-ready.test.ts` and
`packages/nax/test/unit/cli/workflow-promote-ci-final.test.ts`.

### US-006 — documentation

Workdir: packages/nax. Depends on US-005.

**No-test:** documentation only; no runtime behaviour.

Document the mode, the trigger rule, the `deferred` state and the two repository snippets in
`docs/guides/workflow-mode.md`, and the two keys in `docs/guides/configuration.md`.

### Context Files

**US-001**
- `packages/nax/src/config/schemas-workflow.ts` — `WorkflowConfigObjectSchema`, `isValidPrBase` (the refine pattern to mirror).
- `packages/nax/src/config/runtime-types-workflow.ts` — `WorkflowConfig`.
- `packages/nax/src/cli/config-descriptions.ts` — `FIELD_DESCRIPTIONS`.
- `packages/nax/src/workflow/approval.ts` — `ciReason`, `readinessReasons`.
- `packages/nax/src/workflow/ci-wait.ts` — `CiWaitOutcome`, `ciAllowsReady`.

**US-002**
- `packages/nax/src/workflow/ci-wait.ts` — `_ciWaitDeps`, `CI_ERROR_POLL_LIMIT`, `CiWaitResult`, the progress-line wording.
- `packages/nax/src/workflow/ci-same-head.ts` — the `gh api --hostname` argv form and `PrRef` use.
- `packages/nax/src/workflow/ci-starved.ts` — `CiRun`, a forge call taking its `run`.
- `packages/nax/test/unit/workflow/ci-wait.test.ts` — how `run`, `sleep` and `now` are stubbed.

**US-003**
- `packages/nax/src/workflow/ci-final.ts` — created by US-002, extended here.
- `packages/nax/src/forge/ci-failures.ts` — `readFailedChecks`, `readGitlabFailedChecks`, `readCiListing`, `parseJobs`.
- `packages/nax/src/forge/pr-read.ts` — `encodeProjectPath`.
- `packages/nax/test/unit/forge/ci-failures.test.ts` — how the GitLab reads are stubbed.

**US-004**
- `packages/nax/src/workflow/finalize.ts` — `prMode`, `waitForCi`, `finishPr`, `PublishOutcome`.
- `packages/nax/src/workflow/feature-deps.ts` — `_featureDeps`.
- `packages/nax/src/workflow/feature-steps.ts` — the publish step's record patch.
- `packages/nax/src/workflow/ci-repair-steps.ts` — `ciRepairPlan`, `ciRemainingAfterRepair`, `readCiFailuresForRepair`.
- `packages/nax/src/workflow/ci-final.ts` — created by US-002, consumed here.

**US-005**
- `packages/nax/src/bot/fix-report.ts` — `waitForCi`, `workflowReadyHold`, `plainReadyHold`, `readyStep`, `_fixReportDeps`.
- `packages/nax/src/bot/gate-baseline.ts` — `readHeadCi`, `_gateBaselineDeps`.
- `packages/nax/src/bot/fix-steps.ts` — `classifyRedGates`, `BotFixEnv`.
- `packages/nax/src/cli/workflow-promote.ts` — `ciGreen`, `ciCheck`, `promote`.
- `packages/nax/src/workflow/ci-final.ts` — created by US-002, consumed here.

**US-006**
- `docs/guides/workflow-mode.md` — the publish-mode table and the CI wait paragraph.
- `docs/guides/configuration.md` — the `workflow` key table.

### Creates

**US-002**
- `packages/nax/src/workflow/ci-final.ts`
- `packages/nax/test/unit/workflow/ci-final-github.test.ts`

**US-003**
- `packages/nax/test/unit/workflow/ci-final-gitlab.test.ts`
- `packages/nax/test/unit/forge/ci-failures-pipeline-id.test.ts`

**US-004**
- `packages/nax/src/workflow/finalize-ci-final.ts`
- `packages/nax/src/workflow/publish-outcome.ts`
- `packages/nax/test/unit/workflow/finalize-ci-final.test.ts`

**US-005**
- `packages/nax/src/bot/ci-final-ready.ts`
- `packages/nax/test/unit/bot/ci-final-ready.test.ts`
- `packages/nax/test/unit/cli/workflow-promote-ci-final.test.ts`

### Modifies

**US-001**
- `packages/nax/test/unit/config/workflow-config.test.ts` — the `defaults` test pins the whole parsed `workflow` object with `toEqual`; US-001 adds `ci: { mode: "per-push" }` to that expected object and changes nothing else in it.

**US-002**
None. The story adds a new module and a new test file.

**US-003**
None. Without a `pipelineId` the GitLab and GitHub failed-check reads are today's; the existing `ci-failures` tests pin that path.

**US-004**
- `packages/nax/test/unit/workflow/feature-graph.test.ts` — `expectedProduces.publish` pins the `publish` node's produced keys; US-004 adds `"ciFinal"` to that list and changes no other node's list.

**US-005**
None. In `"per-push"` mode the bot fix wait, the gate baseline read, the review read and the promote check are today's; the existing tests pin that path.

**US-006**
None. Documentation only.

### Seams

- US-004 consumes US-002/US-003's `runFinalCi` through `_featureDeps.runFinalCi`; the trigger is
  `publish` (`packages/nax/src/workflow/finalize.ts`) with that dep stubbed (US-004 AC 1-6).
- US-004 consumes US-003's `pipelineId` option through `readCiFailuresFor`; the trigger is
  `ciRepairPlan` and `ciRemainingAfterRepair` with `_ciFailuresDeps.readFailedChecks` stubbed (US-004 AC 12-14, 17).
- US-005 consumes `runFinalCi` through the deps of `ci-final-ready.ts`; the trigger is `runBotFix`'s
  ready pass (US-005 AC 1-6).
- US-005 consumes `readFinalCiOnce` through `_gateBaselineDeps`; the triggers are `runBotReview` and
  the bot fix gate baseline (US-005 AC 7-9), and through `WorkflowForgeDeps.readFinalCiOnce` with the
  trigger `workflowPromoteCommand` (US-005 AC 10-12).

## Acceptance Criteria

### US-001

1. [unit] `NaxConfigSchema.parse({}).workflow.ci` equals `{ mode: "per-push" }`.
2. [unit] Parsing `workflow: { ci: { mode: "final", dispatchWorkflow: "ci.yml" } }` yields `workflow.ci` equal to `{ mode: "final", dispatchWorkflow: "ci.yml" }`.
3. [unit] `NaxConfigSchema.safeParse` of `workflow: { ci: { mode: "nightly" } }` reports `success: false`.
4. [unit] `isValidDispatchWorkflow` returns true for `"ci.yml"`, `".github/workflows/ci.yml"` and `"123456"`.
5. [unit] `isValidDispatchWorkflow` returns false for `""`, `"-ci.yml"` and `"ci.yml; rm -rf"`.
6. [unit] `NaxConfigSchema.safeParse` of `workflow: { ci: { dispatchWorkflow: "-x" } }` reports `success: false`.
7. [unit] `FIELD_DESCRIPTIONS["workflow.ci.mode"]` and `FIELD_DESCRIPTIONS["workflow.ci.dispatchWorkflow"]` are non-empty strings.
8. [unit] `ciAllowsReady("deferred")` returns false, and `ciAllowsReady("deferred", { waiveStarved: true })` returns false.
9. [unit] `ciReason("deferred")` returns `CI deferred: the final CI run starts once nothing else keeps the PR a draft`.
10. [unit] `ciReason("deferred", "no final run on abc")` returns `CI deferred: no final run on abc`.
11. [unit] `readinessReasons` given facts with every other condition clear and `ci: "deferred"` returns exactly the one `ciReason("deferred")` string.

### US-002

1. [unit] `readFinalCiOnce` for a GitHub target with `workflow: "ci.yml"` runs `["gh", "api", "--hostname", "github.com", "repos/o/r/actions/workflows/ci.yml/runs?head_sha=<head>&event=workflow_dispatch&per_page=1"]` through `_ciFinalDeps.run`.
2. [unit] `readFinalCiOnce` for a GitHub target with no `workflow` returns outcome `unavailable` with detail `workflow.ci.dispatchWorkflow is not set` and runs no command.
3. [unit] `readFinalCiOnce` returns outcome `deferred` and no `run` when the reply is `{"workflow_runs": []}`.
4. [unit] `readFinalCiOnce` returns outcome `pending` and `run` `{ id: "77", url: "<html_url>" }` when the newest run has `status` `in_progress`.
5. [unit] `readFinalCiOnce` returns outcome `green`, with the run URL in `detail`, for a run with `status` `completed` and `conclusion` `success`.
6. [unit] `readFinalCiOnce` returns outcome `failed` for a completed run with `conclusion` `failure`, and also for `conclusion` `cancelled`.
7. [unit] `readFinalCiOnce` returns outcome `unavailable` for a completed run with `conclusion` `skipped`.
8. [unit] `readFinalCiOnce` returns outcome `unavailable` with the stub's stderr in `detail` when the read exits 1.
9. [unit] `runFinalCi` for a GitHub target with no `workflow` returns outcome `unavailable`, detail `workflow.ci.dispatchWorkflow is not set`, `started: false`, and runs no command.
10. [unit] `runFinalCi` returns outcome `green` with `started: false` and never runs the `dispatches` argv when the first read finds a completed successful run on the head.
11. [unit] `runFinalCi` returns outcome `failed` with `started: false` and never runs the `dispatches` argv when the first read finds a completed failed run on the head.
12. [unit] `runFinalCi` waits on an `in_progress` run found by the first read, polling `repos/o/r/actions/runs/77`, returns `green` once that read reports `success`, `started: false`, and never runs the `dispatches` argv.
13. [unit] `runFinalCi` runs `["gh", "api", "--hostname", "github.com", "-X", "POST", "repos/o/r/actions/workflows/ci.yml/dispatches", "-f", "ref=feat/x"]` exactly once when the first read finds no run, for `branch: "feat/x"`.
14. [unit] After that dispatch, when the next read lists run 77 and its run read reports `success`, `runFinalCi` returns `green`, `started: true` and `run.id` `"77"`.
15. [unit] `runFinalCi` returns outcome `unavailable` with detail starting `could not start the final CI run:` and `started: false` when the `dispatches` call exits 1.
16. [unit] `runFinalCi` returns outcome `unavailable` with a detail saying the dispatched run did not appear when every read after the dispatch lists no run until the stubbed clock passes `timeoutMs`.
17. [unit] `runFinalCi` returns outcome `pending` when the run read still reports `in_progress` once the stubbed clock passes `timeoutMs`.
18. [unit] `runFinalCi` returns outcome `unavailable` after three consecutive run reads exit 1.
19. [unit] `runFinalCi` returns outcome `green` when two run reads exit 1 and the third reports `success`.
20. [unit] `runFinalCi` returns outcome `pending` with detail `aborted` when its `signal` is already aborted after the dispatch.
21. [unit] `runFinalCi` returns outcome `unavailable` with both shas in `detail` when the run read reports a `head_sha` other than the target's `head`.

### US-003

1. [unit] `readFinalCiOnce` for a GitLab target (`host` `gitlab.example.com`, `repo` `g/p`) runs `["glab", "api", "--hostname", "gitlab.example.com", "projects/g%2Fp/pipelines?sha=<head>&source=api&per_page=1"]`.
2. [unit] `readFinalCiOnce` for a GitLab target returns outcome `deferred` and no `run` when the reply is `[]`.
3. [unit] `readFinalCiOnce` for a GitLab target returns outcome `pending` and `run` `{ id: "9", url: "<web_url>" }` for `[{"id": 9, "status": "running", "web_url": "<web_url>", "sha": "<head>"}]`.
4. [unit] `readFinalCiOnce` for a GitLab target returns outcome `green` for pipeline status `success`.
5. [unit] `readFinalCiOnce` for a GitLab target returns outcome `failed` for pipeline status `failed`, and also for `canceled`.
6. [unit] `readFinalCiOnce` for a GitLab target returns outcome `unavailable` for pipeline status `skipped`, and also for `manual`.
7. [unit] `runFinalCi` for a GitLab target with no `workflow` does not return the `dispatchWorkflow is not set` refusal; when the first read is `[]` it runs `["glab", "api", "--hostname", "gitlab.example.com", "-X", "POST", "projects/g%2Fp/pipeline?ref=feat%2Fx"]` for `branch: "feat/x"`.
8. [unit] When that start reply is `{"id": 9, "web_url": "<web_url>", "sha": "<head>", "status": "created"}` and the read of `projects/g%2Fp/pipelines/9` then reports `success`, `runFinalCi` returns `green`, `started: true`, `run.id` `"9"`, and runs no `pipelines?sha=` read after the start.
9. [unit] `runFinalCi` for a GitLab target returns outcome `unavailable` with both shas in `detail`, and runs no `pipelines/9` read, when the start reply's `sha` is not the target's `head`.
10. [unit] `runFinalCi` for a GitLab target returns outcome `unavailable` with detail starting `could not start the final CI run:` when the start call exits 1.
11. [unit] `readFailedChecks` for a GitLab ref with `{ pipelineId: "9" }` reads `projects/g%2Fp/pipelines/9/jobs?scope[]=failed&per_page=100` and never reads `merge_requests/<n>/pipelines`.
12. [unit] `readFailedChecks` for a GitLab ref with `{ pipelineId: "9" }` returns one `FailedCheck` per failed job of that reply that is not `allow_failure`.
13. [unit] `readFailedChecks` for a GitHub ref with `{ pipelineId: "9" }` reads `repos/o/r/commits/<head>/check-runs?per_page=100&filter=latest`, as without the option.

### US-004

1. [unit] With `workflow.ci.mode` `"per-push"`, `publish` in `pr` mode calls `_featureDeps.waitForChecks` and never calls `_featureDeps.runFinalCi`.
2. [unit] With `workflow.ci` `{ mode: "final", dispatchWorkflow: "ci.yml" }`, no readiness reason and an approving advisor, `publish` calls `_featureDeps.runFinalCi` once with `head` equal to the pushed HEAD, `branch` equal to the feature branch and `workflow` `"ci.yml"`, and never calls `_featureDeps.waitForChecks`.
3. [unit] In that case, when `runFinalCi` returns outcome `green`, `publish` returns outcome `ready`.
4. [unit] In that case, when `runFinalCi` returns outcome `failed`, `publish` returns outcome `draft` with `ci` `failed`.
5. [unit] In final mode with a red final-gates record (a readiness reason), `publish` returns outcome `draft`, `ci` `deferred` and the `ciReason("deferred")` text in `reasons`, and calls neither `runFinalCi` nor `waitForChecks`.
6. [unit] In final mode with every condition clear and an advisor that does not approve, `publish` returns outcome `draft` and `ci` `deferred`, and calls neither `runFinalCi` nor `waitForChecks`.
7. [unit] In final mode the publish outcome's `ciFinal` is `{ workflow: "ci.yml", run: { id: "77", url: "<url>" } }` when `runFinalCi` returned that run, and `{ workflow: "ci.yml" }` when CI was deferred.
8. [unit] In `"per-push"` mode the publish outcome has no `ciFinal` key.
9. [unit] In final mode, when `runFinalCi` returns `started: true` and outcome `green`, `publish` calls `_featureDeps.postPrComment` once with a body containing the first 12 characters of the head, `green` and the run URL.
10. [unit] In final mode, when `runFinalCi` returns `started: false`, `publish` never calls `_featureDeps.postPrComment`.
11. [unit] In final mode, when `_featureDeps.postPrComment` throws, `publish` still returns outcome `ready` for a green final run and logs a `warn` line.
12. [unit] `ciRepairPlan` given a publish outcome with `ciFinal.run.id` `"9"` and `ci` `failed` calls the `readCiFailures` step with `{ url, head, pipelineId: "9" }`.
13. [unit] `ciRepairPlan` given a publish outcome with no `ciFinal` calls the `readCiFailures` step with an input that has no `pipelineId` key.
14. [unit] `readCiFailuresFor(fc, { url, head, pipelineId: "9" })` calls `_ciFailuresDeps.readFailedChecks` with options `{ pipelineId: "9" }`.
15. [unit] The publish step's record patch carries the outcome's `ciFinal`, and the `publish` node's `produces` contains `"ciFinal"`.
16. [unit] With `workflow.publish` `"push"` and final mode, `publish` calls `_featureDeps.waitForChecks` and never calls `_featureDeps.runFinalCi`.
17. [unit] `ciRemainingAfterRepair` given a publish outcome with `ciFinal.run.id` `"9"`, `ci` `failed` and the repair rounds spent calls the `readCiFailures` step with `{ url, head, pipelineId: "9" }`.
18. [unit] The publish step run with a per-push outcome (no `ciFinal`) on a record that holds `ciFinal: { workflow: "ci.yml" }` returns a record patch in which `ciFinal` is not that earlier value.
19. [unit] In final mode `publish` passes `timeoutMs` equal to `workflow.timeouts.ciWaitMs` and `pollMs` equal to `workflow.timeouts.ciPollMs` to `runFinalCi`.

### US-005

1. [unit] With `workflow.ci.mode` `"per-push"`, `runBotFix`'s ready pass on a draft workflow PR calls `_fixReportDeps.waitForChecks` and never calls `runFinalCi`.
2. [unit] With `workflow.ci` `{ mode: "final", dispatchWorkflow: "ci.yml" }`, `runBotFix`'s ready pass on a draft workflow PR with every item ruled and no open finding calls `runFinalCi` once with `head` equal to the expected PR head, `branch` equal to `env.info.headRef` and `workflow` `"ci.yml"`, and never calls `_fixReportDeps.waitForChecks`.
3. [unit] In that case a `green` final run marks the PR ready (the mark-ready argv runs) and a `failed` one leaves `markedReady` false with a `readyHeld` naming `failed`.
4. [unit] In final mode the ready pass on a draft PR without the nax workflow marker also calls `runFinalCi` instead of `_fixReportDeps.waitForChecks`.
5. [unit] In final mode the ready pass with an open blocking finding returns that finding hold and never calls `runFinalCi`.
6. [unit] In final mode the ready pass posts one PR comment naming the head, the outcome and the run URL when `runFinalCi` returns `started: true` with `green` or `failed`, and posts none when it returns `started: false`.
7. [unit] `readHeadCi` with the final-mode part `{ ciMode: "final", ref, workflow: "ci.yml" }` and `repoRoot` `"/repo"` returns the result of `_gateBaselineDeps.readFinalCiOnce` called with `{ ref, head: headSha, workflow: "ci.yml", cwd: "/repo" }`, and never calls `_gateBaselineDeps.readChecksOnce`.
8. [unit] `runBotReview` with `workflow.ci` `{ mode: "final", dispatchWorkflow: "ci.yml" }` in its config calls `_botReviewDeps.readHeadCi` with an input carrying `ciMode: "final"`, the review's `ref` and `workflow: "ci.yml"`.
9. [unit] The bot fix gate baseline (`classifyRedGates`, reached from a red gate run in `runBotFix`) with `workflow.ci.mode` `"final"` calls `readHeadCi` with an input carrying `ciMode: "final"` and `env.ref`, and its `ciOutcome` is the outcome that read returned.
10. [unit] `workflowPromoteCommand` for a run whose record carries `ciFinal: { workflow: "ci.yml" }` calls `forgeDeps.readFinalCiOnce` with `workflow` `"ci.yml"` and the current head, and never calls `forgeDeps.waitForChecks`.
11. [unit] In that case a `deferred` read fails the `ci-green` check with a detail starting `ci deferred:`, and a `green` read passes it.
12. [unit] `workflowPromoteCommand` for a run whose record has no `ciFinal` calls `forgeDeps.waitForChecks` and never calls `forgeDeps.readFinalCiOnce`.

### US-006

**No-test:** documentation only.

1. [review] `docs/guides/workflow-mode.md` has a section headed `CI once on the final head` that names `workflow.ci.mode` `"final"`, says the final run starts only when CI is the last thing keeping the PR a draft, and names the `deferred` CI state.
2. [review] That section has a GitHub Actions snippet with a `workflow_dispatch` trigger and the job condition `github.event_name != 'pull_request' || github.event.pull_request.draft == false`, and says not to add `ready_for_review` to the `pull_request` types.
3. [review] That section has a GitLab CI snippet whose `workflow:rules` run `$CI_PIPELINE_SOURCE == "api"` and stop merge-request pipelines on draft MRs.
4. [review] `docs/guides/configuration.md`'s `workflow` key table lists `ci.mode` (default `"per-push"`) and `ci.dispatchWorkflow` (no default, GitHub only).
