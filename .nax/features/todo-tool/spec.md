# SPEC: todo tool — a visible checklist for agent sessions

## Summary

Add a built-in `todo` tool to `@nathapp/nax-agent` native sessions (provider id `nax-todo`, model-facing name `nax-todo__todo`), turned on by a new native backend option `todo: true`. Every successful call replaces the session's current todo list and emits a new public session event `todo_list`. The ACP backend maps ACP `plan` session updates (already sent by Claude Code and Codex agents) onto the same `todo_list` event. The session rebuilds its list from its own stored history on resume and exposes it through a public `todos()` getter. `nax chat` turns the tool on for its parent native session and draws the latest list in a pinned panel above the input.

Design: `docs/superpowers/specs/2026-12-05-nax-todo-tool-design.md` (approved 2026-12-05).

## Motivation

On multi-step tasks the nax agent has no way to keep a working checklist, and the person in `nax chat` cannot see where the agent is without reading every tool card. Claude Code (TodoWrite) and Codex (`update_plan`) both ship this. ACP agents driven by nax chat already send their plan lists, but nax only counts a `plan` update as a work receipt (`RECEIPT_KINDS` in `packages/nax-agent-acp/src/client/events.ts`) and `route()` drops it, so no list is ever shown for any agent. Embedding hosts that run `@nathapp/nax-agent` sessions should get the same tool and event without a nax change.

The feature is named "todo" everywhere ("plan" already means `nax plan` and the PRD); the ACP protocol's `plan` update keeps its name only inside the ACP adapter.

## Design

### Vocabulary

- `TodoStatus` = `"pending" | "in_progress" | "completed"`.
- `TodoItem` = `{ readonly text: string; readonly status: TodoStatus }`.
- The list is always sent and stored whole; every consumer replaces, never merges.

### Approach

One shared normaliser in nax-agent, `normalizeTodoList(entries: unknown, mode)`, exported from the public entry (nax-agent-acp reaches nax-agent only through it), with two overloads: `mode: "strict"` returns `{ ok: true; items } | { ok: false; error: string }`; `mode: "lenient"` always returns `{ ok: true; items }`. Constants: `TODO_MAX_ITEMS = 30`, `TODO_MAX_TEXT = 200`; text length is JavaScript string length. The module also holds the pure helpers the facade uses (`todoListFromHistory(messages)` for resume and the replace-or-clear rule), so `agent-session.ts` (568 lines) only gains a field, the method and two call sites.

- Text rule (both modes): trim; any run of `\r`/`\n` becomes one space.
- `strict` (the native tool): returns `{ ok: true, items }` or `{ ok: false, error }`. Refuses: `entries` not an array; an entry that is not an object or whose `text` is not a string; more than 30 items; an item whose `text` is empty after the text rule or longer than 200 chars; a `status` outside `TodoStatus`; more than one `in_progress` item. The error string names the rule broken. An empty array is valid (it clears the list).
- `lenient` (ACP): never refuses. Keeps the first 30 items, truncates text to 200 chars, drops entries that are not objects, whose `text` is not a string or is empty after the text rule, or whose status is outside `TodoStatus`, passes several `in_progress` items through unchanged.

### The tool

A static provider, id `nax-todo`, stages `["*"]`, one tool `todo` (model-facing `nax-todo__todo`), input schema `{ items: [{ text: string, status: enum }] }`, `additionalProperties: false`. It lives in nax-agent and is not exported as a provider: the native backend builds it when `NativeBackendOptions.todo === true` and PREPENDS it to the providers it resolves: in `native-backend.ts` the call becomes `resolveProviderTools([...(raw.todo === true ? [todoProvider] : []), ...(raw.toolProviders ?? [])], ...)` and the skip guard becomes `ctx.profile === "none" || (raw.toolProviders === undefined && raw.todo !== true)`, so `todo: true` works with no other providers. The tool therefore passes the existing `providerAdmits(allowedTools)` filter and the embedder-name conflict check (an embedder tool named `nax-todo__todo` throws `AGENT_SESSION_TOOL_NAME_RESERVED`, as for any provider tool). Absent or `false` means the tool is not advertised. Not built for profile `none`.

- Success result content: `Todo updated: <completed>/<total> completed.`; an empty list: `Todo cleared.`.
- Invalid input: an error result whose content is the normaliser's error; no event.
- Successful call: one `todo_list` event with `source: "tool"` and the normalised items, emitted into the current turn's event stream. Wiring: `BackendOpenContext` (`session-backend.ts`) gains an OPTIONAL `emit?: (body: SessionEventBody) => void` (optional so existing test literals stay valid); the facade's `assemble` in `agent-session.ts` passes `emit: (body) => slot.turn?.emit(body)` (the same closure the ask port uses); `openNative` builds the todo provider with `ctx.emit`. A body emitted while no turn is live is dropped without error.
- `instructions()` text (the tool's own usage note): use it for work with three or more steps or when the user gives a list; keep exactly one item `in_progress` while working; mark an item `completed` as soon as it is done; send the whole list each call; do not use it for one-step answers.
- Static providers never ask (`provider-advertise.ts` `asksBeforeRunning` is true only for `discovered`), so the tool runs without approval in every profile that has provider tools, including `read`.

### The event and `todos()`

- New variant in BOTH the internal `TurnEvent` union and the public `SessionEventBody` union: `{ readonly type: "todo_list"; readonly source: "tool" | "acp"; readonly items: readonly TodoItem[] }`.
- The facade learns of every event at emit time, not when the consumer pulls it (the session event channel has caps): `ClaimTurnHooks` (`agent-session-turn.ts`) gains an optional `onEvent?: (body: SessionEventBody) => void` that `claimTurn`'s `emit` calls for every body before queueing it; the facade passes a hook that applies the replace-or-clear rule.
- `AgentSession` gains an OPTIONAL method `todos?(): readonly TodoItem[] | undefined` (optional so every existing `AgentSession` implementer and test fake stays valid; hosts call `session.todos?.()`). The facade (`FacadeAgentSession`) keeps the latest list: every `todo_list` event it forwards replaces it; an event with `items: []` sets it to `undefined`. It is `undefined` for a new session.
- Resume: when the facade opens a resumed session whose stored document has messages, it seeds the list from the last successful `nax-todo__todo` call: scan assistant `toolCalls` from newest to oldest, take the first whose paired `tool-result` (by tool call id) has no `isError: true` AND whose content starts with `Todo updated:` or equals `Todo cleared.` (the tool's own success texts, so a call refused before it ran never counts), extract `items` from its stored input object and pass those entries to `normalizeTodoList(entries, "strict")`. Seed the returned items only on nonempty success; missing or invalid items, normalization failure, or an empty list seed `undefined`. Do not fall back to an older call after selecting a success. A call with no stored result does not count. ACP sessions, whose stored document carries no such calls, resume with `undefined`.

### ACP mapping

- Client (`packages/nax-agent-acp/src/client/events.ts` `route()`): for a stable `plan`, map entries from `{ content, status }` to `{ text: content, status }`, dropping priority. Take `const { items } = normalizeTodoList(mappedEntries, "lenient")` and send exactly one `{ type: "todo_list", source: "acp", items }` event. `plan` stays in `RECEIPT_KINDS`. `plan_update` and `plan_removed` (UNSTABLE in SDK 1.7.0) keep falling through to `default`.
- Server (`packages/nax-agent-acp/src/server/translate/events.ts` `translate()`, an exhaustive switch with no default): `todo_list` becomes one `{ sessionUpdate: "plan", entries }` update with each entry `{ content: text, priority: "medium", status }`, so an ACP client of the nax-agent server sees the native list.

### nax chat

- `open-chat-session.ts` `sessionOptions()` passes `todo: true` in its `nativeBackend({...})` call (the parent chat session). `subagent-session.ts` does not pass it.
- `chat-mcp.ts` `RESERVED_SERVER_IDS` gains `"nax-todo"`, so an MCP server named `nax-todo` is refused with the existing reserved-id diagnostic.
- The `ChatHost` interface (`packages/nax/src/chat/chat-host-types.ts`) gains an OPTIONAL `todos?(): readonly TodoItem[] | undefined` (optional like `history?`, `acceptsImages?` and `steer?`, so the ~20 typed test hosts stay valid). `NativeChatHost` (`chat-host.ts`) implements it by returning the current session's `todos?.()` (`undefined` with no session, or when the session does not implement `todos`).
- `recordAcpTurns` (`packages/nax/src/chat/acp/acp-recorder.ts`) builds a forwarding `AgentSession`; it gains a `todos` getter that forwards the wrapped session's `todos` (as its `acceptsImages` getter does), so a recorded ACP chat session still answers `todos?.()`.
- `packages/nax/src/agents/acp/stream-bridge.ts` `activityOf` lists `todo_list` with the event types it ignores (explicit, not an implicit fall-through).
- TUI state: a pure reducer `reduceTodoPanel(state, event)` in a new `packages/nax/src/tui/chat/todo-panel.ts`: a `todo_list` event replaces the list (`items: []` clears it); a `turn_start` event clears a list whose items are all `completed`; other events return the state unchanged. `ChatApp.tsx` holds it beside `status`, initialised with `useState(() => host.todos?.())` (the session-id layout effect does not fire on mount), folds it in `handleEvent`, and re-seeds it from `host.todos?.()` whenever `state.sessionId` changes (the same layout effect that rebuilds the transcript), which covers `/clear`, resume, and switching to another session or agent. A cancelled or failed turn changes nothing.
- Panel rows: a pure `todoPanelLines(list, { maxRows, width, glyphs })` in a new `packages/nax/src/tui/chat/layout-todo.ts`. `glyphs` is `{ done, active, pending, more }`; the caller takes them from the chat theme: `done` = `ChatGlyphs.check`, `more` = `ChatGlyphs.ellipsis`, and two new `ChatGlyphs` entries `todoActive` (`▸`, ASCII `>`) and `todoPending` (`○`, ASCII `-`) in `theme.ts`. The glyphs below are the Unicode theme's:
  - no list: zero rows;
  - header row `Todo <completed>/<total>`; item rows `✓` completed, `▸` in_progress, `○` pending, then a space and the text clipped to the width;
  - at most `TODO_PANEL_MAX_ROWS = 6` rows including the header; when items do not fit, the item window has `maxRows - 2` slots and starts at `clamp(focus - floor((slots - 1) / 2), 0, total - slots)`, where `focus` is the first `in_progress` item (or, with none, the first item not `completed`); the last row reads `… <n> more` with `n` = items not shown; with `maxRows` 2 the rows are the header and `… <total> more`;
  - every item completed: one row, `Todo <total>/<total> done`.
- Frame: `frame-layout.ts` gains a `todo` region placed directly above `statusGapBefore` (between the transcript and the status line) and a `ChatFrameOptions.todoRows` field carrying the panel's desired rows. Every function there that builds a region `Record` (`stackRegions`, `diagnosticFrame`) gains the `todo` key. A new `TRANSCRIPT_MIN_ROWS = 5`: the panel gets its full rows only if the transcript keeps at least 5; otherwise 1 row (the header); if even that would leave fewer than 5, 0 rows. The bottom region's rows are never reduced for the panel.
- Transcript card: `tool-card.ts` `okSummary` gets a `nax-todo__todo` case, `Todo · <completed>/<total>` from the call's input (`Todo · cleared` for an empty list; `Todo · updated` when the recorded input has no `items` array, which happens when the event's input preview was capped at 8192 bytes by `turn-event-emitter.ts`), and `TITLES` maps it to `Todo`.

### Integration

Read-only symbols (verified 2026-12-05):

- `resolveProviderTools(...)` call in `packages/nax-agent/src/session/native-backend.ts` (skipped when `ctx.profile === "none"`), then `buildSessionToolSupport({ ..., providerTools })`.
- `asksBeforeRunning(provider, tool)` in `packages/nax-agent/src/tools/provider-advertise.ts`: `provider.kind === "discovered" && tool.readOnly !== true`.
- `ToolProvider` / `ProviderTool` in `packages/nax-agent/src/tools/provider-types.ts`.
- Stored history: `TranscriptDoc.messages: readonly ConversationMessage[]` (`native/session/transcript-types.ts`); assistant messages carry `toolCalls?: readonly ToolCall[]` with `input: unknown`, stored as the model sent it (`turn-loop-round-trip.ts` pushes `toolCalls` unchanged).
- `ChatHistory` (`packages/nax/src/chat/open-chat-session.ts`) is the same `TranscriptDoc` messages.

Symbols this feature changes. Each `Baseline:` exists only to locate the code; it is never the interface to implement.

- `NativeBackendOptions` (`packages/nax-agent/src/session/native-backend-options.ts`). Baseline: no `todo` field; `OptionsSchema = z.strictObject({...})` rejects unknown keys. Target: `readonly todo?: boolean`, and `todo: z.boolean().optional()` in `OptionsSchema`.
- `TurnEvent` (`packages/nax-agent/src/session/turn-event.ts`). Baseline: ends with `context_usage` and `compaction`. Target: adds `{ type: "todo_list"; source: "tool" | "acp"; items: readonly TodoItem[] }`.
- `SessionEventBody` (`packages/nax-agent/src/session/agent-session-types.ts`). Baseline: no `todo_list`. Target: adds the same variant.
- `BackendOpenContext` (`packages/nax-agent/src/session/session-backend.ts`). Baseline: no `emit`. Target: optional `emit?: (body: SessionEventBody) => void`.
- `ClaimTurnHooks` (`packages/nax-agent/src/session/agent-session-turn.ts`). Baseline: `onStart`, `onSettle`, `steers?`. Target: adds optional `onEvent?: (body: SessionEventBody) => void`.
- `packages/nax-agent/src/index.ts` (595 of 600 lines). Target: exports the new names; if that would cross 600 lines, move an existing export group into a sub-barrel rather than grow the file past the cap.
- `AgentSession` (`agent-session-types.ts`) and `FacadeAgentSession` (`agent-session.ts`). Baseline: no `todos`. Target: optional `todos?(): readonly TodoItem[] | undefined` on the interface, implemented on `FacadeAgentSession`.
- `route` in `packages/nax-agent-acp/src/client/events.ts`. Baseline: cases `agent_message_chunk`, `agent_thought_chunk`, `tool_call`/`tool_call_update`, `usage_update`, `default: return`. Target: adds `case "plan"`.
- `translate` in `packages/nax-agent-acp/src/server/translate/events.ts`. Baseline: exhaustive switch, no `todo_list` case. Target: adds `case "todo_list"`.
- `sessionOptions` in `packages/nax/src/chat/open-chat-session.ts`. Baseline: `deps.nativeBackend({ ..., toolProviders, ... })`. Target: also `todo: true`.
- `RESERVED_SERVER_IDS` in `packages/nax/src/chat/chat-mcp.ts`. Baseline: six ids. Target: adds `"nax-todo"`.
- `ChatHost` (`packages/nax/src/chat/chat-host-types.ts`). Baseline: no `todos`. Target: optional `todos?()`. `NativeChatHost` (`chat-host.ts`, 590 lines: put new logic in a helper module if it would cross 600) implements it.
- `recordAcpTurns` (`packages/nax/src/chat/acp/acp-recorder.ts`). Target: forwards `todos`.
- `allocateChatFrame` / `ChatFrameOptions` / `FRAME_REGION_ORDER` (`packages/nax/src/tui/chat/frame-layout.ts`). Target: the `todo` region and `TRANSCRIPT_MIN_ROWS` above.
- `okSummary` and `TITLES` in `packages/nax/src/tui/chat/tool-card.ts` (548 lines). Target: the `nax-todo__todo` case.

### Failure Handling

| Condition | Behaviour |
|:--|:--|
| Native tool input fails `strict` normalisation | Error tool result naming the rule; list and `todos()` unchanged; no `todo_list` event |
| ACP `plan` entries over limits, empty or unknown status | Cut/truncated/dropped by `lenient`; never an error |
| Stored last todo call has no result or an error result on resume | Skipped; scan continues to an older call |
| Stored last successful todo input fails `strict` normalisation on resume | Seeds `undefined` |
| Resumed history was compacted, so no todo call survives | Seeds `undefined` (the agent sends a new list when it needs one) |
| `emit` called while no turn is live | Dropped; no error |
| Recorded tool-card input has no `items` array (capped preview) | Card summary `Todo · updated` |
| Panel does not fit with a 5-row transcript | Header row only; 0 rows if even that does not fit |

### Public API

The nax-agent public entry gains `TodoItem`, `TodoStatus`, `normalizeTodoList`, `TODO_MAX_ITEMS`, `TODO_MAX_TEXT`, the `todo` option, the `todo_list` event variant and `AgentSession.todos()`. The API snapshot (`packages/nax-agent/api/nax-agent.api.txt`, `bun run check:api` / `api:update`) and the nax-agent CHANGELOG `[Unreleased]` section are updated in the story that adds them.

## Out of Scope

- Plan mode (a read-only planning phase before edits) is not part of this feature.
- Rendering the todo list in any embedding host's own UI is not part of this feature; hosts get the event and `todos()` only.
- The todo tool is not turned on for `nax run` story sessions or any other headless session; only `nax chat`'s parent session passes `todo: true`.
- Subagent sessions never get the todo tool (`subagent-session.ts` does not pass `todo: true`).
- No new storage: the list is not persisted anywhere beyond the session's existing transcript.
- No new config key in `.nax/config.json` or `~/.nax/config.json`; a host turns the tool on with the `todo` backend option only.
- ACP `plan_update` and `plan_removed` updates (UNSTABLE in the ACP SDK) are not mapped and keep being ignored.
- ACP plan entry `priority` is dropped on the way in; on the way out every entry is sent with `priority: "medium"`.
- The chat never sends the todo list back to the model as extra context; the model sees its own tool calls only.
- Approval rules for the todo tool are not added; it is a static provider tool and never asks.
- A host that sets `allowedTools` must list `nax-todo__todo` to keep the tool; the todo provider is not exempted from `allowedTools`.
- US-004 only: widening `ToolRunContext` with an event sink, or making the turn loop special-case the tool name `nax-todo__todo`, is not part of this feature; the provider gets its emit sink when the backend builds it.

## Stories

### US-001: todo types, normaliser and the `todo_list` event

Workdir: `packages/nax-agent`. No dependencies.

Add `TodoStatus`, `TodoItem`, `TODO_MAX_ITEMS`, `TODO_MAX_TEXT` and `normalizeTodoList(entries: unknown, mode: "strict" | "lenient")` in a new module and export them from the public entry. Add the `todo_list` variant to `TurnEvent` and `SessionEventBody`. Update the API snapshot and the CHANGELOG `[Unreleased]` section. Note: after this story `packages/nax-agent-acp` fails to typecheck (its server `translate` switch is exhaustive) until US-003 adds the case; US-001's own per-package gates do not cover nax-agent-acp, so they stay green.

### US-002: `session.todos()` and resume seeding

Workdir: `packages/nax-agent`. Depends on US-001.

Add the optional `ClaimTurnHooks.onEvent` hook, called by `claimTurn`'s `emit` for every body. Implement the optional `AgentSession.todos?()` on `FacadeAgentSession` through that hook: the latest `todo_list` replaces the list, `items: []` clears it, and a resumed session seeds it from its stored document as described in Design (the history scan lives in `todo-list.ts` as `todoListFromHistory(messages)`). Add `AgentSession.todos?()` to the CHANGELOG `[Unreleased]` section.

### US-003: ACP `plan` <-> `todo_list`

Workdir: `packages/nax-agent-acp`. Depends on US-001.

In the client `route()`, map a `plan` update to one `todo_list` event (`source: "acp"`, entries normalised with `normalizeTodoList(..., "lenient")`, `priority` dropped). In the server `translate()`, map `todo_list` to one `plan` update with every entry at `priority: "medium"`. `plan_update` and `plan_removed` stay ignored.

### US-004: the `todo` tool and the `todo` backend option

Workdir: `packages/nax-agent`. Depends on US-002.

Add `todo?: boolean` to `NativeBackendOptions` and its strict schema. When `true` and the profile is not `none`, the native backend builds the static `nax-todo` provider (tool `todo`) and prepends it to the list passed to `resolveProviderTools`, changing the skip guard so `todo: true` works when `toolProviders` is absent (see Design). Add the optional `BackendOpenContext.emit`, pass it from the facade's `assemble`, and build the provider with it. A successful call returns the summary text and emits one `todo_list` event (`source: "tool"`) into the current turn; an input that fails `strict` normalisation returns an error result and emits nothing. The provider carries the usage instructions from Design.

### US-005: nax chat turns the tool on and exposes the list

Workdir: `packages/nax`. Depends on US-004.

`open-chat-session.ts` `sessionOptions()` passes `todo: true` to `nativeBackend`; `subagent-session.ts` does not. Add `"nax-todo"` to `RESERVED_SERVER_IDS`. Add the optional `todos?()` to the `ChatHost` interface and implement it on `NativeChatHost`. Make `recordAcpTurns` forward `todos`. List `todo_list` among the ignored events in `stream-bridge.ts` `activityOf`.

### US-006: todo panel rows, frame region and transcript card

Workdir: `packages/nax`. Depends on US-005.

New `layout-todo.ts` with `TODO_PANEL_MAX_ROWS = 6` and `todoPanelLines(list: readonly TodoItem[] | undefined, options: { maxRows: number; width: number; glyphs: TodoGlyphs }): readonly string[]` following the panel rules in Design (item row = one space, the glyph, one space, the text). Add `todoActive` and `todoPending` to `ChatGlyphs` in `theme.ts` (Unicode and ASCII themes). Add the `todo` region to `frame-layout.ts` (directly after `transcript` in `FRAME_REGION_ORDER`), a `ChatFrameOptions.todoRows` desired-row field, and `TRANSCRIPT_MIN_ROWS = 5`. Add the `nax-todo__todo` case to `okSummary` and a `Todo` entry to `TITLES` in `tool-card.ts`.

### US-007: chat panel state and wiring

Workdir: `packages/nax`. Depends on US-006.

New `todo-panel.ts` with `reduceTodoPanel(state: readonly TodoItem[] | undefined, event: SessionEvent): readonly TodoItem[] | undefined` (rules in Design). `ChatApp.tsx` keeps the panel state (initialised from `host.todos?.()`), folds every session event through `reduceTodoPanel` in `handleEvent`, re-seeds it from `host.todos?.()` whenever `state.sessionId` changes, passes the panel's rows to `allocateChatFrame` as `todoRows`, and draws `todoPanelLines` in the `todo` region.

### Context Files

**US-001**
- `packages/nax-agent/src/session/agent-session-types.ts` — `SessionEventBody`
- `packages/nax-agent/src/session/turn-event.ts` — `TurnEvent`
- `packages/nax-agent/src/index.ts` — public entry (595 of 600 lines)

**US-002**
- `packages/nax-agent/src/session/agent-session-types.ts` — `AgentSession`
- `packages/nax-agent/src/session/agent-session.ts` — `FacadeAgentSession`, `opening.doc`, `lastTurn` getter pattern
- `packages/nax-agent/src/session/agent-session-turn.ts` — `ClaimTurnHooks`, `claimTurn` `emit`
- `packages/nax-agent/src/session/todo-list.ts` — created by US-001, extended here

**US-003**
- `packages/nax-agent-acp/src/client/events.ts` — `route()`, `send`, `RECEIPT_KINDS`
- `packages/nax-agent-acp/src/server/translate/events.ts` — `translate()`
- `packages/nax-agent-acp/test/unit/server/translate/events.test.ts` — existing translate test patterns

**US-004**
- `packages/nax-agent/src/session/native-backend.ts` — `resolveProviderTools` call, `buildSessionToolSupport`
- `packages/nax-agent/src/session/native-backend-options.ts` — `NativeBackendOptions`, `OptionsSchema`
- `packages/nax-agent/src/tools/provider-types.ts` — `ToolProvider`, `ProviderTool`
- `packages/nax-agent/src/session/agent-session.ts` — ask-port `emit` precedent
- `packages/nax-agent/src/session/session-backend.ts` — `BackendOpenContext`

**US-005**
- `packages/nax/src/chat/open-chat-session.ts` — `sessionOptions()`
- `packages/nax/src/chat/chat-mcp.ts` — `RESERVED_SERVER_IDS`
- `packages/nax/src/chat/chat-host-types.ts` — `ChatHost` interface
- `packages/nax/src/chat/chat-host.ts` — `NativeChatHost`
- `packages/nax/src/chat/acp/acp-recorder.ts` — `recordAcpTurns` forwarding session

**US-006**
- `packages/nax/src/tui/chat/frame-layout.ts` — `allocateChatFrame`, `ChatFrameOptions`, `FRAME_REGION_ORDER`
- `packages/nax/src/tui/chat/tool-card.ts` — `okSummary`, `TITLES`, `toolCardModel`
- `packages/nax/src/tui/chat/theme.ts` — `ChatGlyphs`

**US-007**
- `packages/nax/src/tui/chat/ChatApp.tsx` — `status` state, `handleEvent`, session-id layout effect
- `packages/nax/src/tui/chat/chat-status.ts` — `reduceTurnStatus` reducer pattern
- `packages/nax/src/tui/chat/layout-todo.ts` — created by US-006, integrated here
- `packages/nax/src/chat/chat-host-types.ts` — `ChatHost.todos?()` (added by US-005)

### Creates

**US-001**
- `packages/nax-agent/src/session/todo-list.ts`
- `packages/nax-agent/test/unit/session/todo-list.test.ts`

**US-002**
- `packages/nax-agent/test/unit/session/agent-session-todos.test.ts`

**US-004**
- `packages/nax-agent/src/tools/todo-provider.ts`
- `packages/nax-agent/test/unit/tools/todo-provider.test.ts`

**US-005**
- `packages/nax/test/unit/chat/chat-host-todos.test.ts`

**US-006**
- `packages/nax/src/tui/chat/layout-todo.ts`
- `packages/nax/test/unit/tui/chat/layout-todo.test.ts`
- `packages/nax/test/unit/tui/chat/tool-card-todo.test.ts`

**US-007**
- `packages/nax/src/tui/chat/todo-panel.ts`
- `packages/nax/test/unit/tui/chat/todo-panel.test.ts`
- `packages/nax/test/ui/chat/chat-todo-panel.test.tsx`

### Modifies

**US-001**
- `packages/nax-agent/api/nax-agent.api.txt` — the public entry gains `TodoItem`, `TodoStatus`, `normalizeTodoList`, `TODO_MAX_ITEMS` and `TODO_MAX_TEXT`; regenerate with `bun run api:update` so `bun run check:api` passes.
- `packages/nax-agent/CHANGELOG.md` — create a `## [Unreleased]` section above `## [0.95.5]` (none exists today) and list the todo list types, `normalizeTodoList` and the `todo_list` session event there.

**US-002**
- `packages/nax-agent/CHANGELOG.md` — add `AgentSession.todos?()` under `## [Unreleased]` (created by US-001).
- `packages/nax-agent/api/nax-agent.api.txt` — the public `AgentSession` type gains the optional `todos?()` method; regenerate with `bun run api:update` so `bun run check:api` passes.

**US-003**
- `packages/nax-agent-acp/test/unit/client/events.test.ts` — the test "non-text chunks, user chunks, plans and mode updates are dropped" sends `{ sessionUpdate: "plan", entries: [] }` and expects no events; a `plan` update now emits one `todo_list` event, so remove the `plan` update from that test (the other dropped updates keep asserting no events) and cover `plan` in its own test.

**US-004**
- `packages/nax-agent/CHANGELOG.md` — add the `todo` native backend option, the optional `BackendOpenContext.emit` and the `nax-todo__todo` tool under `## [Unreleased]` (created by US-001).
- `packages/nax-agent/api/nax-agent.api.txt` — the public `NativeBackendOptions` gains the `todo` option and `BackendOpenContext` gains the optional `emit`; regenerate with `bun run api:update` so `bun run check:api` passes.


### Seams

- `normalizeTodoList` (US-001) is called by the ACP client `route()` (US-003) and by the todo tool (US-004); US-003 AC-3 and US-004 AC-10 prove the call through their entry points.
- `AgentSession.todos?()` (US-002) is read by `ChatHost.todos()` (US-005); US-005 AC-5 proves it.
- The `todo` option (US-004) is passed by `sessionOptions()` (US-005); US-005 AC-1 proves it.
- `ChatHost.todos?()` (US-005) seeds the panel in `ChatApp` (US-007); US-007 AC-8 proves it.
- `ClaimTurnHooks.onEvent` (US-002) is called by `claimTurn`'s `emit`; US-002 AC-2 proves it through a real `send` turn.
- `BackendOpenContext.emit` (US-004) is supplied by the facade's `assemble`; US-004 AC-11 proves it through a real `createAgentSession` turn.
- `todoPanelLines` and the `todo` frame region (US-006) are drawn by `ChatApp` (US-007); US-007 AC-7 proves it.

## Acceptance Criteria

### US-001

1. [unit] `normalizeTodoList` called in `"strict"` mode with `[{ text: "Read", status: "completed" }, { text: "Fix", status: "in_progress" }, { text: "Test", status: "pending" }]` returns `{ ok: true, items }` with those three items unchanged and in order.
2. [unit] `normalizeTodoList` in `"strict"` mode turns an item text `"  Fix\r\nparser  "` into `"Fix parser"`.
3. [unit] `normalizeTodoList` in `"strict"` mode with 31 valid items returns `{ ok: false }` with an `error` string that contains `30`.
4. [unit] `normalizeTodoList` in `"strict"` mode with an item whose text is `"   "` returns `{ ok: false }`.
5. [unit] `normalizeTodoList` in `"strict"` mode with an item whose text is 201 characters returns `{ ok: false }`.
6. [unit] `normalizeTodoList` in `"strict"` mode with an item whose status is `"done"` returns `{ ok: false }`.
7. [unit] `normalizeTodoList` in `"strict"` mode with two items whose status is `"in_progress"` returns `{ ok: false }` with an `error` string that contains `in_progress`.
8. [unit] `normalizeTodoList` in `"strict"` mode with `[]` returns `{ ok: true, items: [] }`.
9. [unit] `normalizeTodoList` in `"strict"` mode with the string `"x"` (not an array) returns `{ ok: false }`.
10. [unit] `normalizeTodoList` in `"strict"` mode with `[{ text: 5, status: "pending" }]` (text not a string) returns `{ ok: false }`.
11. [unit] `normalizeTodoList` in `"lenient"` mode with `[null, { text: 5, status: "pending" }, { text: "Keep", status: "pending" }]` returns `{ ok: true }` with only the `"Keep"` item.
12. [unit] `normalizeTodoList` in `"lenient"` mode with 35 valid items returns `{ ok: true }` with exactly the first 30 items.
13. [unit] `normalizeTodoList` in `"lenient"` mode with an item whose text is 250 characters returns that item with its text cut to its first 200 characters.
14. [unit] `normalizeTodoList` in `"lenient"` mode with `[{ text: "", status: "pending" }, { text: "Keep", status: "pending" }, { text: "Bad", status: "done" }]` returns `{ ok: true }` with only the `"Keep"` item.
15. [unit] `normalizeTodoList` in `"lenient"` mode with two `"in_progress"` items returns both items with status `"in_progress"`.
16. [unit] `normalizeTodoList`, `TODO_MAX_ITEMS` (equal to `30`) and `TODO_MAX_TEXT` (equal to `200`) are importable from the `@nathapp/nax-agent` public entry.

### US-002

1. [unit] A session created with `createAgentSession` over a test backend returns `undefined` from `todos()` before any turn.
2. [unit] When the test backend emits a `todo_list` event with `source: "tool"` and two items during a turn, the events yielded by `send` include a `todo_list` event with the same `source` and items, and `todos()` then returns those two items.
3. [unit] After a turn in which the test backend emits a `todo_list` event with `items: []`, `todos()` returns `undefined`.
4. [unit] `resumeAgentSession` over a stored document holding two `nax-todo__todo` calls, each paired with a non-error tool result whose content starts with `Todo updated:`, returns a session whose `todos()` equals the newer call's items.
5. [unit] `resumeAgentSession` over a stored document whose newest `nax-todo__todo` call is paired with an error tool result returns a session whose `todos()` equals the older successful call's items.
6. [unit] `resumeAgentSession` over a stored document whose newest `nax-todo__todo` call has no stored tool result returns a session whose `todos()` equals the older successful call's items.
7. [unit] `resumeAgentSession` over a stored document whose newest successful `nax-todo__todo` call input holds 31 items returns a session whose `todos()` is `undefined`.
8. [unit] `resumeAgentSession` over a stored document whose newest `nax-todo__todo` call is paired with a non-error tool result whose content is `Refused by host.` returns a session whose `todos()` equals the older successful call's items.

### US-003

1. [unit] `createTurnCollector`'s `onUpdate` given `{ sessionUpdate: "plan", entries: [{ content: "Read", priority: "high", status: "completed" }, { content: "Fix", priority: "low", status: "in_progress" }] }` emits exactly one event `{ type: "todo_list", source: "acp", items: [{ text: "Read", status: "completed" }, { text: "Fix", status: "in_progress" }] }`.
2. [unit] `createTurnCollector`'s `onUpdate` given `{ sessionUpdate: "plan", entries: [] }` emits exactly one `todo_list` event with `items: []`.
3. [unit] `createTurnCollector`'s `onUpdate` given a `plan` update with 32 entries emits one `todo_list` event whose `items` holds the first 30 entries.
4. [unit] `createTurnCollector`'s `onUpdate` given a `plan` update whose entries are `[{ content: "", priority: "medium", status: "pending" }, { content: "Keep", priority: "medium", status: "pending" }]` emits one `todo_list` event whose `items` is `[{ text: "Keep", status: "pending" }]`.
5. [unit] `createTurnCollector`'s `onUpdate` given a `plan_update` update and then a `plan_removed` update emits no event.
6. [unit] The server event translator given a `todo_list` session event with items `[{ text: "Read", status: "completed" }, { text: "Fix", status: "in_progress" }]` returns exactly one update `{ sessionUpdate: "plan", entries: [{ content: "Read", priority: "medium", status: "completed" }, { content: "Fix", priority: "medium", status: "in_progress" }] }`.
7. [unit] The server event translator given a `todo_list` session event with `items: []` returns exactly one update `{ sessionUpdate: "plan", entries: [] }`.

### US-004

1. [unit] A session opened through `nativeBackend` with `todo: true` and profile `"full"` advertises a tool named `nax-todo__todo` to the model.
2. [unit] A session opened through `nativeBackend` without a `todo` option and profile `"full"` advertises no tool named `nax-todo__todo`.
3. [unit] A session opened through `nativeBackend` with `todo: false` and profile `"full"` advertises no tool named `nax-todo__todo`.
4. [unit] A session opened through `nativeBackend` with `todo: true` and profile `"none"` advertises no tool named `nax-todo__todo`.
5. [unit] `nativeBackend` given `todo: "yes"` throws the options validation error and the message names `todo`.
6. [unit] The advertised `nax-todo__todo` input schema sets `additionalProperties: false` and limits each item's `status` to `"pending"`, `"in_progress"` and `"completed"`.
7. [unit] With `todo: true` and profile `"read"`, a scripted model call to `nax-todo__todo` with a valid list runs and the turn emits no `approval_requested` event.
8. [unit] A scripted call to `nax-todo__todo` with three items, one `"completed"`, returns a non-error tool result whose content is `Todo updated: 1/3 completed.`.
9. [unit] A scripted call to `nax-todo__todo` with `items: []` returns a non-error tool result whose content is `Todo cleared.`.
10. [unit] A scripted call to `nax-todo__todo` whose items hold two `"in_progress"` entries returns an error tool result whose content contains `in_progress`, emits no `todo_list` event, and leaves `todos()` equal to the list from the previous successful call.
11. [unit] A successful scripted call to `nax-todo__todo` in a session from `createAgentSession` over `nativeBackend` makes the events yielded by `send` include exactly one `todo_list` event with `source: "tool"` and the normalised items, after the `tool_call` event of that call.
12. [unit] After a successful scripted call to `nax-todo__todo` with an item text `"  Fix\nparser "`, `todos()` returns that item with text `"Fix parser"`.
13. [unit] A test backend that calls `ctx.emit` with a `todo_list` body from `open`, before any turn, causes no error, and the first turn's events yielded by `send` contain no `todo_list` event.
14. [unit] With `todo: true`, the instructions the session sends the model include the todo provider's usage note, which contains the phrase `three or more steps`.

### US-005

1. [unit] Opening a native parent chat session through `openChatSession` calls `deps.nativeBackend` with options that include `todo: true`.
2. [unit] Opening a native subagent session through `subagent-session.ts` calls `deps.nativeBackend` with options whose `todo` is `undefined`.
3. [unit] An MCP server configured with id `nax-todo` produces the reserved-id diagnostic and is not connected, the same as an MCP server configured with id `nax-tasks`.
4. [unit] `NativeChatHost.todos()` returns `undefined` before `start()` has opened a session.
5. [unit] `NativeChatHost.todos()` returns the list that the current session's `todos()` returns, given a fake session whose `todos()` returns `[{ text: "Read", status: "pending" }]`.
6. [unit] `NativeChatHost.todos()` returns `undefined` when the current session does not implement `todos`.
7. [unit] After `NativeChatHost.clear()` opens a new session whose `todos()` returns `undefined`, `NativeChatHost.todos()` returns `undefined`.
8. [unit] The session returned by `recordAcpTurns` over a fake session whose `todos()` returns `[{ text: "Plan", status: "pending" }]` returns that same list from `todos?.()`.

### US-006

1. [unit] `todoPanelLines(undefined, { maxRows: 6, width: 80, glyphs: { done: "✓", active: "▸", pending: "○", more: "…" } })` returns `[]`.
2. [unit] `todoPanelLines` with Unicode glyphs `{ done: "✓", active: "▸", pending: "○", more: "…" }` given `[{ text: "a", status: "completed" }, { text: "b", status: "in_progress" }, { text: "c", status: "pending" }]` with `maxRows: 6, width: 80` returns `["Todo 1/3", " ✓ a", " ▸ b", " ○ c"]`.
3. [unit] `todoPanelLines` given two items that are both `"completed"` returns exactly `["Todo 2/2 done"]`.
4. [unit] `todoPanelLines` given 10 pending items named `i0`..`i9` where `i2` is `"in_progress"`, with `maxRows: 6`, returns six rows: the header, the rows for `i1`, `i2`, `i3` and `i4`, and `"… 6 more"`.
5. [unit] `todoPanelLines` given the same 10 items with `i9` `"in_progress"` and `maxRows: 6` returns the header, the rows for `i6`, `i7`, `i8` and `i9`, and `"… 6 more"`.
6. [unit] `todoPanelLines` given 10 items where `i0`..`i4` are `"completed"`, `i5`..`i9` are `"pending"` and none is in progress, with `maxRows: 6`, returns the header, the rows for `i4`, `i5`, `i6` and `i7`, and `"… 6 more"`.
7. [unit] `todoPanelLines` given 10 items and `maxRows: 20` returns no more than `TODO_PANEL_MAX_ROWS` (6) rows.
8. [unit] `todoPanelLines` given a list and `maxRows: 1` returns only the header row.
9. [unit] `todoPanelLines` given 10 pending items and `maxRows: 2` returns `["Todo 0/10", "… 10 more"]`.
10. [unit] `todoPanelLines` with ASCII glyphs `{ done: "+", active: ">", pending: "-", more: "..." }` given one `"in_progress"` item `"a"` returns `["Todo 0/1", " > a"]`.
11. [unit] `todoPanelLines` given an item whose text is 100 characters and `width: 40` returns rows that are each at most 40 characters long.
12. [unit] `FRAME_REGION_ORDER` places `"todo"` directly after `"transcript"`.
13. [unit] `allocateChatFrame` given `todoRows: 6` on a frame tall enough that the transcript keeps at least `TRANSCRIPT_MIN_ROWS` (5) rows gives the `todo` region 6 rows.
14. [unit] `allocateChatFrame` given `todoRows: 6` on a frame where 6 todo rows would leave the transcript fewer than 5 rows but 1 would not gives the `todo` region 1 row.
15. [unit] `allocateChatFrame` given `todoRows: 6` on a frame where even 1 todo row would leave the transcript fewer than 5 rows gives the `todo` region 0 rows.
16. [unit] `allocateChatFrame` gives the `surface` region the same rows with `todoRows: 6` as with `todoRows` unset, at the same terminal height.
17. [unit] `allocateChatFrame` with `todoRows` unset gives the `todo` region 0 rows and every other region the rows it gives today.
18. [unit] `toolCardModel` for a successful `nax-todo__todo` call whose input has three items, one `"completed"`, has the summary `Todo · 1/3`.
19. [unit] `toolCardModel` for a successful `nax-todo__todo` call whose input has `items: []` has the summary `Todo · cleared`.
20. [unit] `toolTitle("nax-todo__todo")` returns `Todo`.
21. [unit] `toolCardModel` for a successful `nax-todo__todo` call whose recorded input is `{ truncated: true, preview: "..." }` has the summary `Todo · updated`.

### US-007

1. [unit] `reduceTodoPanel(undefined, <todo_list event with items [a]>)` returns `[a]`.
2. [unit] `reduceTodoPanel([a], <todo_list event with items []>)` returns `undefined`.
3. [unit] `reduceTodoPanel` given a list whose items are all `"completed"` and a `turn_start` event returns `undefined`.
4. [unit] `reduceTodoPanel` given a list with a `"pending"` item and a `turn_start` event returns the same list.
5. [unit] `reduceTodoPanel` given a list and a `text_delta` event returns the same list.
6. [unit] `reduceTodoPanel` given a list and a `turn_end` event of a cancelled turn returns the same list.
7. [integration] Rendering `ChatApp` with a fake host whose `send` emits a `todo_list` event with items `[{ text: "Read", status: "completed" }, { text: "Fix", status: "in_progress" }]`, then submitting a message, shows the row `Todo 1/2` and the row ` ▸ Fix` in the frame above the status line.
8. [integration] Rendering `ChatApp` with a fake host whose `todos()` returns `[{ text: "Read", status: "pending" }]` at mount shows the row `Todo 0/1` before any message is sent.
9. [integration] After the fake host's session id changes (as `/clear` does) and its `todos()` returns `undefined`, the rendered `ChatApp` frame no longer shows a `Todo` header row.
10. [integration] After the fake host's session id changes to a session whose `todos()` returns `[{ text: "Other", status: "pending" }]`, the rendered `ChatApp` frame shows ` ○ Other`.
11. [integration] With a shown list whose items are all `"completed"`, submitting the next message (the fake host emits `turn_start`) removes the `Todo` row from the rendered frame.
