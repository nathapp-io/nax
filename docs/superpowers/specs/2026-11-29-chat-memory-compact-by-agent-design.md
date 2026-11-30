# Chat memory compaction through the agent - design

Date: 2026-11-29. Status: DRAFT (awaiting user approval). Supersedes parts of
`2026-11-25-memory-compaction-design.md` (#3044): §6.5 (the chat card) and §6.6 (save when full).

## 1. Intent

Today `nax chat` interrupts the conversation with its own "Compact now?" card the moment a save
pushes project memory past the threshold (`packages/nax/src/chat/memory-compact-offer.ts`). The
agent never knows. The user finds this unfriendly, and it gives no way to compact with a different
model: the only path is `memory.compact.model` from config.

The user wants:

- nax tells the **agent** that memory is nearly full; the **agent** raises it with the user at a
  sensible moment and asks whether to compact.
- **No compaction ever happens without the user's explicit approval** (emphasised by the user).
- The user can name a model for the compaction; in chat, with no model named, it runs on the
  **chat session's current model** (not `memory.compact.model`).
- The user can also start it themselves with a `/memory compact [model]` slash command.
- Memory is **never refused for being full**: a save always succeeds; compaction only frees room.

## 2. Goals, non-goals, anti-goals

Goals
- G1 Remove the nax-owned compaction card from chat.
- G2 The agent learns when memory is nearly full / past its cap, through what it already reads.
- G3 A chat-only agent tool that runs the existing compaction (plan, validate, archive, `nax memory
  undo`), gated by a host-owned approval card in **every** chat mode.
- G4 `/memory compact [model]` in chat.
- G5 `nax memory compact --model <model>` on the CLI.
- G6 Saves never fail with `MEMORY_FULL`, in any front end.

Non-goals
- Changing the compaction algorithm, the plan prompt, archive/retention or `nax memory undo`.
- `/memory undo` in chat (the CLI has it; can be a follow-up).
- `nax run` compacting. It still never compacts.

Anti-goals (a failure even if it works)
- Any path where a compaction runs without the user's explicit yes, including chat `full` mode and
  an agent that calls the tool unprompted.
- An agent that nags: the notice repeating on every save, or re-raising after the user said no.
- nax asking the user directly about compaction (the thing being removed).

## 3. Constraints

- nax repo is public: no private project names in examples.
- File caps: 600 lines source, 800 test. Near the cap today: `chat/chat-host.ts` (600 cap),
  `cli/chat.ts` 507, `chat/open-chat-session.ts` 498, `memory/tool-provider.ts` 402,
  `tui/chat/slash-commands.ts` 397.
- Prompt text (tool descriptions/instructions) lives in `src/prompts/builders/`
  (`buildMemoryToolInstructions` already exists).
- Model calls go through `callOp`; one runtime via `createRuntime` (already how
  `compactProjectMemory` works, `memory/compact-project.ts:104-126`).

## 4. Approaches considered

- **A. Chat-only compact tool + full-memory notice on the save result.** Agent learns at the save
  that made it worse; tool runs the existing pipeline; host card approves. Picked (with B).
- **B. `/memory compact [model]` slash command.** User-initiated, no agent involvement. Picked
  alongside A: the user wants both.
- C. Agent compacts by hand with its get/save/forget tools. Rejected: no checked plan, no archive,
  no undo; one bad merge loses notes.

User ruling 11-29: **A + B**, and A must emphasise "no compaction without explicit user approval".

## 5. Design

### 5.1 Saves never refused (G6)

Remove the `MEMORY_FULL` refusal added by #3044 §6.6:
- nax-agent `memory/operations.ts` (`indexFull`, and the guard that refuses a new slug when the
  rendered index would have `omitted > 0`), and the `operations-support.ts` hook that answers it.
- nax `memory/tool-provider.ts` `MEMORY_FULL` mapping and `FULL_HINT`.
- nax `memory/run-memory.ts` `refusedFull` counter and its summary line.

Past the cap the index already degrades safely: `index-render.ts` drops entries and appends
"- N more entries not shown; use the memory tool to search." The notes stay stored, readable and
searchable. This is the accepted behaviour once full.

The `MEMORY_FULL` error code: builder decides whether to delete it or leave it unused (check the
nax-agent public API snapshot `api/nax-agent.api.txt`).

### 5.2 Telling the agent (G2)

Chat sessions only. When a **save** succeeds and the rendered project index afterwards is nearly
full (`memoryNearlyFull`, i.e. fill >= `memory.compact.threshold` or `omitted > 0`), the save's
tool result carries one extra line, e.g.:

- below cap: `[memory] project memory is 85% full (115 notes). Offer the user a compaction at a
  natural pause; do not compact without their explicit approval.`
- past cap: `[memory] project memory is past its cap: 7 notes are no longer listed in the index.
  ...same advice...`

Start of chat: if memory is already nearly full when the session opens, the agent is told once on
its first turn (mechanism left to the builder: memory instructions block or a first-turn note).

Anti-nag rule (my call): the notice appears **at most once per level per session** (once for
"nearly full", once more if it later goes past the cap). After the user declines a compaction in
this session (5.3), no further notices that session. A successful compaction resets the levels.

`nax run` gets no notice (it has no compact tool); its run summary keeps the existing "Memory for
<project> is N% full; run `nax memory compact`." line.

### 5.3 The compact tool (G3)

`nax-memory__compact`, registered **only in `nax chat`** sessions (never in `nax run`, bot, or
subagent sessions - builder confirms how subagents inherit chat tools and excludes it there).

Input: `{ model?: string }`.

Flow:
1. Resolve the model (5.5). Unknown model -> error result naming the problem; nothing shown.
2. **Host-owned approval card, in every chat mode including `full`**, through
   `ChatAskController.requestHostChoice` (precedent: billed job launches, `chat/jobs/jobs-launch.ts`
   "Approval is host-owned"). Card text: `Compact memory for <project> (85% full, 115 notes) with
   <model>?` Choices `Compact` / `Cancel`, fallback `Cancel` (an unanswered card never spends a
   model call). This card is the explicit approval; nothing else counts.
3. On `Cancel`: tool result says the user declined, and not to offer again this session unless the
   user raises it. Sets the session's declined flag (5.2).
4. On `Compact`: call `compactProjectMemory` with `confirm: async () => true` (the card already
   confirmed) and the resolved model. The tool result carries the outcome in the same words
   `nax memory compact` prints: applied -> retired/merged counts, fill before -> after, and
   `Undo: nax memory undo <id>`; every other outcome (`nothing-to-compact`, `invalid`,
   `unparseable`, `unsupported`) -> one line naming it. A throw -> error result, the chat carries on.

Tool description and memory instructions (prompt builder) state plainly: never call this tool
unless the user has agreed to a compaction in this conversation; tell the user why first; calling
it shows the user an approval card. The card is the hard gate; the wording is the soft one.

Concurrency: one compaction at a time per session; a second call while one runs returns "already
running".

### 5.4 `/memory compact [model]` (G4)

Extends `memoryCommand` (`tui/chat/slash-commands.ts:237`), usage becomes
`/memory [sync | compact [model]]`. The user typed it, so it **is** the explicit approval: no card.
Same model resolution (5.5) and same pipeline; the result line is shown to the user (`show`).
My call: it does not insert anything into the agent's conversation; the agent sees the effect next
time it reads memory.

### 5.5 Model resolution

| Caller | Model named | No model named |
|---|---|---|
| chat tool | that model | chat session's current model (incl. one switched to via `/model`) |
| `/memory compact` | that model | chat session's current model |
| `nax memory compact` CLI | `--model <m>` | `memory.compact.model` (unchanged) |

`compactProjectMemory` gains an optional model override that replaces `memory.compact.model` for
both the plan call and the archive's recorded `model` string. "Session's current model" means the
same agent + model the chat is using now, as `ChatHost` reports it. A named model is accepted in
the forms the `/model` picker and config accept; builder decides the exact parsing by reusing the
existing resolver, not a new one.

### 5.6 Removed

- `chat/memory-compact-offer.ts`, its export in `chat/index.ts`, its wiring in `cli/chat.ts`
  (`createMemoryCompactOffer`, `observe`, `attach`, start-up `check`), and
  `test/unit/chat/memory-compact-offer.test.ts`.
- The `nax-memory-compact` card title stays only if 5.3's card reuses it (builder's call; the
  ask-card host-title test `ask-card-host-titles.test.ts` follows).

### 5.7 Unchanged

`memory.compact.threshold` (now drives the notice), `keepArchives`, archive/undo, koda/proposal
mode (`unsupported` outcome), `nax memory compact` behaviour without `--model`.

### 5.8 Settled after the builder check (my calls unless marked)

- **Construction order.** nax-memory is built in `cli/chat.ts:296` (`chatResources`) before the
  `ChatHost` exists, so `host.asks` and `host.current().model` are not available yet. The compact
  tool and the notice late-bind to the host, the way the old offer did with `attach`. Preferred
  seam: a new `ChatHost.compactMemory?(input: { model?: string; approve: boolean })` declared in
  `chat-host-types.ts` and implemented in a new file (not `chat-host.ts`, which is at its cap). Both
  the tool (`approve: true` means show the card) and `/memory compact` (`approve: false`, already
  approved) call it, so `config` and `repoRoot` stay inside the host.
- **`nax run` stays untouched.** `createMemoryToolProvider` is shared with `run-memory.ts:290`. The
  compact tool and notice come from a chat-side addition, never from the shared provider's default
  tool list. An ACP subagent filter keyed on the `nax-memory` provider id must not start exposing
  `compact` to subagents.
- **Session model -> compaction model.** `compactProjectMemory` gains both a model override and an
  agent override, because `buildCallContext` hard-codes `agentManager.getDefault()`. In chat, no
  model named means the session's current agent and model, run as one `callOp` on that agent (ops
  already run on ACP agents, e.g. `nax plan` on Claude Code). The effort suffix (`[high]`) is
  stripped: compaction is a one-shot plan call. The card and the archive show `<agent>/<model>`.
  If the session's agent cannot serve a one-shot op, the tool returns an error naming that and
  suggests naming a model. It never silently falls back to `memory.compact.model`.
- **Native and ACP chats both get it.** ACP chats reach tools through the `chatAcpTools` bridge.
  The spec verifies that a tool blocking on a host card works over that bridge, because billed job
  launches already do this. If it cannot, the spec says so and ACP chats get only the notice and
  `/memory compact`.
- **"Session" means the conversation.** The notice levels and the declined flag reset on `/clear`,
  resume and session switch, alongside `asks.reset()` at `chat-host.ts:335`. They live in host
  state, not in the provider closure.
- **The notice check wraps `save`,** as the old `observe` did. After a successful save it renders
  the index once and takes the note count from that index. `notes("project")` is read only when a
  notice is due. The save result is not delayed by an ask; the index read is the only added cost.
- **Koda.** "Never refused for being full" covers the nax-agent operations and the local mirror.
  A refusal the koda server makes itself (`koda-refusals.ts`) is koda's, and stays out of scope.
- **Card title.** Keep `nax-memory-compact` for the approval card. `ask-card-host-titles.test.ts`
  follows.
- **Interrupt while the card is open.** An aborted turn resolves the card to `Cancel` and returns
  "cancelled". It does **not** set the declined flag: an interrupt is not a "no".

## 6. Left to the builder

- Where the notice is attached (wrapping the chat's memory host/provider vs. a flag on the tool
  provider) and how the first-turn notice is delivered.
- How chat-only registration is done (a chat-side provider vs. an option on the memory provider).
- Whether the native and ACP chat paths both get the tool and notice (ACP chats reach memory
  through MCP; if one path cannot carry them, say so in the spec).
- Mapping the session's model to the compaction's `ConfiguredModel`.
- File splits needed to stay under the caps.

## 7. Calls I made (for the user to check)

1. Notice at most once per level per session; none after a decline; reset after a compaction.
2. Approval card in every chat mode, including `full`.
3. `/memory compact` needs no card (typing it is the approval).
4. `/memory undo` out of scope.
5. Saves past the cap succeed in every front end, including `nax run`.
6. On an ACP chat with no model named, compaction runs on that ACP agent and model. If the agent
   can't run it, the tool errors; it never silently falls back to `memory.compact.model`.
7. The notice and decline state reset on `/clear`, resume and session switch.
8. Interrupting the turn while the card is open cancels the compaction without counting as a
   decline.
