# SPEC: Chat compaction in sync with execution compaction

Closes: #3140

## Summary

`chat.compaction` becomes an override layer over `execution.compaction` instead of a hand-copied side schema. The settings schema is shared, and nax-agent owns the merge and the cross-field check. Any of the four shared fields (`enabled`, `compactAtPercent`, `keepRecentPercent`, `compactAtTokens`) may be set for the main native chat session. An unset percentage field inherits the execution value. `compactAtTokens` is a fixed token count and is never inherited: an unset chat cap means the percentage alone decides when the chat compacts. The chat-only idle compaction (`idleCompactAfterMinutes`) stays on `chat.compaction`. It now fires after any idle stretch, not only while a `nax run` job is running, at most once between two user turns.

## Motivation

#3140: a `qwen4-35b-a3b` chat with a 1,048,576-token window compacted at about 200k. The chat has only an absolute cap (`chat.compaction.compactAtTokens`, default 200,000). Its percentage is read from `execution.compaction`, so tuning the chat by percentage also changes story sessions and chat subagents.

The two config surfaces have already drifted. `chat.compaction` re-spells the `compactAtTokens` validator (`schemas-chat.ts:71-77`) instead of reusing `compactionSettingsSchema` (`packages/nax-agent/src/native/session/compaction-settings.ts`). The composition `{ ...execution.compaction, compactAtTokens: chatCompactAtTokens(config) }` is open-coded at `open-chat-session.ts:211`. Every field the chat should be able to tune would need another copy.

User decisions (2026-12-08):

1. All four shared fields may be overridden by `chat.compaction`. Unset `enabled`, `compactAtPercent` and `keepRecentPercent` inherit from `execution.compaction`.
2. `compactAtTokens` is never inherited, in either direction. An unset `chat.compaction.compactAtTokens` means no chat cap: the chat compacts at its resolved percentage. The 200,000 chat default (`DEFAULT_CHAT_COMPACT_AT_TOKENS`) is removed. This is a deliberate behaviour change: on a 1M-window model with default percentages, the chat now compacts at about 943k unless a cap is set.
3. Idle compaction widens from "only while a job runs" to "any idle stretch". `docs/guides/chat.md:264-265` already describes it that way; the code (`createIdleCompactor`, `chat-compaction.ts:85-146`) requires `runningJobId`.

## Design

### Integration

Read-only symbols (verified on main `54291ed52`):

- `ResolvedCompaction` (`packages/nax-agent/src/native/session/compaction.ts:37`): `{ enabled: boolean; compactAtPercent: number; keepRecentPercent: number; compactAtTokens?: number }`.
- `compactionThreshold(window, cfg)` / `keepBudget(window, cfg, aggressive?)` (`compaction.ts:143,163`): treat an absent or `0` `compactAtTokens` as no cap. Unchanged.
- `MIN_COMPACT_AT_TOKENS = 10_000` (`compaction-settings.ts:17`). Unchanged.
- `ExecutionConfigSchema.compaction` = `compactionSettingsSchema` (`packages/nax/src/config/schemas-execution.ts:191`). Unchanged: defaults `{ enabled: true, compactAtPercent: 90, keepRecentPercent: 30 }`, ranges 50-99 / 5-79, message `keepRecentPercent must be at least 20 points below compactAtPercent`.
- `subagent-session.ts:92` passes `input.config.execution.compaction` unchanged. Not touched.
- Root `NaxConfigSchema.superRefine` (`packages/nax/src/config/schemas.ts:485-541`) already calls cross-section validators (`validateProtocolGate`, `validateMemoryProvider`). The chat check joins them.
- `compactTurn` (`packages/nax/src/tui/chat/ChatApp.tsx:1178`) takes the turn slot (`setBusy(true)`), so `turnRunning` (`ChatApp.tsx:463`, `busy || status.running`) is true while an idle compaction runs.
- Every send goes through `sendTurn(composed: ComposedSend, ...)` (`ChatApp.tsx:1299`). `ComposedSend.automatic` (`ChatApp.tsx:204`) marks a message the host generated (a background notice delivered by `deliver: (text) => sendTurn({ message: text, automatic: true })`, `ChatApp.tsx:1365`), not a person. Skill and MCP-prompt invocations are person sends with `automatic` unset.
- A session switch rebuilds the transcript when `state.sessionId` changes (`ChatApp.tsx:654-660`); the screen's `useIdleCompact` call lives for the whole mount.

The symbols this feature changes are listed below as Baseline/Target pairs. **The baseline only locates the code; it is never the interface to implement.**

- `compaction-settings.ts` (nax-agent)
  - Baseline: `compactionSettingsSchema` declares the four field validators inline, with defaults and the cross-field `.refine`.
  - Target: the four field validators are declared once and reused by two schemas. (1) `compactionSettingsSchema`: same fields, defaults, refine and message as today. (2) New `compactionOverrideSchema`: the same four validators, every field optional, no defaults, no cross-field refine. Also new: `COMPACTION_KEEP_GAP_MESSAGE` (the existing message text), `compactionKeepGapError(cfg: ResolvedCompaction): string | undefined`, `type CompactionOverride = z.infer<typeof compactionOverrideSchema>`, and `mergeCompaction(base: ResolvedCompaction, override?: CompactionOverride): ResolvedCompaction`. All are exported from `@nathapp/nax-agent/internal`.
- `ChatCompactionConfigSchema` (`packages/nax/src/config/schemas-chat.ts:70`)
  - Baseline: `{ compactAtTokens (default 200_000), idleCompactAfterMinutes (default 55) }`.
  - Target: `compactionOverrideSchema.extend({ idleCompactAfterMinutes })`. The idle field keeps range 0-1440 and default 55. `compactAtTokens` has no default.
- `ChatCompactionConfig` (`packages/nax/src/config/runtime-types-chat.ts:58`)
  - Baseline: `{ readonly compactAtTokens: number; readonly idleCompactAfterMinutes: number }`.
  - Target: `{ readonly enabled?: boolean; readonly compactAtPercent?: number; readonly keepRecentPercent?: number; readonly compactAtTokens?: number; readonly idleCompactAfterMinutes: number }`.
- `chat-compaction.ts` (nax)
  - Baseline: `chatCompactAtTokens(config): number`. `idleCompactAfterMs(config): number` reads only the idle field.
  - Target: new `chatSessionCompaction(config: NaxConfig): ResolvedCompaction` = `mergeCompaction(config.execution.compaction, config.chat?.compaction)`. `idleCompactAfterMs(config)` returns `0` when `chatSessionCompaction(config).enabled` is false. `chatCompactAtTokens` is deleted by US-004.
- `open-chat-session.ts:211`
  - Baseline: `{ ...request.config.execution.compaction, compactAtTokens: chatCompactAtTokens(request.config) }`.
  - Target: `chatSessionCompaction(request.config)`.
- `IdleCompactState` / `createIdleCompactor` (`chat-compaction.ts:32,85`)
  - Baseline: qualifies only with `runningJobId` set. Fires once per job id (a `fired` set of job ids).
  - Target: `IdleCompactState` gains `readonly turnKey: string`, and `runningJobId` stays optional. Qualifying no longer requires a job. The compactor fires at most once per `turnKey` value: it keeps the set of `turnKey` values it has fired for, for its whole life, and never arms for a value in that set. The armed timer belongs to the pair (`turnKey`, `runningJobId`), where an absent job counts as its own value. A qualifying update whose pair differs from the armed one clears the timer and arms a new one from that update. The reason text is `<m>m idle` with no job, and `<m>m idle while job <id> runs` when `runningJobId` is set. Every other condition is unchanged: idle, not ACP, known context ≥ `IDLE_COMPACT_MIN_TOKENS`, delay > 0.
- `useIdleCompact` input (`packages/nax/src/tui/chat/use-idle-compact.ts:17`)
  - Baseline: `{ host, delayMs, turnRunning, contextTokens?, compact, note }`.
  - Target: adds `readonly sessionId: string` and `readonly userTurns: number`. The hook passes `turnKey` = `` `${sessionId}#${userTurns}` `` to the compactor. `ChatApp.tsx` keeps a `userTurns` ref that `sendTurn` increments when `composed.automatic !== true`, at one place only: after the `"notice" in prepared` early return and immediately before `appendAll(sentEntries(prepared.message, prepared.images))` (`ChatApp.tsx:1325`), so a send that bails on `sending.current` or whose `prepare()` resolves to a notice is not counted. The turn is busy at that point, so the new value reaches the hook before the next idle render. `ChatApp.tsx` passes `state.sessionId` and the ref's current value.

### Merge rule

`mergeCompaction(base, override)` builds a new object and never mutates its inputs:

| Field | Resolved value |
|:--|:--|
| `enabled` | `override.enabled ?? base.enabled` |
| `compactAtPercent` | `override.compactAtPercent ?? base.compactAtPercent` |
| `keepRecentPercent` | `override.keepRecentPercent ?? base.keepRecentPercent` |
| `compactAtTokens` | `override.compactAtTokens` as given (a `0` is kept). Absent from the result when the override has none, whatever `base.compactAtTokens` is. |

With `override` undefined, the result equals `base` without `compactAtTokens`. This "never inherit the cap" rule matches the earlier rule that a chat `0` overrides an execution cap rather than falling back to it.

### Validation order

Each chat field is checked against its own range first (the shared validators, so the messages match execution's). The root `superRefine` then checks the merged chat settings: when `chat.compaction` is present it computes `mergeCompaction(execution.compaction, chat.compaction)`, and if `compactionKeepGapError` returns a message it adds one issue with path `["chat", "compaction"]` and message `COMPACTION_KEEP_GAP_MESSAGE`. This catches an invalid pair whose halves come from different keys or config layers, for example a global `execution.compaction.keepRecentPercent: 40` with a project `chat.compaction.compactAtPercent: 55`. The check adds nothing when `compactionOverrideSchema.safeParse(chat.compaction)` fails (a range error is already reported for that field) or when `compactionKeepGapError(execution.compaction)` returns a message (the execution schema already reported it), so one mistake yields one issue. The check is called `validateChatCompaction(data, ctx)` in `schemas-chat.ts`, and the root superRefine calls it next to `validateMemoryProvider`.

### Idle stretch

A person's send ends an idle stretch. An idle compaction also takes the turn slot, so `idle` goes false and then true again, but `turnKey` does not change, and the compactor stays disarmed for that value. Without this guard a long-idle chat would compact every `idleCompactAfterMinutes`. A person's send increments `userTurns`, so the next idle stretch can fire again. A session switch changes `sessionId`, so the resumed session gets its own stretch even when its turn count equals the previous session's. A host-generated send (`automatic: true`) never increments `userTurns`.

### Failure Handling

| Failure | Behaviour |
|:--|:--|
| A chat field is out of range or not an integer | Config load fails with the same per-field message `execution.compaction` gives (shared validators), at path `chat.compaction.<field>`. |
| The merged chat settings break the keep gap | Config load fails with one issue at `chat.compaction` and message `keepRecentPercent must be at least 20 points below compactAtPercent`. No keep-gap issue is added when a chat field already failed its range check, or when `execution.compaction` itself breaks the gap. |
| `chat.compaction.enabled: false` (set, or inherited from `execution.compaction`) | The native chat session gets `enabled: false`, and `idleCompactAfterMs` returns `0`, so idle compaction never arms. |
| The idle compaction's `compact()` rejects | Existing behaviour: the screen shows the error row. The compactor does not retry for the same `turnKey` value. |

## Out of Scope

- Story sessions and chat subagents keep reading `execution.compaction` exactly as configured; `chat.compaction` never reaches them.
- `execution.compaction`'s schema, defaults, ranges and messages are unchanged.
- No migration shim or warning for the removed 200,000 chat default; an operator who wants the old trigger sets `chat.compaction.compactAtTokens: 200000`.
- Per-package (`.nax/mono/<pkg>/config.json`) chat compaction; the chat reads the root config only.
- The manual `/compact` command's behaviour is unchanged.
- `IDLE_COMPACT_MIN_TOKENS` stays a constant, not config.
- Chats on an ACP model (`acp:` prefix) are not compacted on idle; the agent owns its context.
- US-003 only: host-generated sends (`sendTurn` with `automatic: true`, the background-notice deliveries) do not count as user turns, so they never re-arm idle compaction.
- `docs/guides/chat.md` is edited by US-005 only; no other doc page changes.

## Stories

### US-001: Shared compaction override and merge in nax-agent

Workdir: packages/nax-agent

No dependencies.

Declare the four compaction field validators once in `compaction-settings.ts` and build `compactionSettingsSchema` from them with no behaviour change. Add `compactionOverrideSchema`, `CompactionOverride`, `COMPACTION_KEEP_GAP_MESSAGE`, `compactionKeepGapError` and `mergeCompaction` per the Merge rule. Export all five from `@nathapp/nax-agent/internal` and regenerate the API snapshot. Verification: `bun run check:api` in `packages/nax-agent`.

### US-002: `chat.compaction` overrides `execution.compaction`

Workdir: packages/nax

Depends on US-001.

Rebuild `ChatCompactionConfigSchema` as `compactionOverrideSchema.extend({ idleCompactAfterMinutes })` (dropping the now-unused `MIN_COMPACT_AT_TOKENS` import from `schemas-chat.ts`) and update `ChatCompactionConfig`. Add `validateChatCompaction` to `schemas-chat.ts`, imported into `schemas.ts` beside the existing `./schemas-chat` import and called from the root `superRefine`. Update the stale doc comments that describe the chat cap as a separate policy with a 200,000 default: `schemas-chat.ts` header (`:11-16`) and the schema comment (`:69`), `runtime-types-chat.ts:57-60,68`, and the `chat-compaction.ts` header (`:1-11`). Add `chatSessionCompaction` to `chat-compaction.ts` (exported from `src/chat/index.ts`) and use it in `open-chat-session.ts`. Make `idleCompactAfterMs` return `0` when the resolved chat compaction is disabled. Remove the `.default(DEFAULT_CHAT_COMPACT_AT_TOKENS)` from the chat schema; the constant itself is deleted by US-004.

### US-003: Idle compaction on any idle stretch

Workdir: packages/nax

Depends on US-002.

Change `createIdleCompactor` per the Idle stretch design: no job needed, at most once per `turnKey` value, the armed timer keyed by (`turnKey`, `runningJobId`), and reason text with or without the job. Add `sessionId` and `userTurns` to `UseIdleCompactInput`; the hook builds `turnKey`. In `ChatApp.tsx`, count person sends in a `userTurns` ref inside `sendTurn`, pass it and `state.sessionId` to the hook, and rewrite the stale "once per job" comments: above the `useIdleCompact` call in `ChatApp.tsx`, in `use-idle-compact.ts` (`:2-12`, `:30-33`) and on `createIdleCompactor` in `chat-compaction.ts` (`:66-80`).

### US-004: Remove the chat-cap resolver and its default

Workdir: packages/nax

Depends on US-002, US-003.

Deletion only: remove `chatCompactAtTokens` (`chat-compaction.ts`) and its export from `src/chat/index.ts`, and remove `DEFAULT_CHAT_COMPACT_AT_TOKENS` (`schemas-chat.ts`) and its export from `src/config/index.ts`. Delete the tests that exercise them. Verification: `bun run typecheck` and `bun run check:all` in `packages/nax` fail if any reference survives.

**No-test:** removal of two symbols; the static gate proves absence.

### US-005: Document chat compaction inheritance

Workdir: .

Depends on US-002, US-003.

**No-test:** documentation only.

Rewrite the compaction part of `docs/guides/chat.md` (the `chat.compaction` example and the section at `:250-266`): the four overridable fields and what they inherit, the never-inherited cap with no default, the idle field, and idle compaction firing after any idle stretch, at most once between user turns.

### Context Files

**US-001**
- `packages/nax-agent/src/native/session/compaction-settings.ts` — the schema to split
- `packages/nax-agent/src/native/session/compaction.ts` — `ResolvedCompaction`, threshold math
- `packages/nax-agent/src/internal.ts` — export site
- `packages/nax-agent/test/unit/native/session/compaction-settings.test.ts` — existing schema tests
- `packages/nax-agent/api/nax-agent.api.txt` — public API snapshot

**US-002**
- `packages/nax/src/config/schemas-chat.ts` — chat schema
- `packages/nax/src/config/schemas.ts` — root superRefine
- `packages/nax/src/config/runtime-types-chat.ts` — `ChatCompactionConfig`
- `packages/nax/src/chat/chat-compaction.ts` — resolvers
- `packages/nax/src/chat/open-chat-session.ts` — native chat session options

**US-003**
- `packages/nax/src/chat/chat-compaction.ts` — `createIdleCompactor`
- `packages/nax/src/tui/chat/use-idle-compact.ts` — the hook
- `packages/nax/src/tui/chat/ChatApp.tsx` — hook call site (comment `:1372`, call `:1376`)
- `packages/nax/test/unit/chat/chat-compaction.test.ts` — compactor tests
- `packages/nax/test/ui/chat/idle-compact.test.tsx` — hook and screen tests

**US-004**
- `packages/nax/src/chat/index.ts` — chat barrel
- `packages/nax/src/config/index.ts` — config barrel

**US-005**
- `docs/guides/chat.md` — chat guide

### Creates

**US-001**

None.

**US-002**
- `packages/nax/test/unit/config/chat-compaction-merge.test.ts` — merged-settings validation and `chatSessionCompaction` cases

### Modifies

**US-001**
- `packages/nax-agent/api/nax-agent.api.txt` — the internal-entry section of this API snapshot lists the package's exported names; the packaging public-surface test and the check:api gate assert the internal entry's keys equal it. US-001 adds mergeCompaction, compactionOverrideSchema, compactionKeepGapError, COMPACTION_KEEP_GAP_MESSAGE and the type CompactionOverride to the internal entry. Regenerate the snapshot with the package's api:update script; the new invariant is that the snapshot lists those four values and one type beside the existing compaction names.

The existing compaction-settings and execution-compaction shared-schema tests stay green unchanged, because compactionSettingsSchema keeps its fields, defaults, refine and message.

**US-002**
- `packages/nax/test/unit/config/chat-compaction.test.ts` — "AC-1: an empty compaction resolves compactAtTokens to 200000" (`:29-33`) asserts the parsed chat cap is 200000 and that `DEFAULT_CHAT_COMPACT_AT_TOKENS` is 200000. Under US-002 an empty `chat.compaction` parses with no `compactAtTokens` key. Replace it with: parsing `{ chat: { compaction: {} } }` yields a `chat.compaction` with `idleCompactAfterMinutes: 55` and no `compactAtTokens` property. Drop the constant assertion and the `DEFAULT_CHAT_COMPACT_AT_TOKENS` import (`:8`).
- `packages/nax/test/unit/chat/open-chat-session.test.ts` — "US-006 AC-13 no chat block forwards the chat default cap" (`:173-178`) asserts `compactAtTokens: 200_000` reaches `nativeBackend`. Under US-002 no chat block means no cap. Replace it with: `open()` with no chat block calls `nativeBackend` with `compaction` equal to `{ enabled: true, compactAtPercent: 90, keepRecentPercent: 30 }` and no `compactAtTokens` property.

**US-003**
- `packages/nax/test/unit/chat/chat-compaction.test.ts` — the `createIdleCompactor` fixtures `RUN_1` / `RUN_2` / `NO_JOB` (`:51-54`) and the inline state literal of "AC-9: never fires when the context size is unknown" (`:145-151`) build `IdleCompactState` without `turnKey`. "AC-3: never fires again for a job it already fired for", "AC-4: fires for a second job after firing for the first" and "AC-6: never fires with no job running" (`:90-127`) pin the per-job rule. Under US-003 the state carries `turnKey` and the compactor fires once per `turnKey` value, with or without a job. Add `turnKey` to the fixtures and the inline literal. Replace AC-3 with "never fires twice for one `turnKey` value", AC-4 with "fires again after `turnKey` changes", and AC-6 with "fires with no job running, reason `55m idle`". Every other case, AC-5 included, keeps its assertion.
- `packages/nax/test/ui/chat/idle-compact.test.tsx` — `HarnessProps` / `IdleHarness` (`:207-230`) call `useIdleCompact` without `sessionId` and `userTurns`, which no longer typechecks. `hostOf` (`:157`) hardcodes `jobs: jobsOf([JOB])`, so no screen case can run without a job. "AC-17: a failed compaction shows its error row and is not retried for that job" (`:378-391`) words its no-retry rule per job. Under US-003 the hook needs `sessionId` and `userTurns`, the no-job cases need a host without a running job, and the no-retry rule is per user turn. Pass `sessionId: "s1"` and `userTurns: 1` from the harness, give `hostOf` and `mountScreen` a `jobs` option (default `jobsOf([JOB])`, so existing cases keep their job) and a jobs fake with a settable running list, a notice queue served by `peekNotice` / `takeNotice`, and a captured `onChange` listener that the test fires to deliver a queued notice (the `fakeJobs()` shape in `chat-app-image-after-send.test.tsx:154`), add a helper that lets the screen finish an automatic turn the way `runTurn` finishes a typed one, and reword AC-17 to "is not retried before the next user turn", keeping its assertions.

**US-004**
- `packages/nax/test/unit/chat/chat-compaction.test.ts` — the `chatCompactAtTokens` describe (`:10-26`: "AC-7: returns 200000 for a config with no chat block", "AC-8: returns a configured 100000", "AC-9: returns 0 when the cap is turned off", "falls back to the default when chat exists without a compaction block") and the `chatCompactAtTokens` import exercise the deleted resolver. Delete the describe and drop the name from the import. The cap's behaviour is covered by `chatSessionCompaction` (US-002).

**US-005**

None. Documentation only.

### Seams

- US-002 consumes `compactionOverrideSchema`, `mergeCompaction`, `compactionKeepGapError` and `COMPACTION_KEEP_GAP_MESSAGE` (US-001). Its seam ACs enter at `NaxConfigSchema.safeParse` (the parse the config loader runs) and at `openChatSession`'s `nativeBackend` call.
- US-003 consumes `idleCompactAfterMs` (US-002) only through the existing `cli/chat.ts` prop. Its new `turnKey` is built from `ChatApp`'s send counter and session id, and its seam ACs enter at the ChatApp screen (`mountScreen`) by typing and sending a message.

## Acceptance Criteria

### US-001

1. [unit] `mergeCompaction({ enabled: true, compactAtPercent: 90, keepRecentPercent: 30 }, { compactAtPercent: 80 })` returns `{ enabled: true, compactAtPercent: 80, keepRecentPercent: 30 }`.
2. [unit] `mergeCompaction` with `base.enabled` true and `override.enabled` false returns `enabled: false`.
3. [unit] `mergeCompaction` with base `keepRecentPercent: 30` and override `keepRecentPercent: 10` returns `keepRecentPercent: 10`.
4. [unit] `mergeCompaction` with base `compactAtTokens: 150000` and an override with no `compactAtTokens` returns an object that has no `compactAtTokens` property.
5. [unit] `mergeCompaction` with base `compactAtTokens: 150000` and override `compactAtTokens: 0` returns `compactAtTokens: 0`.
6. [unit] `mergeCompaction` with override `compactAtTokens: 100000` and a base without a cap returns `compactAtTokens: 100000`.
7. [unit] `mergeCompaction(base)` with no override returns the base's `enabled`, `compactAtPercent` and `keepRecentPercent`, and no `compactAtTokens` property even when the base has one.
8. [unit] `mergeCompaction` leaves both input objects deep-equal to their values before the call.
9. [unit] `compactionOverrideSchema.parse({})` returns `{}`, with no default filled in for any field.
10. [unit] `compactionOverrideSchema.safeParse` fails for `{ compactAtPercent: 49 }`, `{ keepRecentPercent: 80 }` and `{ compactAtPercent: 90.5 }`.
11. [unit] `compactionOverrideSchema.safeParse({ compactAtTokens: 5000 })` fails with message `compactAtTokens must be 0 (off) or at least 10000`.
12. [unit] `compactionOverrideSchema.safeParse({ compactAtPercent: 50, keepRecentPercent: 60 })` succeeds: the override schema carries no cross-field rule.
13. [unit] `compactionKeepGapError({ enabled: true, compactAtPercent: 50, keepRecentPercent: 31 })` returns `COMPACTION_KEEP_GAP_MESSAGE`, whose value is `keepRecentPercent must be at least 20 points below compactAtPercent`.
14. [unit] `compactionKeepGapError({ enabled: true, compactAtPercent: 50, keepRecentPercent: 30 })` returns undefined.
15. [unit] `compactionSettingsSchema.safeParse({ compactAtPercent: 50, keepRecentPercent: 60 })` fails with message `COMPACTION_KEEP_GAP_MESSAGE`.
16. [unit] `mergeCompaction`, `compactionOverrideSchema`, `compactionKeepGapError` and `COMPACTION_KEEP_GAP_MESSAGE` are importable from `@nathapp/nax-agent/internal`, and `mergeCompaction` called through that import returns `{ enabled: true, compactAtPercent: 80, keepRecentPercent: 30 }` for base `{ enabled: true, compactAtPercent: 90, keepRecentPercent: 30 }` and override `{ compactAtPercent: 80 }`.

### US-002

1. [unit] `NaxConfigSchema.parse` of a config with `chat.compaction: { compactAtPercent: 80, compactAtTokens: 0 }` keeps `compactAtPercent: 80` and `compactAtTokens: 0` on `chat.compaction`.
2. [unit] `NaxConfigSchema.parse({ chat: { compaction: {} } })` yields `chat.compaction` equal to `{ idleCompactAfterMinutes: 55 }`.
3. [unit] `NaxConfigSchema.safeParse` with `chat.compaction.compactAtPercent: 49` fails with an issue at path `chat.compaction.compactAtPercent`.
4. [unit] `NaxConfigSchema.safeParse` with `chat.compaction.compactAtTokens: 5000` fails with message `compactAtTokens must be 0 (off) or at least 10000` at path `chat.compaction.compactAtTokens`.
5. [unit] `NaxConfigSchema.safeParse` with `execution.compaction.keepRecentPercent: 40` (and `compactAtPercent: 90`) and `chat.compaction.compactAtPercent: 55` fails with exactly one issue at path `chat.compaction`, whose message is `keepRecentPercent must be at least 20 points below compactAtPercent`.
6. [unit] `NaxConfigSchema.safeParse` with the default execution compaction and `chat.compaction: { compactAtPercent: 80 }` succeeds.
7. [unit] `NaxConfigSchema.safeParse` with `execution.compaction.keepRecentPercent: 40` and no `chat` key succeeds.
8. [unit] `NaxConfigSchema.safeParse` with `chat.compaction.compactAtPercent: 49` (default execution compaction) reports no issue at path `chat.compaction`, only the range issue at `chat.compaction.compactAtPercent`.
9. [unit] `NaxConfigSchema.safeParse` with `execution.compaction: { compactAtPercent: 50, keepRecentPercent: 40 }` and `chat.compaction: { idleCompactAfterMinutes: 30 }` reports no issue at path `chat.compaction`.
10. [unit] `chatSessionCompaction(makeNaxConfig())` returns `{ enabled: true, compactAtPercent: 90, keepRecentPercent: 30 }` with no `compactAtTokens` property.
11. [unit] `chatSessionCompaction` with `execution.compaction.compactAtPercent: 85` and no `chat.compaction.compactAtPercent` returns `compactAtPercent: 85`.
12. [unit] `chatSessionCompaction` with `execution.compaction.compactAtTokens: 150000` and no chat cap returns no `compactAtTokens` property.
13. [unit] `chatSessionCompaction` with `execution.compaction.enabled: false` and no `chat.compaction.enabled` returns `enabled: false`.
14. [unit] `chatSessionCompaction` with `execution.compaction.enabled: false` and `chat.compaction.enabled: true` returns `enabled: true`.
15. [unit] `idleCompactAfterMs` returns `0` for a config whose `chat.compaction.enabled` is false, even with `idleCompactAfterMinutes: 30`.
16. [unit] `idleCompactAfterMs` returns `0` for a config whose `execution.compaction.enabled` is false and that sets no `chat.compaction.enabled`.
17. [unit] `idleCompactAfterMs(makeNaxConfig({ chat: { compaction: { idleCompactAfterMinutes: 30 } } }))` returns `1800000`.
18. [integration] Calling `openChatSession` with a config holding `chat.compaction: { compactAtPercent: 80, compactAtTokens: 0 }` calls the `nativeBackend` dep with `compaction` equal to `{ enabled: true, compactAtPercent: 80, keepRecentPercent: 30, compactAtTokens: 0 }`.
19. [integration] Calling `openChatSession` with `execution.compaction.compactAtTokens: 150000` and no `chat` key calls the `nativeBackend` dep with a `compaction` that has no `compactAtTokens` property.
20. [integration] Calling `openChatSession` with `execution.compaction.enabled: false` and no `chat` key calls the `nativeBackend` dep with `compaction.enabled` false.

### US-003

1. [unit] `createIdleCompactor` fed `{ idle: true, turnKey: "s1#1", contextTokens: 50000, acp: false }` with no `runningJobId` calls `onDue` once, with reason `55m idle`, after 3300000 ms on the fake clock, and not at 3299999 ms.
2. [unit] With `runningJobId: "run-1"` in the qualifying update, the reason is `55m idle while job run-1 runs`.
3. [unit] After the compactor fires for `turnKey: "s1#1"`, an update with `idle: false` then `idle: true` and the same `turnKey` leaves no timer pending (`clock.pending()` is 0), and `onDue` has been called once after a further 6600000 ms.
4. [unit] After the compactor fires for `turnKey: "s1#1"`, an idle qualifying update with `turnKey: "s1#2"` arms a timer that calls `onDue` a second time 3300000 ms later.
5. [unit] After the compactor fires for `turnKey: "s1#3"`, an idle qualifying update with `turnKey: "s2#3"` arms a timer that calls `onDue` a second time 3300000 ms later.
6. [unit] While a timer armed by an update with `runningJobId: "run-1"` is pending, an idle qualifying update with the same `turnKey` and no `runningJobId` clears it and arms a new timer that fires 3300000 ms after that update with reason `55m idle`.
7. [unit] An idle qualifying update with `contextTokens: 19999` and no job arms no timer.
8. [unit] An idle qualifying update with `acp: true` and no job arms no timer.
9. [unit] An update with `idle: false` clears a timer armed by an earlier qualifying update, and `onDue` is never called.
10. [integration] On the ChatApp screen with `idleCompactAfterMs` 3300000, no running job, a `compact` that resolves with `tokensAfter: 30000`, and one sent user message whose turn reported 50000 context tokens, `compact` is called once 3300000 ms after the turn ends, and the frame shows `idle compact: 55m idle`.
11. [integration] On the same screen, after that idle compaction completes (context now 30000, above the 20000 floor), advancing a further 6600000 ms with no new user message leaves `compact` called once.
12. [integration] On the same screen, after that idle compaction, sending a second user message followed by 3300000 ms of idle calls `compact` a second time.
13. [integration] On the ChatApp screen with no running job, a `compact` that resolves with `tokensAfter: 30000`, and one sent user message, a queued background notice delivered through the jobs `onChange` listener after the idle compaction reaches `host.send` with the notice text and `automatic: true`, and after that automatic turn ends and a further 6600000 ms of idle pass, `compact` has been called once.
14. [integration] On the ChatApp screen with one running job and one sent user message, `compact` is called once after 3300000 ms, and the frame shows `idle compact: 55m idle while job <id> runs` for that job's id.
15. [integration] On the ChatApp screen with `idleCompactAfterMs` 3300000 and a `compact` that rejects with `boom`, the frame shows `boom`, and after a further 6600000 ms with no new user message `compact` has been called once.
16. [integration] On the ChatApp screen with no running job and a `compact` that resolves with `tokensAfter: 30000`, after one sent user message and the idle compaction it earns, submitting a line with an attached image on a model that cannot read images (its preparation resolves to the `cannot read images` refusal notice from `image-send.ts:109`, and nothing is sent) followed by 6600000 ms of idle leaves `compact` called once.

### US-004

**No-test:** removal of two symbols; the static gate proves absence.

1. [review] `packages/nax/src/chat/index.ts` re-exports `chatSessionCompaction` and `idleCompactAfterMs` from `./chat-compaction`, and `packages/nax/src/config/index.ts` re-exports `DEFAULT_IDLE_COMPACT_AFTER_MINUTES` as the one chat-compaction default.

### US-005

**No-test:** documentation only.

1. [review] `docs/guides/chat.md`, compaction section: the `chat.compaction` example shows `compactAtPercent`, `compactAtTokens` and `idleCompactAfterMinutes`.
2. [review] `docs/guides/chat.md`, compaction section: the prose states that unset `enabled`, `compactAtPercent` and `keepRecentPercent` inherit `execution.compaction`.
3. [review] `docs/guides/chat.md`, compaction section: the prose states that `compactAtTokens` is never inherited, and that unset means the percentage alone triggers compaction.
4. [review] `docs/guides/chat.md`, compaction section: the prose states that idle compaction fires after `idleCompactAfterMinutes` of idleness, at most once between two user turns, whether or not a job runs.
5. [review] `docs/guides/chat.md`, compaction section: the prose states that story sessions and chat subagents keep `execution.compaction`.
