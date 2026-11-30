# SPEC: `nax run` is always headless; remove the run TUI

## Summary

`nax run` mounts an Ink terminal UI (the run TUI: a stories panel, a live agent-output panel,
cost and help overlays, p/a/s/r/q keys) whenever stdout is a TTY and none of `--headless`,
`NAX_HEADLESS=1` or `--json` is given. This feature makes every `nax run` headless: it prints
the headless header, the formatted log lines and the closing summary in every terminal, and
never mounts the TUI. The run TUI's code and tests are then deleted. `--headless` stays as an
accepted flag and keeps its one other meaning, skipping the `--plan` confirmation prompt.
`nax chat` and its TUI (`src/tui/chat/`) are not changed; chat is where a person watches,
cancels and answers a run.

## Motivation

User ruling 2026-11-30: `nax run -f <feature>` should be headless, with no TUI version. The
reasons:

- `nax chat` already drives runs headless. A chat-launched run is a `nax-jobs` job whose argv
  carries `--headless` (`src/chat/jobs/job-argv.ts`), and chat shows its state, log tail,
  cancel and run asks. The run TUI is a second, older live view that chat-launched runs never
  use.
- The TUI's only controls wrote `.queue.txt` (`writeQueueCommand` in `src/tui/App.tsx`). The
  runner's queue-check stage reads that file in headless runs as well, so the queue protocol
  stays and a person can still write PAUSE / ABORT / SKIP to it; only the keys that wrote it go.
- The two modes split behaviour that matters: the headless path prints the run header, the
  advisory-findings summary and `printRunSummary`; the TUI path suppresses console logging
  (`suppressConsole: !useHeadless` in `initRunLogging`) and shows its own summary. One mode means
  one output to keep correct.
- About 1.9k lines (`src/tui/App.tsx`, `index.tsx`, `types.ts`, `components/`, `hooks/`) and
  fifteen test files exist only for the run TUI.

## Design

### Behaviour after this feature

- Every `nax run` initialises the run logger headless: `headless: true`, the resolved
  `formatterMode` (`quiet` / `normal` / `verbose` / `json`) and console output not suppressed.
  `isTTY`, `--headless` and `NAX_HEADLESS` no longer change that.
- `bin/nax.ts`'s run action never loads the PRD for a TUI, never calls `mountRunTui`, and
  always calls `printRunSummary` after the run. The `[Headless mode — pipe output]` banner is
  removed (every run is headless, so it says nothing).
- `executeSingleAgentRun` always calls `run()` with `headless: true` and the resolved
  `formatterMode`. Its `useHeadless`, `agentStreamEvents` and `tuiInstance` parameters are
  removed; `runBakeoffMode` and `waitForScheduledRun` lose their `tuiInstance` parameter.
  `bin/nax.ts` no longer builds an `AgentStreamEventBus` (the runtime builds its own when none is
  passed, as headless runs do today).
- `waitForScheduledRun` keeps its `isTTY` input: the `--schedule` countdown is still quiet when
  stdout is not a TTY or `--json` is set, and still shown on a terminal.
- `--headless` is still accepted. Its help text becomes
  `Skip the --plan confirmation prompt (every run is headless)`. `displayPlanConfirmation` in
  `bin/run-action.ts` keeps reading `options.headless` to skip `Proceed with execution?`.
- `NAX_HEADLESS` is no longer read by `nax run`.

### Consequence for the `cli` interaction plugin

`initInteractionChain` (`src/interaction/init.ts`) already skips the stdin-based `cli` plugin
in a headless run unless chat asks are wired (`chatAsksDir` + secret). Because every run is now
headless, a terminal `nax run` with `interaction.plugin: "cli"` (the default) no longer prompts
on stdin. The interaction chain is null, so the paused-story prompt in `run-setup-init.ts` is skipped and
those stories stay paused, exactly as a non-TTY run behaves today. Bash approval prompts (`bashApproval` `gated` / `escalate` reaching the `ask` tier) and
trigger prompts go the same way: with no reachable human an `ask` denies. Telegram and webhook
plugins, and chat asks, are unaffected. This is the intended behaviour, not a change to `initInteractionChain`.

### Integration

Symbols this feature only reads:

- `initLogger(options)`, `getLogger()`, `resetLogger()` — `src/logger/logger.ts`
- `run(options)` — `src/execution/runner.ts`; `_runnerDeps.runExecutionPhase` receives an
  options object carrying `formatterMode` and `headless` (`runner.ts:291-309`)
- `PipelineEventEmitter` — `src/pipeline/events.ts` (today re-exported by `src/tui/index.tsx`)
- `initInteractionChain(config, headless, options)` — `src/interaction/init.ts`

Symbols this feature changes. The baseline only locates the code; implement the target.

- `initRunLogging` — `bin/run-action.ts`
  - Baseline: returns `RunLogSetup { outputDir, runsDir, runId, logFilePath, useHeadless }`
    and computes `useHeadless` with `resolveUseHeadless({ isTTY, headlessFlag, headlessEnv, formatterMode })`.
  - Target: `initRunLogging(params: { options; config; workdir; logLevel; formatterMode }): RunLogSetup`
    with `RunLogSetup { outputDir, runsDir, runId, logFilePath }`; it calls
    `initLogger({ level: logLevel, filePath: logFilePath, useChalk: true, formatterMode, headless: true, suppressConsole: false })`.
- `executeSingleAgentRun` — `bin/run-action-execute.ts`
  - Baseline: params include `useHeadless`, `agentStreamEvents`, `tuiInstance`; passes
    `formatterMode: useHeadless ? formatterMode : undefined, headless: useHeadless` to `run()`.
  - Target: those three params removed; passes `formatterMode, headless: true` to `run()`.
- `runBakeoffMode`, `waitForScheduledRun` — `bin/run-action-execute.ts`
  - Target: `tuiInstance` param removed; nothing else changes.
- `mountRunTui` (`bin/run-action-execute.ts`), `TuiInstance` (`bin/run-action.ts`) — deleted in US-001.
- The `--headless` option description in `bin/nax.ts` — the target text above.

### Failure Handling

| Situation | Behaviour |
|:--|:--|
| `nax run` on a TTY with `--json` | Raw JSONL on stdout, as today (BUG-23 stays fixed). |
| `nax run` on a TTY, a corrupt `prd.json` | The run's own PRD load reports it; the TUI-only `Error loading PRD` branch is gone. |
| `--schedule` cancelled with Ctrl+C | Prints `Scheduled run cancelled.` and exits 0, with no TUI to unmount. |

## Out of Scope

- `nax chat` and its TUI under `packages/nax/src/tui/chat/` are not changed.
- Attaching `nax chat` to a run it did not launch (a `nax run --chat` mode) is not built here; it may follow as its own feature.
- The `ink`, `ink-spinner` and `ink-testing-library` dependencies stay, because the chat TUI uses them.
- `initInteractionChain` is not changed; a terminal `nax run` with the `cli` interaction plugin no longer prompts on stdin, which is accepted.
- `--headless` is not removed or deprecated, and no warning is printed when it is passed.
- The queue file protocol (`.queue.txt`, PAUSE / ABORT / SKIP / RETRY) is not changed, and `src/utils/queue-writer.ts` with its test stays even though the run TUI was its only production caller.
- `nax plan`, `nax agents run` and every other command's headless handling are not changed.
- Website copy in the separate `nax-website` repository is not updated by this feature.
- US-001 only: the three Design Failure Handling rows describe behaviour existing code already provides (the PRD load in `run-setup.ts`, `waitForScheduledRun`'s cancel path, the json formatter); no new test asserts the corrupt-PRD or schedule-cancel rows.

## Stories

### US-001: `nax run` always runs headless

Workdir: `packages/nax`. No dependencies.

In `bin/run-action.ts`, make `initRunLogging` always initialise the logger headless with the
resolved formatter mode and console output on, drop its `isTTY` input and the `useHeadless`
field of `RunLogSetup`, and delete the `TuiInstance` type. In `bin/run-action-execute.ts`,
delete `mountRunTui`, make `executeSingleAgentRun` always call `run()` with `headless: true`
and the resolved `formatterMode`, and remove the `useHeadless`, `agentStreamEvents` and
`tuiInstance` parameters (the last also from `runBakeoffMode` and `waitForScheduledRun`). In
`bin/nax.ts`, remove the TUI mount block, the `AgentStreamEventBus`, the headless banner and the
`useHeadless` guard on `printRunSummary`; import `PipelineEventEmitter` from
`src/pipeline/events`; set the `--headless` help text per Design. In `run-action-execute.ts` also import `PipelineEventEmitter` from `src/pipeline/events` and
drop the `renderTui`, `StoryDisplayState` and `AgentStreamEventBus` imports. Remove the other
imports these edits leave unused (for example `join`, `NAX_BUILD_INFO` and `LoadedPrd`).
Update the comments that still describe a TUI mode for `nax run`: `src/execution/runner.ts`
(the `headless` option doc), `src/logger/logger.ts` and `src/logger/types.ts` (console
suppression), `src/execution/lifecycle/headless-formatter.ts` (header), `bin/nax.ts` ("before
any TUI"), `bin/run-action.ts` (the header note on the TUI's PRD load), `printRunSummary`'s doc comment,
the `run-action-execute.ts` file header and the `waitForScheduledRun` and `executeSingleAgentRun`
doc comments, and the `runner.ts` comments on the event emitter and the stream bus.

Then delete the code only the run TUI used: `src/tui/App.tsx`, `src/tui/index.tsx`,
`src/tui/types.ts`, `src/tui/components/`, `src/tui/hooks/` and `src/cli/run-mode.ts`, and the
tests that exist only for them: `test/ui/LiveActivityPanel.test.tsx`, `StoriesPanel.test.tsx`,
`tui-ctrl-key.test.tsx`, `tui-entry.test.tsx`, `tui-keyboard-actions.test.tsx`,
`tui-queue-write-failure.test.tsx`, `tui-retry.test.tsx`, `useAgentStreamEvents.test.tsx`,
`useKeyboard.test.tsx`, `usePipelineBusEvents.test.tsx`, `usePipelineEvents.test.tsx`,
`test/unit/ui/tui-controls.test.ts`, `tui-layout.test.ts`, `tui-stories.test.ts` and
`test/unit/cli/run-mode.test.ts`. `test/unit/ui/tui-cost.test.ts` imports only `src/pipeline`
and stays. The chat TUI under `src/tui/chat/` and its tests stay.

Verification for the deletions: the build/static gate, `bun run typecheck` and
`bun run check:all` from `packages/nax`, fails if any file still imports a deleted module;
there is no runtime AC for an absence. The action-level wiring in `bin/nax.ts` (the summary
always printed, the banner gone, the formatter mode passed through) is verified by the same
gate and by review; `bin/nax.ts` runs on import and has no unit seam. ACs 1-3 are regression
guards for the logger contract; ACs 4-5 fail before the change.

### US-002: Document headless-only `nax run`

Workdir: `.`. Depends on US-001.

**No-test:** documentation only.

Update `docs/guides/cli-reference.md` (the `nax run` flag table row for `--headless`),
`docs/guides/triggers.md` (the interaction plugin table and its headless sentence),
`docs/architecture/ARCHITECTURE.md` (the §32 index line), `docs/architecture/subsystems.md` (§32 TUI and the logger section's TUI
sentence) and `docs/architecture/conventions.md` (the source tree) to say every `nax run` is headless, that `--headless` only skips the
`--plan` confirmation prompt, and that `nax chat` is the live view.

### Context Files

**US-001**
- `packages/nax/bin/nax.ts`
- `packages/nax/bin/run-action.ts`
- `packages/nax/bin/run-action-execute.ts`
- `packages/nax/test/integration/execution/run-artifact-registration.test.ts`
- `packages/nax/test/integration/cli/cli-core-headless.test.ts`

**US-002**
- `docs/guides/cli-reference.md`
- `docs/architecture/subsystems.md`
- `docs/architecture/conventions.md`
- `docs/guides/triggers.md`
- `docs/architecture/ARCHITECTURE.md`

### Creates

**US-001**
- `packages/nax/test/integration/cli/run-action-headless.test.ts` — the `initRunLogging` and `executeSingleAgentRun` headless cases

**US-002**
- None.

### Modifies

**US-001**
- `packages/nax/bin/run-action.ts` — `initRunLogging` loses its `isTTY` param and `RunLogSetup` loses `useHeadless`; the logger is always initialised headless with console output on; `TuiInstance` and the `renderTui` / `resolveUseHeadless` imports are deleted.
- `packages/nax/bin/run-action-execute.ts` — `PipelineEventEmitter` is imported from the pipeline events module and the TUI barrel import is removed; `mountRunTui` is deleted; `executeSingleAgentRun` loses `useHeadless`, `agentStreamEvents` and `tuiInstance` and always passes `headless: true` with `formatterMode`; `runBakeoffMode` and `waitForScheduledRun` lose `tuiInstance`.
- `packages/nax/bin/nax.ts` — the run action drops the TUI mount block, the `AgentStreamEventBus`, the headless banner and the `useHeadless` summary guard; `PipelineEventEmitter` is imported from the pipeline events module instead of the TUI barrel; the `--headless` description changes to the Design text.
- `packages/nax/test/integration/execution/run-artifact-registration.test.ts` — the test `AC-1: real setup keeps the logger-time runId and writes it to run.start` passes `isTTY: false` to `initRunLogging` and `useHeadless: false`, `agentStreamEvents: undefined`, `tuiInstance: undefined` to `executeSingleAgentRun`. Those parameters no longer exist. Remove them from both calls; the invariant that the run id built at logger time is the one written to `run.start` stays.
- `packages/nax/scripts/baselines/complexity-baseline.json` — delete the entry for the useAgentStreamEvents hook under src/tui/hooks, whose file this story deletes; no other entry changes.
- `packages/nax/test/integration/pipeline/pipeline-events.test.ts` — delete the `headless mode detection logic` describe block, whose six tests recompute an inline copy of the removed TTY rule and assert on that copy; the `PipelineEventEmitter` and `runPipeline event emission` blocks stay.
- `packages/nax/test/unit/cli/bin-nax-parse-async.test.ts` — the test titled wraps every bare loadPRD(prdPath) await (TUI load + features list) in try/catch names the TUI load this story removes. Retitle it to end (publish-only load + features list); its assertion (at least two loadPRD(prdPath) occurrences in the bin nax entry file, each inside a try) still holds and stays.
- `packages/nax/test/ui/LiveActivityPanel.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/ui/StoriesPanel.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/ui/tui-ctrl-key.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/ui/tui-entry.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/ui/tui-keyboard-actions.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/ui/tui-queue-write-failure.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/ui/tui-retry.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/ui/useAgentStreamEvents.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/ui/useKeyboard.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/ui/usePipelineBusEvents.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/ui/usePipelineEvents.test.tsx` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/unit/ui/tui-controls.test.ts` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/unit/ui/tui-layout.test.ts` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/unit/ui/tui-stories.test.ts` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.
- `packages/nax/test/unit/cli/run-mode.test.ts` — delete the whole file: every test in it exercises the run TUI or `resolveUseHeadless`, which this story deletes, and nothing replaces them.

**US-002**
- `docs/guides/cli-reference.md` — the `--headless` row describes headless-only `nax run`.
- `docs/guides/triggers.md` — the cli plugin row and the headless sentence say every `nax run` is headless, so the cli plugin never prompts in a run, and a run needs telegram, webhook or chat asks to reach a person (with none, an ask such as a Bash approval denies).
- `docs/architecture/ARCHITECTURE.md` — the §32 index line describes the chat TUI only.
- `docs/architecture/subsystems.md` — §32 TUI describes only the chat TUI under src/tui/chat and states `nax run` has no TUI and is always headless, with no mention of the deleted App, components and hooks or the run-mode module; the logger section's sentence that suppressConsole is set in TUI mode is removed.
- `docs/architecture/conventions.md` — the source tree no longer lists the tui components and hooks directories under tui.

### Seams

None. US-002 is documentation that describes US-001's behaviour and exports nothing.

## Acceptance Criteria

### US-001

1. [integration] With `NAX_HEADLESS` unset, calling `initRunLogging` with `formatterMode: "normal"`, `logLevel: "info"` and options that do not set `headless`, then calling `getLogger().info("probe.stage", "probe message")`, writes a console line containing `probe message`.
2. [integration] With `NAX_HEADLESS` unset and `formatterMode: "verbose"`, the console line written by `getLogger().info("probe.stage", "probe message")` after `initRunLogging` is formatted text that contains `probe.stage` and does not start with `{`.
3. [integration] With `formatterMode: "json"`, the console line written by `getLogger().info("probe.stage", "probe message")` after `initRunLogging` starts with `{` and parses as JSON whose `message` is `probe message`.
4. [integration] Using the fixture setup of the existing test `AC-1: real setup keeps the logger-time runId and writes it to run.start` (a written prd.json, dryRun, skipPrecheck, the reentrancy guard reset), with `_runnerDeps.runExecutionPhase` stubbed to capture its options and then throw, `executeSingleAgentRun` called with `formatterMode: "verbose"` and options that do not set `headless` makes the captured options carry `headless: true` and `formatterMode: "verbose"`.
5. [integration] With the same stub, `executeSingleAgentRun` called with `formatterMode: "quiet"` makes the captured options carry `formatterMode: "quiet"`.

### US-002

**No-test:** documentation only.

1. [review] `docs/guides/cli-reference.md`, `nax run` flag table: the `--headless` row says it skips the `--plan` confirmation prompt and that every run is headless.
2. [review] `docs/guides/triggers.md`, interaction plugin section: states every `nax run` is headless, so the `cli` plugin never prompts during a run and a run reaches a person only through telegram, webhook or chat asks.
3. [review] `docs/architecture/subsystems.md`, §32 TUI: describes only the chat TUI and states `nax run` is always headless, with no run-TUI components or run-mode module listed.
4. [review] `docs/architecture/subsystems.md`, logger section: no sentence says suppressConsole is set in TUI mode.
5. [review] `docs/architecture/conventions.md`, source tree: the tui entry has no components or hooks children.
6. [review] `docs/architecture/ARCHITECTURE.md`, the §32 index line: describes the chat TUI only.
