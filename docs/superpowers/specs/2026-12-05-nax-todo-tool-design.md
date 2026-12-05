# nax todo tool: a visible checklist for agent sessions

Status: APPROVED 2026-12-05.

## 1. Intent

Give the nax agent a working checklist, the way Claude Code has TodoWrite and
Codex has `update_plan`. On a multi-step task the agent writes its steps, marks
one in progress, and ticks them off; the person watching sees where it is.

Why: so `nax chat` works well on longer tasks. The agent keeps itself on track,
and the user can follow progress without reading every tool card. Embedding
hosts that run `@nathapp/nax-agent` sessions should be able to use the same
tool and show the same list; that is a bonus, not a requirement of this work.

### Naming

"Plan" already means `nax plan` and the PRD. This feature is **todo**
everywhere: tool `todo`, turn event `todo_list`, chat panel `Todo`. ACP's
protocol update type `plan` keeps its name only inside the ACP adapter, which
maps it to `todo_list`.

## 2. Goals, non-goals, anti-goals

Goals
- A built-in `todo` tool for native sessions, turned on by the host.
- One turn event, `todo_list`, that carries the current list, fed by the native
  tool AND by ACP `plan` updates (Claude Code and Codex already send them; nax
  counts them only as a work receipt (`RECEIPT_KINDS`,
  `packages/nax-agent-acp/src/client/events.ts:126`) and `route()` drops them
  in its `default` branch).
- `nax chat` shows the latest list pinned above the input and survives resume.
- Public API so an embedding host can turn the tool on and read the current
  list after a resume.

Non-goals
- Plan mode (a read-only planning phase before edits). Separate item.
- Showing the list in any embedding host's own UI (their change, later).
- `nax run` story sessions: not turned on there (nobody watches a headless
  run; it would cost tokens for nothing).
- Subagents: the tool is attached to the parent chat session only.
- Persisting the list anywhere new.

Anti-goals (a failure even if it works)
- The agent is pushed to make a list for every small question. The tool's
  instructions say: use it for work with three or more steps, skip it otherwise.
- The panel steals rows from the transcript when there is nothing to show, or
  hides an ask card, picker or input.
- The tool ever asks for approval. It changes nothing in the workspace.

## 3. Approaches

- **A. Built into `@nathapp/nax-agent`, one shared `todo_list` event (PICKED by
  the user 2026-12-05).** Native and ACP agents feed the same event; nax chat
  renders it; embedding hosts get the tool with no nax change.
- B. Chat-only provider in `packages/nax`, like `nax-tasks`. Smallest, but
  embedders get nothing and ACP agents' plans stay invisible. Not picked.

## 4. Design

### 4.1 The tool (nax-agent)

A static tool provider, id `nax-todo`, one tool `todo`, so the model sees
`nax-todo__todo`. It lives in nax-agent and is NOT exported as a provider.
The host turns it on with a native backend option, `todo: true` (default off).
The session builds the provider itself and hands it a sink into its own event
emitter, so a successful call can emit `todo_list` without widening
`ToolRunContext` and without the loop special-casing a tool name (calls made
after the builder check, see section 7).

Input: the whole list, every call (as TodoWrite and `update_plan` do). No
add/update/remove operations: a full replace cannot drift out of step.

```json
{
  "items": [
    { "text": "Read the failing test", "status": "completed" },
    { "text": "Fix the parser edge case", "status": "in_progress" },
    { "text": "Run the scoped tests", "status": "pending" }
  ]
}
```

- `status`: `pending | in_progress | completed`.
- Limits: 1-30 items; `text` 1-200 chars after trim, single line (newlines
  collapsed to spaces). At most one `in_progress` item.
- An empty `items` array clears the list.
- Invalid input returns an error result naming the rule broken; the list is
  unchanged and no event is sent.
- Result text is short: `Todo updated: 1/3 completed.` The list is not echoed
  back (the model just wrote it).
- Never asks for approval in any profile (`none|read|review|ask|full`): it is a
  static tool that touches no file, process or network. Allowed in `read`.
- `instructions()`: when to use it (3+ steps, or the user gave a list), keep
  exactly one item in progress while working, mark items completed as soon as
  they are done, do not use it for one-step answers.

### 4.2 The event

New `TurnEvent` variant in `packages/nax-agent/src/session/turn-event.ts`:

```ts
{ readonly type: "todo_list"; readonly source: "tool" | "acp";
  readonly items: readonly { text: string; status: "pending" | "in_progress" | "completed" }[] }
```

- The variant is added to BOTH unions: `TurnEvent` (internal stream) and the
  public `SessionEventBody` (`agent-session-types.ts`, what hosts and the chat
  consume), with the facade mapping and the public API snapshot updated.
- Native: sent after a successful `todo` call, in addition to the normal
  `tool_call` / `tool_result` events.
- ACP: `route()` in `nax-agent-acp/src/client/events.ts` gains a `plan` case;
  each update becomes one `todo_list` with `source: "acp"`. One shared
  normaliser serves both sources: strict for the native tool (refuses), lenient
  for ACP (the agent is not ours to correct): items past 30 are cut, text is
  trimmed/truncated to 200 chars, `priority` is dropped, and more than one
  `in_progress` item is passed through as sent. `plan` stays in the receipt
  allowlist.
- The event is always the whole current list; consumers replace, never merge.

### 4.3 Rebuild after resume

A native session with `todo: true` rebuilds its list when it resumes, by
scanning its own stored messages backwards for the last successful
`nax-todo__todo` call (the stored call input is the full input the model sent;
the builder confirms this against the session store and stops if inputs are
capped). It exposes the current list on the public session as `todos()`
(`undefined` when none), so a host reads it after open instead of parsing
history. Nothing new is stored. ACP sessions start with no list after resume
until the agent sends a new `plan`.

### 4.4 nax chat

- Turned on: the chat composition root passes `todo: true` for the parent
  native session only (never subagent sessions); `nax-todo` joins the reserved provider ids in
  `chat-mcp.ts` so an MCP server cannot shadow it.
- State: chat keeps the latest `todo_list` per conversation, seeded from
  `session.todos()` on open/resume. The list stays across turns until it is
  replaced, cleared by the agent (empty `items`), or cleared by the host on
  `/clear`, conversation switch, or agent switch. A cancelled or failed turn
  leaves it as it is.
- Panel: drawn between the transcript and the bottom region, only while a list
  exists:

  ```
  Todo 2/4
   ✓ Read the failing test
   ✓ Fix the parser edge case
   ▸ Run the scoped tests
   ○ Update the changelog
  ```

  - Rows come out of the transcript's budget, never the bottom region's.
  - Capped at 6 rows including the header; when the list is longer, show the
    first `in_progress` item with its neighbours and a `… N more` row (with no
    item in progress, the first not-completed item).
  - When every item is completed, the panel collapses to one row
    (`Todo 4/4 done`) and is removed when the next user turn starts.
  - Short terminal: there is no transcript minimum today; this work adds one
    (5 rows) in the frame layout. If the full panel would leave fewer, it
    collapses to the header row; if even that would, it is not drawn.
- Transcript: a `nax-todo__todo` call draws as a one-line card
  (`Todo · 2/4`), not the generic `key: value` result view.

## 5. Constraints

- `@nathapp/nax-agent` public API changes go through the API snapshot and the
  CHANGELOG `[Unreleased]` section.
- TUI layout files are near the source line cap; new layout code goes in its
  own module (e.g. `layout-todo.ts`), not into `chat-status.ts` or `layout.ts`.
- No new config keys. The host decides by adding the provider.

## 6. Left to the builder

- Exact module split inside nax-agent and the TUI.
- Glyphs for the three statuses on non-UTF-8 terminals (follow existing
  fallbacks).
- Wording of the tool description and instructions within the rules above.

## 7. Calls made after the builder check (correctable)

1. Turned on by a native backend option `todo: true`, not an exported
   provider; the session wires the emit sink (keeps `ToolRunContext` and the
   loop unchanged).
2. `todo_list` is added to both `TurnEvent` and public `SessionEventBody`.
3. Resume: the session rebuilds from its own history and exposes `todos()`;
   no public history-parsing helper.
4. One normaliser, strict for native, lenient for ACP (multiple in-progress
   passed through; the panel focuses the first).
5. The list persists across turns; cleared only by the agent, `/clear`,
   conversation switch or agent switch; a cancelled turn changes nothing.
6. New 5-row transcript minimum in the frame layout governs panel collapse.

