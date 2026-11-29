# SPEC: Embedder lifecycle fixes: close waits for tools, choice-form text replies, ACP open/reconnect/close races

Closes: #3082

## Summary

Upstream the eight fixes an embedder (the koda runner) carries as local patches on `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` 0.94.3. Two packages, five stories. In nax-agent: a native session's close waits, within a bound, for tool calls it already admitted (US-001), and Write, Edit, Delete and ScratchpadWrite check the abort signal right before touching the filesystem (US-002). In nax-agent-acp: a select-only form with several fields answered by text only falls back to asking one field at a time instead of declining (US-003); the ACP open path never launches after a close and waits for the process it kills (US-004); reconnect is single-flight and waits for the old process, shutdown waits for an in-flight reconnect, and a final-transcript failure gets its own error code (US-005). No public API changes; embedders keep the same session, backend and ask-port interfaces.

## Motivation

Each item was checked against main `fad306f30` (2026-11-29).

- **Close vs admitted tools (issue item 7).** `runCodingTool` races `runtime.callTool` against the turn signal (`session-interaction.ts`, `callTool` -> `raceAbort`). On abort it answers "abandoned" at once and the tool keeps running. The facade's `shutdown()` awaits `active.settled`, then `adapter.closeSession`, then `opened.close()`, and the native backend's `close` is `async () => {}`. So a write, edit or delete can land after `AgentSession.close()` resolves. An embedder that deletes the working directory on close races that write.
- **No abort check before the filesystem effect (item 8).** `write.ts` (`mkdir` + `writeFile`), `edit.ts` (`_editDeps.writeFile`) and `delete.ts` (`unlink`) never read `ctx.signal`, although `ToolRunContext.signal` already carries the per-call signal (`runtime.ts` forwards `context?.signal ?? signal`).
- **Choice form text reply (item 6, regression in 0.94.x).** `askChoiceForm` sends a select-only form of 1 to `CHOICE_MAX_QUESTIONS` fields as one `askChoices` card. When the result has no `answers`, `plainReply(fields, text)` returns `NO_MATCH` for any form with more than one field, so the form is declined. A port whose human answers with `{ text }` declines every multi-field form; 0.92.15 asked them one field at a time.
- **ACP open (items 1, 2).** `openAcpSession` checks `ctx.openSignal.aborted` on entry, then `await policyLaunchEnv(...)`, then launches. A close in that window still spawns the agent (the first `step` then sees the abort and the catch kills it). The catch calls `launched.kill()` and rethrows without awaiting `launched.exited`, so the caller may remove the workdir while the process is still running.
- **ACP reconnect and shutdown (items 3, 4).** `liveFor` calls `reconnect(s, signal)` with no single-flight: two callers on a disconnected session each start a replacement process. `reconnect` kills the old process without awaiting its exit. `shutdown` reads `s.live` while a reconnect may still be opening a replacement, which is then never closed.
- **Final transcript failure (item 5).** `shutdown` ends with `saveFinal`; its failure surfaces as the store's raw error, indistinguishable from a process failure, although the process and tool host are already retired at that point.

## Design

### Why close waits within a bound

The existing abandon race exists so that a tool which ignores its signal never hangs the turn or close (`raceAbort` doc comment), and four suites pin that with never-settling tools. An unbounded wait would break that property for every embedder. The filesystem tools that cause the late-write race finish in milliseconds, so a bound of `MAX_CANCEL_GRACE_MS` (10,000 ms, the existing ceiling a tool may take after its turn aborts) closes the race without reintroducing the hang. A tool still running at the bound is logged and left behind, exactly as today.

### Integration

Read-only symbols (verified on main `fad306f30`):

- `AgentSession.shutdown()` (`packages/nax-agent/src/session/agent-session.ts`): aborts `closeController`, closes the ask table, cancels and awaits the active turn, then `adapter.closeSession(handle)`, then `opened.close()`, then `cleanup()`. Unchanged.
- `abandonedToolMessage(name, signal)` (`session-interaction.ts`): renders `(<code>: <message>)` when `signal.reason` is a `NaxError`. Unchanged; a close-aborted call reuses it.
- `MAX_CANCEL_GRACE_MS = 10_000` and the `SessionInteractionDeps.timers` seam (`session-interaction.ts`, `PROCESS_TIMERS` default). Unchanged; reused as the close bound and its timer.
- `ToolRunContext.signal?: AbortSignal` (`packages/nax-agent/src/tools/registry.ts`): already the per-call signal. Unchanged.
- `NaxError(message, code, context?)` (`packages/nax-agent/src/infra/nax-error.ts`): no `cause` property; a cause goes in `context.cause`. Unchanged.
- `LaunchedAgent` (`packages/nax-agent-acp/src/client/launch.ts`): `exited: Promise<AgentExit>` (never rejects), `kill(): void` (SIGKILL to the group now), `terminate(graceMs)`. Unchanged.
- `closedDuringOpen(sessionId)` (`packages/nax-agent-acp/src/client/errors.ts`): `AgentSessionError` code `AGENT_SESSION_CLOSED`. Unchanged; reused by US-004.
- `race(promise, { timeoutMs, signal })` (`packages/nax-agent-acp/src/client/race.ts`): resolves `{ kind: "aborted" }` at once for an already-aborted signal. Unchanged.

Symbols this feature changes. The baseline exists only to locate the code; it is never the interface to implement.

- `createSessionInteractionHandler(deps)` (`packages/nax-agent/src/session/session-interaction.ts`, internal, not exported from `.`).
  - Baseline: `createSessionInteractionHandler(deps: SessionInteractionDeps): InteractionHandler`.
  - Target: `createSessionInteractionHandler(deps: SessionInteractionDeps): SessionInteractionHandler`, where `SessionInteractionHandler = InteractionHandler & { close(): Promise<void> }`. The handler owns one close `AbortController`. Every coding-tool and embedder-tool request runs under `AbortSignal.any([<the request's turn signal>, <close signal>])`; for an embedder tool that joined signal is also the one passed to `requestApproval`. Each admitted call's underlying work promise (the `runtime.callTool(...)` promise, or the embedder tool's `run` promise) is held in a pending set until it settles, independent of the abandon race. `close()` aborts the close controller with a `NaxError` whose code is `AGENT_SESSION_CLOSED`, then resolves when every held work promise has settled (fulfilled or rejected) or when `MAX_CANCEL_GRACE_MS` has passed on `deps.timers`, whichever comes first. A work promise leaves the pending set as soon as it settles. The bound's timer is armed only when `close()` finds at least one pending call, and is cleared on every settle path. On the bound it logs one `warn` (stage `session`) whose data carries `sessionId` and `tools`, the names of the calls still running. Repeated `close()` calls return the same promise. `runEmbedderTool` checks the joined signal's `aborted` before `requestApproval`, so a request after close never shows an approval.
- Native backend `close` (`packages/nax-agent/src/session/native-backend.ts`, `openNative` return value).
  - Baseline: `close: async () => {}`.
  - Target: `close: () => interactionHandler.close()`.
- `Write`, `Edit`, `Delete`, `ScratchpadWrite` tool `run` (`packages/nax-agent/src/tools/write.ts`, `edit.ts`, `delete.ts`, `scratchpad.ts`).
  - Target: when `ctx.signal?.aborted` is true immediately before the filesystem effect (`mkdir` for Write and ScratchpadWrite, `_editDeps.writeFile` for Edit, `unlink` for Delete), return `{ content: "<Tool> cancelled: the turn ended before the change was made", isError: true }` with `<Tool>` being `Write`, `Edit`, `Delete` or `ScratchpadWrite`, and perform no filesystem effect.
- `askChoiceForm` (`packages/nax-agent-acp/src/client/elicitation.ts`).
  - Baseline: a result with `answers === undefined` goes to `plainReply(fields, result.text)`, which is `NO_MATCH` for more than one field.
  - Target: a result with `answers === undefined` on a form with more than one field returns `undefined`, so `askFields` continues into its existing one-field-at-a-time loop (`ask(questionText(...))` per field). A one-field form keeps `plainReply`.
- `openAcpSession` (`packages/nax-agent-acp/src/client/open.ts`).
  - Target: after `await policyLaunchEnv(...)` and before `launch(...)`, `if (ctx.openSignal.aborted) throw closedDuringOpen(ctx.sessionId)`. In the catch: `launched.kill(); link.close(); await launched.exited;` then rethrow.
- `AcpSession`, `liveFor`, `reconnect`, `shutdown`, `saveFinal` (`packages/nax-agent-acp/src/client/backend.ts`).
  - Target: `AcpSession` gains `reconnecting: Promise<Live> | undefined`. `liveFor` returns `s.reconnecting ??= reconnect(s, signal).finally(() => { s.reconnecting = undefined; })` for a disconnected live process. `reconnect` awaits `old.acp.launched.exited` after `old.acp.launched.kill()` and before opening the replacement. `shutdown` first awaits `s.reconnecting?.catch(() => {})`, then reads `s.live`. A rejection of `saveFinal` is rethrown as `new NaxError(<message>, "ACP_FINAL_TRANSCRIPT_FAILED", { stage: "acp", sessionId, cause })`.

### Failure Handling

| Situation | Behaviour | Story |
|:--|:--|:--|
| A tool admitted before close is still running when close is called | `close()` resolves after that tool's work settles | US-001 |
| An admitted tool is still running `MAX_CANCEL_GRACE_MS` after close | `close()` resolves and logs a `warn` naming the tool | US-001 |
| An admitted tool's work rejects | `close()` still resolves (the rejection is observed, not rethrown) | US-001 |
| A tool call arrives after `close()` was called | the tool never runs and no approval is requested; the call ends with the abandoned outcome naming `AGENT_SESSION_CLOSED` | US-001 |
| Close while an `approval: "always"` embedder tool awaits its approval | the approval is cancelled and the tool's `run` never starts | US-001 |
| Write/Edit/Delete/ScratchpadWrite reach their filesystem effect with an aborted signal | `isError: true` result, no filesystem effect | US-002 |
| Multi-field select form answered with text only | ask each field as a text question, in field order | US-003 |
| A per-field fallback question gets no reply (null) | the form is cancelled | US-003 |
| A per-field fallback reply matches no choice | the form is declined with that field's note, as the text path does today | US-003 |
| Close during `policyLaunchEnv` | open rejects `AGENT_SESSION_CLOSED`; nothing is launched | US-004 |
| Open fails after launch | process killed, its exit awaited, then the error is rethrown | US-004 |
| Two callers need a reconnect at once | one replacement process; both await it | US-005 |
| A shared reconnect fails | every waiting caller rejects | US-005 |
| Close while a reconnect is in flight | shutdown waits for the reconnect, then closes whichever process is live | US-005 |
| Final transcript load or save fails at close | close rejects `ACP_FINAL_TRANSCRIPT_FAILED` with the store error as `context.cause`, after the process was terminated | US-005 |

## Out of Scope

- No new close bound or config key for US-001: the bound is the existing `MAX_CANCEL_GRACE_MS`. A tool still running at the bound is left behind, as every abandoned tool is today.
- No change to the `AgentSession` facade close order, the ask table, or the ACP close bound (`cancelGraceMs`).
- No new config keys and no new exports from `@nathapp/nax-agent` `.` or `@nathapp/nax-agent-acp/client`; the API snapshots stay unchanged. `ACP_FINAL_TRANSCRIPT_FAILED` is an error code, not an export.
- US-002 only: no abort check is added to GitCommit, package-manager tools, Bash or Exec; they run processes that already receive the signal.
- US-002 only: no abort check inside an embedder-supplied tool's own `run`; it receives the signal and is the embedder's responsibility.
- US-003 only: a text-only reply to a multi-field form is not parsed into per-field answers; it is discarded and each field is asked again.
- US-003 only: no change to forms that mix text and select fields, forms with more than `CHOICE_MAX_QUESTIONS` selects, or ports without `askChoices`. A multi-select field in the per-field fallback goes through the existing per-field reply matching, unchanged and not newly pinned.
- US-004 only: the wait for the killed process's `exited` has no time bound: `kill()` sends SIGKILL to the process group and `exited` never rejects.
- US-005 only: the waits for the old process's `exited` in `reconnect` and for an in-flight reconnect in `shutdown` have no time bound, for the same reason; the reconnect's own open steps keep their existing `initializeTimeoutMs` bound.
- US-005 only: the shared reconnect runs under the signal of the caller that started it; cancelling that caller cancels the reconnect for every waiter, and each waiter's later call may reconnect again. Waiters do not get a reconnect independent of the first caller's signal.
- Removing the koda runner's local patches is koda-side work, not this run. No release.

## Stories

**US-001: A native session's close waits, within a bound, for tool calls it admitted (issue item 7).** Workdir: `packages/nax-agent`. No dependencies. Give `createSessionInteractionHandler` a `close()` that joins a close signal into every request, tracks each admitted call's underlying work promise (not the abandon race), and resolves once all have settled or `MAX_CANCEL_GRACE_MS` has passed on `deps.timers`; wire the native backend's `close` to it. Unit tests hold a `runtime.callTool` or embedder tool `run` promise unresolved and observe whether `close()` has resolved, driving the bound with fake timers through the `timers` seam; the never-settling fixtures in `session-interaction-abandoned.test.ts` show the shape. The integration test drives a real `AgentSession` over `nativeBackend` with a scripted model that calls an embedder tool, the way `test/integration/session/abandoned-tool-reason.test.ts` does with the helpers in `test/helpers/agent-session.ts`. Four existing suites close sessions on tools that ignore their signal; with real timers each such close would now wait 10 s, so each fixture gets a test-held release (see Modifies).

**US-002: Write, Edit, Delete and ScratchpadWrite check the abort signal before the filesystem effect (issue item 8).** Workdir: `packages/nax-agent`. No dependencies. Call each tool's `run` with a `ToolRunContext` whose `signal` is already aborted, against a real temporary directory (Delete needs a temporary git repository with the file tracked). Put the cases in one new test file; the existing tool suites show how each tool's `ToolRunContext` is built.

**US-003: A multi-field choice form answered with text falls back to one field at a time (issue item 6).** Workdir: `packages/nax-agent-acp`. No dependencies. Use the existing `choicePort` (it records `askQuestion` texts and answers from `replies`), `form` and `RUNNER` fixtures in `elicitation-choices.test.ts`.

**US-004: The ACP open path never launches after a close and waits for the process it kills (issue items 1, 2).** Workdir: `packages/nax-agent-acp`. No dependencies. Tests call `openAcpSession` directly with their own `launch` function, defined in the new test file: one counts calls, one returns a launched agent whose `exited` the test holds and releases (the in-memory launch helper resolves `exited` the moment `kill()` is called, so it cannot show a wait). `policyLaunchEnv` has no seam and for a plain profile does no real I/O, so the close test aborts `openSignal` synchronously right after calling `openAcpSession`, before awaiting it. Put the cases in a new file: `open.test.ts` is at 650 lines.

**US-005: ACP reconnect is single-flight, shutdown waits for it, and a final-transcript failure has its own code (issue items 3, 4, 5).** Workdir: `packages/nax-agent-acp`. No dependencies. Tests go through `acpBackend(...).open(ctx)` with `_acpBackendDeps.launch`, at `OpenedBackend` level (the facade refuses a `configure` during a turn). A held `initialize` needs a new optional gate in the fake agent script (see Modifies); the existing `hangInitialize` never releases. A held `exited` is a launch wrapper defined in the new test file. `OpenedBackend` has no `cancel()`: a turn is cancelled by aborting the `signal` in its `SendTurnOpts`. The fake agent must offer `sessionCapabilities.resume` (the `RESUMABLE` script in `backend-reconnect.test.ts`), or a disconnected session is lost instead of reconnecting. To reach "disconnected while the old exit is held": turn 1 runs a `{ kind: "hang" }` prompt step, then its signal is aborted with a small `cancelGraceMs`, whose grace timeout disconnects and kills the process. `initializeGate` goes inside the script's `relaunch` part, so only the replacement's `initialize` is held.

### Context Files

**US-001**
- `packages/nax-agent/src/session/session-interaction.ts` — `callTool`, `raceAbort`, `invoke`, `runCodingTool`, `runEmbedderTool`, `abandonedToolMessage`, `MAX_CANCEL_GRACE_MS`, `PROCESS_TIMERS`, the handler factory.
- `packages/nax-agent/src/session/native-backend.ts` — `openNative` builds the handler and returns `close`.
- `packages/nax-agent/src/session/agent-session.ts` — `shutdown()` order: active turn, `closeSession`, `opened.close()`.
- `packages/nax-agent/test/unit/session/session-interaction-abandoned.test.ts` — never-settling runtime and embedder tool fixtures, deps construction.
- `packages/nax-agent/test/helpers/agent-session.ts` — `installScriptedProvider`, `toolRound`, `collect`, the default `nativeBackend` session.

**US-002**
- `packages/nax-agent/src/tools/write.ts` — `mkdir` + `writeFile` effect.
- `packages/nax-agent/src/tools/edit.ts` — `_editDeps.writeFile` effect after the uniqueness checks.
- `packages/nax-agent/src/tools/delete.ts` — `unlink` effect after the git checks.
- `packages/nax-agent/src/tools/scratchpad.ts` — `ScratchpadWrite` `mkdir` + `writeFile` effect.
- `packages/nax-agent/test/unit/tools/delete.test.ts` — Delete fixtures over a temporary git repository; `write-edit.test.ts` and `scratchpad.test.ts` beside it show the other tools' contexts.

**US-003**
- `packages/nax-agent-acp/src/client/elicitation.ts` — `askChoiceForm`, `plainReply`, `askFields`, `isChoiceForm`.
- `packages/nax-agent-acp/test/unit/client/elicitation-choices.test.ts` — `choicePort`, `form`, `RUNNER`, AC-10/AC-11 cases.

**US-004**
- `packages/nax-agent-acp/src/client/open.ts` — `openAcpSession`, `step`, `establish`.
- `packages/nax-agent-acp/src/client/launch.ts` — `LaunchedAgent` contract (`exited`, `kill`, `terminate`).
- `packages/nax-agent-acp/test/helpers/in-memory-launch.ts` — fake-agent launch with kill/termination counters.
- `packages/nax-agent-acp/test/helpers/open-context.ts` — `openContext` for `BackendOpenContext`.
- `packages/nax-agent-acp/test/unit/client/open.test.ts` — how `openAcpSession` is called and an `initialize` failure is scripted.

**US-005**
- `packages/nax-agent-acp/src/client/backend.ts` — `AcpSession`, `connect`, `liveFor`, `reconnect`, `shutdown`, `saveFinal`.
- `packages/nax-agent-acp/src/client/turn.ts` — `cancelTurn` grace timeout: `state.disconnect()` plus `launched.kill()`.
- `packages/nax-agent-acp/test/helpers/in-memory-launch.ts` — fake-agent launch with kill/termination counters.
- `packages/nax-agent-acp/test/unit/client/backend-reconnect.test.ts` — how a disconnected session is produced, `relaunch.initializeFailure`, a reconnect observed.
- `packages/nax-agent-acp/test/unit/client/backend.test.ts` — `recordingStore` transcript store fixture.

### Creates

**US-001**
- `packages/nax-agent/test/unit/session/session-interaction-close.test.ts` — handler `close()` cases.
- `packages/nax-agent/test/integration/session/native-close-drains-tools.test.ts` — `AgentSession.close()` over `nativeBackend` waits for an admitted embedder tool.

**US-002**
- `packages/nax-agent/test/unit/tools/fs-tools-abort.test.ts` — aborted-signal and live-signal cases for Write, Edit, Delete and ScratchpadWrite.

**US-004**
- `packages/nax-agent-acp/test/unit/client/open-close-race.test.ts` — open-path abort and kill-then-await cases, with their counting and held-exit launch functions.

**US-005**
- `packages/nax-agent-acp/test/unit/client/backend-lifecycle-races.test.ts` — single-flight reconnect, shutdown during reconnect, final transcript failure, with the held-exit launch wrapper.

### Modifies

**US-001**
- `packages/nax-agent/test/integration/session/abandoned-tool-reason.test.ts` — `neverSettlingTool()` returns a `run` promise that never settles and the `afterEach` awaits `session.close()`, which now waits `MAX_CANCEL_GRACE_MS` on real timers. Give the fixture a test-held `release()` that settles `run` while it still ignores its signal, and call it before `close()` in `afterEach`. Keep every "abandoned at cancel" assertion unchanged.
- `packages/nax-agent/test/unit/session/agent-session-asks.test.ts` — `stuckTool` ignores its signal and the tests that use it await `close()` (including `await closing`), which now waits `MAX_CANCEL_GRACE_MS` on real timers. Give `stuckTool` a test-held `release()` and call it before the awaited `close()` and in cleanup. Keep every existing assertion about asks and abandonment unchanged.
- `packages/nax-agent/test/unit/session/native-backend-providers.test.ts` — the AC-16 test's `neverSettles` provider `run` never settles and the `afterEach` awaits `opened.close()`, which is now the handler's bounded drain. Make `neverSettles` settle on a test-held release called before `opened.close()`. Keep the AC-16 abandonment assertion unchanged.
- `packages/nax-agent/test/node/agent-session.test.ts` — vitest twin: `stuckTool` ignores its signal and the tests await `close()`, which now waits `MAX_CANCEL_GRACE_MS`. Give it a test-held `release()` called before the awaited `close()`. Keep every existing assertion unchanged.

**US-003**
- `packages/nax-agent-acp/test/unit/client/elicitation-choices.test.ts` — the test "AC-11: a two-field form's plain reply declines as no match" pins `{ action: "decline" }` and a `NO_MATCH_NOTE` note for a text-only reply to a two-field form. Replace it with the new invariant: such a reply leads to one `askQuestion` per field in field order, and the form's result comes from those replies. Keep AC-10 (one-field plain reply) unchanged.

**US-005**
- `packages/nax-agent-acp/test/fixtures/fake-agent/script.ts` — add an optional `initializeGate?: Promise<void>` beside `hangInitialize`: when set, the fake agent answers `initialize` only after the gate resolves. Existing script fields and their behaviour stay unchanged.
- `packages/nax-agent-acp/test/fixtures/fake-agent/agent.ts` — honour `initializeGate` in the `initialize` handler next to the existing `hangInitialize` branch. Existing behaviour for scripts without the gate stays unchanged.

### Seams

None between stories. US-001's `close()` is internal to nax-agent and consumed by the native backend in the same story; its outermost entry point (`AgentSession.close()`) is exercised by US-001 AC-12.

## Acceptance Criteria

### US-001

1. [unit] With a coding-tool call admitted through `onInteraction` whose `runtime.callTool` promise is held unresolved, and the turn signal then aborted so `onInteraction` has already answered with the abandoned outcome, the promise returned by the handler's `close()` is still pending until the held `callTool` promise is resolved, and resolves after it.
2. [unit] With an embedder-tool call admitted whose tool `run` promise is held unresolved and the turn signal aborted, `close()` stays pending until that `run` promise resolves, and resolves after it.
3. [unit] With a held `runtime.callTool` promise that never settles and fake timers in `deps.timers`, `close()` is still pending just before `MAX_CANCEL_GRACE_MS` has elapsed and resolves once it has elapsed.
4. [unit] In that bound case, one `warn` is logged with stage `session` and data whose `sessionId` is the handler's session id and whose `tools` lists the still-running tool's name.
5. [unit] With two held `runtime.callTool` calls where one resolves before the bound, the bound's `warn` lists only the unresolved call's tool name in `tools`.
6. [unit] With fake timers in `deps.timers`, after `close()` resolves because every held call settled, the fake clock has zero pending timers; `close()` with no admitted calls arms no timer.
7. [unit] Between turns (a never-aborting turn signal), calling `close()` aborts the `ToolCallContext.signal` that the admitted `runtime.callTool` received, and that signal's `reason` is a `NaxError` with code `AGENT_SESSION_CLOSED`.
8. [unit] After `close()` has been called, a new coding-tool request through `onInteraction` never invokes `runtime.callTool`, and ends with the same abandoned-tool error an aborted turn produces, whose text includes `AGENT_SESSION_CLOSED`.
9. [unit] After `close()` has been called, a new embedder-tool request through `onInteraction` never invokes the tool's `run`, and for a tool with `approval: "always"` it never calls `requestApproval`.
10. [unit] For an embedder tool with `approval: "always"` whose `requestApproval` is pending, calling `close()` aborts the signal that `requestApproval` received, and the tool's `run` is never invoked even if the approval would have answered allow.
11. [unit] When the held `runtime.callTool` promise rejects, `close()` resolves rather than rejects; calling `close()` twice returns the same promise, and with no admitted calls it resolves.
12. [integration] Over an `AgentSession` opened with `nativeBackend`, a scripted model calls an embedder tool whose `run` is held; after `cancel()` and then `close()`, the `close()` promise is still pending until the held `run` is released, and resolves after it.

### US-002

1. [unit] The `Write` tool's `run` with `ctx.signal` already aborted returns `isError: true` with content `Write cancelled: the turn ended before the change was made`, and neither the target file nor its missing parent directory exists afterwards.
2. [unit] The `Edit` tool's `run` with `ctx.signal` already aborted, on an existing file and a unique `old_string`, returns `isError: true` with content `Edit cancelled: the turn ended before the change was made`, and the file's bytes are unchanged.
3. [unit] The `Delete` tool's `run` with `ctx.signal` already aborted, on a tracked file it would otherwise delete, returns `isError: true` with content `Delete cancelled: the turn ended before the change was made`, and the file still exists.
4. [unit] The `ScratchpadWrite` tool's `run` with `ctx.signal` already aborted returns `isError: true` with content `ScratchpadWrite cancelled: the turn ended before the change was made`, and neither the target file nor its missing parent directory exists afterwards.
5. [unit] Each of `Write`, `Edit`, `Delete` and `ScratchpadWrite` with a `ctx.signal` that is present and not aborted performs its filesystem effect, as it does when `signal` is absent.

### US-003

1. [unit] `answerElicitation` for a two-field select-only form (`runner` with choices `bun`, `vitest`; `mode` with choices `fast`, `safe`; no companions), through a port whose `askChoices` resolves `{ text: "1" }` with no `answers`, then calls `askQuestion` once per field in field order.
2. [unit] In that fallback, with `askQuestion` replies `"1"` then `"2"`, the response is `{ action: "accept", content: { runner: "bun", mode: "safe" } }`, and no `NO_MATCH_NOTE` note is recorded.
3. [unit] In that fallback, when `askQuestion` resolves `null` for the second field, the response is `{ action: "cancel" }`.
4. [unit] In that fallback, when the second `askQuestion` reply names no choice of a field without a companion, the response is `{ action: "decline" }` and `NO_MATCH_NOTE` is noted once.
5. [unit] A one-field select form whose `askChoices` resolves `{ text: "2" }` still resolves through the one field's reply matching, and `askQuestion` is called zero times.
6. [unit] A two-field form whose `askChoices` resolves with structured `answers` maps them to content as today, and `askQuestion` is called zero times.

### US-004

1. [unit] `openAcpSession` whose `ctx.openSignal` is aborted synchronously right after the call starts (before `policyLaunchEnv` settles) rejects with an error of code `AGENT_SESSION_CLOSED`, and its `launch` function is called zero times.
2. [unit] `openAcpSession` whose open fails after launch (the agent rejects `initialize`), with a launch whose `exited` the test holds, stays pending after `kill()` was called, and rejects only after the held `exited` is released.
3. [unit] On that failure path, `kill()` is called exactly once and the rejection is the same error the `initialize` failure produces today.

### US-005

1. [unit] On a session from `acpBackend(...).open(ctx)` whose agent process has exited, starting a turn and a `configure` call concurrently launches exactly one replacement process.
2. [unit] In that concurrent case, the turn completes on the replacement process and the `configure` call resolves.
3. [unit] When the shared replacement open fails (the replacement agent rejects `initialize`), both the turn and the `configure` call reject.
4. [unit] With turn 1 hanging on a `{ kind: "hang" }` step and then its turn signal aborted with a small `cancelGraceMs` whose grace timeout disconnects and kills the process, and that process's `exited` held by the test: starting turn 2 raises the kill count by exactly 1, and the launch count stays unchanged until the held `exited` is released, after which exactly one replacement is launched.
5. [unit] After a successful reconnect, a second exit of the replacement process followed by a new turn launches a second replacement (the single-flight slot is cleared).
6. [unit] Calling the opened backend's `close()` while a reconnect's replacement `initialize` is held by `initializeGate`, without aborting `openSignal`, does not resolve while the gate is held; after the gate is released the replacement process is terminated and `close()` resolves.
7. [unit] Calling `close()` while a reconnect's replacement `initialize` is held and `openSignal` is aborted resolves only after every process the session launched has exited.
8. [unit] When the transcript store's `save` rejects during `close()`, `close()` rejects with a `NaxError` of code `ACP_FINAL_TRANSCRIPT_FAILED` whose `context.cause` is the store's error.
9. [unit] When the transcript store's `load` rejects during `close()`, `close()` rejects with a `NaxError` of code `ACP_FINAL_TRANSCRIPT_FAILED` whose `context.cause` is the store's error.
10. [unit] In the `save`-rejects case, the agent process was terminated before `close()` rejected (termination count 1).

## Verification

Show each new regression failing against `fad306f30` before the fix. From `packages/nax-agent`: `timeout -k 5s 180s bun test ./test/unit/session/session-interaction-close.test.ts ./test/integration/session/native-close-drains-tools.test.ts ./test/integration/session/abandoned-tool-reason.test.ts ./test/unit/session/agent-session-asks.test.ts ./test/unit/session/native-backend-providers.test.ts ./test/unit/session/session-interaction-abandoned.test.ts ./test/unit/session/session-interaction-cancel-grace.test.ts ./test/unit/tools/fs-tools-abort.test.ts ./test/unit/tools/write-edit.test.ts ./test/unit/tools/delete.test.ts ./test/unit/tools/scratchpad.test.ts --timeout=60000`, then `bun run test` (whole package, including `native-backend.test.ts` and `agent-session-backend.test.ts`) and `bun run test:node` (covers `test/node/agent-session.test.ts`). From `packages/nax-agent-acp`: `timeout -k 5s 180s bun test ./test/unit/client/elicitation-choices.test.ts ./test/unit/client/open-close-race.test.ts ./test/unit/client/backend-lifecycle-races.test.ts ./test/unit/client/backend-reconnect.test.ts ./test/unit/client/backend-process.test.ts ./test/unit/client/open.test.ts --timeout=60000`, then `bun run test` (whole package, including `backend.test.ts` and `backend-configure.test.ts`) and `bun run test:node`. Then each package's `bun run typecheck`, `bun run check:all` and `bun run check:api` (snapshots unchanged). No provider, network or live agent required.
