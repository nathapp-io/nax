# SPEC: Configurable PR base branch for workflow publish

Closes: #3139

## Summary

A workflow-mode `nax run` opens its PR/MR against the forge's default branch, with no way to choose another. This feature adds `workflow.prBase`, an optional branch name, and a per-run override, `nax run --pr-base <branch>`. When it is set:

- The publish step opens the PR with `--base <b>` (GitHub) or `--target-branch <b>` (GitLab).
- The branch seed is taken from `origin/<b>` instead of `origin/HEAD`. The branch review and the approval advisor diff against that seed.
- An always-on guard at run setup refuses the run before any story when `origin/<b>` is missing. The guard does not depend on `NAX_PRECHECK` or `--skip-precheck`.

The same guard logs a warning when the PR would carry commits that predate the run. This warning fires whether or not `prBase` is set, and it is new behaviour for default configs. With `prBase` unset, the PR argv and the seed are exactly as today.

## Motivation

A repo whose integration branch is not the forge default cannot have nax open its PR against that branch. For example, the default is `main` but feature PRs go into `dev`. Three places build the PR with no base:

- `packages/nax/src/forge/pr.ts` `openPr()` builds `gh pr create --title … --body … --head <branch> [--draft]` or `glab mr create --title … --description … --source-branch <branch> [--draft]`.
- `packages/nax/src/finish/pr/open.ts` `openOrPromotePr()` builds its own create argv in the `!parsedView || parsedView.closed` branch, with no base.
- `packages/nax/src/workflow/finalize.ts` `prMode()` calls `openDraftFinishPr` and then `openOrPromotePr` with only `{ workdir, branch, title, forge }`.

So a run on a branch cut from `dev` opens a PR into `main`. Its diff carries every commit `dev` has and `main` lacks.

A second, silent defect follows from the same gap. `packages/nax/src/workflow/seed.ts` `resolveSeed()` takes the seed as `merge-base refs/remotes/origin/HEAD HEAD`. The branch review and the approval advisor diff `seed..HEAD`, so they would review all of `dev`'s extra commits as if this run had written them.

Retargeting the PR by hand (`gh pr edit <n> --base dev`) fixes the PR. `nax bot` already reads `baseRef` from the PR (`forge/pr-read.ts`). But the run's own review has already happened against the wrong range by then.

The existing precheck cannot carry the run-start refusal. `packages/nax/src/execution/lifecycle/precheck-runner.ts` `runPrecheckValidation` returns early unless `process.env.NAX_PRECHECK === "1"`, so it is off for a default local run.

## Design

### Approach

`workflow.prBase` is a plain optional string on the root-only `workflow` block, next to `workflow.publish`. The `--pr-base` flag follows the existing `--publish` flag:

- A pure mapping function in `src/cli/`.
- An early refusal in `bin/run-action.ts`, before any config loads.
- A CLI-layer override that deep-merges last.

`nax config` shows the resolved value.

**Default when unset: unchanged.** Inferring the base from the starting branch was rejected in #3139. It would silently retarget PRs for existing users who run from feature or stacked branches.

**The base must exist as the local remote-tracking ref** `refs/remotes/origin/<b>`. nax does not fetch. The existence check is `git rev-parse --verify --quiet refs/remotes/origin/<b>`. The local ref is also what `merge-base` needs for the seed, so the check and the seed agree by construction.

**Branch-name validation (argv safety).** `prBase` reaches `gh`/`glab` as an argv element, and a value starting with `-` would be parsed as a flag. One exported predicate, `isValidPrBase(value: string): boolean`, lives in `src/config/schemas-workflow.ts`. It is the single source for both the schema and the CLI refusal. A value is valid when it meets all of these:

- It is non-empty.
- Every character is in `A-Z a-z 0-9 . _ / -`.
- It does not start with `-` or `/`.
- It does not end with `/` or `.lock`.
- It contains neither `..` nor `//`.
- It is not exactly `HEAD`.

The schema uses `z.string().refine(isValidPrBase).optional()`.

**Run-setup guard, not precheck.** A new `packages/nax/src/execution/lifecycle/pr-base-guard.ts` exports two things:

- `runPrBaseGuard({ config, prd, workdir }): Promise<void>`.
- `_prBaseGuardDeps = { git }`, an injectable git runner whose default is `gitWithTimeout` from `@/utils/git`. That is the same hardened runner `_workflowDeps.git` uses.

`setupRun` (`packages/nax/src/execution/lifecycle/run-setup.ts`) calls the guard on the line after the `if (!skipPrecheck) { … } else { … }` precheck block. The call is unconditional, as a single dynamic-import line: `await (await import("./pr-base-guard")).runPrBaseGuard({ config, prd, workdir });`. `run-setup.ts` is at 597 lines and the source limit is 600, so the call must stay one line plus at most one comment line.

The guard's behaviour:

1. When `config.execution.mode !== "workflow"`, it returns at once.
2. When `workflow.prBase` is set and `refs/remotes/origin/<b>` does not resolve, it throws `NaxError` with code `PR_BASE_MISSING` and context `{ stage: "run-setup", prBase: <b> }`. This applies in every publish mode, `none` included, because the seed still uses `prBase`. A `rev-parse` call that rejects (git cannot be spawned, or `workdir` does not exist) counts as "does not resolve".
3. When `workflow.publish` (default `"pr"`) is `"pr"`, it resolves the PR target:
   - With `prBase` set, the target is `refs/remotes/origin/<prBase>`.
   - Otherwise it is the output of `git symbolic-ref refs/remotes/origin/HEAD`.
4. The probe is the first story's `storyGitRef` if any story has one, otherwise `HEAD`. A resumed run's own commits therefore do not count.
5. It runs `git rev-list --count <target>..<probe>`. When the count is above 0, it calls `getSafeLogger()?.warn("pr-base", <message>, { storyId: "_setup" })`.
6. In steps 3 to 5, a git call that rejects or exits non-zero means "unknown": no warning and no throw.

The guard runs on dry runs too: `dryRun` does not change it. A guard rejection writes no `status.json` state, unlike a precheck failure. It throws from inside `setupRun`'s existing try, before any checkout or feature lock is taken. The catch there already runs crash-handler cleanup and closes the runtime.

The warning is expected to fire on the common `nax plan` → commit spec and PRD → `nax run` flow. In that flow the branch already carries commits that the PR will include, and the warning says so.

### Integration

Symbols this feature only **reads** (verified):

- `resolvePublishCliOverride(value: string | undefined): PublishCliOverride | undefined` in `packages/nax/src/cli/run-publish-override.ts`. It returns `{ workflow: { publish } }`, `{ error }` or `undefined`.
- `resolveRunProjectContext(workdir, options)` and `refuseInvalidPublishOverride(options)` in `packages/nax/bin/run-action.ts`. Both are unit-tested in `packages/nax/test/unit/cli/run-action.test.ts`. `resolveRunProjectContext` currently sets `cliOverrides.workflow = publishOverride.workflow`.
- `isPublishableBranch(branch: string, defaultBranch?: string): boolean` in `packages/nax/src/utils/git.ts`.
- `readDefaultBranch(projectDir: string): Promise<string | undefined>` in `packages/nax/src/workflow/git.ts`.
- `_workflowDeps.git(args: string[], cwd: string)` in `packages/nax/src/workflow/step-context.ts`. This is the workflow's git seam. The new publish-time ref check in `publish-target.ts` goes through it, and `wireFinalize` in `packages/nax/test/helpers/finalize.ts` stubs it. Its default reply has exit code 0, so a "ref missing" test overrides the `rev-parse` reply.
- `_featureDeps` in `packages/nax/src/workflow/feature-deps.ts`. This is the publish I/O seam: `commitAndPush`, `openDraftFinishPr`, `openOrPromotePr`, `detectForge` and `forge`.
- `setupRun(options: RunSetupOptions)` in `packages/nax/src/execution/lifecycle/run-setup.ts`. It is tested through temp-dir fixtures, for example `run-setup-chat-asks.test.ts`.
- `NaxError(message, code, context)` in `packages/nax/src/errors.ts`.
- `gitWithTimeout` re-exported from `packages/nax/src/utils/git.ts`.

Symbols this feature **changes**. The baseline exists only to locate the code; the target is the interface to implement.

- **`OpenPrInput`** (`packages/nax/src/forge/pr.ts`)
  - Baseline: `{ title: string; body: string; branch: string; draft: boolean }`
  - Target: `{ title: string; body: string; branch: string; draft: boolean; base?: string }`.
  - When `base` is set, `openPr` appends `["--base", base]` (github) or `["--target-branch", base]` (gitlab), directly after the head/source-branch pair and before `--draft`. When `base` is unset, the argv is byte-identical to today's.
- **`OpenOrPromoteArgs`** (`packages/nax/src/finish/pr/open.ts`)
  - Baseline: `{ workdir; branch; title; body; forge; committedThisRun; keepDraft? }`
  - Target: the same fields plus `base?: string`.
  - The inline create argv in `openOrPromotePr` and the `openPr` call in `createDraftPr` both carry `base`, placed as in `openPr`.
- **`openDraftFinishPr(args, deps)`** (`packages/nax/src/finish/pr/open.ts`)
  - Baseline args: `{ workdir; branch; title; body; forge }`
  - Target args: `{ workdir; branch; title; body; forge; base?: string }`. `base` is passed through to `openPr`.
- **`PrParts.pr`** and **`prMode`** (`packages/nax/src/workflow/finalize.ts`)
  - Target: the `pr` object built in `prMode` gains `...(fc.workflow.prBase ? { base: fc.workflow.prBase } : {})`.
  - `finishPr` already spreads `...parts.pr` into `openOrPromotePr`'s args, so both PR calls carry it.
- **`publishTarget`** (`packages/nax/src/workflow/finalize.ts`)
  - Baseline: a file-local function in `finalize.ts`.
  - Target: moved to the new `packages/nax/src/workflow/publish-target.ts` and exported. It adds two checks, in this order, after the existing `isPublishableBranch` check and before forge detection:
    - The run branch equals `prBase`.
    - `refs/remotes/origin/<prBase>` does not resolve through `_workflowDeps.git`.
  - `finalize.ts` imports it. `finalize.ts` is exactly 600 lines. The budget is:
    - Removing `publishTarget` and its blank line frees 9 lines.
    - The import adds 1 line. `readDefaultBranch` drops out of the existing `./git` import, which stays one line.
    - The `pr` object in `prMode` is one 110-character line today. With the `base` spread, Biome wraps it to about 7 lines, a net of about +6.
    - `PrParts.pr` gains `; base?: string` on its existing line.
    - The result is about 598 lines. Keep it at or under 600; if the wrap pushes it over, build the `pr` object in a small helper in `publish-target.ts`.
- **`resolveSeed`** (`packages/nax/src/workflow/seed.ts`)
  - Baseline: `resolveSeed(projectDir: string, prd: PRD): Promise<string | null>`. It tries, in order: merge-base with `origin/HEAD`'s target, then with `main`, then the first story's `storyGitRef`.
  - Target: `resolveSeed(projectDir: string, prd: PRD, prBase?: string): Promise<string | null>`.
    - With `prBase`, it tries `merge-base refs/remotes/origin/<prBase> HEAD`, then the first story's `storyGitRef`. It never consults `origin/HEAD` or `main`.
    - Without `prBase`, it behaves as the baseline.
  - The call in `freshRecord` (`packages/nax/src/workflow/feature.ts`) passes `fc.workflow.prBase`.
- **`WorkflowConfig`** (`packages/nax/src/config/runtime-types-workflow.ts`) and **`WorkflowConfigObjectSchema`** (`packages/nax/src/config/schemas-workflow.ts`)
  - Target: add `prBase?: string` with the schema `z.string().refine(isValidPrBase).optional()` and no default.
- **`RunActionOptions`** (`packages/nax/bin/run-action.ts`)
  - Target: add `prBase?: string`.
  - `resolveRunProjectContext` sets `cliOverrides.workflow` from `resolveWorkflowCliOverrides({ publish: options.publish, prBase: options.prBase })`.
  - `refuseInvalidPublishOverride` refuses an error from that same function. It keeps its name.
- **`FIELD_DESCRIPTIONS`** (`packages/nax/src/cli/config-descriptions.ts`)
  - Target: add a `"workflow.prBase"` entry.

### CLI Behavior

`nax run -f <feature> --pr-base <branch>` sets `workflow.prBase` for this run only:

- It overrides every config layer (global, project, profile).
- It leaves every other `workflow` key, including `publish`, at its configured value.
- It combines with `--publish`: `--publish push --pr-base dev` yields `{ workflow: { publish: "push", prBase: "dev" } }`.

An invalid value is refused before any config loads: red stderr, exit 1, the same path `--publish` uses. When both flags are invalid, the `--publish` error is printed. The `--pr-base` refusal text is:

```
nax run --pr-base must be a branch name: letters, digits, ".", "_", "/" or "-", not starting with "-" or "/", not ending with "/" or ".lock", without ".." or "//", and not HEAD (got "-x")
```

### Failure Handling

| Condition | Where | Behaviour |
|:---|:---|:---|
| `prBase` set, `refs/remotes/origin/<b>` missing at run setup | `runPrBaseGuard` | Throws `NaxError` code `PR_BASE_MISSING`, message `workflow.prBase "<b>" not found at origin/<b> — run git fetch origin <b> or correct the branch name`; no story runs |
| `prBase` set, `refs/remotes/origin/<b>` missing at publish (`pr` or `push` mode; ref deleted mid-run) | `publishTarget` | Publish ends `local-only` with reason `PR base "<b>" not found at origin/<b>`; nothing is pushed |
| Run branch equals `prBase` (`pr` or `push` mode) | `publishTarget` | Publish ends `local-only` with reason `branch "<b>" is the PR base (workflow.prBase)`; nothing is pushed |
| Commits on the PR target's range that predate the run (`publish: "pr"`) | `runPrBaseGuard` | Warning only: `<N> commit(s) on this branch are not on origin/<target> and predate this run; the PR will include them`, where `<target>` is the branch name without `refs/remotes/origin/` |
| `rev-parse` for a set `prBase` rejects (git cannot spawn, `workdir` missing) | `runPrBaseGuard` | Treated as unresolved: throws `PR_BASE_MISSING` |
| Warning target cannot be resolved, or `symbolic-ref` / `rev-list` exits non-zero or rejects | `runPrBaseGuard` | No warning, no throw |
| Invalid `--pr-base` value | CLI | Refused, exit 1, message above |
| Invalid `workflow.prBase` in a config file | config load | `safeParse` issue at path `workflow.prBase`; the existing config-error path reports it |

## Out of Scope

- The `autoPr` post-run plugin (`packages/nax/src/plugins/builtin/auto-pr/`) is not changed and does not read `workflow.prBase`; it is a pipeline-era opt-in action, and pipeline mode is frozen.
- nax does not `git fetch` the base branch; a stale or missing `refs/remotes/origin/<b>` is the user's to refresh.
- An already-open PR whose base differs from `workflow.prBase` is not retargeted; nax updates its title and body as today and leaves its base alone.
- A resumed feature record keeps the seed it recorded; changing `workflow.prBase` after a feature's workflow has started takes effect on the seed only for a fresh record (a new feature, or a restart after HEAD moved). The docs say so.
- Inferring the base from the branch the run started on is not done; with `prBase` unset the PR targets the forge default branch as today.
- `nax bot review` / `nax bot fix` are unchanged; they already read the base from the PR.
- The chat job surface (`packages/nax/src/chat/jobs/`) does not expose `--pr-base`; a chat-launched run reads `workflow.prBase` from config only.
- Pipeline execution mode: `runPrBaseGuard` returns without effect when `execution.mode` is `"pipeline"`.
- The existing precheck (`packages/nax/src/precheck/`) is not changed.

## Stories

**US-001: `workflow.prBase` config key.** Workdir: `packages/nax`. No dependencies.
- Adds `isValidPrBase` and `prBase` to the workflow schema and runtime type, plus a `FIELD_DESCRIPTIONS` entry.
- Exports `isValidPrBase` from the `@/config` barrel (`packages/nax/src/config/index.ts`, the `./schemas-workflow` export list).

**US-002: the `--pr-base` run override.** Workdir: `packages/nax`. Depends on US-001.
- Adds `resolveWorkflowCliOverrides({ publish, prBase })` in a new `packages/nax/src/cli/run-workflow-overrides.ts`. It composes `resolvePublishCliOverride` (checked first) with the `--pr-base` mapping, and returns the merged `{ workflow: {...} }`, an `{ error }`, or `undefined`. It is exported from `packages/nax/src/cli/index.ts`.
- Adds `--pr-base <branch>` to the `run` command in `packages/nax/bin/nax.ts`, with the help text `Override workflow.prBase for this run: the branch the PR/MR targets`.
- Adds `prBase` to `RunActionOptions`, and wires `resolveRunProjectContext` and `refuseInvalidPublishOverride` in `packages/nax/bin/run-action.ts` through `resolveWorkflowCliOverrides`.

**US-003: publish opens the PR against `prBase`.** Workdir: `packages/nax`. Depends on US-001.
- Threads `base` through `openPr`, `openOrPromotePr` and `openDraftFinishPr`.
- Moves `publishTarget` out of `finalize.ts` into a new `packages/nax/src/workflow/publish-target.ts`, which adds the two prBase reasons.
- `prMode` adds `base` to its `pr` object, with the key absent when `prBase` is unset.

**US-004: the branch seed follows `prBase`.** Workdir: `packages/nax`. Depends on US-001.
- `resolveSeed` takes `prBase`, and `freshRecord` in `packages/nax/src/workflow/feature.ts` passes `fc.workflow.prBase`.

**US-005: run-setup guard for the PR base.** Workdir: `packages/nax`. Depends on US-001.
- Adds `packages/nax/src/execution/lifecycle/pr-base-guard.ts` with `runPrBaseGuard` and `_prBaseGuardDeps`.
- `setupRun` calls the guard unconditionally, in one line, right after the precheck block.

**US-006: document `workflow.prBase` and `--pr-base`.** Workdir: `.`. Depends on US-001, US-002, US-003, US-004, US-005.
**No-test:** documentation only; no runtime behaviour.

### Context Files

**US-001**
- `packages/nax/src/config/schemas-workflow.ts` — `WorkflowConfigObjectSchema`
- `packages/nax/src/config/runtime-types-workflow.ts` — `WorkflowConfig`
- `packages/nax/src/cli/config-descriptions.ts` — `FIELD_DESCRIPTIONS` workflow entries

**US-002**
- `packages/nax/src/cli/run-publish-override.ts` — the mapping pattern to mirror and compose
- `packages/nax/bin/run-action.ts` — `resolveRunProjectContext`, `refuseInvalidPublishOverride`, `RunActionOptions`
- `packages/nax/bin/nax.ts` — the `run` command's `--publish` option declaration
- `packages/nax/test/unit/cli/run-publish-override.test.ts` — mapping and `spawnNax` test shapes to mirror

**US-003**
- `packages/nax/src/workflow/finalize.ts` — `publishTarget`, `prMode`, `finishPr`, `publish`
- `packages/nax/src/finish/pr/open.ts` — `openOrPromotePr`, `openDraftFinishPr`, `createDraftPr`
- `packages/nax/src/forge/pr.ts` — `openPr`, `OpenPrInput`
- `packages/nax/test/helpers/finalize.ts` — `wireFinalize`, the publish test harness
- `packages/nax/test/unit/forge/pr.test.ts` — argv test shape

**US-004**
- `packages/nax/src/workflow/seed.ts` — `resolveSeed`
- `packages/nax/src/workflow/feature.ts` — `freshRecord`, `startRecord`
- `packages/nax/test/unit/workflow/seed.test.ts` — `fakeGit` test shape
- `packages/nax/test/unit/workflow/_feature-run-harness.ts` — the `runWorkflowFeature` harness

**US-005**
- `packages/nax/src/execution/lifecycle/run-setup.ts` — `setupRun` and the precheck block
- `packages/nax/src/execution/lifecycle/precheck-runner.ts` — the opt-in gate this guard must not sit behind
- `packages/nax/test/unit/execution/lifecycle/run-setup-chat-asks.test.ts` — `setupRun` fixture shape

**US-006**
- `docs/guides/configuration.md` — the `workflow` table
- `docs/guides/workflow-mode.md` — the Publishing section

### Creates

**US-002**
- `packages/nax/src/cli/run-workflow-overrides.ts`
- `packages/nax/test/unit/cli/run-workflow-overrides.test.ts`

**US-003**
- `packages/nax/src/workflow/publish-target.ts`
- `packages/nax/test/unit/workflow/publish-target.test.ts`

**US-005**
- `packages/nax/src/execution/lifecycle/pr-base-guard.ts`
- `packages/nax/test/unit/execution/lifecycle/pr-base-guard.test.ts`

### Modifies

**US-001**
- `packages/nax/src/config/index.ts` — add `isValidPrBase` to the named-export list from the workflow schema module, so the new CLI module imports it from the config barrel; internal-path imports are banned in source files.

**US-002**
- `packages/nax/test/unit/cli/run-action.test.ts` — add the `--pr-base` cases for `resolveRunProjectContext` and `refuseInvalidPublishOverride`. The existing assertions stay as they are: `cliOverrides.workflow` equals `{ publish: "none" }` for `--publish none` alone, and there is no `workflow` key when neither flag is passed.

### Seams

- US-001 → US-002: `isValidPrBase`, imported from `@/config` by `run-workflow-overrides.ts`; the US-002 refusal ACs exercise it.
- US-001 → US-003, US-004 and US-005: `WorkflowConfig.prBase` is the only channel.
  - US-003 reads `fc.workflow.prBase` in `prMode` and `publishTarget`.
  - US-004 reads it in `freshRecord`.
  - US-005 reads `config.workflow?.prBase`.
- US-002: the outermost entry point is the `nax run` process itself; one `[cli]` AC spawns it with `--pr-base -x`, proving the commander option is declared and refused. `resolveRunProjectContext` and `refuseInvalidPublishOverride` (`run-action.test.ts`) cover the mapping into `cliOverrides.workflow`.
- US-003: `publish()` is the entry point that reaches `openDraftFinishPr` and `openOrPromotePr` (via `prMode` → `finishPr`) and `publishTarget`. The ACs use `wireFinalize`. Its default `_workflowDeps.git` reply is `{ stdout: "", exitCode: 0 }`, so the ref resolves unless the test overrides the `rev-parse` reply. Its `openDraftFinishPr` and `openOrPromotePr` stubs log only the body, so the `base` ACs re-assign those two `_featureDeps` fields after `wireFinalize()` to capture the args object. The shared helper is not edited.
- US-004: `runWorkflowFeature()` is the entry point that reaches `resolveSeed` on a fresh record (`startRecord` → `freshRecord`). The AC stubs `_workflowDeps.git` and asserts the seed on the record handed to the feature machine.
- US-005: `setupRun()` is the entry point that reaches `runPrBaseGuard`. The ACs use a real temp git repo, so the guard's default git runner is exercised, and `NAX_PRECHECK` stays unset.

## Acceptance Criteria

### US-001

- [unit] `NaxConfigSchema.safeParse` of a config with no `workflow` block succeeds and the parsed `workflow.prBase` is `undefined`.
- [unit] `NaxConfigSchema.safeParse` of `{ workflow: { prBase: "dev" } }` succeeds with `workflow.prBase === "dev"`.
- [unit] `NaxConfigSchema.safeParse` of `{ workflow: { prBase: "release/2.0" } }` succeeds with `workflow.prBase === "release/2.0"`.
- [unit] `isValidPrBase("-x")` returns `false`.
- [unit] `isValidPrBase("a..b")` returns `false`.
- [unit] `isValidPrBase("")` returns `false`.
- [unit] `isValidPrBase("dev branch")` returns `false`.
- [unit] `isValidPrBase("HEAD")` returns `false`.
- [unit] `isValidPrBase("dev/")` returns `false`.
- [unit] `isValidPrBase("x.lock")` returns `false`.
- [unit] `isValidPrBase("a//b")` returns `false`.
- [unit] `NaxConfigSchema.safeParse` of `{ workflow: { prBase: "-x" } }` fails with an issue whose path is `["workflow", "prBase"]`.
- [unit] `FIELD_DESCRIPTIONS["workflow.prBase"]` is a non-empty string.

### US-002

- [unit] `resolveWorkflowCliOverrides({})` returns `undefined`.
- [unit] `resolveWorkflowCliOverrides({ prBase: "dev" })` returns `{ workflow: { prBase: "dev" } }`.
- [unit] `resolveWorkflowCliOverrides({ publish: "push", prBase: "dev" })` returns `{ workflow: { publish: "push", prBase: "dev" } }`.
- [unit] `resolveWorkflowCliOverrides({ prBase: "" })` returns an `{ error }` whose text is the `--pr-base` refusal with `(got "")`.
- [unit] `resolveWorkflowCliOverrides({ publish: "bogus", prBase: "-x" })` returns an `{ error }` equal to the error `resolvePublishCliOverride("bogus")` returns.
- [unit] `resolveRunProjectContext` in a directory with no `.nax`, with options `{ feature: "f1", prBase: "dev" }`, yields `cliOverrides.workflow` equal to `{ prBase: "dev" }`.
- [unit] `resolveRunProjectContext` with options `{ feature: "f1", publish: "push", prBase: "dev" }` yields `cliOverrides.workflow` equal to `{ publish: "push", prBase: "dev" }`.
- [unit] `refuseInvalidPublishOverride` with options `{ feature: "f1", prBase: "-x" }` writes the `--pr-base` refusal text to stderr and calls `process.exit(1)`.
- [unit] `refuseInvalidPublishOverride` with options `{ feature: "f1", prBase: "dev" }` neither writes to stderr nor calls `process.exit`.
- [cli] Spawning `nax run -f f1 -d <projectDir> --pr-base -x` exits with code 1 and prints the `--pr-base` refusal text with `(got "-x")` on stderr.
- [integration] `loadConfig` on a project whose `.nax/config.json` sets `workflow: { prBase: "main", maxFixRounds: 2 }`, with the overrides from `resolveWorkflowCliOverrides({ prBase: "dev" })`, resolves both `workflow.prBase === "dev"` and `workflow.maxFixRounds === 2`.

### US-003

- [unit] `openPr("github", { title: "T", body: "B", branch: "feat/x", draft: true, base: "dev" }, deps, cwd)` runs exactly `["gh", "pr", "create", "--title", "T", "--body", "B", "--head", "feat/x", "--base", "dev", "--draft"]`.
- [unit] `openPr("gitlab", { title: "T", body: "B", branch: "feat/x", draft: true, base: "dev" }, deps, cwd)` runs exactly `["glab", "mr", "create", "--title", "T", "--description", "B", "--source-branch", "feat/x", "--target-branch", "dev", "--draft"]`.
- [unit] `openPr("github", { title: "T", body: "B", branch: "feat/x", draft: false }, deps, cwd)` with no `base` runs exactly `["gh", "pr", "create", "--title", "T", "--body", "B", "--head", "feat/x"]`.
- [unit] `openOrPromotePr` with `forge: "github"`, `base: "dev"`, no `keepDraft`, and a view command exiting non-zero runs a create argv equal to `["gh", "pr", "create", "--title", <title>, "--body", <body>, "--head", <branch>, "--base", "dev"]`.
- [unit] `openOrPromotePr` with `forge: "gitlab"`, `base: "dev"`, no `keepDraft`, and a view command exiting non-zero runs a create argv whose last four elements are `"--source-branch", <branch>, "--target-branch", "dev"`.
- [unit] `openOrPromotePr` with `forge: "github"`, `base: "dev"`, `keepDraft: true`, and a view command exiting non-zero runs a create argv whose last three elements are `"--base", "dev", "--draft"`.
- [unit] `openDraftFinishPr` with `forge: "github"`, `base: "dev"`, and an open-PR check that finds none runs a create argv whose last three elements are `"--base", "dev", "--draft"`.
- [unit] `publish` in `pr` mode (via `wireFinalize`) with `fc.workflow.prBase === "dev"`, on branch `feat/x`, calls `_featureDeps.openDraftFinishPr` with an args object whose `base` is `"dev"`.
- [unit] `publish` in `pr` mode with `fc.workflow.prBase === "dev"`, on branch `feat/x`, calls `_featureDeps.openOrPromotePr` with an args object whose `base` is `"dev"`.
- [unit] `publish` in `pr` mode with `fc.workflow.prBase` unset calls `_featureDeps.openDraftFinishPr` with an args object that has no `base` key.
- [unit] `publish` in `pr` mode with `fc.workflow.prBase === "dev"` on branch `dev` returns outcome `local-only` whose reasons include `branch "dev" is the PR base (workflow.prBase)`.
- [unit] `publish` in `pr` mode with `fc.workflow.prBase === "dev"` on branch `dev` never calls `_featureDeps.commitAndPush`.
- [unit] `publish` in `pr` mode with `fc.workflow.prBase === "dev"` on branch `feat/x`, where `_workflowDeps.git` answers `rev-parse --verify --quiet refs/remotes/origin/dev` with a non-zero exit, returns outcome `local-only` whose reasons include `PR base "dev" not found at origin/dev`.
- [unit] `publish` in `pr` mode with `fc.workflow.prBase === "dev"` on branch `feat/x`, where that `rev-parse` exits non-zero, never calls `_featureDeps.commitAndPush`.
- [unit] `publish` in `push` mode with `fc.workflow.prBase === "dev"` on branch `dev` returns outcome `local-only` whose reasons include `branch "dev" is the PR base (workflow.prBase)`.
- [unit] `publish` in `push` mode with `fc.workflow.prBase === "dev"` on branch `feat/x`, where that `rev-parse` exits non-zero, returns outcome `local-only` whose reasons include `PR base "dev" not found at origin/dev`.

### US-004

- [unit] `resolveSeed("/repo", prd, "dev")`, where `git merge-base refs/remotes/origin/dev HEAD` prints `abc123`, returns `"abc123"`.
- [unit] `resolveSeed("/repo", prd, "dev")` never runs a git command whose argv contains `refs/remotes/origin/HEAD` or the bare argument `main`.
- [unit] `resolveSeed("/repo", prd, "dev")`, where that `merge-base` exits non-zero and the PRD's first story has `storyGitRef: "s1"`, returns `"s1"`.
- [unit] `resolveSeed("/repo", prd)` with no `prBase` runs `symbolic-ref refs/remotes/origin/HEAD` as its first git command.
- [integration] `runWorkflowFeature` with no prior feature record, `workflow.prBase === "dev"`, and `_workflowDeps.git` answering `merge-base refs/remotes/origin/dev HEAD` with `abc123` hands the feature machine a record whose `seed` is `"abc123"`.

### US-005

- [unit] `runPrBaseGuard` with `execution.mode: "pipeline"` and `workflow.prBase: "dev"` resolves and makes no `_prBaseGuardDeps.git` call.
- [unit] `runPrBaseGuard` with `execution.mode: "workflow"`, `workflow.publish: "none"` and `workflow.prBase` unset resolves and makes no `_prBaseGuardDeps.git` call.
- [unit] `runPrBaseGuard` with `execution.mode: "workflow"`, `workflow.prBase: "dev"`, and `rev-parse --verify --quiet refs/remotes/origin/dev` exiting non-zero rejects with a `NaxError` whose code is `PR_BASE_MISSING`.
- [unit] `runPrBaseGuard` with `execution.mode: "workflow"`, `workflow.prBase: "dev"`, `workflow.publish: "none"`, and that `rev-parse` exiting non-zero rejects with code `PR_BASE_MISSING`.
- [unit] `runPrBaseGuard` with `execution.mode: "workflow"`, `workflow.prBase: "dev"`, and `_prBaseGuardDeps.git` rejecting on the `rev-parse` call rejects with code `PR_BASE_MISSING`.
- [unit] `runPrBaseGuard` with `workflow.prBase` unset, `publish: "pr"`, and `_prBaseGuardDeps.git` rejecting on every call resolves without a `logger.warn` call.
- [unit] The `PR_BASE_MISSING` error's context has `stage` equal to `"run-setup"`.
- [unit] That `PR_BASE_MISSING` error's message is `workflow.prBase "dev" not found at origin/dev — run git fetch origin dev or correct the branch name`.
- [unit] `runPrBaseGuard` with `execution.mode: "workflow"`, `workflow.prBase: "dev"`, `workflow.publish: "push"`, and that `rev-parse` exiting non-zero still rejects with code `PR_BASE_MISSING`.
- [unit] `runPrBaseGuard` with `workflow.prBase: "dev"`, `publish: "pr"`, the ref resolving, a PRD with no `storyGitRef`, and `rev-list --count refs/remotes/origin/dev..HEAD` printing `3` calls `logger.warn` with stage `pr-base` and message `3 commit(s) on this branch are not on origin/dev and predate this run; the PR will include them`.
- [unit] `runPrBaseGuard` with `workflow.prBase: "dev"`, `publish: "pr"`, the ref resolving, and `rev-list --count` printing `0` makes no `logger.warn` call.
- [unit] `runPrBaseGuard` with `workflow.prBase: "dev"`, `publish: "pr"`, the ref resolving, and a PRD whose first story with a `storyGitRef` has `storyGitRef: "abc"` runs `rev-list --count refs/remotes/origin/dev..abc`.
- [unit] `runPrBaseGuard` with `workflow.prBase` unset, `publish: "pr"`, and `symbolic-ref refs/remotes/origin/HEAD` printing `refs/remotes/origin/main` runs `rev-list --count refs/remotes/origin/main..HEAD`.
- [unit] `runPrBaseGuard` with `workflow.prBase` unset, `publish: "pr"`, and `symbolic-ref refs/remotes/origin/HEAD` exiting non-zero resolves, makes no `logger.warn` call, and runs no `rev-list`.
- [unit] `runPrBaseGuard` with `workflow.prBase: "dev"`, `publish: "pr"`, the ref resolving, and `rev-list --count` exiting non-zero resolves without a `logger.warn` call.
- [unit] `runPrBaseGuard` with `workflow.prBase: "dev"`, `publish: "push"`, and the ref resolving runs no `rev-list`.
- [integration] `setupRun` with `dryRun: true`, `skipPrecheck: true`, `NAX_PRECHECK` unset, a config with `execution.mode: "workflow"` and `workflow.prBase: "dev"`, in a temp directory initialised with `git init` and one commit, with no `origin` remote, rejects with a `NaxError` whose code is `PR_BASE_MISSING`.
- [integration] `setupRun` with `dryRun: true`, `skipPrecheck: true`, a config with `execution.mode: "workflow"` and `workflow.prBase` unset, in a temp directory initialised with `git init` and one commit, with no `origin` remote, does not reject with code `PR_BASE_MISSING`.

### US-006

- [review] `docs/guides/configuration.md`, `workflow` key table (the one with the `publish` row): a `prBase` row states default unset, that the PR/MR targets this branch instead of the forge default, and that it must exist as `origin/<branch>`.
- [review] `docs/guides/workflow-mode.md`, Publishing section: states that `workflow.prBase` or `nax run --pr-base <branch>` sets the PR target, and that the branch review diffs against the merge-base with `origin/<branch>`.
- [review] `docs/guides/workflow-mode.md`, Publishing section: states that a run with `workflow.prBase` set is refused at setup when `origin/<branch>` is missing, independent of precheck.
- [review] `docs/guides/workflow-mode.md`, Publishing section: states that a run warns when the PR would carry commits that predate the run, with or without `workflow.prBase`.
- [review] `docs/guides/workflow-mode.md`, Publishing section: states that a resumed feature keeps the seed it recorded, so changing `workflow.prBase` mid-feature re-seeds only on a fresh record.
