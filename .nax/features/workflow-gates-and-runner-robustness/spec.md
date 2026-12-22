# SPEC: Workflow gates and runner robustness (2026-12-21 review, F3)

## Summary

Fix five MEDIUM findings and three LOW findings from the 2026-12-21 whole-repo review
(`docs/20261221-review-nax-whole-repo.md` in the nax project workspace, verified at d47101ecf):

- **M17 + L79**: the quality runner, the verification executor and both hook runners keep a child's whole
  output in memory. Each stream is now kept to a 1 MiB head + tail window, with a marker counting what was
  dropped. Agent-hook text that reaches the model is cut to 64 KiB.
- **M18**: a global `~/.nax/hooks.json` with no `hooks` object (for example only an `agent` section) makes
  `fireHook` throw, which skips every project lifecycle hook for the run.
- **L74**: a lifecycle or agent hook that exits normally leaves its background children running.
- **M15**: the review read-credit counts a Bash `git diff` whose flags or stdout redirect print no file content
  as a full read of the file.
- **M14**: a changed file whose name contains a backtick or newline makes the bot's own coverage record
  unparseable, and readiness then treats it as no record and passes.
- **L53**: a bare thread resolution by anyone settles a bot finding for readiness.
- **M13**: a non-writer reply on a bot finding thread reaches the reviewer, which may withdraw the finding; the
  bot then resolves the thread and readiness releases the blocking finding.

## Motivation

All eight findings are confirmed at HEAD d47101ecf (grounding re-read every cited function). They share
one theme: a readiness or review gate that fails open on hostile or unusual input, and child-process runners
that trust a child to be small and to clean up after itself.

- M17/L79: `collectStream` in `src/quality/runner.ts:185-208` and `src/verification/executor.ts:306-332`, and
  `captureStream` in `src/hooks/runner.ts:35-58` and `src/hooks/agent/run-hook.ts:83-106`, append every decoded
  chunk to one string. A chatty or runaway child inside its 120-600 s window grows the orchestrator heap without
  bound. Agent-hook stdout is injected whole into the prompt (`turn-handlers.ts:168-172`) and agent-hook stderr
  becomes block/feedback text (`handlers.ts`), inflating every turn.
- M18: `fireHook` reads `config._global.hooks[event]` (`src/hooks/runner.ts:342`) on unvalidated JSON
  (`loadJsonFile` casts). The TypeError is thrown before the project branch (`:356`) and swallowed by the
  subscriber's `safe()`. The agent-hook loader (`hooks/agent/config.ts`) is already tolerant; only the lifecycle
  runner is affected.
- L74: `executeHook` spawns the hook `detached` and only kills the group on the deadline (`hooks/runner.ts:279-291`);
  `runAgentHook` likewise waits on the group only when the deadline fired (`run-hook.ts:351-355`). The quality
  runner already reaps on normal exit (`reapLeftovers`, `quality/runner.ts:277-288`, #3184).
- M15: `CONTENTLESS_DIFF_FLAGS` (`src/workflow/review-tool-reads.ts:54`) excludes only `--name-only`,
  `--name-status` and `--stat`; `git diff --numstat -- a.ts` and `git diff -- a.ts > /dev/null` credit `a.ts`.
- M14: `renderCoverageRecord` writes `` - `path` `` unescaped while `FILE_LINE = /^- `([^`]+)`$/` cannot read a
  backtick or newline back (`src/bot/coverage-record.ts:24-34`); `ownCoverage` (`src/bot/fix-report.ts:242-245`)
  maps the null to "no record" and `workflowPrReadiness` skips the coverage hold.
- L53: `settledFindingKeys` (`src/bot/rulings.ts:424`) settles any resolved own finding thread with no ruling.
  GitHub lets the PR author resolve review conversations without write access, so a contributor can resolve the
  bot's finding and lift the hold.
- M13: `triage` passes every reply on unresolved own finding threads to the reviewer as `earlier`
  (`src/bot/review-triage.ts:53`); the prompt invites a withdrawal "after a reply showed why"
  (`bot-pr-review-builder.ts:288`); `postEarlier` resolves every `f-` withdrawal (`src/bot/post-earlier.ts:175-177`),
  even one with no reply at all; and the resolved thread then settles through L53.

## Design

nax is a Bun-workspace monorepo. Every story here is in `packages/nax` (`Workdir: packages/nax`). User rulings
(2026-12-22): ride-alongs L53, L79 and L74 are in, L50 is out; M13 is fixed in both layers (what the reviewer
sees, and what a withdrawal may settle); M14 encodes paths and fails closed on an own record that does not
parse; the capture window is 1 MiB per stream (256 KiB head + 768 KiB tail) and the injected agent-hook text cap
is 64 KiB.

Limits are counted in characters of decoded text (UTF-16 code units, the unit `string.length` reports), not
encoded bytes. Every cut lands on a code-point boundary: a cut that would separate a surrogate pair moves so the
pair stays whole on the kept side, which may keep one unit fewer than the limit (never more).

### Integration

Symbols the feature only reads:

- `reapSurvivingGroup(deps: CommandLifecycleDeps, options: { pid: number; gracePeriodMs: number }): Promise<boolean>`
  in `src/quality/runner-lifecycle.ts:165`. Not exported from the `@/quality` barrel today; US-002 adds the export.
- `CommandLifecycleDeps` (`src/quality/runner-lifecycle.ts:26`): `killProcessGroup`, `setTimeout`, `clearTimeout`.
- `killProcessGroup` from `@nathapp/nax-agent/internal` (already imported by `hooks/runner.ts:8`).
- `WriterCheck = (who: { readonly login: string; readonly id?: number }) => Promise<boolean>` (`src/forge/access.ts:38`);
  a rejected check returns `false`.
- `carried-record.ts` encoding (`src/bot/carried-record.ts:94-103, 170-190`): the canonical-base64 JSON payload
  pattern US-005 mirrors.
- `runQualityCommand(opts: QualityCommandOptions): Promise<QualityCommandResult>` (`src/quality/runner.ts:535`),
  `executeWithTimeout(command, timeoutSeconds, env?, options?)` (`src/verification/executor.ts:114`),
  `executeHook(hookDef, ctx, workdir)` (`src/hooks/runner.ts:214`), `runAgentHook(input)` (`src/hooks/agent/run-hook.ts:206`),
  `toolReadPaths(calls, repoRoot)` (`src/workflow/review-tool-reads.ts:159`), `readyStep(env, state)`
  (`src/bot/fix-report.ts:454`), `runBotReview` (`src/bot/review-run.ts:582`): the entry points the ACs drive.

Symbols the feature changes. The baseline locates the code only; it is never the interface to implement.

- `collectStream` (`src/quality/runner.ts:185`, `src/verification/executor.ts:306`) and `captureStream`
  (`src/hooks/runner.ts:35`, `src/hooks/agent/run-hook.ts:83`).
  Baseline: `output += decoder.decode(...)` into one unbounded string.
  Target: each appends decoded text to a `createBoundedText()` window; `text()` returns the window's text.
- `loadHooksConfig(projectDir, globalDir?)` (`src/hooks/runner.ts:91`).
  Baseline: `globalHooks = globalData` for any parsed JSON.
  Target: when the global file parses to an object whose `hooks` is not a plain object (missing, `null`, an array,
  a string), `_global.hooks` is `{}`; the rest of the global object is kept. When the global file parses to a
  non-object (`[]`, `"x"`, `5`, `null`), `_global` is `{ hooks: {} }`.
- `fireHook` (`src/hooks/runner.ts:332`).
  Baseline: `config._global.hooks[event]`.
  Target: `config._global.hooks?.[event]` (defence for a `LoadedHooksConfig` built without the loader).
- `_hookRunnerDeps` (`src/hooks/runner.ts:23`).
  Baseline: `{ streamDrainTimeoutMs }`.
  Target: `{ streamDrainTimeoutMs, reapGroup }` where `reapGroup(pid: number): Promise<boolean>` defaults to
  `reapSurvivingGroup({ killProcessGroup, setTimeout, clearTimeout }, { pid, gracePeriodMs: HOOK_KILL_GRACE_MS })`.
- `_runAgentHookDeps` (`src/hooks/agent/run-hook.ts:52`).
  Baseline: `{ killGraceMs, drainMs, assertTrusted }`.
  Target: adds `reapGroup(pid: number): Promise<boolean>`, defaulting the same way with the grace read from
  `_runAgentHookDeps.killGraceMs` at call time (tests set `killGraceMs` per case, so a value captured when the
  object is built would freeze it).
- `toRun(entry, outcome)` (`src/hooks/agent/run-hook.ts:174`, file-local), `additionalContextOf(json)`
  (`src/hooks/agent/common.ts:150`) and `blockReason(json, entry)` (`src/hooks/agent/common.ts:122`).
  Baseline: full trimmed stdout/stderr, the full `additionalContext` string and the full JSON `reason`.
  Target: JSON is parsed from the full captured stdout; the `stdout` and `reason` fields of the returned
  `AgentHookRun`, the string `additionalContextOf` returns and the string `blockReason` returns are passed through
  `capHookContext`. These are the texts `handlers.ts` and `turn-handlers.ts` hand to the model.
- `diffPaths` / `hasContentlessFlag` / `bashPaths` (`src/workflow/review-tool-reads.ts:93-127`).
  Baseline: deny list `CONTENTLESS_DIFF_FLAGS`; every word after `--` that does not start with `-` is a path.
  Target: allow list `CONTENT_DIFF_FLAGS` plus the redirect rules (below); `CONTENTLESS_DIFF_FLAGS` is removed.
  Extract the flag and redirect checks into small helpers so `diffPaths` gains no nesting (`check:complexity`).
- `renderCoverageRecord` / `parseCoverageRecord` (`src/bot/coverage-record.ts:31, 56`).
  Baseline: heading + one `` - `path` `` line per file; a record with no uncovered files is the heading alone.
  Target: heading + one `<!-- nax-bot:coverage v1 <base64> -->` payload line, for every record including an
  empty one; the parser reads that form and, for records written by earlier versions, the legacy list form.
- `ownCoverage` (`src/bot/fix-report.ts:242`, file-local).
  Baseline: `CoverageRecord | undefined` (an unparseable own record is `undefined`).
  Target: `CoverageRecord | "unreadable" | undefined`; `"unreadable"` for an own `w-coverage` comment that does not parse.
- `workflowPrReadiness(input)` (`src/bot/workflow-ready.ts:36`).
  Baseline input: `{ outcome?, ci, coverage?, headSha?, waiveStarved? }`.
  Target input: adds `readonly coverageUnreadable?: boolean`; when true it holds with `COVERAGE_UNREADABLE_REASON`
  at the point the coverage hold is checked today.
- `PrThread` (`src/forge/pr-types.ts:53`).
  Baseline: no resolver field.
  Target: adds `readonly resolvedBy?: string` (login) and `readonly resolvedById?: number` (GitLab user id).
- `REVIEW_THREADS_QUERY`, `GithubThread`, `githubThread`, `GitlabDiscussion`, `gitlabThread` (`src/forge/threads.ts`).
  Target: GitHub requests `resolvedBy { login }` (the field is typed `User` in the GitHub schema, so it is never a
  `Bot` and is not mapped through `githubAuthor`); a `null` resolver leaves `resolvedBy` undefined. GitLab reads the
  first note's `resolved_by: { id: number; username: string } | null`.
- `settledFindingKeys` (`src/bot/rulings.ts:415`, file-local) and `permissionReader` (`src/bot/rulings.ts:94`, file-local).
  Baseline: `ruling === null ? thread.resolved : ...`; `permissionReader` returns `(comment: PrComment) => Promise<boolean>`.
  Target: with no ruling, a resolved thread settles only when `resolvedBy` is exactly the bot's `login`, or passes
  the same cached writer check `permissionReader` wraps. No `[bot]` normalisation: `resolvedBy` is a `User` login,
  and stripping a suffix could match a different account of the same name (the confusion `githubAuthor`'s comment
  at `threads.ts:154-160` warns about). `permissionReader`'s returned gate takes `PrComment | { login: string; id?:
  number }`, discriminated by `"author" in who`, so `settleItemThreads` and `latestFindingRuling` keep passing
  comments unchanged. Extract the resolver test into a helper so `settledFindingKeys` gains no nesting
  (`check:complexity`).
- `review-run.ts` `postEarlier` assembly (`src/bot/review-run.ts:319-330`) and the `itemFixedBlocked` guard
  (`src/bot/review-run.ts:424-433`).
  Baseline: inline `activeConfirmedIds` derivation and list of `items.earlier` minus settled plus active confirmed
  threads; the guard reads `postEarlier.flatMap((thread) => thread.comments)`.
  Target: the `activeConfirmedIds` derivation and the assembly (with its comment) move into
  `earlierForReview(input)` in the new `src/bot/earlier-writers.ts`, which returns `{ threads, unfilteredComments }`:
  `threads` (each filtered with `writerEarlier`) becomes `postEarlier`, and the guard reads `unfilteredComments`
  (every comment of the same threads before filtering), so `itemFixedBlocked` still sees non-writer text exactly as
  today. `settledIds` and `confirmedIds` stay in `review-run.ts` (used at `:388` and `:403`). `review-run.ts` is at
  the 600-line limit and must end at 600 or fewer lines.
- `effectiveEarlier` (`src/bot/post-earlier.ts:42`) and `warnBlockedEarlier` (`:127`).
  Baseline: a `withdrawn` verdict on an `f-` thread is kept as `withdrawn`, so the finding leaves `agreed`, its
  reply is posted and its thread resolved, whoever (if anyone) replied.
  Target: an `f-` thread with a `withdrawn` verdict and no comment by anyone other than `input.login` (the threads
  are writer-filtered, so any other author is a writer) becomes `{ verdict: { ...verdict, status: "open" },
  blocked: true }`, the same shape the `w-` `itemFixedBlocked` path already uses. With `input.login` undefined the
  rule does not apply (the withdrawal is treated as backed), matching the existing no-login guards in
  `effectiveEarlier` and `withdrawalEvents`. `postEarlier` itself is not edited. Downstream code then treats it as
  open: `firstCarriedEarlier` carries it into `agreed`, `earlierCounts` counts it open, `postEarlier` posts no reply
  and resolves nothing, `withdrawalEvents` emits nothing. `warnBlockedEarlier` logs, for this case, `Kept finding
  open: a withdrawal needs a reply from someone with write access` (the existing `w-` message is unchanged).

New code (no precedent to ground beyond the patterns cited):

```ts
// src/utils/bounded-text.ts
export const OUTPUT_HEAD_CHARS = 262_144;
export const OUTPUT_TAIL_CHARS = 786_432;
export interface BoundedText {
  append(text: string): void;
  text(): string;          // head + marker + tail once anything was dropped; otherwise everything appended
  droppedChars(): number;
}
export function createBoundedText(limits?: { headChars: number; tailChars: number }): BoundedText;
// marker, on its own line between head and tail:
//   "\n[nax] <N> characters of output dropped\n"

// src/hooks/agent/context-cap.ts  (a leaf module: common.ts already value-imports run-hook.ts, so
// run-hook.ts importing from common.ts would close an import cycle; both import from this leaf)
export const HOOK_CONTEXT_MAX_CHARS = 65_536;
export function capHookContext(text: string): string;
// over the cap: the first HOOK_CONTEXT_MAX_CHARS characters, then
//   "\n[nax] hook output truncated: <N> characters dropped"

// src/bot/earlier-writers.ts
export async function writerEarlier(
  threads: readonly PrThread[], login: string, isWriter: WriterCheck,
): Promise<PrThread[]>;
export async function earlierForReview(input: {
  readonly earlier: readonly PrThread[];             // items.earlier
  readonly ownFindingThreads: readonly PrThread[];
  readonly settledIds: ReadonlySet<string>;
  // findings.confirmed (FindingRulingEntry is file-local, so the shape is structural); active = !fixClosed
  readonly confirmed: readonly { readonly threadId: string; readonly fixClosed?: boolean }[];
  readonly login: string;
  readonly isWriter: WriterCheck;
}): Promise<{ threads: PrThread[]; unfilteredComments: PrComment[] }>;

// src/bot/workflow-ready.ts
export const COVERAGE_UNREADABLE_REASON =
  "bot review coverage record is unreadable; run nax bot review --full";
```

`COVERAGE_UNREADABLE_REASON` names `--full` because a default `nax bot review` of an already-reviewed head is
conversation-only and writes no coverage record (`recordsCodeReview`, `coverage-record.ts:72-75`); only a full
review rewrites it.

`createBoundedText` keeps the first `headChars` characters verbatim and a rolling window of the last `tailChars`
characters. The window is the same however the text arrives (one append or many). Nothing is dropped, and no
marker is added, while the total is at most `headChars + tailChars`.

`CONTENT_DIFF_FLAGS` (US-004) is the allow list of `git diff` options that still print file content:
`--cached`, `--staged`, `--patch`, `-p`, `-u`, `--no-color`, `--color` and `--color=<when>`, `--no-ext-diff`,
`--unified=<n>` and `-U<n>`, `--ignore-all-space`, `-w`, `--ignore-space-change`, `-b`, `--ignore-blank-lines`,
`--no-renames`, `--find-renames` and `--find-renames=<n>`, `-M` and `-M<n>`, `--minimal`, `--patience`,
`--histogram`, `--diff-algorithm=<name>`, `--word-diff` and `--word-diff=<mode>`, `--full-index`, `--no-prefix`,
`-R`, `--text`, `-a`, `--function-context`, `-W`, `--merge-base`. A `git diff` segment credits its pathspec only
when every word that starts with `-` before the standalone `--` is in that list. Words before `--` that do not
start with `-` are revisions and do not affect the credit.

Redirect words (US-004), checked on the words of a segment before its first `|`:

- A redirect word is one that starts with `>`, `&>`, or a run of digits followed by `>` (`>`, `>>`, `>file`,
  `1>file`, `2>/dev/null`, `2>&1`, `&>file`).
- A redirect word is never a path: it is dropped from the words after `--` before any path is credited, and when it
  is bare (`>`, `>>`, `2>`, `2>>`, `1>`, `&>`, with no target glued on) the next word (its target) is dropped too.
- A stdout redirect credits nothing for the whole segment: a word that starts with `>`, `1>` or `&>`.
- A word starting with `2>` redirects stderr only: it is dropped as a path but leaves the credit of the real
  pathspec words.

The coverage payload (US-005) is `base64(JSON.stringify({ headSha, uncovered }))` in canonical padded base64,
checked the same way `carried-record.ts` checks its payload: canonical form, decodes to an object with a string
`headSha` and a string-array `uncovered`, `uncovered.length` equal to the heading's count, and `headSha` equal to
the heading's head. A record with no uncovered files still carries the payload line (`uncovered: []`, heading
count 0). In the payload form, any non-blank line after the payload line (a legacy `` - `x` `` line included)
makes the body unparseable, as trailing text does in the legacy form today. A body whose heading is followed by a
`` - `x` `` line is read as the legacy form.

### Failure Handling

| Case | Behaviour | Story |
|:---|:---|:---|
| A child writes more than the capture window | Head + marker + tail kept; exit code and timeout handling unchanged | US-001, US-002, US-003 |
| Agent-hook stdout over the capture window starts with `{` | The cut breaks the JSON; the run is the existing "printed stdout that is not valid JSON" error (fails closed) | US-003 |
| Global `hooks.json` with no `hooks` object | Global lifecycle hooks are empty; project hooks still fire | US-002 |
| Reaping the hook's group fails or the group is already empty | No throw; the hook's result is returned unchanged | US-002, US-003 |
| `git diff` with an unknown flag | Credits nothing (fail closed) | US-004 |
| Own `w-coverage` comment that does not parse | Readiness holds with `COVERAGE_UNREADABLE_REASON` | US-005 |
| Resolved own finding thread with no resolver recorded (GitHub `resolvedBy: null`) | Not settled | US-006 |
| Writer check on the resolver rejects | Not settled | US-006 |
| Writer check on a reply author rejects | The reply is dropped from what the reviewer sees | US-007 |
| Reviewer withdraws an `f-` finding nobody but the bot commented on | Kept open: carried into `agreed`, no reply, no resolve, no event, one warning | US-007 |

## Out of Scope

- L50 (duplicate reviewer findings not de-duplicated in `agreedItems` / off-line findings) is deferred to the LOW sweep.
- US-001 only: `verification/executor.ts` gets no process-group reap on its exit path; only its output capture is bounded.
- US-001 only: the capture limits are constants, not config keys.
- US-001 only: output parsers (`analyzeTestExitCode`, the quality diagnostics) are not told that output was cut beyond the marker line in the text; the 768 KiB tail keeps the end-of-run summaries they read.
- US-001 only: other child-output readers (`pipeline/stages/completion.ts`, `cli/run-chat-asks.ts`, `context/auto-detect.ts`, `context/greenfield.ts`, `plugins/builtin/auto-pr`, `agents/shared/version-detection.ts`, `tui/chat/clipboard-image.ts`) are not bounded.
- US-002 only: lifecycle hook output is only logged, never sent to a model, so it gets the capture window but not the 64 KiB context cap.
- US-003 only: a hook's `updatedInput` (the tool-input rewrite a `PreToolUse` hook may return) is not capped; it replaces tool input rather than adding model text, and its size is bounded by the 1 MiB capture window.
- US-004 only: `git -C <dir> diff` and `git --no-pager diff` stay uncredited, as today; the Git tool's structured path is unchanged.
- US-004 only: redirects of file descriptors other than 1 and 2 (for example `3>file`) are not recognised as stdout redirects.
- US-004 only: a pipe that discards or summarises the diff (`git diff -- a.ts | wc -l`, `| cat > /dev/null`) still credits `a.ts`; the segment is cut at its first `|` by design (a pipe to `head` narrows output without changing which file rendered), and judging what the piped command does is not attempted.
- US-005 only: the coverage comment no longer lists the uncovered files in readable form (the review summary still does), and the base64 payload adds about a third to the body; no cap is added. A body over the forge's comment limit fails to post, which `postCoverageRecord` already logs, and the reviewed head does not advance.
- US-005 only: the legacy list grammar is still read so a record written before this change keeps working; no migration rewrites old records.
- US-006 only: `recordFindingRulings` (review-side settlement used by `runBotReview`) is unchanged; a thread resolved by a non-writer still leaves the reviewer's `earlier` set, and readiness keeps the finding held until a writer rules.
- US-006 only: on GitLab, a discussion auto-resolved by a push records the pusher as resolver; a non-writer pusher's auto-resolution does not settle the finding.
- US-006 only: a bot that authenticates as a GitHub App, for which GitHub reports no `User` resolver (`resolvedBy: null`), no longer settles a finding by resolving its thread alone; its readiness then needs a writer ruling (fails closed).
- US-007 only: the reviewer prompt text is unchanged; only which comments it receives changes.
- US-007 only: readiness consumers (`openKeys` in `fix-report.ts`, `withCarriedFixFindings`) do not re-check `disagreedBy` against write access; an unbacked withdrawal now never leaves `agreed` and never produces a `finding-withdrawn` event, and a backed one names only writers, because the threads it is read from are writer-filtered.
- US-007 only: a finding the reviewer withdraws on its own, with no writer reply, stays open until a writer replies or rules; there is no reviewer-only withdrawal.
- US-007 only: the `w-` item path (`itemFixedBlocked`) keeps reading every reply, non-writer text included, exactly as today.

## Stories

Seven stories, all `Workdir: packages/nax`. The user bundled M13, M14, M15, M17, M18 and ride-alongs L53, L74
and L79 as one feature (a hardening bundle, ruled 2026-12-21 and 2026-12-22).

### US-001: Gate command output is captured in a bounded window

Workdir: packages/nax. No dependencies.

Add `createBoundedText` in `src/utils/bounded-text.ts` and use it in `collectStream` in `src/quality/runner.ts`
and `src/verification/executor.ts` (M17, L79), one window per stream. `quality/runner.ts` has 28 lines of
headroom and `verification/executor.ts` 37 under the 600-line limit; the change replaces the string
accumulation and must stay inside that headroom.

### US-002: Lifecycle hooks tolerate a global file without hooks, reap their children and bound their output

Workdir: packages/nax. Depends on US-001.

In `src/hooks/runner.ts`: normalise `_global.hooks` in `loadHooksConfig` and guard `fireHook` (M18); after a
hook exits on its own, call `_hookRunnerDeps.reapGroup(proc.pid)` before the drain (L74), mirroring
`reapLeftovers` in `quality/runner.ts`; capture each stream with `createBoundedText` (M17). Export
`reapSurvivingGroup` from the `src/quality/index.ts` barrel. Behaviour change: a hook that deliberately leaves a
background process in its own process group now has that process stopped when the hook exits. Hooks run argv-mode
without a shell (`parseCommandToArgv`), so the background-child fixtures are script files, as in
`runner-validation.test.ts:79-96`. Keep `executeHook`'s nesting flat by putting the reap call in a helper
(`check:complexity`).

### US-003: Agent hooks bound their output, cap model-bound text and reap their children

Workdir: packages/nax. Depends on US-001, US-002.

In `src/hooks/agent/run-hook.ts`: capture with `createBoundedText`; pass `stdout` and `reason` through
`capHookContext`; after a normal exit call `_runAgentHookDeps.reapGroup(pid)` before the drain (L74), using the
`reapSurvivingGroup` export US-002 adds to `@/quality`. Add `HOOK_CONTEXT_MAX_CHARS` and `capHookContext` in a new
leaf module `src/hooks/agent/context-cap.ts` (not `common.ts`, which already value-imports `run-hook.ts`, so the
reverse import would close a cycle that `check:import-cycles` rejects); in `src/hooks/agent/common.ts` cap the
results of `additionalContextOf` and `blockReason` (M17). Same behaviour change and script-file fixtures as US-002 (`run-hook.test.ts` has `scriptFile`, `readPid`,
`isAlive` helpers).

### US-004: A git diff credits a file only when it printed the file's content

Workdir: packages/nax. No dependencies.

In `src/workflow/review-tool-reads.ts`: replace `CONTENTLESS_DIFF_FLAGS` with the `CONTENT_DIFF_FLAGS` allow
list and add the stdout-redirect check described in Design (M15).

### US-005: The coverage record round-trips any path and an unreadable own record holds readiness

Workdir: packages/nax. No dependencies.

In `src/bot/coverage-record.ts`: encode the record as a canonical base64 JSON payload line, keep reading the
legacy list form. In `src/bot/fix-report.ts` and `src/bot/workflow-ready.ts`: an own `w-coverage` comment that
does not parse holds readiness with `COVERAGE_UNREADABLE_REASON` (M14).

### US-006: A bare thread resolution settles a bot finding only when the bot or a writer resolved it

Workdir: packages/nax. No dependencies.

In `src/forge/pr-types.ts` and `src/forge/threads.ts`: record who resolved each review thread. In
`src/bot/rulings.ts` `settledFindingKeys`: a resolved own finding thread with no ruling settles only when its
resolver is the bot's own login or passes the writer gate (L53).

### US-007: Only writer replies reach the reviewer, and only a writer-backed withdrawal releases a finding

Workdir: packages/nax. No dependencies.

Add `src/bot/earlier-writers.ts` (`writerEarlier`, `earlierForReview`) and use `earlierForReview` in
`reviewEnvironment` (`src/bot/review-run.ts`) in place of the inline `postEarlier` assembly, feeding its
`unfilteredComments` to the `itemFixedBlocked` guard. In `src/bot/post-earlier.ts` `effectiveEarlier`: an `f-`
withdrawal on a thread with no comment by anyone other than the bot is kept open with `blocked: true`, so it stays
in `agreed`, is counted open, gets no reply and no resolve, and emits no event (M13).

### Context Files

**US-001**

- `packages/nax/src/quality/runner.ts` — `collectStream` (`:185`), exit path (`:421-452`)
- `packages/nax/src/verification/executor.ts` — `collectStream` (`:306`), exit path (`:197-206`), `stoppedResult` (`:427-450`)
- `packages/nax/src/quality/runner-lifecycle.ts` — `noticeWithTail`, `TIMEOUT_OUTPUT_TAIL_CHARS` (timeout tail, unchanged)
- `packages/nax/test/unit/quality/runner-drain.test.ts` — AC-4 keeps 200,000 characters whole
- `packages/nax/test/unit/verification/executor.test.ts`

**US-002**

- `packages/nax/src/hooks/runner.ts`
- `packages/nax/src/quality/runner.ts` — `reapLeftovers` (`:277-288`), the pattern to mirror
- `packages/nax/src/quality/runner-lifecycle.ts` — `reapSurvivingGroup`, `CommandLifecycleDeps`
- `packages/nax/src/quality/index.ts` — barrel that gains the `reapSurvivingGroup` export
- `packages/nax/test/unit/hooks/runner-validation.test.ts`

**US-003**

- `packages/nax/src/hooks/agent/run-hook.ts`
- `packages/nax/src/hooks/agent/common.ts`
- `packages/nax/src/hooks/agent/turn-handlers.ts` — `answerContext` (`:168-172`), the plain-stdout consumer
- `packages/nax/src/hooks/agent/handlers.ts` — `createAgentHookHandlers`, block/feedback consumers
- `packages/nax/test/unit/hooks/agent/run-hook.test.ts`

**US-004**

- `packages/nax/src/workflow/review-tool-reads.ts`
- `packages/nax/test/unit/workflow/review-tool-reads.test.ts`

**US-005**

- `packages/nax/src/bot/coverage-record.ts`
- `packages/nax/src/bot/carried-record.ts` — base64 payload pattern
- `packages/nax/src/bot/fix-report.ts` — `ownCoverage`, `workflowReadyHold`
- `packages/nax/src/bot/workflow-ready.ts`
- `packages/nax/test/integration/bot/fix-ready-coverage.test.ts`

**US-006**

- `packages/nax/src/forge/pr-types.ts`
- `packages/nax/src/forge/threads.ts`
- `packages/nax/src/bot/rulings.ts` — `settledFindingKeys`, `permissionReader`, `readSettledKeys`
- `packages/nax/test/unit/bot/rulings.test.ts`
- `packages/nax/test/unit/cli/workflow-status-live.test.ts` — `nax workflow status` reads settlement through the same reader
- `packages/nax/test/integration/bot/fix-ready-holds.test.ts`

**US-007**

- `packages/nax/src/bot/review-run.ts` — `reviewEnvironment` (`:287-335`); at 600 lines
- `packages/nax/src/bot/review-triage.ts` — `triage` returns `writerCheck`
- `packages/nax/src/bot/post-earlier.ts`
- `packages/nax/src/bot/review-rulings.ts` — `rulingEarlier` (`:170`), the filtering precedent
- `packages/nax/test/integration/bot/review-run-finding-rulings.test.ts` — `runBotReview` harness
- `packages/nax/test/integration/bot/item-fixed-blocked.test.ts` — `finding-thread` case (`:183-200`) that must stay green

### Creates

**US-001**

- `packages/nax/src/utils/bounded-text.ts`
- `packages/nax/test/unit/utils/bounded-text.test.ts`
- `packages/nax/test/integration/quality/runner-bounded-output.test.ts`

**US-002**

- `packages/nax/test/integration/hooks/runner-global-and-reap.test.ts`

**US-003**

- `packages/nax/src/hooks/agent/context-cap.ts`
- `packages/nax/test/unit/hooks/agent/run-hook-bounded.test.ts`

**US-006**

- `packages/nax/test/unit/bot/rulings-resolver.test.ts`

**US-007**

- `packages/nax/src/bot/earlier-writers.ts`
- `packages/nax/test/unit/bot/earlier-writers.test.ts`
- `packages/nax/test/integration/bot/review-run-earlier-writers.test.ts`

### Modifies

**US-001**

None. `runner-drain.test.ts` AC-4 asserts 200,000 characters come back whole, which stays true under a 1,048,576-character window; no existing test feeds more than the window.

**US-002**

- `packages/nax/test/unit/hooks/runner-validation.test.ts` — "a hook that exits but leaves a background child holding stdout does not hang" (`:79`) only asserts no hang; it stays, and the new reap ACs are added beside it. Any case that builds `_hookRunnerDeps` by object literal gains the `reapGroup` member.

**US-003**

- `packages/nax/test/unit/hooks/agent/run-hook.test.ts` — any case that replaces `_runAgentHookDeps` wholesale gains the `reapGroup` member; output cases under 64 KiB keep their exact expectations.

**US-004**

None. The existing cases (AC-6 to AC-17 in `review-tool-reads.test.ts`) use no flags outside the allow list and no redirects, so they stay green.

**US-005**

- `packages/nax/test/integration/bot/fix-ready-coverage.test.ts` — "AC-9 a w-coverage comment that does not parse holds nothing" (`:101`) pins the fail-open this story removes; it becomes "a w-coverage comment that does not parse holds readiness" expecting `markedReady` false, `readyHeld` equal to `COVERAGE_UNREADABLE_REASON`, and no CI wait.
- `packages/nax/test/unit/bot/coverage-record.test.ts` — only the three render cases under AC-1 (`:18-35`) change: "starts with the head and the uncovered count" keeps its heading check; "lists one code-span line per uncovered file" and "renders no file lines for a review that read everything" (exact heading-only string) become the heading plus the payload line. The AC-2 to AC-5 round-trip and not-a-record cases stay green.

**US-006**

- `packages/nax/test/unit/bot/rulings.test.ts` — "a resolved own finding thread settles its key; an open one does not" (`:362`) builds a resolved thread with no resolver; its resolved fixture gains `resolvedBy` equal to the bot login so it still settles.
- `packages/nax/test/unit/cli/workflow-status-live.test.ts` — the `test.each` case "a resolved thread adds nothing to the report" (`:578`, fixture `blockingFinding: { resolved: true }`) reads a resolved own finding thread with no resolver through the real `readSettledKeys`; its fixture thread gains `resolvedBy` equal to the bot login so the report stays empty. The other three cases of that `test.each` are unchanged.
- `packages/nax/test/unit/bot/blocking-threads.test.ts` — only the B4 case "no authorized reply — resolution alone closes it" (`:134-148`, `findingThread({ resolved: true })`, expected `[]`) needs its resolved thread to carry `resolvedBy` equal to the bot login; the stubbed-reader cases (`:111`, `:119`) and the ruling-chain case (`:156-163`) stay as they are.

**US-007**

- `packages/nax/test/integration/bot/post-threads.test.ts` — "US-008 AC-11/12/13: %s replies before resolving" (`:449`) runs `withdrawn` on a thread whose only comment is the bot's opener; the `test.each(["fixed", "withdrawn"])` splits: `fixed` keeps reply then resolve and `agreed` equal to `[]`, while `withdrawn` now expects no reply and no resolve call (the first call is the summary) and `agreed` holding the carried finding (`:466` `expect(await agreed()).toEqual([])` flips for `withdrawn` only). The summary-count tests at `:466-478` use `fixed` and are unaffected.

### Seams

- US-002 and US-003 consume `createBoundedText` from US-001: each story's ACs drive its own entry point (`executeHook`, `runAgentHook`) with output larger than the window and assert the marker, which only the US-001 collector writes.
- US-002 adds the `reapSurvivingGroup` export to the `@/quality` barrel; US-002 and US-003 consume it through their `reapGroup` defaults, and their ACs drive `executeHook` / `runAgentHook` with the real default (a background child is gone) and with a spied `reapGroup`.
- US-007's `earlierForReview` is driven from `runBotReview`, the `nax bot review` entry point; the unbacked-withdrawal hold is then read back by `readyStep`, the `nax bot fix` readiness entry point.

## Acceptance Criteria

### US-001

- [unit] `createBoundedText()` given 1,000 characters in one `append` returns exactly those characters from `text()`, and `droppedChars()` is 0.
- [unit] `createBoundedText()` given exactly `OUTPUT_HEAD_CHARS + OUTPUT_TAIL_CHARS` characters returns them unchanged from `text()`, with no `[nax]` marker line.
- [unit] `createBoundedText()` given 262,144 `H`, then 1,000,000 `x`, then 786,432 `T` returns from `text()` the 262,144 `H`, then the line `[nax] 1000000 characters of output dropped`, then the 786,432 `T`, and `droppedChars()` is 1,000,000.
- [unit] `createBoundedText({ headChars: 4, tailChars: 4 })` given `abcdefghijkl` returns `abcd\n[nax] 4 characters of output dropped\nijkl` from `text()`.
- [unit] `createBoundedText({ headChars: 4, tailChars: 4 })` given `abcdefghijkl` one character per `append` returns the same `text()` as one `append` of the whole string.
- [unit] `createBoundedText({ headChars: 4, tailChars: 4 })` given `abc`, then an astral character (a surrogate pair) straddling the head boundary, then 20 `x`, then an astral character straddling the tail boundary, then `yyy`, returns a `text()` with no lone surrogate, and `droppedChars()` counts every unit not kept (the moved units included).
- [unit] `createBoundedText({ headChars: 4, tailChars: 4 })` given the two halves of one surrogate pair in separate `append` calls at the head boundary returns a `text()` with no lone surrogate.
- [integration] `runQualityCommand` with a command that writes 3,000,000 `a` characters followed by the line `END` to stdout and exits 0 returns `output` no longer than 1,048,576 characters plus the marker line, containing `[nax] ` and `characters of output dropped`, and ending with `END` (ignoring a trailing newline); `exitCode` is 0.
- [integration] `runQualityCommand` with a command that writes 200,000 `x` characters returns them whole in `output` (no marker).
- [integration] `executeWithTimeout` with a command that writes 3,000,000 `a` characters then the line `FINAL-SUMMARY` and exits 1 returns `output` containing `characters of output dropped` and `FINAL-SUMMARY`, with total length under 2,200,000 characters (stdout and stderr windows together), and the non-zero exit code preserved.
- [integration] `executeWithTimeout` with a 1-second timeout and a command that writes 3,000,000 `a` characters and then sleeps for 30 seconds returns a timed-out result whose `output` is under 2,200,000 characters.

### US-002

- [integration] `loadHooksConfig(projectDir, globalDir)` where the global `hooks.json` is `{ "agent": {} }` returns a config whose `_global.hooks` deep-equals `{}`.
- [integration] `loadHooksConfig(projectDir, globalDir)` where the global `hooks.json` is `{ "hooks": null }` returns a config whose `_global.hooks` deep-equals `{}`.
- [integration] `loadHooksConfig(projectDir, globalDir)` where the global `hooks.json` is `{ "hooks": [] }` returns a config whose `_global.hooks` deep-equals `{}`.
- [integration] `loadHooksConfig(projectDir, globalDir)` where the global `hooks.json` is `[]` returns a config whose `_global` deep-equals `{ hooks: {} }`.
- [integration] With a global `hooks.json` of `{ "agent": {} }` and a project `hooks.json` whose `on-start` hook writes a marker file, `fireHook(await loadHooksConfig(projectDir, globalDir), "on-start", ctx, workdir)` resolves without throwing and the marker file exists afterwards.
- [unit] `fireHook` given a `LoadedHooksConfig` whose `_global` has no `hooks` key (the fixture needs one type assertion, since `HooksConfig.hooks` is required) and whose project `hooks` defines `on-start` resolves without throwing and runs the project hook.
- [integration] `executeHook` with a hook that starts a background `sleep 30`, writes that child's pid to a file and exits 0 returns `success: true`, and after it returns no process with the recorded pid is alive.
- [unit] `executeHook` with `_hookRunnerDeps.reapGroup` replaced by a spy and a hook that exits 0 calls the spy once with the spawned hook's pid.
- [unit] `executeHook` with `_hookRunnerDeps.reapGroup` replaced by a function that rejects returns the hook's normal `{ success: true, output }` result.
- [integration] `executeHook` with a hook that writes 3,000,000 `a` characters to stdout and exits 1 returns `success: false` and an `output` that contains `characters of output dropped` and is under 2,200,000 characters.

### US-003

- [unit] `capHookContext` given 65,536 characters returns them unchanged.
- [unit] `capHookContext` given 70,000 `a` characters returns the first 65,536 `a` followed by `\n[nax] hook output truncated: 4464 characters dropped`.
- [unit] `capHookContext` given 65,535 `a` characters followed by one astral character (a surrogate pair) and then 10 more `a` returns the 65,535 `a` followed by the truncation line, with no lone surrogate.
- [unit] `blockReason` given `{ decision: "block", reason: <100,000 "b" characters> }` returns 65,536 `b` followed by the truncation line.
- [integration] `runAgentHook` with a command that prints 100,000 `p` characters (not JSON) and exits 0 returns `kind: "ok"` whose `stdout` starts with 65,536 `p` and ends with `hook output truncated: 34464 characters dropped`.
- [integration] `runAgentHook` with a command that prints a JSON object whose `additionalContext` is 100,000 `c` characters and exits 0 returns `kind: "ok"` with `json` defined, and `additionalContextOf(run.json)` returns 65,536 `c` followed by the truncation line.
- [integration] `runAgentHook` with a command that writes 100,000 `r` characters to stderr and exits 2 returns `kind: "block"` whose `reason` is 65,536 `r` followed by the truncation line.
- [integration] `runAgentHook` with a command that writes 100,000 `e` characters to stderr and exits 1 returns `kind: "error"` whose `reason` is no longer than 65,536 characters plus the truncation line.
- [integration] `runAgentHook` with a command that prints `{` followed by 3,000,000 `a` characters and exits 0 returns `kind: "error"` with a `reason` containing `printed stdout that is not valid JSON`.
- [integration] `runAgentHook` with a hook that starts a background `sleep 30`, writes that child's pid to a file and exits 0 returns `kind: "ok"`, and after it returns no process with the recorded pid is alive.
- [unit] `runAgentHook` with `_runAgentHookDeps.reapGroup` replaced by a spy and a hook that exits 0 calls the spy once with the spawned hook's pid.
- [unit] `runAgentHook` with `_runAgentHookDeps.reapGroup` replaced by a function that rejects returns the hook's normal `kind: "ok"` result.

### US-004

- [unit] `toolReadPaths` given one successful Bash call `git diff --numstat -- src/a.ts` returns `[]`.
- [unit] `toolReadPaths` given one successful Bash call `git diff <flag> -- src/a.ts`, for each `<flag>` of `--shortstat`, `--summary`, `--raw`, `--dirstat`, `--check`, `-q`, `--quiet`, `-s`, `--no-patch`, `--output=out.txt`, returns `[]`.
- [unit] `toolReadPaths` given one successful Bash call `git diff --frobnicate -- src/a.ts` (a flag outside `CONTENT_DIFF_FLAGS`) returns `[]`.
- [unit] `toolReadPaths` given one successful Bash call `git diff --cached -- src/a.ts` returns `["src/a.ts"]`.
- [unit] `toolReadPaths` given one successful Bash call `git diff -U10 --no-color --word-diff=plain main...HEAD -- src/a.ts` returns `["src/a.ts"]`.
- [unit] `toolReadPaths` given one successful Bash call `git diff -- src/a.ts <redirect>`, for each `<redirect>` of `> /dev/null`, `>/dev/null`, `>> out.txt`, `1>out.txt`, `&>out.txt`, returns `[]`.
- [unit] `toolReadPaths` given one successful Bash call `git diff -- src/a.ts 2>/dev/null` returns `["src/a.ts"]` (the stderr redirect word is not credited as a path).
- [unit] `toolReadPaths` given one successful Bash call `git diff -- src/a.ts 2>&1` returns `["src/a.ts"]`.
- [unit] `toolReadPaths` given one successful Bash call `git diff -- src/a.ts 2> src/b.ts` returns `["src/a.ts"]` (the bare `2>` and its target are not paths).
- [unit] `toolReadPaths` given one successful Bash call `git diff --numstat -- src/a.ts; git diff -- src/b.ts` returns `["src/b.ts"]` (the contentless segment does not affect the next one).

### US-005

- [unit] `parseCoverageRecord(renderCoverageRecord({ headSha, uncovered: ["a`b.ts", "x\ny.ts"] }))` deep-equals `{ headSha, uncovered: ["a`b.ts", "x\ny.ts"] }`.
- [unit] `renderCoverageRecord({ headSha, uncovered: ["src/a.ts"] })` returns two lines: the heading `Review coverage at <headSha>: 1 required file(s) not read`, then a line matching `<!-- nax-bot:coverage v1 <canonical base64> -->`.
- [unit] `parseCoverageRecord` given a legacy body (the heading, then `` - `src/a.ts` ``) returns `{ headSha, uncovered: ["src/a.ts"] }`.
- [unit] `parseCoverageRecord` given the payload form whose base64 is not canonical returns `null`.
- [unit] `parseCoverageRecord` given the payload form whose decoded `uncovered` has 2 entries under a heading that declares 1 returns `null`.
- [unit] `parseCoverageRecord` given the payload form whose decoded `headSha` differs from the heading's returns `null`.
- [unit] `parseCoverageRecord` given the payload form whose decoded JSON has a non-string entry in `uncovered` returns `null`.
- [unit] `renderCoverageRecord({ headSha, uncovered: [] })` returns the heading `Review coverage at <headSha>: 0 required file(s) not read` followed by a payload line, and `parseCoverageRecord` of it deep-equals `{ headSha, uncovered: [] }`.
- [unit] `parseCoverageRecord` given a payload-form body followed by a non-blank line `` - `src/a.ts` `` returns `null`.
- [unit] `parseCoverageRecord` given a legacy heading-only body declaring 0 files returns `{ headSha, uncovered: [] }`.
- [unit] `workflowPrReadiness` with a ready outcome, green CI and `coverageUnreadable: true` returns `{ ready: false, reason: COVERAGE_UNREADABLE_REASON }`, and `COVERAGE_UNREADABLE_REASON` ends with `run nax bot review --full`.
- [integration] `readyStep` with the bot's own `w-coverage` comment whose body does not parse returns a result with `markedReady` false and `readyHeld` equal to `COVERAGE_UNREADABLE_REASON`, and does not wait for CI.
- [integration] `readyStep` with the bot's own `w-coverage` comment rendered by `renderCoverageRecord` for the current head with `uncovered: ["a`b.ts"]` holds with a reason starting `bot review did not read 1 required file(s)` and containing `a`b.ts`.
- [integration] `readyStep` with another author's `w-coverage` comment whose body does not parse marks the PR ready (another author's record is still ignored).

### US-006

- [unit] `listReviewThreads` on a GitHub PR sends a GraphQL query that requests `resolvedBy { login }` for each review thread.
- [unit] `listReviewThreads` on a GitHub PR whose thread node has `resolvedBy: { login: "alice" }` returns a `PrThread` with `resolvedBy: "alice"`.
- [unit] `listReviewThreads` on a GitHub PR whose thread node has `resolvedBy: null` returns a `PrThread` with `resolvedBy` undefined.
- [unit] `listReviewThreads` on a GitLab MR whose discussion's first note has `resolved_by: { id: 7, username: "alice" }` returns a `PrThread` with `resolvedBy: "alice"` and `resolvedById: 7`.
- [unit] `readSettledKeys` given the bot's own `f-` finding thread, resolved, with no ruling and `resolvedBy` equal to the bot login, returns a set containing that key.
- [unit] `readSettledKeys` with bot login `nax-bot[bot]` given the same thread with `resolvedBy: "nax-bot"` (a different account) and a writer check that refuses `nax-bot` returns a set without that key (logins are compared exactly).
- [unit] `readSettledKeys` given the same thread with `resolvedBy` a login the writer check accepts returns a set containing that key.
- [unit] `readSettledKeys` given the same thread with `resolvedBy` a login the writer check refuses returns a set without that key.
- [unit] `readSettledKeys` given the same thread with `resolvedBy` undefined returns a set without that key.
- [unit] `readSettledKeys` given the same thread with `resolvedBy` a login whose writer check rejects returns a set without that key.
- [integration] `readyStep` for a PR whose review artifact holds an open blocking `f-` finding whose thread a non-writer resolved (no ruling) holds readiness on that finding.

### US-007

- [unit] `writerEarlier` given a thread with the bot's opener, a reply by a writer and a reply by a non-writer returns the thread with the opener and the writer reply only, in their original order.
- [unit] `writerEarlier` given a thread whose reply author's writer check rejects returns the thread without that reply.
- [unit] `writerEarlier` keeps every comment authored by the bot login without calling the writer check for it.
- [unit] `earlierForReview` returns as `threads` the `earlier` threads minus those in `settledIds`, plus the `ownFindingThreads` whose id is in `confirmed` with `fixClosed` not true, each thread at most once, each filtered as `writerEarlier` filters.
- [unit] `earlierForReview` returns as `unfilteredComments` every comment of those same threads before filtering, a non-writer reply included.
- [integration] `postPrReview` with `login: "bot"`, an `f-` earlier thread whose only comment is the bot's opener and a `withdrawn` verdict posts no reply and makes no resolve call for that thread, writes no `finding-withdrawn` event, and keeps the finding's key in the artifact's `agreed`.
- [integration] `postPrReview` with `login: "bot"` and that unbacked withdrawal logs one warning `Kept finding open: a withdrawal needs a reply from someone with write access` with `{ threadId, key }` of the thread.
- [unit] `earlierCounts` with `login: "bot"`, an `f-` earlier thread whose only comment is the bot's opener and a `withdrawn` verdict returns `{ open: 1, fixed: 0, withdrawn: 0 }`.
- [integration] `postPrReview` with an `f-` earlier thread holding the bot's opener and a reply by `writer`, and a `withdrawn` verdict, posts the withdrawal reply, resolves the thread and writes a `finding-withdrawn` event with `disagreedBy` equal to `["writer"]`.
- [integration] `runBotReview` on a PR whose own `f-` finding thread has a non-writer reply `this is intentional` sends the reviewer an earlier thread whose comments are the bot's opener only (the non-writer reply is omitted from the review input).
- [integration] `runBotReview` on that PR with the reviewer stubbed to answer `withdrawn` for the thread makes no resolve call for it, writes no `finding-withdrawn` event, and leaves the finding in the new artifact's `agreed`.
- [integration] `readyStep` after that review holds readiness on the finding's key.
- [integration] `runBotReview` on a PR whose own `f-` finding thread has a writer reply, with the reviewer stubbed to answer `withdrawn`, resolves the thread and writes a `finding-withdrawn` event naming that writer.
- [integration] `runBotReview` on a PR with an open `w-` item and a non-writer reply on an own `f-` finding thread, with the reviewer stubbed to answer `fixed` for the item, still sets `itemFixedBlocked`: the item is not echoed fixed and its thread is not resolved.
