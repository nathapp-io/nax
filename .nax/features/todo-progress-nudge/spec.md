# SPEC: todo progress nudge — keep the todo list current during long turns

## Summary

Make the native `todo` tool (`nax-todo__todo`) keep agents updating their list while they work, not only at the end. Two changes in `@nathapp/nax-agent`: (1) the tool's success result names where the list stands — the completed count, the item in progress and the next pending item — and the tool's usage note says the list is shown to the user as it changes; (2) when a session has an open list and has made `TODO_STALE_CALLS` (10) tool calls since the last successful todo update, a short factual notice is prefixed to the next tool result. The notice rides the existing `before_tool` `nudge` outcome. Because two nudges on one call currently overwrite each other (the last handler wins), the loop's `before_tool` dispatcher is changed to join every nudge text in handler order.

## Motivation

The todo tool shipped in v0.96.0 and works: every call reaches the chat panel. But agents often set a list and then never touch it until the work is done. In a `nax chat` session on 2026-12-08 (`deepseek-v4.1-flash`), the agent wrote a 7-item list, made about 50 tool calls (reads, edits, tests, build, typecheck), then marked all 7 items completed in one call just before committing; the panel sat at `0/7` and jumped to `7/7`. A `gpt-6.1` session skipped from `1/3` to `3/3` the same way.

The only guidance is the provider's instruction block in the system prompt ("Mark an item completed as soon as it is done."), and the tool's reply is a bare count (`Todo updated: 0/7 completed.`). Nothing brings the list back into view during a long turn, so the instruction gets buried. Claude Code solves the same problem with a reminder when the list goes stale. nax's harness rule is to give the agent facts, not orders: the notice and the richer result state where the list stands and leave the decision to the agent.

## Design

### Progress text

A pure helper in `packages/nax-agent/src/session/todo-list.ts`:

```ts
/** `<done>/<total> completed.` plus the in-progress and next-pending items when present. */
export function todoProgressText(items: readonly TodoItem[]): string;
```

Rules, applied in this order to a nonempty list:

1. `<done>/<total> completed.` where `done` counts items with status `completed`.
2. If an item has status `in_progress`, append ` In progress: "<text>".` using the first such item in list order.
3. If an item has status `pending`, append ` Next: "<text>".` using the first `pending` item in list order (not necessarily after the in-progress item).

Examples:

- `[a completed, b in_progress, c pending]` -> `1/3 completed. In progress: "b". Next: "c".`
- `[a pending, b pending]` -> `0/2 completed. Next: "a".`
- `[a completed, b completed]` -> `2/2 completed.`
- `[a in_progress]` -> `0/1 completed. In progress: "a".`

Item text is already normalised by `normalizeTodoList` (single line, at most 200 characters) and is inserted unchanged, double quotes included.

### The tool result

In `packages/nax-agent/src/tools/todo-provider.ts`, a successful call with a nonempty list returns `Todo updated: ` followed by `todoProgressText(items)`; an empty list still returns `Todo cleared.`. The `Todo updated:` prefix is kept on purpose: `todoListFromHistory` (resume seeding) recognises a successful todo result by that prefix.

The provider's `INSTRUCTIONS` gain one line after "Mark an item completed as soon as it is done.": `The user sees this list update live as you work.`

### The stale-list notice

A new module `packages/nax-agent/src/tools/todo-staleness.ts`:

```ts
export const TODO_STALE_CALLS = 10;

export interface TodoStalenessTracker {
  /** Observe a session event body; a `todo_list` body replaces the list and resets the count. */
  observe(body: SessionEventBody): void;
  /** The `before_tool` loop-handler entry (plugin id `nax-todo`). */
  readonly entry: LoopHandlerEntry;
}

export function createTodoStalenessTracker(seed: readonly TodoItem[] | undefined): TodoStalenessTracker;

/** The notice text for a list that has not changed in `calls` tool calls. */
export function todoStaleNotice(items: readonly TodoItem[], calls: number): string;
```

Tracker state, per opened native session: the current list (`undefined` when there is none) and `callsSinceUpdate` (starts at 0).

- `observe(body)`: for `body.type === "todo_list"`, the list becomes `body.items` (an empty array means no list) and `callsSinceUpdate` resets to 0. Any other body is ignored.
- The `before_tool` handler, for a call whose `name` is `nax-todo__todo`: returns `undefined` and does not count it. A todo call that fails validation therefore neither counts nor resets.
- For any other call that reaches the handler: increment `callsSinceUpdate`. Calls that never reach it are not counted: `ask_human` (answered before `before_tool` dispatch), and calls already blocked or terminated by an earlier handler (the built-in invalid-call repair and spin breaker, or a host entry). If the list has at least one item whose status is not `completed` and `callsSinceUpdate >= TODO_STALE_CALLS`, reset `callsSinceUpdate` to 0 and return `{ kind: "nudge", text: todoStaleNotice(list, TODO_STALE_CALLS) }`. Otherwise return `undefined`.
- The count spans turns: it is session state and is not reset when a turn starts or ends.

Notice text, exactly:

```
[todo] The todo list has not changed in the last <calls> tool calls: <todoProgressText(items)> If an item is done, update the list with the todo tool.
```

Example: `[todo] The todo list has not changed in the last 10 tool calls: 1/3 completed. In progress: "b". Next: "c". If an item is done, update the list with the todo tool.`

The `nudge` outcome prefixes this text to the call's real result, with the separator the loop already uses (`withNudge` in `native/session/nudge.ts`); the tool still runs and its output is kept. Truncation already reserves the nudge's bytes (`nudgeOverheadBytes`).

### Wiring in the native backend

In `openNative` (`packages/nax-agent/src/session/native-backend.ts`), when `raw.todo === true`, `ctx.profile !== "none"` and the resolved provider tools include `nax-todo__todo` (it can be filtered out by `allowedTools`, in which case no tracker is built, because the notice would point at a tool the model cannot call):

1. Build the tracker, seeded from `todoListFromHistory(ctx.resume.doc.messages)` when `ctx.resume` is present, otherwise `undefined`.
2. Build the todo provider with an emit sink that first calls `tracker.observe(body)` and then forwards to `ctx.emit` when present (today it is built with `ctx.emit` directly).
3. In `turnOpts()`, pass `loopHandlers: [...(raw.loopHandlers ?? []), tracker.entry]`. The built-in `before_tool` handlers (invalid-call repair, spin breaker) always run before every external entry; host-supplied entries keep their order and run before the tracker. When several of them nudge one call, the joined text lists their notes in that order.

When `raw.todo` is not `true` or the profile is `none`, nothing changes: no tracker, and `loopHandlers` is passed through exactly as today (omitted when `raw.loopHandlers` is undefined).

### Joining nudges

`dispatchBeforeTool` in `packages/nax-agent/src/native/session/loop-events/registry.ts` currently keeps only the last `nudge` text (`nudgeText = outcome.text`), so a later handler's nudge erases an earlier one; today a plugin nudge would erase a spin-breaker nudge. Target: collect every `nudge` text in handler order and return one `nudge` whose `text` is the texts joined with `"\n\n"`. A single nudge is returned unchanged. `block` and `terminate` still return immediately, and the accumulated `allow` input rewrite is still carried on the nudge.

### Integration

Read only:

- `LoopHandlerEntry`, `LoopHandlerSet`, `ExternalHandlerOf`, `BeforeToolPayload`, `BeforeToolOutcome` — `packages/nax-agent/src/native/session/loop-events/types.ts`.
- `withNudge`, `nudgeOverheadBytes` — `packages/nax-agent/src/native/session/nudge.ts`.
- `TodoItem`, `normalizeTodoList`, `todoListFromHistory` — `packages/nax-agent/src/session/todo-list.ts`.
- `BackendOpenContext.emit?`, `BackendOpenContext.resume` — `packages/nax-agent/src/session/session-backend.ts`.
- Test harness: `installScriptedProvider`, `toolRound`, `textRound`, `collect` — `packages/nax-agent/test/helpers/agent-session.ts`; the `open`/`callTodo`/`resultOf` pattern in `packages/nax-agent/test/unit/tools/todo-provider.test.ts`. Build sessions the way that `open()` does, with `nativeBackend({ model: MODEL, todo: true, ... })` passed as the backend: the `sessionOptions` helper does not forward `todo` or `loopHandlers` itself. Every native session runs the spin breaker (`DEFAULT_SPIN_BREAKER_SETTINGS`, `stopAfterSameKeyRepeats: 12`), which nudges and then ends a turn that repeats one identical call; the session criteria therefore read a different file on every `Read` call. Open the session criteria with profile `read`, as the existing todo-provider "AC-7" test does, so `Read` runs without approval. `todo-staleness.ts` takes `LoopHandlerEntry` and `SessionEventBody` as type-only imports; keep them type-only so the module adds no runtime edge from `src/tools/` into `src/native/`.

Changed (the baseline exists only to locate the code; implement the target):

- `createTodoProvider` result text. Baseline: `` return { content: total === 0 ? "Todo cleared." : `Todo updated: ${done}/${total} completed.` }; ``. Target: `Todo cleared.` for an empty list, otherwise `` `Todo updated: ${todoProgressText(result.items)}` ``.
- `dispatchBeforeTool`. Baseline: `if (outcome.kind === "nudge") nudgeText = outcome.text;` (last wins). Target: every nudge text collected in order and joined with `"\n\n"`.
- `resolveSessionProviders(raw, ctx)` builds the provider with `createTodoProvider(ctx.emit)`. Target: it builds it with an emit sink that feeds the tracker and then `ctx.emit` (the tracker is created in `openNative` and passed in).
- `openNative` `turnOpts()`. Baseline: `...(raw.loopHandlers !== undefined ? { loopHandlers: raw.loopHandlers } : {})`. Target: with a tracker, `loopHandlers: [...(raw.loopHandlers ?? []), tracker.entry]`; without one, unchanged.

### Failure Handling

| Situation | Behaviour |
|:---|:---|
| A todo call fails strict validation | Error result as today; no `todo_list` event, so the tracker's list and count are unchanged, and the call is not counted. |
| The tracker handler throws | Not expected: the handler is pure and synchronous. If it did, `wrapExternalHandler`'s existing failure path would block that one call with an error result naming plugin `nax-todo` (no change to the wrapper). |
| No list, or every item completed | Calls are counted but no notice is produced. |

## Out of Scope

- ACP sessions: the plan list of an ACP agent (Claude Code, Codex) is maintained by that agent's own loop; nax does not add a notice there.
- `nax run` and chat subagents: the todo tool is off for them, so the tracker is never built.
- A config key for the threshold: `TODO_STALE_CALLS` is a constant (10); making it configurable waits for evidence it needs tuning.
- Resetting the count at turn boundaries: the count deliberately spans turns.
- The chat UI: a nudged tool result may show the notice in that tool's transcript card, as a spin-breaker nudge already does; no TUI change is made.
- US-002 only: a session opened with profile `none`, or with `allowedTools` that filter out `nax-todo__todo`, builds no tracker; no criterion opens one, since profile `none` has no `Read` tool to drive and `nax chat` sets no `allowedTools`.
- US-002 only: a throwing tracker handler — the handler is pure and synchronous, so no criterion injects a fault into it; the wrapper's existing block-on-failure behaviour is unchanged.
- Changing the spin breaker, rule delivery or any other `before_tool` handler's own text.

## Stories

### US-001: progress text in the todo tool result

Workdir: `packages/nax-agent`. No dependencies.

Add `todoProgressText(items)` to `todo-list.ts` following the rules in Design. Change the todo provider's success result to `Todo updated: ` plus that text (`Todo cleared.` for an empty list is unchanged). Add the line `The user sees this list update live as you work.` to the provider's instructions after "Mark an item completed as soon as it is done.". Record the change under a new `## [Unreleased]` section in `CHANGELOG.md`.

### US-002: stale-list notice and joined nudges

Workdir: `packages/nax-agent`. Depends on US-001.

Change `dispatchBeforeTool` to join every nudge text in handler order with `"\n\n"`. Add `todo-staleness.ts` with `TODO_STALE_CALLS`, `createTodoStalenessTracker` and `todoStaleNotice` as described in Design. In `openNative`, when `raw.todo === true` and the profile is not `none`, create the tracker (seeded from the resumed document when resuming), feed it every body the todo provider emits, and append its entry after any host `loopHandlers` in `turnOpts()`. Record the notice and the nudge-join change under `## [Unreleased]` in `CHANGELOG.md`.

### Context Files

**US-001**
- `packages/nax-agent/src/tools/todo-provider.ts` — `createTodoProvider`, `INSTRUCTIONS`, the result text
- `packages/nax-agent/src/session/todo-list.ts` — `TodoItem`, `isSuccessText`, `todoListFromHistory`
- `packages/nax-agent/test/unit/tools/todo-provider.test.ts` — `open`/`callTodo`/`resultOf` harness

**US-002**
- `packages/nax-agent/src/native/session/loop-events/registry.ts` — `dispatchBeforeTool`
- `packages/nax-agent/src/native/session/loop-events/types.ts` — `LoopHandlerEntry`, `BeforeToolOutcome`
- `packages/nax-agent/src/session/native-backend.ts` — `resolveSessionProviders`, `openNative`, `turnOpts`
- `packages/nax-agent/src/session/todo-list.ts` — `todoProgressText` (added by US-001), `todoListFromHistory`
- `packages/nax-agent/test/unit/tools/todo-provider.test.ts` — scripted-provider harness for the native todo tool

### Creates

**US-002**
- `packages/nax-agent/src/tools/todo-staleness.ts`
- `packages/nax-agent/test/unit/tools/todo-staleness.test.ts`

### Modifies

**US-001**
- `packages/nax-agent/test/unit/session/todo-list.test.ts` — add the `todoProgressText` cases here (the module's existing test file, 75 lines); no existing assertion changes.
- `packages/nax-agent/test/unit/tools/todo-provider.test.ts` — tests "AC-7: read profile runs with no approval event" and "AC-8: summary text and non-error" assert the result content is exactly "Todo updated: 1/3 completed." for the list [a completed, b in_progress, c pending]; the result now names the in-progress and next items, so both assertions become 'Todo updated: 1/3 completed. In progress: "b". Next: "c".' 
- `packages/nax-agent/CHANGELOG.md` — create a `## [Unreleased]` section above `## [0.96.2] - 2026-12-08` and record that the todo tool's result now names the in-progress and next items.

**US-002**
- `packages/nax-agent/test/unit/native/session/loop-events.test.ts` — add the nudge-join case beside "AC8: before_tool nudge carries the handler text on the outcome"; no existing assertion changes.
- `packages/nax-agent/CHANGELOG.md` — under `## [Unreleased]` (created by US-001), record the stale-list notice for native sessions with `todo: true` and that several `before_tool` nudges on one call are now joined instead of the last one winning.

### Seams

- US-002 calls `todoProgressText` (US-001) from `todoStaleNotice`; the US-002 criterion on `todoStaleNotice` pins the notice text, which includes that output.
- `createTodoStalenessTracker` is internal to nax-agent (not exported from `.` or `./internal`); its consumer is `openNative`, and the US-002 session criteria exercise it through `createAgentSession` over `nativeBackend` with a scripted model, the outermost entry point an embedding host reaches.

## Acceptance Criteria

### US-001

1. [unit] `todoProgressText([{ text: "a", status: "completed" }, { text: "b", status: "in_progress" }, { text: "c", status: "pending" }])` returns `1/3 completed. In progress: "b". Next: "c".`
2. [unit] `todoProgressText([{ text: "a", status: "pending" }, { text: "b", status: "pending" }])` returns `0/2 completed. Next: "a".`
3. [unit] `todoProgressText([{ text: "a", status: "completed" }, { text: "b", status: "completed" }])` returns `2/2 completed.`
4. [unit] `todoProgressText([{ text: "a", status: "pending" }, { text: "b", status: "in_progress" }])` returns `0/2 completed. In progress: "b". Next: "a".` (the next item is the first pending item in list order).
5. [unit] In a native session opened with `todo: true`, a `nax-todo__todo` call with items `[a completed, b in_progress, c pending]` returns a non-error tool result whose content is `Todo updated: 1/3 completed. In progress: "b". Next: "c".`
6. [unit] In a native session opened with `todo: true`, a `nax-todo__todo` call with `items: []` still returns the content `Todo cleared.`
7. [unit] In a native session opened with `todo: true`, the system prompt sent to the model contains `The user sees this list update live as you work.`
8. [unit] (Regression guard: holds today and must keep holding with the new result text.) `resumeAgentSession` over a stored transcript whose newest todo call has items `[a completed, b in_progress]` and a stored result of `Todo updated: 1/2 completed. In progress: "b".` returns those two items from `todos()`.

### US-002

1. [unit] Dispatching `before_tool` on a loop-event registry with two handlers that return `{ kind: "nudge", text: "first" }` and `{ kind: "nudge", text: "second" }`, in that order, returns `{ kind: "nudge", text: "first\n\nsecond" }`.
2. [unit] `todoStaleNotice([{ text: "a", status: "completed" }, { text: "b", status: "in_progress" }, { text: "c", status: "pending" }], 10)` returns `[todo] The todo list has not changed in the last 10 tool calls: 1/3 completed. In progress: "b". Next: "c". If an item is done, update the list with the todo tool.`
3. [unit] In a native session opened with `todo: true` and a scripted model that makes one successful `nax-todo__todo` call with items `[a in_progress, b pending]` followed by ten `Read` calls, each on a different existing file in the workdir, the tool result of the tenth `Read` starts with `[todo] The todo list has not changed in the last 10 tool calls:` and still contains the file's content.
4. [unit] In a native session opened with `todo: true` and a scripted model that makes one successful `nax-todo__todo` call with items `[a in_progress, b pending]` followed by ten `Read` calls, each on a different existing file in the workdir, none of the tool results of the first nine `Read` calls contains `[todo]`.
5. [unit] In a native session opened with `todo: true`, after a todo call with an open list followed by twenty `Read` calls (each on a different file in the workdir), the results of the tenth and twentieth `Read` calls start with `[todo]` and the results of the eleventh to nineteenth do not contain `[todo]`.
6. [unit] In a native session opened with `todo: true`, a todo call with an open list, then five `Read` calls (each on a different file in the workdir), then a second successful todo call with an open list, then nine `Read` calls (each on a different file in the workdir) produces no tool result containing `[todo]`.
7. [unit] In a native session opened with `todo: true`, a todo call with an open list, then five `Read` calls (each on a different file in the workdir), then a `nax-todo__todo` call rejected by validation (two `in_progress` items), then five `Read` calls (each on a different file in the workdir) produces a tenth `Read` result that starts with `[todo]`.
8. [unit] In a native session opened with `todo: true`, a todo call whose items are all `completed`, followed by twelve `Read` calls (each on a different file in the workdir), produces no tool result containing `[todo]`.
9. [unit] In a native session opened with `todo: true` that makes no todo call, twelve `Read` calls (each on a different file in the workdir) produce no tool result containing `[todo]`.
10. [unit] In a native session opened with `todo: true`, a todo call with an open list and six `Read` calls (each on a different file in the workdir) in one turn, followed by a second turn with four `Read` calls (each on a different file in the workdir), produces a fourth `Read` result in the second turn that starts with `[todo]`.
11. [unit] A native session opened with `todo: true` by `resumeAgentSession` over a stored transcript whose newest successful todo call has an open list, whose next turn makes ten `Read` calls (each on a different file in the workdir), produces a tenth `Read` result that starts with `[todo]`.
12. [unit] A native session opened with `todo: true` and a host `loopHandlers` entry for `before_tool` that records every call it sees still invokes that host handler for each `Read` call (each on a different file in the workdir).
13. [unit] In a native session opened without the `todo` option, a host `before_tool` entry passed in `loopHandlers` is invoked for a `Read` call on a file in the workdir and no tool result contains `[todo]`.
14. [unit] In a native session opened with `todo: true` and a host `loopHandlers` entry for `before_tool` that returns `{ kind: "nudge", text: "host-note" }` on every call, a todo call with an open list followed by ten `Read` calls (each on a different file in the workdir) produces a tenth `Read` result that starts with `host-note`, followed by a blank line, followed by `[todo] The todo list has not changed in the last 10 tool calls:`.
