---
title: Workflow Mode
description: The default execution mode for nax run - the per-story loop, the feature workflow, publishing, and the workflow config block
---

# Workflow Mode

Workflow mode is the only execution mode for `nax run`. `execution.mode` accepts only `"workflow"`, which is
also the default when the key is absent. The decision and its trade-offs are in
[ADR-034](../adr/ADR-034-workflow-execution-mode.md). The code lives in `packages/nax/src/workflow/`.

`execution.mode: "pipeline"` and `execution.maxIterations` are rejected at config load
(`CONFIG_PIPELINE_MODE_REMOVED`).

```json
{
  "execution": { "mode": "workflow" },
  "workflow": {
    "maxFixRounds": 5,
    "maxBranchFixRounds": 2,
    "finalGateRepairRounds": 1,
    "preflight": true,
    "publish": "pr",
    "interruptRetry": { "maxAttempts": 1, "budgetMultiplier": 0.5 },
    "timeouts": { "reportMs": 600000 }
  }
}
```

## How a run is organised

A run has two levels:

1. **Per story**, in dependency order, one story at a time: an implement turn, deterministic gates, an LLM
   story review, and a bounded fix loop. Each story closes with an end state.
2. **Per feature**, once after the last story: repo gates, one whole-branch review, branch fix rounds with a
   scoped re-review each, adjudication, final gates, and publishing.

Gates are deterministic. The LLM reviewers and the advisor decide what to fix and what to defer. Nothing in
the workflow merges a pull request. In a monorepo the repo gates run the root `quality.commands` once per gate
key; a package overlay supplies only a gate the root leaves unconfigured (see
[Monorepo Support](monorepo.md#repo-gates-the-root-wins-per-gate)).

### Per-story loop

1. **Implement.** One implementer session per story writes the tests and the code, runs them, commits, and
   writes a report. If the implementer produces no work, a no-work ladder retries before the story closes as
   `complete-gate-open`.
2. **Gates.** After each turn: `lint`, `typecheck` and `scoped` (scoped tests). Gate names are the
   `GateName` values `lint`, `typecheck`, `scoped` and `full-suite`.
3. **Story review.** When the gates are green, one review session returns a spec verdict and a quality verdict
   over the story diff. A verdict of "changes" with no blocking finding is treated as a finding, so the fix
   pass always has something to act on.
4. **Fix rounds.** Open findings go back to the implementer. The run allows up to `workflow.maxFixRounds`
   rounds (default 5). Rounds after the warm cap are fresh sessions. Minor findings are recorded in the ledger
   as deferred items and do not re-enter the loop.
5. **Full suite.** Once the review passes, the `full-suite` gate runs once.
6. **Residual.** Findings still open when the rounds run out go to one batched advisor call. A missing or failed
   answer becomes a `hold`.

### Step limits

Each implementer turn (implement, restart, advisor answer or fix round) has a step limit: the
`workflow.timeouts.implementMs` implement limit for an implement turn, and the `workflow.timeouts.fixMs` fix
limit for a fix turn. When a turn hits it, the story does not restart from scratch. nax sends a *continue* turn
on the same warm session, at `workflow.interruptRetry.budgetMultiplier` of the limit that was hit (default 0.5)
and for up to `workflow.interruptRetry.maxAttempts` tries (default 1; `0` turns the continue off). The continue
prompt lists the files changed since the story base and tells the agent not to redo work already on disk.

When the tries are spent and the turn is still stopped, nax auto-commits the dirty tree and tells the story
reviewer the implementer was interrupted, so the work is reviewed rather than lost. A missing `report.md` is
handled separately: when the implementer replies without one, one more turn asks for it, bounded by
`workflow.timeouts.reportMs` (default 10 minutes).

The story closes with one of three end states:

| End state | Meaning |
|:----------|:--------|
| `complete` | Gates green, review clean, no rulings |
| `complete-with-rulings` | Closed, but the advisor or the default hold ruled on at least one residual item |
| `complete-gate-open` | A gate is still red, the implementer produced no work, the workflow errored, or the cost limit stopped the loop |

A story whose setup fails before the implementer runs (for example git cannot be read) gets no end state. It
stays pending and the run stops there with an error, because the next story would fail the same way. Fix the cause
and run again.

The cost limit is `execution.costLimit` (USD, default 30). When it is reached, the story loop stops with
reason `cost-limit`.

### Feature workflow

After the last story, the feature runs these steps in order (`FeatureStep`):

| Step | What it does |
|:-----|:-------------|
| `repo-gates` | Repo-level quality gates (`quality.commands`) |
| `branch-review` | One review of the whole branch |
| `branch-fix` | Fix pass on the branch findings; repeated up to `workflow.maxBranchFixRounds` (default 2) |
| `branch-rereview` | Scoped re-review after each branch fix round |
| `adjudicate` | Advisor adjudication of what remains |
| `final-gates` | Repo gates again |
| `gate-repair` | Up to `workflow.finalGateRepairRounds` (default 1) repair passes, only if the branch fix turned a green gate red |
| `publish` | See [Publishing](#publishing) |
| `done` | Record closed |

If the cost limit is reached, the feature skips the agent steps, runs the final gates, and publishes a draft.
If a prior record exists for the same HEAD and is finished, the feature is skipped. A crashed run resumes at
its recorded step.

## Publishing

`workflow.publish` selects how far publishing goes:

| Value | Behaviour |
|:------|:----------|
| `"pr"` (default) | Commit the ledger, push, open or find a draft PR/MR, wait for CI, ask the advisor for approval only when no deterministic reason keeps the PR a draft, then promote the draft or leave it as a draft |
| `"push"` | Commit the ledger, push, wait for CI, stop. nax opens no PR. On GitHub, when the branch has no pull request, the wait reads the check runs of the pushed commit |
| `"none"` | Touches nothing |

The feature ends with one outcome: `ready`, `draft`, `local-only` or `pushed`. A non-feature branch, a dry
run, or no configured forge ends as `local-only`.

Set `workflow.prBase` in config, or pass `nax run --pr-base <branch>`, to make the PR/MR target that branch
instead of the forge default. The branch review compares against the merge-base with
`origin/<branch>`. nax does not fetch: when `workflow.prBase` is set, setup refuses the run if the local
`origin/<branch>` remote-tracking branch is missing, regardless of whether precheck is enabled.

At setup, nax warns if the PR would include commits on the branch that predate the run. This warning applies
whether or not `workflow.prBase` is set. A resumed feature keeps the seed recorded in its existing workflow
record; changing `workflow.prBase` mid-feature changes the seed only when a fresh record is created.

Readiness is decided by deterministic reasons first. These include failing final gates, failed or conflicting CI,
no CI checks reported, stories that are `complete-gate-open` or not run, rulings flagged for a human, a branch
review that did not run or left items unread, and a ledger that did not reach the branch. The advisor is
consulted only when none of these apply.

PR bodies list the closing issues the feature spec declares with a `Closes:` line outside any code fence, for
example `Closes: #12, #13`. Prose mentions of issues are not parsed.

CI waiting uses `workflow.timeouts.ciWaitMs` (default 20 minutes) and polls every `ciPollMs` (default 30 s).
A timeout with no checks reads as `no-checks`. Slow CI reads as `pending`. Neither counts as a failure.

### CI once on the final head

Set `workflow.ci.mode` to `"final"` to opt into one CI run on the head that is about to be
marked ready. The default, `"per-push"`, keeps the existing behavior. In final mode, CI starts
only when CI is the last thing keeping the PR a draft: `nax run` first needs all other readiness
conditions to hold and the advisor to approve, and `nax bot fix` must have settled every item with
no open finding. Intermediate pushes do not trigger a CI wait. The final run is started on the
exact head, and nax marks the PR ready only after that run is green. A failed run follows the
existing CI-repair path.

Until a final run exists for the head, CI has the `deferred` state. It is not green and does not
allow readiness; it means the final run starts when no other condition keeps the PR a draft.
`workflow.publish: "push"` is unchanged: it opens no draft PR, so its CI wait remains per-push.

This mode requires repository-owned CI configuration; nax does not create or edit these files.
For GitHub Actions, retain the pull-request trigger and add `workflow_dispatch`. Gate the jobs so
pull-request runs skip draft PRs while workflow dispatch can run:

```yaml
name: CI
on:
  pull_request:
  workflow_dispatch:

jobs:
  test:
    if: github.event_name != 'pull_request' || github.event.pull_request.draft == false
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test
```

Do not add `ready_for_review` to the `pull_request` event types. nax marks the PR ready after the
green final run, so that event would start a second full run.

For GitLab CI, allow API-created pipelines (the source nax uses), stop merge-request pipelines for
draft MRs, and stop ordinary push pipelines on feature branches — a push pipeline on the branch runs
for every intermediate nax push, which is the CI budget this mode exists to save:

```yaml
workflow:
  rules:
    - if: '$CI_PIPELINE_SOURCE == "api"'
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event" && $CI_MERGE_REQUEST_TITLE =~ /^Draft:|^\[Draft\]|^\(Draft\)/'
      when: never
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
    - if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH'
    - when: never
```

These rules create a pipeline only for an API call, a non-draft merge request, and a push to the
default branch; any other push to a feature branch matches the final `when: never`. Repository-specific
exceptions — tag pipelines, scheduled runs, a protected release branch — belong **above** that final
`when: never` as their own `if:` rule, so the rule order stays "what runs, then everything else does
not". Keep the two `api` and `merge_request_event` rules first: `"api"` is how nax starts the final
pipeline, and a pushing rule placed above it would start a full pipeline on every intermediate push
again.

On GitHub, `workflow.ci.dispatchWorkflow` must name the workflow file (for example, `ci.yml`) to
dispatch. If final mode is enabled without it, nax reports CI unavailable with detail
`workflow.ci.dispatchWorkflow is not set`, keeps the PR draft, and makes no final-CI lookup or
start forge call. See the [workflow configuration reference](configuration.md#workflow) for both
CI keys.

## What workflow mode changes

`applyWorkflowMode` (`src/config/workflow-mode.ts`) forces `advisor.enabled` on whatever the config says.

`acceptance.*`, `execution.storyIsolation` and `execution.worktreeDependencies` are removed keys: they are
dropped with a warning at config load. `nax run --parallel`, `-m/--max-iterations` and `--no-batch` exit with a
removal message; stories always run one at a time in the project checkout.

`routing.testStrategy` is still computed and stored (`tdd.strategy` feeds routing), but it selects no session
layout; the workflow story loop runs one implementer session. The story gate is the `full-suite` gate at story
level, and the `final-gates` step at feature level.

Rules are delivered lazily: the brief carries a rules index instead of the rule bodies, and native sessions
receive a rule's text when they first read or write a file it governs. Set `context.rules.delivery: "push"`
to restore pushed rules. See [Static Rules: Delivery in workflow mode](static-rules.md#delivery-in-workflow-mode).

## Advisor

In workflow mode the advisor answers only judgment calls: implementer questions, residual items after the fix
rounds, preflight, and the finish approval. A ruling is recorded in the run ledger and in the PR body. A ruling
that needs human confirmation is shown in the draft PR. The run does not stop to wait for it.

Advisor settings are in the `advisor` block; see the [Configuration Guide](configuration.md).

## Preflight

With `workflow.preflight` on (default), the advisor scans the PRD before the first story for stories that share
files or interfaces and for contradictions between the spec and the acceptance criteria. Its result is written to
`preflight.json`. The newest reusable `preflight.json` from an earlier run of the same feature is reused.

## Artifacts

Workflow state is written under the feature directory, so agents can read briefs and reports with their file
tools. The `workflow/` tree is git-ignored.

```text
.nax/features/<feature>/workflow/
  <runId>/
    ledger.md          run ledger: rulings, step lines, deferred minors
    preflight.json     pre-flight result (when enabled)
    <storyId>/         per-story brief, reports and review packages
```

## Configuration reference

All keys live under the top-level `workflow` block unless noted.

| Key | Default | Notes |
|:----|:--------|:------|
| `execution.mode` | `"workflow"` | `"workflow"` is the only accepted value |
| `execution.costLimit` | `30` | USD. See [Configuration](configuration.md) |
| `workflow.maxFixRounds` | `5` | Minimum 1. Per-story fix rounds |
| `workflow.maxBranchFixRounds` | `2` | Minimum 0. Feature-level branch fix rounds |
| `workflow.finalGateRepairRounds` | `1` | Minimum 0 |
| `workflow.preflight` | `true` | Advisor pre-flight before the first story |
| `workflow.publish` | `"pr"` | `"pr"`, `"push"` or `"none"` |
| `workflow.prBase` | unset | PR/MR target branch instead of the forge default; requires a local `origin/<branch>` ref. See [Publishing](#publishing) for setup and seed behavior. |
| `workflow.interruptRetry.maxAttempts` | `1` | Minimum 0. Continue turns after an implementer turn hits its step limit; `0` turns the continue off |
| `workflow.interruptRetry.budgetMultiplier` | `0.5` | Greater than 0 and at most 1. Each continue turn's budget as a fraction of the limit that was hit. See [Step limits](#step-limits) |
| `workflow.models.storyReview` | unset | Model for the story review |
| `workflow.models.branchReview` | unset | Model for the branch review |
| `workflow.models.branchFix` | unset | Model for the branch fix |
| `workflow.timeouts.implementMs` | 3600000 | Implement turn |
| `workflow.timeouts.fixMs` | 3600000 | Fix turn |
| `workflow.timeouts.reportMs` | 600000 | The turn that asks for a missing `report.md` |
| `workflow.timeouts.reviewMs` | 1800000 | Review turn |
| `workflow.timeouts.ciWaitMs` | 1200000 | Total CI wait |
| `workflow.timeouts.ciPollMs` | 30000 | CI poll interval |
| `context.rules.delivery` | `"index"` | `"push"` restores pushed rule bodies; see [Static Rules](static-rules.md#delivery-in-workflow-mode) |
| `context.rules.overrideDir` / `overrideMode` | unset / `"merge"` | Run-level rules directory (`nax run --rules-dir`) |
| `context.projectContext.file` / `mode` | unset / `"append"` | Run-level project context (`nax run --context-file`) |

## Related

- [ADR-034: Workflow Execution Mode](../adr/ADR-034-workflow-execution-mode.md)
- [Configuration Guide](configuration.md)
- [Static Rules](static-rules.md)
- [Story Router](story-router.md)
- [CLI Reference](cli-reference.md)
- [Permissions](permissions.md)
- [Approvals](approvals.md)
- [Documentation index](../README.md)
