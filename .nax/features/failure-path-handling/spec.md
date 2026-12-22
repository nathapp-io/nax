# SPEC: Failure path handling (2026-12-21 review, F4)

## Summary

Fix five MEDIUM findings and three LOW findings from the 2026-12-21 whole-repo review
(`docs/20261221-review-nax-whole-repo.md` in the nax project workspace, re-verified at b2b459d93):

- **M11**: a turn that waits on an `ask_human` answer cannot be cancelled, so a run overruns its deadline.
- **M12**: one failed write of a chat session's web-exposure metadata makes every later send fail, even after a
  later write has saved the full state.
- **M19 + L85**: a memory outbox entry that cannot be read is dropped from every view, and the next pull
  overwrites the local note whose pending write it holds.
- **L81**: marking such an entry `uncertain` or `rejected`, or counting a bad response on it, silently does nothing.
- **M21**: losing the credential file lock throws from a timer and can crash the process, or hides a result that
  was already saved.
- **M20**: a login the provider has refused, or an unreadable credential file, is retried and reported as a
  network fault.
- **L102**: a classifier call that throws while its caller has cancelled it is reported as an error. This is defence in
  depth: pi-ai 1.10.0 already returns its own cancelled calls as aborted.

## Motivation

All eight findings share one theme: a failure path that hides, mislabels or never ends the failure.

- M11: `runToolBatch` calls `runAskHumanCall` without `deps.signal` (`turn-tool-batch.ts:166-175`), and
  `handleAskHumanCall` awaits `interactionHandler.onInteraction(request)` with nothing racing it. An interactive
  session's own ask port already races the turn signal, but the handler `nax run` uses
  (`packages/nax/src/agents/run-interaction-handler.ts`) and any other embedder's handler do not. When nobody
  answers, the turn deadline and the idle watchdog have nothing to abort.
- M12: `persistSessionWeb` (`packages/nax/src/chat/session-web.ts:71-104`) only ever assigns `failed`. Every write
  saves the whole snapshot, so a later success heals the stored state, but `drain` keeps throwing the old error.
- M19: `readEntryAt` (`outbox.ts:354`) turns any read failure into `null`, `scan` files the name under `invalid`,
  and `heldKeys` never sees it. `applyPulledPage` (`sync.ts:272`) then writes or deletes the note. `listInvalid` has
  no production caller. The file name carries no slug, so the note's key is unknown.
- L85: `heldKeys` runs without the outbox lock when it sees no claim, so an entry claimed between the directory
  listing and the read is missed.
- L81: `markEntry` and `recordBadResponse` skip an unreadable entry (`outbox.ts:521-549`). The caller then reports a
  write as held when the file still says `queued`.
- M21: `lockfile.lock` is called without `onCompromised` (`file-store.ts:184`). The library default throws from its
  refresh timer. After a lost lock, `release()` rejects with code `ERELEASED`, which replaces the result of a
  write that succeeded.
- M20: `resolver.resolve` runs inside the stream (`pi-client.ts:1372`). pi-ai rethrows a failed refresh and a failed
  store read as an error with no HTTP status, `classifyThrown` files it as `transport`, and
  `retryTransportFaults` repeats it twice.
- L102: `classify` (`pi-classifier.ts:107`) maps every throw to `status: "error"`, even when the caller's signal is
  aborted. pi-ai 1.10.0's `classify` does not throw (it returns `stopReason: "aborted"`), so today only an injected
  `piClassify` reaches this catch. The fix keeps the answer right if a classify function throws instead.

## Design

nax is a Bun-workspace monorepo. The feature touches three packages, one per story: `packages/nax-agent`,
`packages/nax` and `packages/nax-ai`. User rulings (2026-12-22):

- Ride-alongs L81, L85 and L102 are in. L105 is out.
- M19: with an unreadable entry in the outbox, readable writes are still pushed, nothing is pulled, and the run ends
  `failed` naming the file.
- M21: after a lost lock, take the lock again and save the new credential only if that provider's entry has not
  changed.
- M20: only a clear login failure is `auth`. Lock timeouts and network faults stay `transport`.

### Integration

Symbols the feature only reads:

- `runToolBatch(args: ToolBatchArgs): Promise<ToolBatchResult>` (`packages/nax-agent/src/native/session/turn-tool-batch.ts:95`)
  and `runNativeTurn` (`packages/nax-agent/src/native/session/turn-loop.ts:174`): entry points the ACs drive.
- `SessionAskPort.askQuestion(text, opts?: { readonly signal?: AbortSignal })` and
  `askChoices?(prompt, questions, opts?: { readonly signal?: AbortSignal })`
  (`packages/nax-agent/src/session/session-backend.ts:73, 80`): both already accept a signal.
- `syncMemory(input: MemorySyncInput): Promise<MemorySyncResult>` (`packages/nax-agent/src/memory/sync.ts`),
  `saveMemoryNote(input)` (`packages/nax-agent/src/memory/operations.ts:351`).
- `retryTransportFaults` (`packages/nax-ai/src/protocols/retry.ts`): unchanged. It retries only kind `transport`.
- `createPiProtocol(name, deps)` and `createPiDeps(options, stream, authResolver)`
  (`packages/nax-ai/src/protocols/pi-client.ts:422, 1333`).

Symbols the feature changes. The baseline locates the code only; it is never the interface to implement.

- `AdapterInteraction`, `kind: "question"` member (`packages/nax-agent/src/session/interaction-handler.ts:7`).
  Baseline: `{ kind, text, prompt?, questions? }`.
  Target: adds `signal?: AbortSignal`, the turn's abort signal, present only when the turn has one.
- `runAskHumanCall(args)` and `handleAskHumanCall(args)` (`packages/nax-agent/src/native/session/turn-ask-human.ts`).
  Baseline: no signal; the handler's promise is awaited directly.
  Target: `args` adds `readonly signal?: AbortSignal | undefined`; the wait ends when it aborts (rules below).
- `raceAbort` (`packages/nax-agent/src/session/session-interaction.ts:289`, file-local).
  Baseline: a file-local helper.
  Target: moved unchanged to the new leaf `packages/nax-agent/src/internal/race-abort.ts` and exported from there, so
  `session-interaction.ts` and `turn-ask-human.ts` can both use it.
- `answerQuestion` (`packages/nax-agent/src/session/session-interaction.ts:479`, file-local).
  Baseline: calls `askQuestion(text)` and `askChoices(prompt, questions)` with no options.
  Target: passes `{ signal: request.signal }` as the last argument when the request carries a signal, and no options
  argument when it does not.
- `persistSessionWeb(input)` (`packages/nax/src/chat/session-web.ts:71`).
  Baseline: `failed` is set on a failed write and never cleared.
  Target: a later write that actually stored the snapshot clears it.
- `MemoryOutbox` (`packages/nax-agent/src/memory/outbox.ts`).
  Baseline: `heldKeys` and `listInvalid` are separate best-effort reads.
  Target: adds the required method `pullHolds(): Promise<MemoryPullHolds>`. Every other method keeps its signature.
- `markEntry` and `recordBadResponse` (`packages/nax-agent/src/memory/outbox.ts:521, 542`).
  Baseline: an entry that cannot be read is skipped.
  Target: a read fault is rethrown, and content that is not an entry throws `NaxError` with code
  `MEMORY_OUTBOX_INVALID`. An id the outbox holds no file for is still a no-op (`recordBadResponse` answers 0).
- `awaitsOutcome` (`packages/nax-agent/src/memory/sync-drain.ts:271`, file-local).
  Baseline: a failed re-read of the awaited entry, or of the waiting entry itself, throws and aborts the whole sync.
  Target: it answers `{ kind: "waiting" }`, so the waiter is neither pushed nor refused and the
  drain carries on. `sync-drain.ts` is at 581 lines and must end at 600 or fewer.
- `applyPulledPage` (`packages/nax-agent/src/memory/sync.ts:272`, file-local).
  Baseline: reads `heldKeys()`.
  Target: reads `pullHolds()` and applies nothing when it names an unreadable entry.
- `attemptLock`, `withLock` and `modify` (`packages/nax-ai/src/credentials/file-store.ts`).
  Baseline: default `onCompromised`; one lock, one write; a release failure always rejects.
  Target: the lost-lock flow below. The public `CredentialStore` interface is unchanged.
- `lockTimeout` and the three refusals in `readShape` (`packages/nax-ai/src/credentials/file-store.ts`).
  Baseline: plain `Error`.
  Target: `CredentialStoreError` with the same message text; the timeout keeps its `cause`.
- `createPiAuthResolver(models).resolve(ref)` (`packages/nax-ai/src/auth/pi-auth.ts`).
  Baseline: whatever `models.getAuth` throws propagates.
  Target: a clear login failure is rethrown as `AuthResolutionError`; every other error propagates unchanged.
- `classifyThrown(cause)` (`packages/nax-ai/src/protocols/errors.ts:295`).
  Target: an `AuthResolutionError` is `{ kind: "auth", message, cause }`.
- `createClassifier(...).classify` (`packages/nax-ai/src/classify/pi-classifier.ts`).
  Target: a throw while `request.signal` is aborted returns `{ status: "aborted" }`.

New code:

```ts
// packages/nax-agent/src/memory/outbox-types.ts holds the MemoryOutbox interface, its request type and:
export interface MemoryPullHolds {
  /** Keys of every readable entry that is not `rejected`: what heldKeys() answers. */
  readonly keys: ReadonlySet<string>;
  /** Full paths of the entry files that could not be read as an entry, in sequence order. */
  readonly unreadable: readonly string[];
}

// packages/nax-ai/src/credentials/errors.ts
export type CredentialStoreErrorCode = "lock-timeout" | "lock-lost" | "unreadable";
export class CredentialStoreError extends Error {
  readonly code: CredentialStoreErrorCode;
  constructor(code: CredentialStoreErrorCode, message: string, options?: { cause?: unknown });
}

// packages/nax-ai/src/protocols/errors.ts, beside ProtocolSetupError
export class AuthResolutionError extends Error {
  readonly providerId: ProviderId;
  constructor(providerId: ProviderId, cause: unknown); // message is the cause's own message
}
```

`outbox.ts` is at 583 of 600 allowed lines. The `MemoryOutbox` interface and its doc comments therefore move to
`outbox-types.ts`, and `outbox.ts` re-exports the type so existing import paths keep working.

### Cancelling a question (US-001)

- A signal that is already aborted when `handleAskHumanCall` runs asks nobody.
- An abort raised while `onInteraction` is being called, before it returns its promise, ends the wait too:
  `raceAbort` only listens for a later abort, so `handleAskHumanCall` checks the signal itself after the call. The
  handler's promise is always observed. However the wait ends, by value or by rejection, an aborted signal means the
  cancelled result.
- While the question is pending, an abort ends the wait at once. The call is answered with an error result,
  `Not run: the turn was cancelled.`, the text the batch already uses for cancelled calls.
- A cancelled question is not an exchange: it spends no budget and is not recorded.
- When the handler itself answers `null` because the turn was aborted, the result is also the cancelled text, not the
  "No human operator" text. With no abort, `null` keeps its current meaning.
- An answer or a rejection that arrives after the abort is ignored.
- The budget check stays first: a spent budget answers with the budget text whether or not the signal is aborted.

### Unreadable outbox entries (US-003)

`pullHolds()` runs under the outbox lock, the same lock that covers every write and removal, so no entry can be
between names while it reads. "Unreadable" covers both an I/O fault and content that is not an entry.

`applyPulledPage` reads it after each page arrives. When `unreadable` is not empty it throws a `NaxError` with code
`MEMORY_OUTBOX_UNREADABLE` before it touches a note, the decisions or the cursor. `pullScope` already turns a throw
into the pull's failure, so the run ends `failed`, `sync.json` records the message in `lastError`, and no other scope
is asked. The message is:

`memory pull skipped: <N> outbox entry file(s) could not be read (first: <path>); repair or delete the file, then sync again`

Readable entries are pushed first, as today. The drain changes in one place: a write that `awaits` an entry which cannot
be read waits (it is not pushed and not refused), and the drain carries on with the entries behind it. Without this the
re-read throws, nothing else is pushed, and the run never reaches the check that names the file.

### Losing the credential lock (US-004)

`attemptLock` passes an `onCompromised` that records the loss and never throws. `modify` then follows this order:

1. Take the lock, read the file, and call `fn` once with the provider's current entry.
2. If the lock was not lost, write and return, as today.
3. If it was lost and `fn` returned an entry equal in value to the one it was given (or both are absent), there is
   nothing to save: return it.
4. Otherwise take the lock again under a new deadline and re-read the file. If that provider's entry still equals the
   one `fn` was given, apply the new value to the file as it is now, so other providers' newer entries are kept.
5. If that entry has changed, write nothing and throw `CredentialStoreError` with code `lock-lost`.
6. If the second lock is also lost before the write, write nothing and throw the same code.

`fn` is never called a second time: it may have spent a single-use refresh token.

"Equal" means deep equality, ignoring key order, against a copy of the entry taken before `fn` ran, so an `fn` that
changes its argument in place does not look like another writer. If the second lock cannot be taken in time, the
`lock-timeout` error is thrown and nothing is written.

After a lost lock, `withLock` does not call `release`. A `release` that rejects with code `ERELEASED` or `ECOMPROMISED`
is ignored. That is defensive: proper-lockfile 4.1.2 calls `onCompromised` before `release` can answer `ERELEASED`. Any other release failure still rejects.

Messages carry the file path and the provider id, never a credential value.

### Which failures are login failures (US-005)

`resolve` walks the error's `cause` chain, stopping if it repeats:

1. The first `CredentialStoreError` found decides. Code `unreadable` is a login failure; `lock-timeout` and
   `lock-lost` are not.
2. With none found, the message of any error in the chain matching `token refresh failed (<status>)` with a 4xx status
   other than 408 and 429 is a login failure. This is the text pi-ai's `openai-codex` flow produces, the only permitted flow that refreshes over
   the network.
3. Anything else is not a login failure and propagates unchanged, so it stays `transport` and is retried.

### Failure Handling

| Case | Behaviour | Story |
|:---|:---|:---|
| Turn aborted while a question is pending | The call is answered with the cancelled text; no exchange | US-001 |
| Handler rejects after the abort | Ignored; no unhandled rejection | US-001 |
| Exposure write fails, no later write | Every send and the release keep failing (fail closed) | US-002 |
| Exposure write fails, a later write stores the snapshot | Sends and the release succeed again | US-002 |
| A later write finds no stored session metadata | Nothing was stored, so the earlier failure stands | US-002 |
| Outbox entry unreadable during a sync | Readable entries pushed; nothing pulled; run `failed`, file named | US-003 |
| A write `awaits` an unreadable entry | That write waits; other readable writes are pushed; the pull is held | US-003 |
| Outbox entry unreadable when it must be marked | The mark throws; the caller does not report the write as held | US-006 |
| Credential lock lost, entry unchanged | New value saved under a second lock | US-004 |
| Credential lock lost, `fn` changed the entry and so did another process | Other process's value kept; `lock-lost` thrown | US-004 |
| Credential lock lost, second lock not taken in time | Nothing written; `lock-timeout` thrown | US-004 |
| Credential lock lost twice | Nothing written by the second attempt; `lock-lost` thrown | US-004 |
| Provider refuses the refresh (4xx except 408, 429) | Kind `auth`, no retry | US-005 |
| Credential file unreadable as a store | Kind `auth`, no retry | US-005 |
| Lock timeout, lost lock, network fault, 408, 429 or 5xx on refresh | Kind `transport`, retried as today | US-005 |

## Out of Scope

- L105 (credential entries are cast, not validated) is deferred to the LOW sweep; `file-store.ts` documents the trade-off.
- US-001 only: the interaction bridge used by `nax run` (`onQuestionDetected`) takes no signal, so a question already sent to an operator is not withdrawn; an answer that arrives after the abort is ignored.
- US-001 only: a pending native question still does not tell the idle watchdog that the turn is waiting on a person.
- US-002 only: a failed exposure write is not retried on its own; the state heals at the next exposure change.
- US-002 only: a send that is already waiting on a failed write still fails, even if another write is queued behind it.
- US-003 only: the display reads (`list`, `listInvalid`, `heldKeys`) stay best-effort and may run without the lock.
- US-003 only: per-note order across an unreadable entry is not enforced; a later readable write of the same note is still pushed.
- US-003 only: a run that stops before the pull (provider unreachable, or a drain stopped by an outage) does not name an unreadable entry.
- US-003 only: there is no command to repair or discard an unreadable entry; the operator fixes or deletes the file the message names.
- US-006 only: an entry that could not be marked `uncertain` stays `queued`, so a later sync may send that write again; the failure is reported, not prevented. For a `direct` forget, the deleted note is not put back in the mirror in that case.
- US-006 only: a run that fails because a mark threw reports zero counters, as any unexpected sync failure does today.
- US-006 only: `requeue`, `discardUndelivered` and `removeIfRejected` keep their current handling of an unreadable entry.
- US-004 only: a lost lock that proper-lockfile has not reported yet is not detected; its check runs on a timer.
- US-004 only: a release failure other than `ERELEASED` or `ECOMPROMISED` still rejects.
- US-004 only: the lock's 10-second stale window and the acquisition timeout are unchanged.
- US-005 only: credential faults raised by an embedder's own store (for example nax-agent's change guard) are not recognised here; they stay `transport`, and nax-agent already maps them to a login failure.
- US-005 only: a raw file-system error on the credential file, such as a permission error, stays `transport`.
- US-005 only: a refresh reply with missing fields, and a failed API-key lookup, stay `transport`.
- US-005 only: `AuthResolutionError` and `CredentialStoreError` are not exported from the package entry.
- US-005 only: the classifier path resolves credentials inside pi-ai, so its credential failures are still reported as `status: "error"`.

## Stories

Six stories. The user bundled M11, M12, M19, M20 and M21 with ride-alongs L81, L85 and L102 as one hardening feature
(ruled 2026-12-21 and 2026-12-22).

### US-001: A pending ask_human question ends when the turn is cancelled

Workdir: packages/nax-agent. No dependencies.

Pass `deps.signal` from `runToolBatch` to `runAskHumanCall` and `handleAskHumanCall`, and end the wait when it aborts,
following "Cancelling a question". Pass it as a plain `signal: deps.signal` argument: `runToolBatch` is at its
`check:complexity` baseline (57) and must not grow. Put the signal on the question request, and forward it from `answerQuestion` to the
ask port. Move `raceAbort` to `src/internal/race-abort.ts` so both callers share it (M11).

### US-002: A later successful write clears a failed web-exposure write

Workdir: packages/nax. No dependencies.

In `persistSessionWeb` (`src/chat/session-web.ts`), clear the retained failure when a later queued write stored the
snapshot. A write that found no stored metadata stored nothing and clears nothing (M12).

### US-003: An unreadable outbox entry holds the pull

Workdir: packages/nax-agent. No dependencies.

Add `pullHolds()` to the memory outbox, run under the outbox lock, and use it in `applyPulledPage` so that no page is
applied while an entry is unreadable (M19, L85). In `sync-drain.ts` `awaitsOutcome`, let a write that awaits an
unreadable entry wait instead of aborting the drain. Move the `MemoryOutbox` interface to
`src/memory/outbox-types.ts` to stay under the 600-line limit.

### US-004: A lost credential lock neither crashes the process nor loses a refreshed token

Workdir: packages/nax-ai. No dependencies.

In `src/credentials/file-store.ts`, handle a compromised lock with the flow in "Losing the credential lock" (M21). Add
`CredentialStoreError` in `src/credentials/errors.ts` and use it for the lock timeout, the lost lock and the three
unreadable-file refusals, keeping the existing message texts. The package runs on Node and uses no Bun API.

### US-005: Login failures and cancelled classifications are reported as what they are

Workdir: packages/nax-ai. Depends on US-004.

Add `AuthResolutionError` in `src/protocols/errors.ts`, throw it from `createPiAuthResolver(...).resolve` for a clear
login failure, and map it to kind `auth` in `classifyThrown` (M20). In `src/classify/pi-classifier.ts`, return
`{ status: "aborted" }` when the call throws and the caller's signal is aborted (L102).

### US-006: An unreadable outbox entry cannot be marked silently

Workdir: packages/nax-agent. Depends on US-003.

In `src/memory/outbox.ts`, make `markUncertain`, `markRejected` and `recordBadResponse` throw when the entry they must
rewrite cannot be read: an I/O error is rethrown, and content that is not an entry throws `MEMORY_OUTBOX_INVALID`
(L81). Update the doc comments that describe the old skipping behaviour. US-003 moves the interface out of `outbox.ts`
first, which leaves room under the 600-line limit.

### Context Files

**US-001**

- `packages/nax-agent/src/native/session/turn-ask-human.ts`
- `packages/nax-agent/src/native/session/turn-tool-batch.ts` — the `ask_human` branch and `answerCancelledFrom`
- `packages/nax-agent/src/session/interaction-handler.ts` — the `coding-tool` member's `signal`, the pattern to mirror
- `packages/nax-agent/src/session/session-interaction.ts` — `raceAbort` (`:289`), `answerQuestion` (`:479`)
- `packages/nax-agent/test/unit/native/session/ask-human-choices.test.ts` — exact request-shape assertions that must stay green

**US-002**

- `packages/nax/src/chat/session-web.ts`
- `packages/nax/src/chat/host-queue.ts` — writes run one at a time, in order
- `packages/nax/test/unit/chat/session-web.test.ts`
- `packages/nax/test/unit/chat/open-chat-session-web.test.ts` — the failed-write release case that must stay green

**US-003**

- `packages/nax-agent/src/memory/outbox.ts`
- `packages/nax-agent/src/memory/sync.ts` — `applyPulledPage`, `pullScope`, `failRun`
- `packages/nax-agent/src/memory/sync-drain.ts` — `awaitsOutcome`; `holdUnknown`, `park`, `proveAndPark` call the marks
- `packages/nax-agent/test/unit/memory/outbox.test.ts`
- `packages/nax-agent/test/unit/memory/sync-pull.test.ts` — the `syncMemory` harness

**US-004**

- `packages/nax-ai/src/credentials/file-store.ts`
- `packages/nax-ai/test/credentials/file-store-lock-deadline.test.ts` — the `proper-lockfile` mock harness to mirror. To simulate a loss, remove the `<path>.lock` directory and then call the captured `onCompromised`; calling it alone leaves the directory, and the second lock times out
- `packages/nax-ai/test/credentials/file-store-shape.test.ts` — message texts that must not change

**US-005**

- `packages/nax-ai/src/auth/pi-auth.ts`
- `packages/nax-ai/src/protocols/errors.ts` — `ProtocolSetupError`, the pattern to mirror
- `packages/nax-ai/src/credentials/errors.ts` — created by US-004, read here
- `packages/nax-ai/src/classify/pi-classifier.ts`
- `packages/nax-ai/test/auth/pi-auth.test.ts` — real models over a real file store (`:179`)

**US-006**

- `packages/nax-agent/src/memory/outbox.ts` — `markEntry`, `recordBadResponse`, and `held`, which already throws `MEMORY_OUTBOX_INVALID`
- `packages/nax-agent/src/memory/outbox-types.ts` — created by US-003; holds the interface doc comments
- `packages/nax-agent/src/memory/operations.ts` — `undeliveredPush` calls `markUncertain`
- `packages/nax-agent/test/unit/memory/outbox.test.ts`
- `packages/nax-agent/test/unit/memory/operations-uncertain.test.ts` — the non-replayable provider harness

### Creates

**US-001**

- `packages/nax-agent/src/internal/race-abort.ts`
- `packages/nax-agent/test/unit/native/session/turn-ask-human.test.ts`

**US-003**

- `packages/nax-agent/src/memory/outbox-types.ts`

**US-004**

- `packages/nax-ai/src/credentials/errors.ts`
- `packages/nax-ai/test/credentials/file-store-lost-lock.test.ts`

### Modifies

**US-003**

- `packages/nax-agent/test/unit/memory/sync-drain-discard.test.ts` — the test "an unreadable replacement cannot release its readable waiter" asserts that the drain rejects when the awaited entry cannot be opened. The drain must now resolve with `pushed: 0`, and the waiter must still be `queued`. Its assertion that nothing was pushed stays.

**US-006**

- `packages/nax-agent/test/unit/memory/outbox.test.ts` — the test "an entry file that cannot be read is reported invalid, and cannot be rewritten as rejected" asserts that `markRejected("bad", ...)` resolves `undefined` when opening the entry fails with `EACCES`. It must now reject with that same error. Its other assertions stay: `list` leaves the entry out, `listInvalid` names it, and the file is still there.

### Seams

- US-004 → US-005: `resolve` reads `CredentialStoreError.code` through pi-ai's error wrapping. US-005 proves it with a real file store and pi-ai's real models, not a hand-built cause chain.

## Acceptance Criteria

### US-001

- [unit] `runToolBatch` with one `ask_human` call, a handler whose `onInteraction` never settles, and a `deps.signal` aborted while the question is pending, resolves with a tool-result for that call whose content is `Not run: the turn was cancelled.` and whose `isError` is true.
- [unit] In that same case, the `interactions` array `runToolBatch` returns is empty.
- [unit] `runToolBatch` with two `ask_human` calls, aborted while the first is pending, returns the content `Not run: the turn was cancelled.` for both call ids and calls `onInteraction` once.
- [unit] `runAskHumanCall` given a `signal` that is already aborted returns the content `Not run: the turn was cancelled.` without calling `onInteraction`.
- [unit] `runAskHumanCall` given an already aborted `signal` and `interactionsSoFar` equal to `maxInteractions` returns the content `The human Q&A budget for this turn is spent. Proceed on your best judgement.`
- [unit] `runAskHumanCall` whose handler aborts `signal` synchronously inside `onInteraction` and returns a promise that never settles returns the content `Not run: the turn was cancelled.`
- [unit] When that handler aborts `signal` synchronously and its promise then rejects, `runAskHumanCall` returns the content `Not run: the turn was cancelled.` and the process emits no `unhandledRejection` event.
- [unit] `runAskHumanCall` whose handler rejects from its own `abort` listener on `request.signal` returns the content `Not run: the turn was cancelled.`
- [unit] When the handler answers `yes` after `runAskHumanCall` was cancelled by `signal`, the returned outcome keeps the content `Not run: the turn was cancelled.` and has no `exchange`.
- [unit] `runAskHumanCall` whose handler answers `null` after `signal` has aborted returns the content `Not run: the turn was cancelled.`
- [unit] `runAskHumanCall` whose handler answers `null` while `signal` is not aborted returns the content `No human operator is available for this run. Proceed on your best judgement.`
- [unit] `runAskHumanCall` given an unaborted `signal` and a handler that answers `yes` returns the content `yes` and an `exchange` whose `reply` is `yes`.
- [unit] When the handler's promise rejects after `runAskHumanCall` was cancelled by `signal`, the process emits no `unhandledRejection` event.
- [unit] `runToolBatch` with a `deps.signal` passes that same signal object as `signal` on the `kind: "question"` request.
- [unit] `runToolBatch` without a `deps.signal` sends a plain ask to `onInteraction` as exactly `{ kind: "question", text }`.
- [unit] The handler from `createSessionInteractionHandler`, given a plain question request with a `signal`, calls `asks.askQuestion` with the text and `{ signal }` holding that same signal.
- [unit] The handler from `createSessionInteractionHandler`, given a question request with `questions` and a `signal`, calls `asks.askChoices` with `{ signal }` holding that same signal as its third argument.
- [unit] The handler from `createSessionInteractionHandler`, given a plain question request without a `signal`, calls `asks.askQuestion` with the text as its only argument.
- [integration] `runNativeTurn` whose model asks `ask_human` once, with a handler that never settles and a turn signal aborted while the question is pending, settles, and the saved transcript holds a tool-result for that call with the content `Not run: the turn was cancelled.`

### US-002

- [unit] With `persistSessionWeb`, after one exposure change whose `writeMeta` rejects and a second exposure change whose `writeMeta` succeeds, iterating `send()` on the wrapped session yields every event without throwing.
- [unit] After that same failed-then-successful sequence, `release()` resolves.
- [unit] After one exposure change whose `writeMeta` rejects with `disk full` and no later change, iterating `send()` on the wrapped session throws `disk full`.
- [unit] After one exposure change whose `writeMeta` rejects with `disk full` and no later change, two successive `send()` iterations both throw `disk full`.
- [unit] After an exposure change whose `writeMeta` rejects with `disk full`, followed by a change for which `readMeta` returns `null`, iterating `send()` throws `disk full`.
- [unit] After an exposure change whose write succeeds, followed by one whose `writeMeta` rejects with `disk full`, `release()` rejects with `disk full`.
- [unit] After two exposure changes whose `writeMeta` calls reject with `first` and then `second`, `release()` rejects with `second`.

### US-003

- [unit] `pullHolds()` on an outbox with one queued save, one `uncertain` entry and one `rejected` entry returns `keys` holding the first two notes' keys only, and an empty `unreadable`.
- [unit] `pullHolds()` on an outbox holding two entry files that are not JSON returns both full paths in `unreadable`, in sequence order.
- [unit] `pullHolds()` on an outbox where opening one entry file fails with `EACCES` returns that file's full path in `unreadable`.
- [unit] `pullHolds()` for an outbox directory that does not exist returns empty `keys` and empty `unreadable` and does not create the directory.
- [unit] `pullHolds()` called while `removeIfRejected` in a second outbox instance holds the outbox lock, and has not yet renamed the queued entry to its claim name, does not resolve until that removal finishes, and then returns the entry's key in `keys`.
- [integration] `syncMemory` with an unreadable outbox entry and a provider page that carries a changed version of a local note leaves that note's stored content unchanged.
- [integration] `syncMemory` with an unreadable outbox entry and a provider page that carries a tombstone for a local note leaves that note in the store.
- [integration] `syncMemory` with an unreadable outbox entry returns `outcome: "failed"` with an `error` containing `memory pull skipped: 1 outbox entry file(s) could not be read` and the file's full path.
- [integration] After that run, `lastError` in `sync.json` equals the returned `error`.
- [integration] After that run, the project cursor in `sync.json` is the one stored before the run.
- [integration] `syncMemory` with an unreadable outbox entry and a provider page that carries `decisions` leaves the stored decisions unchanged.
- [integration] `syncMemory` with one unreadable entry and one readable queued save pushes the readable save and returns `pushed: 1`.
- [integration] `syncMemory` with an unreadable entry that a readable queued forget `awaits`, followed by an unrelated readable queued save, pushes the save.
- [integration] In that same run, the waiting forget is not pushed and is still `queued` afterwards.
- [integration] In that same run, the returned `error` contains the unreadable file's full path.
- [integration] `syncMemory` on a store with a user directory and an unreadable outbox entry asks the provider to pull the `project` scope only.
- [integration] After the unreadable file is deleted, the next `syncMemory` returns `outcome: "synced"` and stores the pulled note.

### US-004

- [unit] When proper-lockfile reports the lock lost (its `onCompromised` option is called) while `modify`'s callback is running, the option returns without throwing.
- [integration] `modify("openai", fn)` whose lock is lost during `fn`, where `fn` takes longer than `lockTimeoutMs` and the file is unchanged since, resolves with the value `fn` returned, and `read("openai")` returns that value.
- [integration] In that same case, `fn` is called exactly once.
- [integration] `modify("openai", fn)` whose lock is lost during `fn`, while another writer adds a `deepseek` entry, leaves both the new `openai` value and the `deepseek` entry in the file.
- [integration] `modify("openai", fn)` whose lock is lost during `fn`, while another writer replaces the `openai` entry, rejects with a `CredentialStoreError` whose `code` is `lock-lost`, and `read("openai")` returns the other writer's value.
- [unit] The `message` of that `lock-lost` error contains the file path and `openai` and contains neither credential value.
- [integration] `modify("openai", fn)` whose lock is lost during `fn`, where `fn` returns an entry equal to the one it was given and another writer has replaced the entry, resolves with `fn`'s value and leaves the other writer's entry in the file.
- [integration] `modify("openai", fn)` whose first and second locks are both lost before the second write rejects with a `CredentialStoreError` whose `code` is `lock-lost`, and the file is unchanged.
- [integration] `modify("openai", fn)` whose lock is lost during `fn`, where another holder then keeps the lock past `lockTimeoutMs`, rejects with a `CredentialStoreError` whose `code` is `lock-timeout`, and the file is unchanged.
- [integration] `modify("openai", fn)` whose lock is lost during `fn`, where `fn` changes its argument in place and returns it, with the file unchanged since, resolves and stores the changed value.
- [integration] `delete("openai")` whose lock is lost before the write, with the file unchanged since, removes the `openai` entry.
- [unit] `modify` whose write succeeded and whose `release` rejects with code `ERELEASED` resolves with the written value.
- [unit] `modify` whose write succeeded and whose `release` rejects with code `ECOMPROMISED` resolves with the written value.
- [unit] `modify` whose write succeeded and whose `release` rejects with code `EACCES` rejects with that error.
- [unit] `modify` whose callback rejects with `refresh refused` after the lock was lost rejects with `refresh refused`.
- [integration] `modify` that cannot take the lock before `lockTimeoutMs` rejects with a `CredentialStoreError` whose `code` is `lock-timeout` and whose message starts with `Timed out waiting for the credential file lock`.
- [unit] The `cause` of a `lock-timeout` error raised while another holder keeps the lock is proper-lockfile's `ELOCKED` error.
- [unit] `read` on a file that is not JSON rejects with a `CredentialStoreError` whose `code` is `unreadable`.
- [unit] `read` on a file whose `credentials` value is an array rejects with a `CredentialStoreError` whose `code` is `unreadable`.
- [unit] `read` on a file whose `version` is 2 rejects with a `CredentialStoreError` whose `code` is `unreadable`.

### US-005

- [integration] `createPiAuthResolver` over pi-ai's real models and a file store holding an expired `openai-codex` OAuth credential, with the token endpoint answering 400, rejects from `resolve` with an `AuthResolutionError` whose `providerId` is `openai-codex`.
- [integration] The same setup with the token endpoint answering each of 401 and 403 rejects with an `AuthResolutionError`.
- [integration] The same setup with the token endpoint answering each of 408, 429 and 503 rejects with an error that is not an `AuthResolutionError`.
- [integration] The same setup with the token request failing with a network error rejects with an error that is not an `AuthResolutionError`.
- [integration] `resolve` over pi-ai's real models and a credential file that is not JSON rejects with an `AuthResolutionError`.
- [integration] `resolve` over an expired `openai-codex` credential whose file lock another holder keeps past `lockTimeoutMs` rejects with an error that is not an `AuthResolutionError`.
- [unit] `resolve` whose `getAuth` rejects with an error whose cause chain holds a `CredentialStoreError` with code `lock-lost` rejects with that original error object.
- [unit] An `AuthResolutionError` thrown by `resolve` has the error from `getAuth` as its `cause`.
- [unit] An `AuthResolutionError` thrown by `resolve` has the same `message` as the error from `getAuth`.
- [unit] `resolve` whose `getAuth` rejects with an error whose `cause` refers back to itself rejects with that original error object.
- [unit] `classifyThrown(new AuthResolutionError(...))` returns `kind: "auth"`, the error's message, and the error itself as `cause`.
- [integration] A `createPiProtocol` stream wrapped in `retryTransportFaults` with 2 retries, whose auth resolver throws an `AuthResolutionError`, yields one `error` event of kind `auth` and calls the resolver once.
- [integration] The same wrapped stream whose auth resolver throws a `CredentialStoreError` with code `lock-timeout` yields one `error` event of kind `transport` and calls the resolver three times.
- [unit] `classify` on `createClassifier(options, piClassify)` whose `piClassify` throws while `request.signal` is aborted returns `{ status: "aborted" }`.
- [unit] `classify` on `createClassifier(options, piClassify)` whose `piClassify` throws `boom` while `request.signal` is present and not aborted returns `{ status: "error", message: "boom" }`.

### US-006

- [unit] `markUncertain` for an entry whose file cannot be opened (`EACCES`) rejects with that same error.
- [unit] `markRejected` for an entry whose file content is not an entry rejects with a `NaxError` whose code is `MEMORY_OUTBOX_INVALID`, and the file's bytes are unchanged.
- [unit] `recordBadResponse` for an entry whose file cannot be opened (`EACCES`) rejects with that same error.
- [unit] `markUncertain` for a client id the outbox holds no file for resolves.
- [integration] `saveMemoryNote` with a non-replayable provider that fails without an answer, where the entry can no longer be opened when it is marked, rejects instead of returning an unknown-delivery result.
- [unit] `recordBadResponse` for a client id the outbox holds no file for resolves 0.
