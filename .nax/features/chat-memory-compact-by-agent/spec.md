# SPEC: chat memory compaction through the agent

## Summary

`nax chat` stops asking the user about memory compaction itself. Today `createMemoryCompactOffer` (`packages/nax/src/chat/memory-compact-offer.ts`) puts up a "Compact now?" card the moment a save pushes project memory past `memory.compact.threshold`. The agent never knows this happens. After this feature nax tells the **agent**. A parent-chat memory tool result carries one notice line when memory is nearly full or past its cap. The agent raises it with the user and can call a new parent-chat-only tool, `nax-memory-compact__compact`, with an optional model. That tool always shows a host card first, in both chat modes, so **no compaction runs without the user's explicit yes**. The user can also type `/memory compact [model]`. In chat, a compaction with no model named runs on the chat session's current model. `nax memory compact` gains `--model`, and without it keeps `memory.compact.model`. Saves are never refused for being full: the `MEMORY_FULL` refusal is removed everywhere, and compaction only frees room.

## Motivation

The user (2026-11-29) found the nax-owned card unfriendly. It interrupts the conversation from outside, and the agent cannot reason about it. It also offers no way to compact with a different model: the only path is `memory.compact.model` from config. The user also ruled that memory must keep accepting saves when full. Past the cap, `renderMemoryIndex` already leaves extra entries out of the index and ends it with `- N more entries not shown; use the memory tool to search.`, and the notes stay stored and searchable. So the `MEMORY_FULL` refusal that #3044 added only blocks the agent from saving.

Design source: `docs/superpowers/specs/2026-11-29-chat-memory-compact-by-agent-design.md`, approved 2026-11-29. That design supersedes §6.5 (the chat card) and §6.6 (save when full) of `docs/superpowers/specs/2026-11-25-memory-compaction-design.md`.

User rulings:
1. The agent is notified and the agent asks; nax never asks about compaction on its own.
2. No compaction without the user's explicit approval (emphasised by the user).
3. Both a tool the agent calls and a `/memory compact [model]` command.
4. In chat, no model named means the chat session's current model, not `memory.compact.model`.
5. Saves never fail for being full.

## Design

### Approach

The compaction engine does not change. `compactProjectMemory` (`packages/nax/src/memory/compact-project.ts`) keeps its plan, validation, archive, apply and undo. It gains an optional model override. Everything new is chat wiring:

- A **parent-chat-only** tool provider, id `nax-memory-compact`, with one tool `compact` (wire name `nax-memory-compact__compact`). It is built inside the chat host next to the jobs providers, so it is never in `resources.toolProviders`, which subagents also receive. The design doc's working name was `nax-memory__compact`. A separate provider id is used because the `nax-memory` provider is shared with `nax run` (`run-memory.ts`) and with subagents, and must not gain the tool.
- A **parent-chat-only wrapper** around the `nax-memory` provider that appends the notice line to its tool results. The chat host's parent provider list uses the wrapped provider. Subagents keep the unwrapped one from `resources.toolProviders`, so they never see the notice.
- One host method, `ChatHost.compactMemory`, that both the tool and the `/memory compact` slash command call. The tool asks for the card; the slash command does not, because typing it is the approval.

### Integration

Symbols read, as they are today (verified 2026-11-29 on main `d095d47b7`):

- `compactProjectMemory(input: CompactProjectMemoryInput): Promise<MemoryCompactOutcome>`, in `packages/nax/src/memory/compact-project.ts:244`. It returns `{ kind: "unsupported" }` when `host.compactionCandidates` or `host.applyCompaction` is undefined, or when `host.writeMode === "proposal"`. It returns `nothing-to-compact`, `unparseable`, `invalid`, `dry-run`, `declined` or `applied` otherwise.
- `memoryNearlyFull(index: RenderedMemoryIndex, memory: MemoryConfig): boolean` and `memoryIndexFill(index, indexBytes): number`, in `packages/nax/src/memory/fill.ts:47` and `:33`. `RenderedMemoryIndex.omitted` is the number of entries left out of the index.
- `ChatAskController.requestHostChoice(card: HostChoiceCard): Promise<string>`, in `packages/nax/src/chat/ask-controller.ts:162`. It resolves `card.fallback` at once when `card.signal` is already aborted.
- `resolveConfiguredModel(models, preferredAgent, selection, defaultAgent)`, in `packages/nax/src/config/schema-types.ts:297`. It honours a `{ agent, model }` selection's agent, so a pinned model dispatches on the agent it names. There is no need to override `buildCallContext`'s `agentName`.
- `parseChatAcpModel(model: string): ChatAcpModel | undefined`, in `packages/nax/src/chat/acp/acp-model.ts:54`. For an `acp:<agent>[/<model>][<effort>]` string it returns `{ agent, model?, effort? }`. It returns undefined for a string that is not an ACP model, and throws `NaxError` for a malformed ACP string.
- `parseModelSpec(model: string): { model: string; effort?: string }` from `@nathapp/nax-agent`. It strips a trailing `[<effort>]` suffix.
- `ChatHostState.model: string` (`packages/nax/src/chat/chat-host-types.ts:42`). This is the open session's model: a native `<provider>/<model>` or an `acp:` string, either with an optional `[<effort>]` suffix.
- `HOST_CHOICE_TITLES` in `packages/nax/src/tui/chat/ask-card.ts:79-83`. It already maps `nax-memory-compact` to `Compact memory`. The card in this feature uses that tool name, so the title is unchanged.
- `ACP_CHAT_PROVIDER_IDS` in `packages/nax/src/chat/acp/acp-tools.ts:19` is `["nax-workflow", "nax-jobs", "nax-flow", "nax-memory"]`.
- `createHostJobs(...)` in `packages/nax/src/chat/jobs/jobs-host.ts`. It is the precedent for a parent-only provider built in the `ChatHost` constructor, appended to `providers` at `chat-host.ts:216`, and told about a session change through `sessionChanged()` at `chat-host.ts:325`.

Symbols this feature changes. The baseline only locates the code. It is never the interface to implement.

- `CompactProjectMemoryInput` (`compact-project.ts:88`).
  - Baseline: `{ config, repoRoot, host, dryRun, confirm }`.
  - Target: the same fields plus `readonly model?: ConfiguredModel`. When it is present, it replaces `memory.compact.model` in the plan call (`planInput.model`) and in the `model` string the archive records (`applyCompaction({ model })`).
- `FULL_HINT` and the `MEMORY_FULL` branch of `failure()` in `packages/nax/src/memory/tool-provider.ts:73` and `:244`.
  - Baseline: a `MEMORY_FULL` save answers `[memory] save refused: ...; run nax memory compact, or overwrite an existing note`.
  - Target: both are gone. No save reaches that branch.
- `createIndexOverflows` (`packages/nax/src/memory/host-index.ts:86`), `HostWritesInput.indexOverflows` (`host-writes.ts:82`) and the `indexOverflows:` argument at `host.ts:563`.
  - Baseline: the host hands `saveMemoryNote` a projection hook.
  - Target: the hook is gone and the host passes nothing.
- `RunMemorySummary` in `packages/nax/src/memory/run-memory.ts:64-72` (exported from `memory/index.ts`; `SaveCounts` at `:108` is an alias of it).
  - Baseline: `{ saved, pending, refusedFull }`, with a `Memory: N saves refused (index full)` log line.
  - Target: `{ saved, pending }`, with no refused line. The nearly-full line `Memory for <project> is N% full; run nax memory compact.` (`run-memory.ts:155`) is unchanged.
- `saveMemoryNote` in `packages/nax-agent/src/memory/operations.ts:203-204` and the `indexOverflows?` input field in `operations-support.ts:64`.
  - Baseline: a new slug whose hook answers true throws `MEMORY_FULL`.
  - Target: the input field, `indexFull()` and the check are removed.
- `memoryCommand` in `packages/nax/src/tui/chat/slash-commands.ts:237`.
  - Baseline: usage `usage: /memory [sync]`.
  - Target: usage `usage: /memory [sync | compact [model]]`.
- `registerMemoryCompactCommands` in `packages/nax/src/cli/memory-compact.ts:374`.
  - Baseline: options `--yes`, `--dry-run`, `-d`, `--json`.
  - Target: the same plus `--model <model>`.
- `ChatHost` (`chat-host-types.ts:69`).
  - Target: gains the optional member `compactMemory?(input: ChatCompactInput): Promise<ChatCompactReport>` (below).

### The compaction model

Add one exported parser in a new file, `packages/nax/src/chat/compact-model.ts`: `compactModelOf(model: string): ConfiguredModel`. The chat (session model and a named model) and the CLI's `--model` both use it. It takes these steps in order, and the first that matches wins:

0. An empty or whitespace-only string throws `NaxError` with message `model must be a non-empty string` and code `MEMORY_COMPACT_MODEL_INVALID`.
1. `parseChatAcpModel(model)` returns a value: the result is `{ agent: <its agent>, model: <its model> }`, or `{ agent: <its agent>, model: "balanced" }` when the ACP string names no model. Its `effort` is dropped. A malformed `acp:` string propagates the `NaxError` that `parseChatAcpModel` throws.
2. The string, after `parseModelSpec` strips any `[<effort>]`, contains `/`: the result is `{ agent: "native", model: <the stripped string> }`.
3. Otherwise the stripped string is returned as a tier string (for example `"powerful"`). It resolves against the default agent, as a tier in config does.

The effort suffix is always dropped, because compaction is a one-shot plan call. Display and archive strings use the existing `modelString` (`compact-project.ts:132`): `<agent>/<model>` for the object form, and the tier as written for a string.

### `ChatHost.compactMemory`

```ts
interface ChatCompactInput {
  /** A model as `/model` or the CLI accepts it; absent means the session's current model. */
  readonly model?: string;
  /** "card": ask the user first with the host card. "given": the user already approved (typed the command). */
  readonly approval: "card" | "given";
  readonly signal?: AbortSignal;
}

type ChatCompactReport =
  | { readonly kind: "applied"; readonly line: string }
  | { readonly kind: "declined" | "cancelled" | "busy" | "unsupported" | "not-applied"; readonly line: string };
```

`ChatCompactInput` and `ChatCompactReport` are exported from `packages/nax/src/chat/chat-host-types.ts`. The method is implemented in a new file `packages/nax/src/chat/host-memory-compact.ts`, by `createHostMemoryCompact(...)`. The `ChatHost` constructor builds it next to `createHostJobs` when the chat has a memory host. The same factory returns the `nax-memory-compact` provider, the notice wrapper (below), `sessionChanged()` and `declined(): boolean` (true once the user declined in the current conversation). The factory reaches the compaction through an injectable seam, `export const _hostMemoryCompactDeps = { compactProjectMemory }`, which tests replace (never `mock.module()`). `chat-host.ts` is at 599 of 600 lines. The constructor wiring must keep it at or under 600, by moving an existing block into `host-wiring.ts` or a new helper file.

Steps, in order:

1. If a compaction is already running in this host, return `busy` with `[memory] a compaction is already running`. Otherwise mark one as running; the mark is cleared in a `finally` on every exit below (`unsupported`, `not-applied`, `declined`, `cancelled`, `applied`, and a throw).
2. If the memory host cannot compact (`compactionCandidates` or `applyCompaction` undefined, or `writeMode === "proposal"`), return `unsupported` with `[memory] this memory provider cannot compact`. No card is shown.
3. Resolve the model: `compactModelOf(input.model ?? current().model)`. A throw returns `not-applied` with `[memory] compaction failed: <message>`.
4. When `approval` is `"card"`, read the index and the project note count (`fill` is `Math.round(memoryIndexFill(index, memory.indexBytes) * 100)`), then call `asks.requestHostChoice`:
   - `tool: "nax-memory-compact"`
   - `summary: "Compact memory for <project> (<fill>% full, <notes> notes) with <modelString>?"`
   - `reason: "Memory is close to its size cap; a compaction retires stale notes and merges overlapping ones. Every note it archives can be restored with nax memory undo."`
   - choices `compact` labelled `Compact` and `cancel` labelled `Cancel`, `fallback: "cancel"`, and `signal`.

   This is asked in both `guarded` and `full` mode. When the answer is not `compact`: if `signal?.aborted`, return `cancelled` with `[memory] compaction cancelled`. Otherwise return `declined` with `[memory] the user declined the compaction; do not offer it again in this conversation unless the user asks`, and set the declined flag **only if** the factory's `sessionId()` getter still returns the id it returned when the card opened. `asks.reset()` on a session swap resolves an open card with its fallback, and that answer must not mark the new conversation as declined.
5. Call `compactProjectMemory({ config, repoRoot, host, dryRun: false, confirm: async () => true, model })`. `applied` returns `applied` with `Compacted memory: retired <R>, merged <M> into <K> (<before>% -> <after>%). Undo: nax memory undo <id>`, the wording the old offer's `appliedSummary` used; when the outcome's `fillAfter` is null the bracket reads `(<before>% -> unavailable)`. It also clears the announced notice levels. Any other outcome kind returns `not-applied` with `[memory] compaction did not apply: <kind>`. A throw returns `not-applied` with `[memory] compaction failed: <message>` and logs one `warn` line.

### The `nax-memory-compact` provider

There is one tool, `compact`, with input schema `{ model?: string (minLength 1) }`. It is enabled at the `chat` stage only. A `model` that is present but is not a string, or is empty or whitespace-only, answers `isError` with `[memory] compact: model must be a non-empty string`. Otherwise the tool calls `compactMemory({ model, approval: "card", signal })` and answers with the report's `line`. `isError` is true only for `not-applied` reports whose line starts with `[memory] compaction failed`.

The tool description and the provider's instructions are written in `packages/nax/src/prompts/builders/memory-builder.ts` as a new exported builder, `buildMemoryCompactToolInstructions()`. They state:
- call this tool only after the user agreed to a compaction in this conversation;
- tell the user why first;
- the call shows the user an approval card;
- name a model only if the user named one.

`ACP_CHAT_PROVIDER_IDS` gains `nax-memory-compact`, so ACP chat brains get the tool as they get `nax-jobs`. `ACP_SUBAGENT_PROVIDER_IDS` is unchanged.

### The notice

`createHostMemoryCompact` returns `wrap(provider: ToolProvider): ToolProvider`. The `ChatHost` constructor applies it to the provider whose id is `nax-memory` when it builds the parent `providers` list. `resources.toolProviders`, which subagents receive, is untouched. The wrapped provider has the same id, tools and instructions, and each wrapped tool keeps every field of the original (`summaryFields`, `readOnly`, `cancelGraceMs`, schema, description); only `run` is wrapped. The notice applies to every `nax-memory` tool (`get`, `search`, `save`, `forget`), appended after its JSON content. After any of its tools answers with `isError` false, it reads `host.renderIndex()` and, when a notice is due, appends one line to the result content after a newline.

The two levels are:
- `nearly`: `memoryNearlyFull(index, memory)` is true and `index.omitted === 0`.
- `past-cap`: `index.omitted > 0`.

A notice is due when the current level is announced for the first time in this conversation and the declined flag is unset. `past-cap` counts as announced only by its own notice: a conversation that announced `nearly` still gets one `past-cap` notice later. Announcing `past-cap` also marks `nearly` as announced, so a later drop below the cap never produces a `nearly` notice in the same conversation. After both levels are announced, or the flag is set, the wrapper reads no index. A `renderIndex` that throws leaves the result unchanged and logs one `warn` line.

The lines are built by a new builder, `buildMemoryFullNotice({ project, fill, notes, omitted })`, in `memory-builder.ts`. Its inputs come from: `project` = `getProjectKey(config, repoRoot)`; `fill` = `Math.round(memoryIndexFill(index, memory.indexBytes) * 100)`, the whole percent `run-memory.ts` also prints; `notes` = `(await host.notes("project")).length`, read only when a notice is due; `omitted` = `index.omitted`.
- `nearly`: `[memory] project memory for <project> is <fill>% full (<notes> notes). Offer the user a compaction (nax-memory-compact__compact) at a natural pause; never compact without their explicit approval.`
- `past-cap`: `[memory] project memory for <project> is past its cap: <omitted> notes are no longer listed in the index. Offer the user a compaction (nax-memory-compact__compact) at a natural pause; never compact without their explicit approval.`

A conversation is one session id. The host calls `sessionChanged(<new handle's sessionId>)` at **both** handle-swap sites: in `replace()` next to `this.hostJobs?.sessionChanged()` at `chat-host.ts:325` (start, clear, resume), called on every swap including the first open; and in the switch path after `this.handle = outcome.handle` (`chat-host.ts:433-438`), called unconditionally with `outcome.handle.meta.sessionId` (the factory itself ignores an unchanged id). The factory resets the announced levels and the declined flag only when the id differs from the last one it saw. So `/clear`, resume and session switch reset them, and a mode or model switch on the same conversation does not.

### Failure Handling

| Case | Behaviour |
|---|---|
| A second compaction while one runs | `busy` report, no card, no model call |
| Memory provider cannot compact (proposal write mode, koda without compaction members) | `unsupported` report, no card |
| Malformed model string | `not-applied` `compaction failed: <message>`, no card |
| User picks Cancel or the card times out | `declined`, declined flag set |
| The turn is aborted while the card is open | `cancelled`, declined flag not set |
| `compactProjectMemory` throws | `not-applied` `compaction failed: <message>`, one `warn` log line, the chat carries on |
| Outcome other than `applied` | `not-applied` `compaction did not apply: <kind>` |
| `renderIndex` throws inside the notice wrapper | tool result unchanged, one `warn` log line |
| `nax memory compact --model` with a malformed model | exit code 1, `Error: <message>` on stderr, no model call |

## Out of Scope

- `nax run` never compacts and gets neither the compact tool nor the notice; its nearly-full summary line (`Memory for <project> is N% full; run nax memory compact.`) is unchanged.
- Subagents, native or ACP, never get the `nax-memory-compact` provider or the notice wrapper; `ACP_SUBAGENT_PROVIDER_IDS` stays `["nax-workflow", "nax-memory"]`.
- `/memory undo` in chat is not added; `nax memory undo` on the CLI is the undo path.
- The compaction algorithm, the plan prompt, validation, archive, retention (`keepArchives`) and `nax memory undo` are unchanged.
- A refusal the koda server itself returns for a save (`koda-refusals.ts`) is unchanged; this feature removes only nax's own `MEMORY_FULL` guard.
- No pre-validation of a native model id against the model catalog: an unknown `<provider>/<model>` fails at dispatch and surfaces as `compaction failed: <message>`.
- No cost estimate on the approval card.
- An abort after the user approved does not stop the compaction's model call: `compactProjectMemory` takes no signal.
- The `/memory` row of `/help` keeps its text "Show memory notes and sync status"; only the usage line changes.
- The `memory.compact` config block (`threshold`, `model`, `keepArchives`) keeps its keys and defaults; no new config key is added.

## Stories

### US-001: Saves are never refused for being full (nax side)

Workdir: `packages/nax`. No dependencies.

The memory host stops handing `saveMemoryNote` the `indexOverflows` hook. `createIndexOverflows`, its helper `projectedScopes` (`host-index.ts:66`, which has no other caller) and `HostWritesInput.indexOverflows` are removed. The tool provider's `MEMORY_FULL` branch and `FULL_HINT` are removed. The run memory's `refusedFull` count and its `saves refused (index full)` line are removed. A save of a new slug that pushes the index past its cap now succeeds, and the index shows the omitted line.

Verification note: the removals (`createIndexOverflows`, `projectedScopes`, `HostWritesInput.indexOverflows`, `FULL_HINT`, the `MEMORY_FULL` branch, `RunMemorySummary.refusedFull`, `refusedLine`) are verified by `bun run typecheck` and `bun run lint` in `packages/nax`; the ACs pin the behaviour that remains.

### US-002: Compaction model override and `nax memory compact --model`

Workdir: `packages/nax`. No dependencies.

Add `compactModelOf` (new `chat/compact-model.ts`) and the optional `model` on `CompactProjectMemoryInput`, used for both the plan call and the archive's model string. `nax memory compact` gains `--model <model>`, parsed by `compactModelOf`. Without the flag it keeps `memory.compact.model`.

### US-003: `compactMemory` behind an approval card

Workdir: `packages/nax`. Depends on US-002.

New `chat/host-memory-compact.ts` with `createHostMemoryCompact({ config, repoRoot, memory, asks, currentModel, sessionId, logger })` and the seam `_hostMemoryCompactDeps`. It returns `compactMemory` (steps 1-5 above), `declined()` and `sessionChanged(id)`. `ChatCompactInput` and `ChatCompactReport` are added to `chat-host-types.ts`. This story tests the factory alone; the chat host wiring is US-004.

### US-004: The `nax-memory-compact` provider and its chat host wiring

Workdir: `packages/nax`. Depends on US-003.

The factory also returns the `nax-memory-compact` provider (tool `compact`, instructions from the new `buildMemoryCompactToolInstructions`). The `ChatHost` constructor builds the factory when the chat has a memory host, appends the provider to the parent provider list (never to the subagent list), exposes `ChatHost.compactMemory`, and calls `sessionChanged` at both handle-swap sites. `ACP_CHAT_PROVIDER_IDS` gains `nax-memory-compact`. `chat-host.ts` stays at or under 600 lines.

### US-005: The full-memory notice on parent-chat memory tool results

Workdir: `packages/nax`. Depends on US-004.

Add `wrap` to `createHostMemoryCompact`. The `ChatHost` constructor applies it to the parent list's `nax-memory` provider. Add `buildMemoryFullNotice`, the two levels, the once-per-level rule, the declined check and the reset keyed on session id.

### US-006: `/memory compact [model]`

Workdir: `packages/nax`. Depends on US-004.

`memoryCommand` accepts `compact` with an optional model and calls `host.compactMemory({ model, approval: "given" })`, then shows the report's line. The usage line becomes `usage: /memory [sync | compact [model]]`. When `host.compactMemory` is absent, the command shows `memory compaction is not available in this session`.

### US-007: Remove the chat compaction offer

Workdir: `packages/nax`. Depends on US-005.

Terminal cleanup, deletion only:
- delete `packages/nax/src/chat/memory-compact-offer.ts` and its exports from `packages/nax/src/chat/index.ts`;
- remove `createMemoryCompactOffer`, the `offer` input to `chatResources`, `offer.observe`, `offer.attach` and `void offer.check()` from `packages/nax/src/cli/chat.ts`;
- `chatResources` builds the `nax-memory` provider over the bare memory host;
- delete `packages/nax/test/unit/chat/memory-compact-offer.test.ts`.

Verification: `bun run typecheck` and `bun run lint` in `packages/nax` (the compiler rejects any remaining reference).

### US-008: Remove the `indexOverflows` save guard from nax-agent

Workdir: `packages/nax-agent`. Depends on US-001.

Terminal cleanup, deletion only:
- remove the `indexOverflows?` field from the save operation input (`operations-support.ts:64`), `indexFull()` and the check in `saveMemoryNote` (`operations.ts:181`, `:203-204`), and the header prose describing it;
- delete `packages/nax-agent/test/unit/memory/operations-full.test.ts`.

Verification: `bun run typecheck`, `bun run lint` and `bun run check:all` in `packages/nax-agent`. The api snapshot `packages/nax-agent/api/nax-agent.api.txt` does not list `indexOverflows` today, so it is expected to be unchanged.

### Context Files

**US-001**
- `packages/nax/src/memory/host.ts` — passes `indexOverflows: createIndexOverflows(reads, hostInput)` at line 563
- `packages/nax/src/memory/host-writes.ts` — `HostWritesInput.indexOverflows` at line 82, forwarded at line 186
- `packages/nax/src/memory/host-index.ts` — `createIndexOverflows` at line 86, `projectedScopes` at line 66
- `packages/nax/src/memory/tool-provider.ts` — `FULL_HINT` and the `MEMORY_FULL` branch of `failure()`
- `packages/nax/src/memory/run-memory.ts` — `RunMemorySummary`, `countingHost`, `refusedLine`, `logCounts`

**US-002**
- `packages/nax/src/memory/compact-project.ts` — `CompactProjectMemoryInput`, `planCompaction`, `modelString`
- `packages/nax/src/chat/acp/acp-model.ts` — `parseChatAcpModel`
- `packages/nax/src/cli/memory-compact.ts` — `registerMemoryCompactCommands`, `memoryCompactCommand`
- `packages/nax/src/config/schema-types.ts` — `resolveConfiguredModel` honours a `{ agent, model }` pin

**US-003**
- `packages/nax/src/memory/compact-project.ts` — `compactProjectMemory`, `MemoryCompactOutcome`
- `packages/nax/src/chat/ask-controller.ts` — `requestHostChoice`, `HostChoiceCard` (requires `reason`), `reset()`
- `packages/nax/src/chat/chat-host-types.ts` — where `ChatCompactInput` and `ChatCompactReport` are added
- `packages/nax/src/chat/memory-compact-offer.ts` — `appliedSummary` wording, and the `confirm: async () => true` call
- `packages/nax/src/memory/fill.ts` — `memoryIndexFill` for the card's fill percent

**US-004**
- `packages/nax/src/chat/chat-host.ts` — constructor provider list at line 216, swap sites at lines 325 and 433-438
- `packages/nax/src/chat/jobs/jobs-host.ts` — precedent for a parent-only provider factory with `sessionChanged`
- `packages/nax/src/chat/host-wiring.ts` — existing helper file a constructor block may move into to keep `chat-host.ts` at or under 600 lines
- `packages/nax/src/chat/acp/acp-tools.ts` — `ACP_CHAT_PROVIDER_IDS`
- `packages/nax/src/prompts/builders/memory-builder.ts` — `buildMemoryToolInstructions`, beside which the new builder goes

**US-005**
- `packages/nax/src/chat/host-memory-compact.ts` — created by US-003, extended here
- `packages/nax/src/memory/fill.ts` — `memoryNearlyFull`, `memoryIndexFill`
- `packages/nax/src/chat/chat-host.ts` — parent provider list at line 216
- `packages/nax/src/prompts/builders/memory-builder.ts` — where `buildMemoryFullNotice` goes
- `packages/nax/src/memory/tool-provider.ts` — the tool fields the wrapper must keep

**US-006**
- `packages/nax/src/tui/chat/slash-commands.ts` — `memoryCommand` at line 237
- `packages/nax/src/chat/chat-host-types.ts` — `ChatHost.compactMemory`, added by US-004

**US-007**
- `packages/nax/src/cli/chat.ts` — `chatResources` and the offer wiring at lines 245-300 and 372-427
- `packages/nax/src/chat/index.ts` — the offer's exports

**US-008**
- `packages/nax-agent/src/memory/operations.ts` — `indexFull`, `saveMemoryNote`
- `packages/nax-agent/src/memory/operations-support.ts` — the `indexOverflows` input field

### Creates

**US-002**
- `packages/nax/src/chat/compact-model.ts`
- `packages/nax/test/unit/chat/compact-model.test.ts`

**US-003**
- `packages/nax/src/chat/host-memory-compact.ts`
- `packages/nax/test/unit/chat/host-memory-compact.test.ts`

**US-004**
- `packages/nax/test/unit/chat/host-memory-compact-provider.test.ts`
- `packages/nax/test/integration/chat/chat-host-memory-compact.test.ts`

**US-005**
- `packages/nax/test/unit/chat/host-memory-compact-notice.test.ts`

### Modifies

**US-001**
- `packages/nax/test/integration/memory/host-full.test.ts` — it asserts that `host.save` of a new slug past the cap rejects with code `MEMORY_FULL` and that the hook is passed. The new invariant: that save resolves without rejecting, the slug is then in `host.notes("project")`, and the rendered index's `omitted` is greater than 0. Drop or rewrite the hook-capture cases.
- `packages/nax/test/unit/memory/tool-provider-writes.test.ts` — the case at line 200 asserts the `save refused: ... run nax memory compact` hint for a `MEMORY_FULL` throw. The new invariant: a host save that throws a `NaxError` with code `MEMORY_FULL` answers with the generic `[memory] save failed: <message>` line; the `MEMORY_NOTE_READ_ONLY`, `MEMORY_WRITE_REFUSED` and `MEMORY_NOTE_NOT_FOUND` cases at lines 188-196 are unchanged.
- `packages/nax/test/unit/memory/run-memory-close.test.ts` — it asserts `refusedFull` counts and the `saves refused (index full)` log line. The new invariant: `summary()` is `{ saved, pending }` and no refused line is ever logged.
- `packages/nax/test/unit/memory/run-memory.test.ts` — its `summary()` expectations include `refusedFull: 0`. The new shape is `{ saved, pending }`.
- `packages/nax/test/helpers/fake-run-memory.ts` — its fake `summary()` returns `refusedFull: 0`. The new shape is `{ saved, pending }`.

**US-004**
- `packages/nax/test/unit/chat/acp/acp-tools.test.ts` — line 60 pins `ACP_CHAT_PROVIDER_IDS` to four ids. The new invariant: `["nax-workflow", "nax-jobs", "nax-flow", "nax-memory", "nax-memory-compact"]`.

**US-006**
- `packages/nax/test/unit/tui/chat/slash-memory.test.ts` — line 201 pins the usage line "usage: /memory [sync]". The new usage line is "usage: /memory [sync | compact [model]]".

**US-007**
- `packages/nax/test/unit/cli/chat-resources-memory.test.ts` — it injects `createMemoryCompactOffer` and asserts the offer observes the memory host. The new invariant: `chatResources` hands `createMemoryToolProvider` the memory host itself, and no offer dependency exists.

**US-008**
- `packages/nax-agent/test/unit/memory/operations-full.test.ts` — the whole file tests the removed guard. Delete it.

### Seams

- US-002 -> US-003: `compactMemory` passes `compactModelOf(...)`'s result as `compactProjectMemory`'s `model`. US-003 replaces `_hostMemoryCompactDeps.compactProjectMemory` and asserts the `model` it receives.
- US-003 -> US-004: the real `ChatHost.compactMemory` delegates to the factory's `compactMemory`. US-004 asserts it on a real `ChatHost` with `_hostMemoryCompactDeps` replaced.
- US-003 -> US-005: `wrap` reads the factory's `declined()`. US-005 asserts that after a `declined` report the wrapper appends no notice.
- US-004 -> US-006: the slash command calls `host.compactMemory` with `approval: "given"`. US-006 asserts it through a stub host.
- US-004 -> chat host: the `nax-memory-compact` provider is in the parent session's providers and not in the providers handed to subagents.

## Acceptance Criteria

### US-001

- [integration] With a local memory host whose index is already at its byte cap, `host.save` of a new slug resolves without rejecting, and `host.notes("project")` then contains a note with that slug.
- [integration] After that save, `host.renderIndex()` returns an index whose `omitted` is greater than 0 and whose text ends with the line `- <omitted> more entries not shown; use the memory tool to search.`
- [integration] The `nax-memory__save` tool on that host answers with `isError` false for the same past-cap save.
- [unit] A `nax-memory__save` call whose host `save` throws a `NaxError` with code `MEMORY_FULL` (a code no `failure()` branch maps any more) answers `isError` true with content exactly `[memory] save failed: <message>`.
- [unit] The run memory's `summary()` after one landed save is `{ saved: 1, pending: 0 }` and has no `refusedFull` key.
- [unit] Closing a run memory logs `Memory: <saved> saved (<pending> pending)` and no line containing `saves refused`.
- [unit] Closing a run memory whose index is nearly full still logs `Memory for <project> is <N>% full; run nax memory compact.`

### US-002

- [unit] `compactModelOf("acp:claude/opus")` returns `{ agent: "claude", model: "opus" }`.
- [unit] `compactModelOf("acp:codex")` returns `{ agent: "codex", model: "balanced" }`.
- [unit] `compactModelOf("acp:claude/opus[high]")` returns `{ agent: "claude", model: "opus" }`; the effort is dropped.
- [unit] `compactModelOf("acp:nosuch/x")` throws the `NaxError` that `parseChatAcpModel` throws for an unknown ACP agent.
- [unit] `compactModelOf("openrouter/deepseek-v4[low]")` returns `{ agent: "native", model: "openrouter/deepseek-v4" }`.
- [unit] `compactModelOf("powerful")` returns the string `"powerful"`.
- [unit] `compactModelOf("  ")` throws a `NaxError` with code `MEMORY_COMPACT_MODEL_INVALID`.
- [unit] `compactProjectMemory` with `model: { agent: "claude", model: "opus" }`, and a stubbed `_compactProjectDeps.callOp`, calls `callOp` with an input whose `model` is `{ agent: "claude", model: "opus" }`, not `memory.compact.model`.
- [unit] `compactProjectMemory` with that `model` passes `model: "claude/opus"` to `host.applyCompaction`.
- [unit] `compactProjectMemory` with no `model` calls `callOp` with `memory.compact.model` and passes `modelString(memory.compact.model)` to `applyCompaction`, as today.
- [cli] `nax memory compact --model acp:claude/opus --yes`, with a stubbed `compactProjectMemory`, calls it with `model` `{ agent: "claude", model: "opus" }`.
- [cli] `nax memory compact --yes` without `--model` calls `compactProjectMemory` with no `model` field.
- [cli] `nax memory compact --model acp:nosuch --yes` exits with code 1 and writes a line starting `Error: ` to stderr.
- [cli] In that same case, `compactProjectMemory` is never called.
- [cli] `nax memory compact --model "" --yes` exits with code 1, writes `Error: model must be a non-empty string` to stderr, and never calls `compactProjectMemory`.

### US-003

- [unit] `compactMemory({ approval: "card" })` on a factory whose `currentModel()` is `acp:claude/opus[high]` calls `_hostMemoryCompactDeps.compactProjectMemory` with `model` `{ agent: "claude", model: "opus" }`.
- [unit] `compactMemory({ model: "openrouter/x", approval: "card" })` calls `compactProjectMemory` with `model` `{ agent: "native", model: "openrouter/x" }`, whatever the current model is.
- [unit] `compactMemory({ approval: "card" })` calls `requestHostChoice` exactly once before `compactProjectMemory` is called.
- [unit] That card has `tool` `nax-memory-compact` and `fallback` `cancel`.
- [unit] That card's choice ids are `compact` and `cancel`, in that order.
- [unit] For a factory on `acp:claude/opus`, whose index fill is 0.846 with 115 project notes, the card's `summary` is `Compact memory for <project> (85% full, 115 notes) with claude/opus?`.
- [unit] With the controller's mode set to `full`, `compactMemory({ approval: "card" })` still calls `requestHostChoice` before any compaction.
- [unit] When the card answers `cancel`, `compactProjectMemory` is never called.
- [unit] When the card answers `cancel`, the report kind is `declined`, its line contains `do not offer it again in this conversation`, and `declined()` is true.
- [unit] When the card resolves `cancel` because `signal` was aborted, the report kind is `cancelled` and `declined()` stays false.
- [unit] When the card resolves `cancel` after `sessionId()` changed while it was open (as `asks.reset()` on a session swap does), `declined()` stays false.
- [unit] When the card answers `compact`, `compactProjectMemory` is called once with `dryRun` false.
- [unit] The `confirm` that `compactProjectMemory` receives resolves true.
- [unit] An `applied` outcome returns kind `applied` with the line `Compacted memory: retired <R>, merged <M> into <K> (<before>% -> <after>%). Undo: nax memory undo <id>`.
- [unit] An `applied` outcome whose `fillAfter` is null returns a line whose bracket is `(<before>% -> unavailable)`.
- [unit] A `nothing-to-compact` outcome returns kind `not-applied` with line `[memory] compaction did not apply: nothing-to-compact`.
- [unit] When `compactProjectMemory` rejects with `boom`, `compactMemory` resolves with kind `not-applied`, line `[memory] compaction failed: boom`, and one `warn` call on the logger.
- [unit] On a memory host with `writeMode` `proposal`, `compactMemory({ approval: "card" })` returns kind `unsupported` and calls neither `requestHostChoice` nor `compactProjectMemory`.
- [unit] A second `compactMemory` call while the first is still waiting on its card returns kind `busy` with line `[memory] a compaction is already running`, and `requestHostChoice` was called only once.
- [unit] After a first call ended `declined`, a second `compactMemory` call is not `busy`: it reaches `requestHostChoice` again.
- [unit] `compactMemory({ model: "acp:nosuch", approval: "card" })` returns kind `not-applied` with a line starting `[memory] compaction failed:`, and `requestHostChoice` is never called.
- [unit] `compactMemory({ approval: "given" })` calls `compactProjectMemory` without calling `requestHostChoice`.

### US-004

- [unit] The `nax-memory-compact` provider's `compact` tool called with `{}` calls `compactMemory` with `approval: "card"` and the tool call's signal, and answers with the report's `line` as content.
- [unit] The tool answers `isError` true for a `not-applied` report whose line starts `[memory] compaction failed`, and `isError` false for a `declined` report.
- [unit] The tool called with `{ model: 7 }` answers `isError` true with content `[memory] compact: model must be a non-empty string`, and `compactMemory` is never called.
- [unit] The tool called with `{ model: "  " }` answers the same error, and `compactMemory` is never called.
- [unit] The provider's `instructions()` returns the text of `buildMemoryCompactToolInstructions()`.
- [unit] `buildMemoryCompactToolInstructions()` returns text naming `nax-memory-compact__compact` and stating that the tool must not be called unless the user agreed in this conversation.
- [unit] `ACP_CHAT_PROVIDER_IDS` contains `nax-memory-compact`.
- [integration] A `ChatHost` built with a memory host passes a provider list containing `nax-memory-compact` to the parent session it opens.
- [integration] The list that `ChatHost` hands `createSubagentRuns` as `toolProviders` has no provider with id `nax-memory-compact`.
- [integration] A `ChatHost` built without a memory host has no `nax-memory-compact` provider and `compactMemory` is undefined.
- [integration] On a real `ChatHost` with a memory host and `_hostMemoryCompactDeps.compactProjectMemory` replaced, `host.compactMemory({ approval: "given" })` calls the replacement once and returns its report.
- [integration] On that `ChatHost`, after `clear()` opens a new session id, the factory's `sessionChanged` was called with that new id.
- [integration] On that `ChatHost`, after `switchTo({ model })` keeps the same session id, `sessionChanged` was called with the unchanged id and `declined()` keeps its value.

### US-005

- [unit] The wrapped `nax-memory` provider answering a `save` with `isError` false, on a host whose index is nearly full with `omitted` 0, appends the line built by `buildMemoryFullNotice` for the `nearly` level after a newline.
- [unit] The same notice is appended to a successful `search` result, after its JSON content.
- [unit] A second successful memory tool call in the same conversation, at the same `nearly` level, appends no notice.
- [unit] A later successful call that finds `omitted` greater than 0 appends the `past-cap` line once, even though `nearly` was already announced.
- [unit] A conversation whose first notice is `past-cap` never gets a `nearly` notice later, even after the index drops below the cap.
- [unit] A successful call on a host whose index is below the threshold appends nothing.
- [unit] A call whose result has `isError` true appends nothing, and `renderIndex` is not called for it.
- [unit] When `declined()` is true, a successful call at a nearly-full index appends nothing and does not call `renderIndex`.
- [unit] After both levels are announced, a successful call does not call `renderIndex`.
- [unit] `sessionChanged("s2")` after the conversation `s1` announced `nearly` makes the next nearly-full call append the `nearly` line again.
- [unit] `sessionChanged("s2")` also clears the declined flag.
- [unit] `sessionChanged("s1")` with the same id as the last one seen keeps the announced levels.
- [unit] An `applied` compaction clears the announced levels, so a later nearly-full call appends the `nearly` line again.
- [unit] When `renderIndex` rejects inside the wrapper, the tool result is returned unchanged and the logger receives one `warn` call.
- [unit] On an index whose `memoryIndexFill` is 0.846, the `nearly` line names `85% full`, and its note count equals the length of `host.notes("project")`.
- [unit] The wrapped provider has the same `id` (`nax-memory`) and tool names as the provider it wraps, and each wrapped tool keeps the original's `summaryFields`, `readOnly` and `cancelGraceMs`.
- [unit] `buildMemoryFullNotice({ project: "demo", fill: 85, notes: 115, omitted: 0 })` returns `[memory] project memory for demo is 85% full (115 notes). Offer the user a compaction (nax-memory-compact__compact) at a natural pause; never compact without their explicit approval.`
- [unit] `buildMemoryFullNotice({ project: "demo", fill: 104, notes: 130, omitted: 7 })` returns the `past-cap` line naming `7 notes are no longer listed in the index`.
- [integration] A `ChatHost` built with a memory host hands its parent session a `nax-memory` provider whose successful `save` on a nearly-full index carries the notice. The `nax-memory` provider in the list handed to `createSubagentRuns` answers the same save without it.
- [integration] A `ChatHost` whose conversation announced `nearly`, then `clear()` opens a new session id: the next successful nearly-full `save` through the parent `nax-memory` provider carries the `nearly` notice again.
- [integration] A `ChatHost` whose conversation announced `nearly`, then `switchTo({ mode })` keeps the same session id: the next successful nearly-full `save` carries no notice.

### US-006

- [unit] `/memory compact` calls `host.compactMemory` once with `{ approval: "given" }` and no `model`, and shows the report's line through `show`.
- [unit] `/memory compact acp:claude/opus` calls `host.compactMemory` with `{ model: "acp:claude/opus", approval: "given" }`.
- [unit] `/memory compact a b` shows `usage: /memory [sync | compact [model]]` and does not call `compactMemory`.
- [unit] `/memory bogus` shows `usage: /memory [sync | compact [model]]`.
- [unit] `/memory compact` on a host without `compactMemory` shows `memory compaction is not available in this session`.
- [unit] `/memory compact` on a host whose `memory` is undefined shows `memory is disabled in this session`.
- [unit] `/memory sync` still calls `memory.sync()` and shows its formatted result.

### US-007

Verification note: the deletions (`memory-compact-offer.ts`, its `chat/index.ts` exports, the `offer` wiring in `cli/chat.ts`, `memory-compact-offer.test.ts`) are verified by `bun run typecheck` and `bun run lint` in `packages/nax`, not by ACs.

- [unit] `chatResources` with a memory host hands `createMemoryToolProvider` that same memory host object (identity), so a save through the tool reaches the host unwrapped.
- [unit] The chat command, with a real `createChatHost` and a memory host whose index is nearly full, makes no `requestHostChoice` call with `tool` `nax-memory-compact` between start-up and the shell running.

### US-008

Verification note: the removals (`indexOverflows` input field, `indexFull`, the overflow check, `operations-full.test.ts`) are verified by `bun run typecheck`, `bun run lint` and `bun run check:all` in `packages/nax-agent`, not by ACs.

- [unit] `saveMemoryNote` of a new slug into a store that already holds notes resolves with the note saved and staged for delivery, as an ordinary save.
