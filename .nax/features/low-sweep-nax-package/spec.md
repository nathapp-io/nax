# SPEC: Low-severity sweep of the nax package (2026-12-21 review)

## Summary

Fix 14 LOW findings from the 2026-12-21 whole-repo review and 3 open items from the 2026-12-22 pre-release review in
`packages/nax`, re-verified at ab6614c97 (triage: `docs/20261223-low-sweep-triage.md` in the nax project workspace):

- **L51, L52**: the bot misses protected files spelled in another case, and writes its ledger through a link the PR holds.
- **L48, STYLE-6**: a push record's base commit is not checked, and three comments describe GitHub App resolvers wrongly.
- **L66, L68**: `nax workflow promote` can ready a PR whose head moved, and `status` can say "ready" when it could not look.
- **BUG-2, L54**: a review gets credit for files it never saw, and non-ASCII file names come out garbled.
- **L78**: a gate command that ends normally leaves its background processes running.
- **L88, L89**: run-state repair can hang on a FIFO and leaves a temp file after a failed restore.
- **BUG-3, L126, L70**: a cancelled turn leaves its question open, an answer can be lost, and a cancelled push is misreported.
- **L95, L96**: rectifier prompts print `undefined:undefined`, and command output can close its own code fence.
- **L120, L121**: `nax plan -f ../x` creates folders before it checks the name, and `nax unlock` crashes on a lock file holding `null`.

## Motivation

- L51: `isPinnedPath` (`path-policy.ts:31`) compares exact text, so `claude.md` and `.Claude/settings.json` are not protected.
  On a case-insensitive disk, the macOS default, those are the files an agent loads (reproduced).
- L52: `carry` (`ledger-carry.ts:150`) reads and writes the ledger path in the PR checkout. If the PR commits a link there,
  nax writes to wherever the link points.
- L48: `readEntry` (`push-ledger.ts:111`) checks `sha` but not `base`, and `base` then goes into git arguments.
- L66: `readyAction` (`workflow-promote.ts:392`) re-reads the PR head only for runs that recorded a final CI run.
- L68: `readBlockingFindings` (`cli/workflow.ts:238`) returns an empty list when the read fails, so a ready PR exits 0.
- BUG-2: `segments` (`review-tool-reads.ts:252`) does not end a command at `&` or `#`. `git diff -- src/a.ts # src/b.ts` credits
  `src/b.ts`, and `cd packages && cd nax` is taken as `nax` (both reproduced).
- L54: `listUncommitted` (`workflow/git.ts:136`) strips the quotes git puts around a non-ASCII name but keeps the octal escapes.
- L78: `executeWithTimeout` (`executor.ts:197`) stops the process group on a timeout or stall only. The quality and hook runners
  already stop leftovers after a normal exit (#3184).
- L88: `damageOf` (`repair.ts:54`) reads with `Bun.file(path).text()`, which never returns for a FIFO (reproduced).
- L89: `restore` (`repair.ts:65`) leaves its `.runstate-<uuid>` file behind when the rename fails.
- BUG-3: `run-interaction-handler.ts:84` does not pass `req.signal` on, so a question stays open until its timeout.
- L126: `receive` (`webhook.ts:294`) registers the id, then ends the earlier waiter, whose callback removes the id again. The
  answer is then refused as unknown.
- L70: `afterAllow` (`flow-send-steps.ts:377`) says "nothing was pushed" when the abort lands during the push itself.
- L95, L96: `rectifier-builder.ts` and its helpers print a finding's missing file and line as `undefined`, and wrap raw
  output in a fixed three-backtick fence.
- L120: the `plan` action (`bin/nax.ts:756`) joins the feature name into a path and creates it before anything checks the name.
- L121: `unlockCommand` (`unlock.ts:209`) destructures whatever JSON the lock file holds.

## Design

nax is a Bun-workspace monorepo. Every story works in `packages/nax`. Source files are limited to 600 lines and test files to
800; `src/prompts/builders/rectifier-builder.ts` is grandfathered and must not grow past 751 lines (746 today).
`src/interaction/plugins/webhook.ts` holds exactly 600 lines today and may not gain a net line.

### Integration

Read-only symbols, used as they are:

- `OBJECT_ID` in `src/utils/git-object-id.ts`: a full lowercase 40- or 64-digit commit id.
- `headMoved` and `holdFinalHead` in `src/cli/workflow-promote.ts`.
- `reapSurvivingGroup(deps, { pid, gracePeriodMs })` in `src/quality/runner-lifecycle.ts`.
- `markdownFence(text)` in `src/utils/markdown-fence.ts`: returns the whole block, the text between an opening and a closing
  fence longer than any backtick run in it. Do not add the text or a fence again.
- `validateFeatureName(name)` in `src/utils/feature-name.ts`: throws `NaxError` code `FEATURE_NAME_INVALID`.
- `withEmptyGroupProbe` in `test/helpers/group-kill.ts`: a group-kill stub that reports an empty group.

Signatures and shapes that change, where the baseline only locates the code:

- `executeWithTimeout` options — Baseline: no such field. Target: adds the optional `keepBackgroundProcesses?: boolean`.
- `InteractionBridge.onQuestionDetected` — Baseline: `(text)`. Target: `(text: string, signal?: AbortSignal) => Promise<string>`.
- `WorkflowStatusReport` — Baseline: no such field. Target: adds the optional `blockingFindingsUnknown?: true`.

### CLI Behavior

| Command | Case | stdout | stderr | Exit |
|:--|:--|:--|:--|:--|
| `nax workflow status` | blocking findings unreadable | the report, with `Blocking review findings could not be read.` in place of `No open items.` | the warning printed today | 2 |
| `nax workflow status --json` | blocking findings unreadable | the report with `"blockingFindingsUnknown":true` | the warning printed today | 2 |
| `nax workflow promote --yes` | PR head moved or unreadable before ready | `promote stopped at ready: ...` as today for final-CI runs | as today | 1 |
| `nax plan -f <bad name>` | name fails `validateFeatureName` | nothing | `Invalid feature name: <reason>` | 1 |
| `nax unlock` | lock file is JSON but not a lock record | nothing | `Failed to parse lock file` through the logger | 1 |

### Protected paths (US-001)

Every comparison in `path-policy.ts` ignores case; the returned paths keep their spelling and order. The review checkout
(`instructionPaths` in `checkout.ts`) compares instruction file names the same way, so a PR's `claude.md` is removed there too.
The ledger is not carried
when any part of its path below the PR worktree, the file included, is a symbolic link.

### Read credit (US-004)

These rules apply to unquoted, unescaped characters only:

1. A `&` ends the command, unless it belongs to `&&`, `&>` or a redirect target such as `2>&1`.
2. A `#` that starts a word ends the command and everything up to the next newline.
3. A `cd` moves the current directory only when it ran in the shell itself: not when a single `&` or a single `|` follows it.
   `&&`, `||`, `;` and a newline after it keep the move, so `cd pkg || exit 1; git diff -- a.ts` credits `pkg/a.ts`.
   A command that follows `||` may never have run: it earns no credit and its `cd` moves nothing. The command after the next
   `;`, `&&` or newline counts again.
4. A relative target is joined to the current directory and normalised, so `cd a && cd ..` returns to the start. An absolute
   target replaces it, and `cd /` means `/`, not the start.
5. `cd` alone, `cd -`, a target starting with `~` and a target holding `$` make the directory unknown. With an unknown
   directory a relative path earns no credit; an absolute path still does, and an absolute `cd` makes the directory known again.

### Gate leftovers (US-005)

After a normal exit `executeWithTimeout` calls `reapSurvivingGroup` with the `gracePeriodMs` it already has, and then drains the
output. Import it from `../quality/runner-lifecycle`: importing the `quality` barrel here creates an import cycle, which
`check:import-cycles` refuses. The result fields do not change. `execution.preRun` steps run through the same function and exist to
start services such as a test database, so `runPreRunSteps` passes `keepBackgroundProcesses: true` and nothing is stopped after them. Killing stubs in tests need care: a stubbed process has pid 4242 by
default, and the real `killProcessGroup` would signal whatever group has that number.

### Cancelled questions (US-007)

When the signal aborts while `receive` is pending, the bridge calls the plugin's `cancel` once and answers `continue` at once. It
does not wait for `receive`, because a plugin's `cancel` may drop the waiter without settling it. The turn has already ended, so the answer
is not used. The listener is removed when the question ends for any reason.

When the abort lands while `send` is pending, the bridge also answers `continue` at once, but calls `cancel` only after `send` has
resolved: the plugins register the id late in `send`, so an earlier `cancel` would do nothing and leave the question open. After
an abort, a rejection of `send`, `receive` or `cancel` is swallowed. A `send` that rejects without an abort still propagates.

### Failure Handling

| Failure | Behaviour | Story |
|:--|:--|:--|
| Ledger path in the PR checkout goes through a link | Fail closed: not carried, one warning, the fix goes on | US-001 |
| Push record with an invalid `base` | The whole record is unreadable, as for an invalid `sha` today | US-002 |
| PR head unreadable before ready | Fail closed: promotion stops at `ready` | US-003 |
| Blocking findings unreadable | Reported as unknown, exit 2 | US-003 |
| Background process of a pre-run step | Left running, as today | US-005 |
| Leftover gate process ignores SIGTERM | SIGKILL after the grace period | US-005 |
| Kept run-state file is not a regular file | Treated as modified and restored | US-006 |
| Restore fails | Temp file removed, and the original error reported as today | US-006 |
| The plugin's `cancel` rejects | Ignored: the answer is still `continue` | US-007 |
| Turn cancelled during the push | Push state reported as unknown; no flow is created | US-007 |

## Out of Scope

- Any package other than `packages/nax`.
- L61, a starved-job re-run that trusts the host and repository in a check's link: a correct comparison needs one more forge read, and only someone who can already write checks on the repository could use it.
- L50, merging a finding that a review lists twice: existing tests keep every copy on purpose, and merging a copy without a line into one with a line would lose the inline comment.
- L117, scanning `.tsx` files in the file-size gate: the script and its baseline are in two packages, so it is a separate change.
- US-001 only: a link swapped in between the check and the write.
- US-001 only: a PR that renames an instruction file only by case, which the session pin already refuses on macOS.
- US-001 only: links at the PR's `spec.md` and `prd.json`, which nax only reads.
- US-003 only: a live read that fails as a whole. The report then comes from the run record, says so, and keeps the recorded exit code.
- US-003 only: a push that lands between the last head read and the ready call.
- US-004 only: subshells, command substitution, `pushd`, `popd`, a `cd` that failed, and a `cd` inside a longer list that ends in `&`.
- US-004 only: names holding a quote, a backslash or a control character, which git still escapes.
- US-005 only: processes that left the command's process group.
- US-006 only: the workflow result file, which has its own reader.
- US-007 only: questions asked through the ACP path or by `nax plan`, whose requests carry no signal.
- US-007 only: finding out whether an interrupted push reached the remote.
- US-008 only: the raw lint output that is listed without a fence.
- US-009 only: a test for the second read of the checkout lock, just before removal.
- US-009 only: removing a damaged lock with `--force`, which is refused today as well.

## Stories

Nine stories. The user bundled these findings as one hardening feature (ruled 2026-12-23).

### US-001: Protected files and the ledger cannot be sidestepped by a PR

Workdir: packages/nax. No dependencies.

In `src/bot/path-policy.ts`, ignore case in every comparison behind `isPinnedPath`, `sensitivePaths` and `fixProtectedPaths`
(L51). The exported lists keep their content and the results keep the input's spelling, order and duplicates. In
`src/bot/checkout.ts`, make `instructionPaths` compare instruction file names the same way, through a helper exported from
`path-policy.ts` or an equal comparison. In
`src/bot/ledger-carry.ts`, before `carry` reads the ledger in the PR checkout, check every part of its path below the worktree
with `lstat`, the ledger file included (L52). When one is a symbolic link, log one warning and carry nothing. A part that does
not exist yet is fine. Add the `lstat` call to `_ledgerCarryDeps`. The main checkout's ledger and the in-place path do not change.

### US-002: A push record's base commit is checked

Workdir: packages/nax. No dependencies.

In `src/bot/push-ledger.ts`, `readEntry` also requires `base` to match `OBJECT_ID`, as it does for `sha` (L48): a record with any other
`base` is unreadable as a whole, because `base` goes into git arguments. Also correct three comments that say a thread resolved
by a GitHub App has no resolver (STYLE-6): `src/forge/threads.ts` near line 182, `src/forge/pr-types.ts` near line 64 and
`src/bot/rulings.ts` near line 511. GitHub does report such a resolver, as a login ending in `[bot]`; a missing resolver still
settles nothing. Comments only, no code change in those three files.

### US-003: Promote and status never call an unchecked PR ready

Workdir: packages/nax. No dependencies.

In `src/cli/workflow-promote.ts`, run the head check before the ready call for every promotion, not only when the record has a
final CI run (L66). In `src/cli/workflow.ts`, when the live read of the PR succeeds but the read of the blocking findings fails, tell that
apart from an empty list (L68):
the report gets `blockingFindingsUnknown: true`, the exit code is 2, and the plain report prints
`Blocking review findings could not be read.` where it would print `No open items.`. When open items exist, the plain report
stays as it is. The field is absent after a successful read. The stderr warning stays.

### US-004: Read credit and dirty files name the right files

Workdir: packages/nax. No dependencies.

In `src/workflow/review-tool-reads.ts`, credit only files the shell command showed (BUG-2). An unquoted `&` ends the command
unless it belongs to `&&`, `&>` or a redirect target such as `2>&1`. An unquoted `#` at the start of a word ends the command up to the
next newline. A `cd` followed by a single `&` or a
single `|` does not move the directory; `&&`, `||`, `;` or a newline after it keep the move. A command
that follows `||` earns no credit and its `cd` moves nothing, as today, until the next `;`, `&&` or newline. A relative `cd` target is joined to the current directory and
normalised; an absolute one replaces it. `cd` alone, `cd -`, a target starting with `~` and a target holding `$` make the directory
unknown: relative paths then earn no credit until an absolute `cd`. Keep every function within the complexity limit
of 20: put the separator rules and the `cd` rules in helpers of their own, not inline in `segments` and `bashPaths`. In `src/workflow/git.ts`, make `listUncommitted` return
non-ASCII names as they are (L54) by running `git -c core.quotePath=false status --porcelain --untracked-files=all`.

### US-005: A finished gate command leaves nothing running

Workdir: packages/nax. No dependencies.

In `src/verification/executor.ts`, after the command exits on its own, stop what is left in its process group with
`reapSurvivingGroup` and the call's own `gracePeriodMs`, then drain the output (L78). Import it from
`../quality/runner-lifecycle`; the `quality` barrel would create an import cycle. Pass `_executorDeps`, so that tests can replace
the kill and the timers. Log one warning under stage `verification` when something was stopped. Add the option
`keepBackgroundProcesses`, which skips all of this, and pass it as `true` from `runPreRunSteps` in
`src/execution/lifecycle/pre-run-steps.ts`: those steps start services that the run needs. The timeout and stall paths do not
change. In tests that stub `spawn`, never let the real `killProcessGroup` run on a stubbed pid; wrap it with `withEmptyGroupProbe`.

### US-006: Run-state repair does not hang or leave files behind

Workdir: packages/nax. No dependencies.

In `src/runstate/repair.ts`, make `damageOf` open the kept file without blocking and check on the open handle that it is a
regular file before reading it (L88). Anything else at that path counts as `modified`, so the repair replaces it. A missing
path (`ENOENT`, `ENOTDIR`) still counts as `missing`; an open that fails for any other reason, such as a link loop, counts as
`modified`, so that one bad path never stops the whole repair. Make `restore` remove its `.runstate-<uuid>` file when the write or the rename fails, and rethrow
the original error (L89). An error from that removal is ignored.

### US-007: A cancelled turn closes its question and reports its push honestly

Workdir: packages/nax. No dependencies.

In `src/interaction/bridge-builder.ts`, give `onQuestionDetected` an optional second parameter, the turn's abort signal
(BUG-3). An already aborted signal sends nothing and answers `continue`. An abort while the question is open calls the plugin's
`cancel` once, when it has one, and answers `continue` without waiting for `receive`. If the abort lands while `send` is pending,
answer `continue` at once and call `cancel` once `send` has resolved, never `receive`. After an abort, a rejection of `send`,
`receive` or `cancel` is swallowed; a `send` that rejects without an abort propagates as today. Remove the listener when the question ends. In `src/agents/run-interaction-handler.ts`, pass `req.signal` on, and widen the
bridge type in `src/agents/types.ts`. In `src/interaction/plugins/webhook.ts`, make a second `receive` for one id keep that id
registered after it ends the first waiter (L126); that file is at its 600-line limit, so move the registration rather than add a
line. In `src/chat/flow/flow-send-steps.ts`, when the turn is cancelled during
`commitAndPush` itself, answer `[chat] the turn was cancelled during the push; branch <branch> may have been pushed` (L70). A cancel before
that call keeps today's message.

### US-008: Rectifier prompts name places correctly and keep output inside its fence

Workdir: packages/nax. No dependencies.

Give the rectifier prompts one location helper in `src/prompts/builders/rectifier-builder-helpers.ts`: `file:line` when both are
known, `file` when only the file is, and `(unknown file)` when there is no file (L95). Use it at all five places that
format a finding's location by hand: three in `rectifier-builder.ts` (the failing-test prompt, which prints `unknown:?` today,
the test-file prompt and the review-failure re-prompt) and two in the helpers file (`formatFindingLine`, `formatCheckFinding`). Wrap raw check output with
`markdownFence` at all four fixed fences in those two files (L96); it returns the fenced block, text included. Prompts for findings with a file and a line, and output
without backticks, stay byte for byte the same. `rectifier-builder.ts` must not grow.

### US-009: A bad feature name or lock file is refused cleanly

Workdir: packages/nax. No dependencies.

In `bin/nax.ts`, make the `plan` action call `validateFeatureName` on the `-f` value before the directory check, the trust gate and
any folder creation, and exit 1 with `Invalid feature name: <reason>` on stderr, like `nax features create` (L120). In
`src/commands/unlock.ts`, read the checkout lock through one parser that accepts only an object with an integer `pid`
(L121). Any other content is answered like unparseable JSON today: `Failed to parse lock file`, the file stays, exit 1. Use the same
parser for the second read just before removal; content that is no longer valid there is refused with exit 1, and a lock file
that has gone by then still exits 0, as today.

### Context Files

**US-001**

- `packages/nax/src/bot/path-policy.ts`
- `packages/nax/src/bot/ledger-carry.ts`
- `packages/nax/src/bot/checkout.ts` — `instructionPaths`
- `packages/nax/src/bot/session-pin.ts` — `safeParents`, the same walk for pinned files
- `packages/nax/test/unit/bot/ledger-carry.test.ts` — the stubbed `_ledgerCarryDeps`

**US-002**

- `packages/nax/src/bot/push-ledger.ts`
- `packages/nax/src/utils/git-object-id.ts`
- `packages/nax/test/unit/bot/push-ledger.test.ts`

**US-003**

- `packages/nax/src/cli/workflow-promote.ts`
- `packages/nax/src/cli/workflow.ts`
- `packages/nax/test/helpers/workflow-promote-fixture.ts`
- `packages/nax/test/unit/cli/workflow-status-live.test.ts` — the `blockingFailure` fixture

**US-004**

- `packages/nax/src/workflow/review-tool-reads.ts`
- `packages/nax/src/workflow/git.ts`
- `packages/nax/test/unit/workflow/review-tool-reads.test.ts`
- `packages/nax/test/unit/workflow/git.test.ts` — real-repo cases for `listUncommitted`

**US-005**

- `packages/nax/src/verification/executor.ts`
- `packages/nax/src/quality/runner-lifecycle.ts`
- `packages/nax/src/quality/runner.ts` — `reapLeftovers`, the pattern to follow
- `packages/nax/test/helpers/group-kill.ts`
- `packages/nax/src/execution/lifecycle/pre-run-steps.ts`

**US-006**

- `packages/nax/src/runstate/repair.ts` — `readResultBytes` shows the non-blocking open
- `packages/nax/test/unit/runstate/repair.test.ts`

**US-007**

- `packages/nax/src/interaction/bridge-builder.ts`
- `packages/nax/src/agents/run-interaction-handler.ts`
- `packages/nax/src/interaction/plugins/webhook.ts`
- `packages/nax/src/chat/flow/flow-send-steps.ts`
- `packages/nax/test/unit/interaction/bridge-builder.test.ts`

**US-008**

- `packages/nax/src/prompts/builders/rectifier-builder.ts`
- `packages/nax/src/prompts/builders/rectifier-builder-helpers.ts`
- `packages/nax/src/utils/markdown-fence.ts`
- `packages/nax/test/unit/prompts/rectifier-builder.test.ts`

**US-009**

- `packages/nax/bin/nax.ts` — the `plan` action and `features create`
- `packages/nax/src/commands/unlock.ts`
- `packages/nax/src/utils/feature-name.ts`
- `packages/nax/test/unit/commands/unlock.test.ts`
- `packages/nax/test/integration/cli/cli-trust-gate.test.ts` — how a test runs the real CLI

### Creates

**US-005**

- `packages/nax/test/unit/verification/executor-exit-reap.test.ts`

**US-007**

- `packages/nax/test/unit/interaction/webhook-supersede.test.ts`

**US-009**

- `packages/nax/test/integration/cli/plan-feature-name.test.ts`

### Modifies

**US-001**

- `packages/nax/test/unit/bot/path-policy.test.ts` — the test "preserves spelling and duplicates without protecting other hook managers or lowercase names" expects the lowercase claude.md to be unprotected. It is now protected, because a case-insensitive disk loads it as the real file. Move that name to the protected inputs and expect it back in its own spelling and position; the other names in that test stay unprotected. Also in this file, the isPinnedPath table row AC-10 for the lowercase docs/claude.md now expects true.

**US-002**

- `packages/nax/test/unit/bot/chain-question.test.ts` — its fixture records a push with `base: "b"`, which is now an unreadable record. Replace it with a 40-digit hex id, and update any expected git argument built from it. What the tests prove does not change.
- `packages/nax/test/integration/bot/fix-report.test.ts` — two tests, "AC-22 states the push count and the pushes this history no longer reaches" and "B2: a long ledger plus a long chain still posts a body under the forge limit", record a push whose base is the fixture's head h1, which is now an unreadable record. Give their environment a 40-digit hex head. What the tests prove does not change.
- `packages/nax/test/integration/bot/fix-check-steps.test.ts` — two fixtures record a push with `base: "base-0"`, which is now an unreadable record. Replace it with a 40-digit hex id. What the tests prove does not change.

**US-004**

- `packages/nax/test/unit/workflow/stage-env.test.ts` — its git stub and one assertion recognise the status call by its first argument being `status`. The call now starts with `-c core.quotePath=false`. Recognise it by the arguments including `status`; the expected results do not change.

- `packages/nax/test/unit/workflow/no-work.test.ts` — the test "AC-1: the union of the diff and the dirty list, nax-owned paths dropped and deduplicated" expects the second git call's first argument to be `status`. The call now starts with `-c core.quotePath=false`. Expect its arguments to include `status`; the expected file list does not change.

**US-005**

- `packages/nax/test/unit/execution/lifecycle/pre-run-steps.test.ts` — one test expects the options of each call to hold only the working directory. They now also hold keepBackgroundProcesses: true. Nothing else in the test changes.
- `packages/nax/test/unit/verification/executor.test.ts` — stubs `spawn` but not the group kill, so a normal exit would now signal a real process group. Wrap `_executorDeps.killProcessGroup` with `withEmptyGroupProbe` for every test and restore it afterwards. No assertion changes.
- `packages/nax/test/unit/verification/runners.test.ts` — stubs `spawn` but not the group kill, so a normal exit would now signal a real process group. Wrap `_executorDeps.killProcessGroup` with `withEmptyGroupProbe` for every test and restore it afterwards. No assertion changes.
- `packages/nax/test/unit/verification/runners-stall.test.ts` — its kill stub always answers `true`, which now reads as leftovers after every normal exit and waits out the grace period. Make the stub answer `false` to signal 0. No assertion changes.
- `packages/nax/test/unit/operations/full-suite-gate-interruption.test.ts` — its kill stub always answers `true`, which now reads as leftovers after every normal exit and waits out the grace period. Make the stub answer `false` to signal 0. No assertion changes.
- `packages/nax/test/unit/verification/executor-stall.test.ts` — its kill stub reports a live group by default, also for tests where the command exits normally. Let signal 0 answer `false` until a SIGTERM was sent, and `groupAlive` after that. The timeout and stall assertions do not change.

**US-007**

- `packages/nax/test/unit/chat/flow/flow-provider.test.ts` — the test "an abort during the push returns the cancelled result and creates nothing (#2895)" expects "nothing was pushed". Expect the text "[chat] the turn was cancelled during the push; branch feat/x may have been pushed", with the fixture's own branch name. It still expects no koda call.
- `packages/nax/test/unit/chat/flow/flow-provider-cancel.test.ts` — the test "still says nothing was pushed when the push fails on a cancelled turn (AC-11)" expects the old message. Rename it and expect the text "[chat] the turn was cancelled during the push; branch feat/x may have been pushed", with the fixture's own branch name. It still expects no koda call.

### Seams

None. No story calls a symbol that another story adds.

## Acceptance Criteria

### US-001

1. `[unit]` `isPinnedPath` returns `true` for `claude.md`.
2. `[unit]` `isPinnedPath` returns `true` for `.Claude/settings.json`.
3. `[unit]` `fixProtectedPaths([".GitHub/workflows/a.yml", "src/a.ts"])` returns `[".GitHub/workflows/a.yml"]`.
4. `[unit]` `fixProtectedPaths` returns `app/.ENV.local`, `certs/Server.PEM` and `home/ID_RSA` unchanged and in input order.
5. `[unit]` `sensitivePaths(["app/Package.json"])` returns `["app/Package.json"]`.
6. `[unit]` `isPinnedPath` returns `false` for `src/claude.ts`.
7. `[unit]` `isPinnedPath` returns `false` for `.claudette/settings.json`.
8. `[integration]` When the ledger file in the PR worktree is a symbolic link to a file outside it, `ledgerStep` leaves that outside file unchanged.
9. `[integration]` When the feature folder in the PR worktree is a symbolic link to a folder outside it, `ledgerStep` creates no ledger in that outside folder.
10. `[unit]` When `lstat` reports a symbolic link on the ledger's path, `ledgerStep` never calls `_ledgerCarryDeps.writeText`.
11. `[unit]` When `lstat` reports a symbolic link on the ledger's path, `ledgerStep` logs exactly one warning.
12. `[unit]` When `lstat` reports a symbolic link on the ledger's path, the patch `ledgerStep` returns has no `ledgerCarried`.
13. `[integration]` `preparePrCheckout` with `pinBaseFiles: true` for a PR that adds `packages/x/claude.md` returns a worktree without that file.
14. `[integration]` `preparePrCheckout` with `pinBaseFiles: true` for a PR that adds `packages/x/claude.md` keeps the PR's `packages/x/claude.ts`.
15. `[integration]` When the PR worktree has the feature folder but no ledger file, `ledgerStep` writes the main checkout's ledger there as a regular file.

### US-002

1. `[unit]` `readPushLedger` returns `{ entries: [], unreadable: true }` for a record whose `base` is `--output=x`.
2. `[unit]` `readPushLedger` returns `{ entries: [], unreadable: true }` for a record whose `base` is a 7-digit short id.
3. `[unit]` `readPushLedger` returns the entry for a record whose `base` has 64 lowercase hex digits.
4. `[unit]` `readPushLedger` returns `{ entries: [], unreadable: true }` for a record whose `base` has 40 uppercase hex digits.

### US-003

1. `[unit]` For a run without a final CI record, `nax workflow promote --yes` reads the PR head after its last comment write and before the ready call.
2. `[unit]` For a run without a final CI record, a PR head that moved after the checks makes `nax workflow promote --yes` exit 1 without a ready call.
3. `[unit]` For a run without a final CI record, a moved head is reported with a message starting `promote stopped at ready: the PR head is`.
4. `[unit]` For a run without a final CI record, an unreadable PR head before the ready call makes `nax workflow promote --yes` exit 1 without a ready call.
5. `[unit]` After a promotion stopped at `ready`, the sidecar's outcome is still `pending`.
6. `[unit]` For a run without a final CI record, a PR head that still equals the local HEAD is readied and the command exits 0.
7. `[unit]` When the live read of the PR succeeds, the PR is ready, no item is open and the read of the review threads for blocking findings fails, `workflowStatusCommand` returns 2.
8. `[unit]` When the live read succeeds and the blocking findings cannot be read, the `--json` report has `blockingFindingsUnknown: true`.
9. `[unit]` When the live read succeeds, the blocking findings cannot be read and no item is open, the plain report prints `Blocking review findings could not be read.`
10. `[unit]` When the live read succeeds, the blocking findings cannot be read and no item is open, the plain report does not print `No open items.`
11. `[unit]` When the threads are read and hold no blocking finding, a ready PR with no open item still returns 0.
12. `[unit]` When the threads are read, the `--json` report has no `blockingFindingsUnknown` key.

### US-004

1. `[unit]` `toolReadPaths` credits only `src/a.ts` for the command `git diff -- src/a.ts # src/b.ts`.
2. `[unit]` `toolReadPaths` credits both files when `git diff -- src/a.ts # note` is followed by a newline and `git diff -- src/b.ts`.
3. `[unit]` `toolReadPaths` credits `src/a#b.ts` for `git diff -- src/a#b.ts`.
4. `[unit]` `toolReadPaths` credits only `src/a.ts` for `git diff -- src/a.ts & cat src/b.ts`.
5. `[unit]` `toolReadPaths` credits exactly `src/a.ts` for `git diff -- src/a.ts 2>&1`.
6. `[unit]` `toolReadPaths` credits nothing for `git diff -- src/a.ts &> out.txt`.
7. `[unit]` `toolReadPaths` credits `packages/nax/src/a.ts` for `cd packages && cd nax && git diff -- src/a.ts`.
8. `[unit]` `toolReadPaths` credits `a.ts` for `cd pkg && cd .. && git diff -- a.ts`.
9. `[unit]` `toolReadPaths` credits `src/a.ts` for `cd sub & git diff -- src/a.ts`.
10. `[unit]` With repository root `/repo`, `toolReadPaths` credits `src/a.ts` for `cd pkg && cd /repo && git diff -- src/a.ts`.
11. `[unit]` `toolReadPaths` credits nothing for `git diff -- a.ts` after each of `cd`, `cd -`, `cd ~/x` and `cd $DIR`, joined with `&&`.
12. `[unit]` With repository root `/repo`, `toolReadPaths` credits `a.ts` for `cd - && git diff -- /repo/a.ts`.
13. `[unit]` `toolReadPaths` credits `pkg/src/a.ts` for `cd pkg || exit 1; git diff -- src/a.ts`.
14. `[unit]` `toolReadPaths` credits only `a.ts` for `git diff -- a.ts || git diff -- b.ts`.
15. `[unit]` `toolReadPaths` credits `a.ts` for `true || cd x; git diff -- a.ts`.
16. `[unit]` `toolReadPaths` credits nothing for `cd / && git diff -- a.ts`.
17. `[integration]` In a real repository, `listUncommitted` returns an untracked file named `né.txt` as `né.txt`.
18. `[integration]` In a real repository, `listUncommitted` returns `new name.txt` for a staged rename of `old.txt` to `new name.txt`.

### US-005

1. `[unit]` When the command exits with code 0 and its group still has a member, `executeWithTimeout` sends SIGTERM to the group.
2. `[unit]` When that member survives the grace period, `executeWithTimeout` sends SIGKILL to the group.
3. `[unit]` When the group is empty after a normal exit, `executeWithTimeout` sends no signal other than the signal-0 probe.
4. `[unit]` Every group call after a normal exit is made with `singleProcessFallback: false`.
5. `[unit]` After a normal exit with leftovers, the result keeps the command's own `exitCode`, `success` and `timeout: false`.
6. `[unit]` When leftovers were stopped after a normal exit, exactly one warning is logged under stage `verification`.
7. `[integration]` A real command that starts a background `sleep` and exits leaves no process in its group once `executeWithTimeout` has returned.
8. `[integration]` The output that such a command printed before it exited is in the result's `output`.
9. `[unit]` With `keepBackgroundProcesses: true`, `executeWithTimeout` makes no group call after a normal exit.
10. `[unit]` `runPreRunSteps` calls `executeWithTimeout` with `keepBackgroundProcesses: true` for every step.
11. `[unit]` With `keepBackgroundProcesses: true`, a timeout still sends SIGTERM to the group.

### US-006

1. `[integration]` When a kept file was replaced by a FIFO with no writer, the repair finishes and the path is a regular file with the kept content.
2. `[integration]` The repair record for that file has `damage` equal to `["modified"]` and `restored: true`.
3. `[integration]` When a kept file was replaced by a directory, the repair resolves and its record has `restored: false`.
4. `[integration]` After that failed restore, the parent folder holds no entry whose name includes `.runstate-`.
5. `[integration]` When a kept file is missing, its record still has `damage` equal to `["missing"]`.
6. `[integration]` When a kept file is a symbolic link to a file with the same content, it is not reported as damaged.
7. `[integration]` When a kept file was replaced by a symbolic link to itself, the repair restores it as a regular file with the kept content.
8. `[integration]` After a successful restore, the parent folder holds no entry whose name includes `.runstate-`.

### US-007

1. `[unit]` `buildRunInteractionHandler` passes a question request's `signal` to `interactionBridge.onQuestionDetected` as the second argument.
2. `[unit]` With an already aborted signal, `onQuestionDetected` never calls the plugin's `send`.
3. `[unit]` With an already aborted signal, `onQuestionDetected` resolves to `continue`.
4. `[unit]` When the signal aborts while `receive` is pending, `onQuestionDetected` calls the plugin's `cancel` once with the id it sent.
5. `[unit]` When the signal aborts and `receive` never settles, `onQuestionDetected` still resolves to `continue`.
6. `[unit]` When the signal aborts and `send` never settles, `onQuestionDetected` still resolves to `continue`.
7. `[unit]` When `send` resolves after an abort, `cancel` is called once for that id, and not before `send` resolved.
8. `[unit]` When `send` resolves after an abort, `receive` is never called.
9. `[unit]` When `send` rejects after an abort, no unhandled rejection is raised.
10. `[unit]` When `send` rejects without an abort, `onQuestionDetected` rejects with the same error.
11. `[unit]` When the plugin's `cancel` rejects after an abort, `onQuestionDetected` still resolves to `continue`.
12. `[unit]` When the plugin has no `cancel`, an abort still resolves `onQuestionDetected` to `continue`.
13. `[unit]` When the signal aborts after the question was answered, `cancel` is not called.
14. `[unit]` After two `receive` calls for one id on the webhook plugin, the first resolves with `respondedBy: "superseded"`.
15. `[integration]` After two `receive` calls for one id, a signed callback for that id resolves the second call with the callback's `value`.
16. `[unit]` When the turn is cancelled while `commitAndPush` is running and it rejects, the send result is `[chat] the turn was cancelled during the push; branch <branch> may have been pushed` with the carded branch.
17. `[unit]` When the turn is cancelled during the checks before `commitAndPush`, the result is still `[chat] the turn was cancelled; nothing was pushed`.

### US-008

1. `[unit]` A rectifier prompt built from a finding with neither file nor line shows `(unknown file)` for it.
2. `[unit]` A rectifier prompt built from a finding with a file and no line shows the file name alone, with no `:undefined`.
3. `[unit]` A review-failure re-prompt built from a finding with neither file nor line shows `(unknown file)` for it.
4. `[unit]` A test-file finding with a file and no line is listed with the file name alone, with no `:undefined`.
5. `[unit]` When a check's raw output holds a line of three backticks, the rectifier prompt wraps that output in a fence of four backticks.
6. `[unit]` When a check's raw output holds a line of three backticks, the review-failure re-prompt wraps that output in a fence of four backticks.
7. `[unit]` When a check has blocking findings and its raw output holds a line of three backticks, the semantic rectification prompt wraps the excerpt in a fence of four backticks.
8. `[unit]` When a check has no blocking findings and its raw output holds a line of three backticks, the semantic rectification prompt wraps the output in a fence of four backticks.
9. `[unit]` The failing-test prompt built from a finding with neither file nor line shows `(unknown file)` for it.
10. `[unit]` For a finding with a file and a line, and output without backticks, the prompt still shows `file:line` and a fence of three backticks.

### US-009

1. `[cli]` `nax plan -f ../x --from spec.md` exits with code 1.
2. `[cli]` `nax plan -f ../x --from spec.md` prints `Invalid feature name:` on stderr.
3. `[cli]` After `nax plan -f ../x --from spec.md` in an initialised project, `.nax/x` does not exist.
4. `[cli]` In a folder that is not a nax project, `nax plan -f ../x --from spec.md` reports the invalid feature name.
5. `[unit]` `unlockCommand` exits with code 1 when `nax.lock` holds `null`.
6. `[unit]` `unlockCommand` logs `Failed to parse lock file` when `nax.lock` holds `null`.
7. `[unit]` `unlockCommand` leaves `nax.lock` in place when it holds `{"pid":"12"}`.
8. `[unit]` `unlockCommand` still removes a lock that holds a dead integer `pid`, and exits with code 0.
9. `[unit]` `unlockCommand` with `force: true` exits with code 1 when `nax.lock` holds `null`.
