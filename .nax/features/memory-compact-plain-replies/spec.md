# SPEC: memory compaction with plain-text replies

## Summary

Memory compaction stops asking the model for JSON. The select call (`memoryCompactOp`) answers with one plain-text line per action, `RETIRE <slug> | <reason>` or `MERGE <slug>, <slug> -> <slug> | <description>`, and nax reads the reply one line at a time: a line it cannot use is skipped with its reason and the other lines still apply. The merge call (`memoryCompactMergeOp`) answers with the merged note's Markdown body as the whole reply, with no JSON wrapper. A select reply with no readable line keeps its text, so the CLI and the chat can show how the reply began and the chat can log it. The preview, the single approval, the archive, the apply and the undo are unchanged.

## Motivation

On 2026-12-03 a chat compaction on a local quantised model failed twice with `[memory] compaction did not apply: unparseable`. Both select calls finished normally (`stop`, not the output limit) after 29,614 and 22,758 output tokens. The reply text was not kept, so the exact fault could not be read back.

Running the current parsers against the slips a weak model makes showed three faults in the JSON contract:

1. One wrong entry sinks the whole reply. `readList` in `packages/nax/src/operations/memory-compact.ts` returns `null` for the whole list on the first malformed entry, so one retire without a `reason` among 200 makes the reply `unparseable`.
2. One JSON syntax slip (an unescaped quote in a reason, a missing comma) makes the outer object unreadable. The shared JSON parser then returns a nested fragment, which reads as an empty selection and is reported as "nothing to compact" (the parser fault itself is nax issue #3115 and is not fixed here).
3. The merge call asks for Markdown inside a JSON string. A body holding a `"` or a `\` that the model does not escape is refused, and so is a body the model writes as plain Markdown.

User ruling (2026-12-03): replace both JSON replies with plain text, read the select reply line by line, and keep an unreadable reply diagnosable.

## Design

### Approach

```
select call (one)            -> text lines: RETIRE ... | ...   MERGE ..., ... -> ... | ...   NONE
line reader                  -> selection (retire[], merge[]) + skipped lines (line number, text, reason)
skeleton validation          -> as today
merge call (one per group)   -> the reply text is the merged note body
per-merge validation         -> as today
preview -> confirm -> apply  -> as today, plus the skipped lines listed
```

Nothing in either reply needs escaping, so no character a note holds can make a reply unreadable.

### Select reply grammar

The reader works on the reply split into lines at `\n`, with a trailing `\r` removed from each line. For each line it first removes leading whitespace, one leading list marker (`-`, `*`, `+`, or digits followed by `.` or `)`) with the whitespace after it, and any leading `` ` `` or `*` characters. Then:

- A line that is exactly `NONE` (any letter case, an optional trailing `.`) is the model's statement that nothing should change. It has no effect when the reply also holds an action line.
- A line whose first word is `RETIRE` or `MERGE` in capitals is an **action line**. The same word in any other letter case makes an action line only when the line also holds a `|`, so a prose sentence that starts with "Merge" or "Retire" is not one. `*`, `` ` `` and `:` characters directly after the keyword are dropped.
- Every other line (prose, blank lines, code-fence lines) is ignored and is not reported.

An action line is split at its first `|`. The text after it is the reason (RETIRE) or the description (MERGE), trimmed; a later `|` belongs to that text. Slugs are trimmed and lose surrounding `` ` ``, `"` and `'` characters.

- `RETIRE <slug> | <reason>`: one slug.
- `MERGE <slug>, <slug>[, <slug>...] -> <slug> | <description>`: the sources are separated by commas, the target follows `->`. The merge's `into.type` is the type its sources share; the model does not state it.

An action line is **skipped**, with the first reason below that applies, and every other line is still read:

| Fault | Reason text |
|---|---|
| no `\|`, or nothing after it | `no reason after "\|"` (RETIRE), `no description after "\|"` (MERGE) |
| MERGE without `->`, or nothing after it | `no "->" target` |
| MERGE with fewer than two sources | `a merge needs at least 2 sources` |
| a RETIRE slug or MERGE source that is not a candidate | `"<slug>" is not a candidate note` |
| a MERGE source listed twice in the same line | `"<slug>" is named twice in this line` |
| a RETIRE slug or MERGE source an earlier accepted line already names | `"<slug>" is already named by an earlier line` |
| MERGE sources of more than one type | `the sources are of different types` |
| a MERGE target that fails `MEMORY_SLUG_RE` | `"<target>" is not a valid slug` |
| a MERGE target that an earlier accepted MERGE line already uses as its target | `"<target>" is already the target of an earlier line` |

Lines are read top to bottom, so "an earlier accepted line" is well defined: a skipped line names nothing. A MERGE target equal to one of its own sources is allowed, as today.

A skipped line is recorded as `{ line, text, reason }`: `line` is the 1-based line number in the reply, and `text` is the line as written, cut to `MEMORY_COMPACT_SKIPPED_TEXT_MAX` (160) characters.

The reader's result:

- No action line and no `NONE` line: `null`. The reply is `unparseable`.
- Otherwise a `MemoryCompactSelection`: the accepted retires and merges in reply order, and `skipped`.

### Integration

Symbols read, as they are today (verified 2026-12-03 on main `7bb79d682`):

- `validateMemoryCompactionPlan(plan, candidates, existingSlugs)` from `@nathapp/nax-agent/internal` (`packages/nax-agent/src/memory/compaction-plan.ts`). Unchanged. It still runs on the selection (skeleton) and on the final plan.
- `MEMORY_SLUG_RE` (`/^[a-z0-9][a-z0-9-]{0,63}$/`) and `MemoryNote` from `@nathapp/nax-agent`.
- `MemoryCompactInput.notes` (`packages/nax/src/prompts/builders/memory-compact-builder.ts`): the candidates, which `memoryCompactOp.parse` receives as its second argument.
- `markdownFence` (`packages/nax/src/utils/markdown-fence.ts`), `noteDataSection` (`memory-compact-builder.ts`).
- `oneLine` and the `logger: Pick<Logger, "warn">` input of the chat compaction factory (`packages/nax/src/chat/host-memory-compact.ts`); `collapse`, `refused`, `planLines`, `appliedLines` (`packages/nax/src/cli/memory-compact.ts`).
- `makeCompactProjectHarness`, `selectionOf` (`packages/nax/test/helpers/compact-project.ts`).

Symbols this feature changes. The baseline only locates the code. It is never the interface to implement.

- `MemoryCompactSelection` (`packages/nax/src/operations/memory-compact.ts`).
  - Baseline: `{ retire, merge }`.
  - Target: `{ retire, merge, skipped }`, with `readonly skipped: readonly MemoryCompactSkippedLine[]`. `retire` and `merge` keep their shapes.
- `MemoryCompactReply<T>` (same file).
  - Baseline: `{ kind: "reply"; value: T } | { kind: "truncated" } | { kind: "unparseable" }`.
  - Target: the `unparseable` arm becomes `{ readonly kind: "unparseable"; readonly reply?: string }`. `reply` is the reply text cut to `MEMORY_COMPACT_REPLY_KEEP_MAX` (4000) characters.
- `memoryCompactOp.parse` (same file).
  - Baseline: reads the reply with `parseMemoryCompactSelection`, a JSON reader.
  - Target: `reply?.stopReason === "length"` still answers `{ kind: "truncated" }` first. Otherwise it calls `readMemoryCompactSelectionLines(output, input.notes)`: a selection answers `{ kind: "reply", value }`, `null` answers `{ kind: "unparseable", reply: <output cut to 4000 characters> }`.
- `parseMemoryCompactSelection`, `readRetire`, `readSelectionMerge`, `readList` and the `tryParseLLMJson` import (same file): removed by US-002. Until then (US-001) `parseMemoryCompactSelection` stays and answers `skipped: []`. `packages/nax/src/operations/index.ts` stops exporting `parseMemoryCompactSelection` and exports `readMemoryCompactSelectionLines`, `MemoryCompactSkippedLine`, `MEMORY_COMPACT_SKIPPED_TEXT_MAX` and `MEMORY_COMPACT_REPLY_KEEP_MAX` from `./memory-compact-lines`.
- `buildMemoryCompactPrompt` (`packages/nax/src/prompts/builders/memory-compact-builder.ts`).
  - Target: the same sections in the same order. The reply section becomes:

    ```
    ## Reply
    Reply with plain text lines only, one action per line, and nothing else:
    RETIRE <listed slug> | <why it no longer matters>
    MERGE <listed slug>, <listed slug> -> <slug> | <one-line description of the merged note>
    Write NONE on a line by itself when no note should be retired or merged.
    Name a note in one action at most, and leave out a note that should stay as it is.
    A merge folds at least two listed sources of one type into one note. Do not write the merged body here: it is written in a later call, one merge at a time.
    ```

    The three naming lines keep their rules and stop using JSON paths: "Only listed slugs may be named on a RETIRE line or as the sources of a MERGE line: a slug the block does not hold is refused." and "The target after `->` may be a new slug that no other note holds, or the slug of one of its own sources: lowercase letters, digits and hyphens, starting with a letter or digit, at most 64 characters."
- `MemoryCompactPreview` and `MemoryCompactOutcome` (`packages/nax/src/memory/compact-project.ts`).
  - Target: `MemoryCompactPreview` gains `readonly skipped?: readonly MemoryCompactSkippedLine[]`. `planCompaction` always sets it (`[]` when no line was skipped); it is optional only so previews built before this feature stay valid. The outcome's `unparseable` arm becomes `{ readonly kind: "unparseable"; readonly reply?: string }`.
- `selectCompaction` (same file).
  - Target: an `unparseable` reply's `reply` is copied to the outcome; when the reply carries no `reply`, the outcome has no `reply` key (never an empty string). A selection with no retire and no merge answers `nothing-to-compact` only when `skipped` is empty; when `skipped` is not empty it answers `{ kind: "invalid", reasons }` with one reason per skipped line, `line <n>: <reason>`. The selection's `skipped` reaches the preview.
- `parseMemoryCompactMergeBody` (`packages/nax/src/operations/memory-compact-merge.ts`).
  - Baseline: reads `{"body": "<string>"}` with `tryParseLLMJson`.
  - Target: `(output: string) => string | null`, with no JSON read. The reply is trimmed. When the whole trimmed reply is one fenced block, the fence is removed: the first line is a run of three or more `` ` `` or `~` with an optional info word, the last line is a run of the same character at least as long with nothing else, and no line between them is such a closing run. The result is trimmed again; a blank result is `null`.
- `buildMemoryCompactMergePrompt` (`packages/nax/src/prompts/builders/memory-compact-merge-builder.ts`).
  - Target: the same sections. The reply section becomes:

    ```
    ## Reply
    Reply with the merged note's body as Markdown and nothing else: no JSON, no code fence around it, no heading that repeats the slug, no sentence before or after it.
    The body is the one note body that keeps what is still true in the source notes.
    ```
- `UNPARSEABLE_REASON` (`packages/nax/src/memory/compact-merges.ts`).
  - Baseline: `"the reply was not a note body"`.
  - Target: `"the reply was empty"`.

New symbols (`packages/nax/src/operations/memory-compact-lines.ts`):

```ts
export const MEMORY_COMPACT_SKIPPED_TEXT_MAX = 160;
export const MEMORY_COMPACT_REPLY_KEEP_MAX = 4000;

/** One action line of a select reply that was not used, and why. */
export interface MemoryCompactSkippedLine {
  readonly line: number; // 1-based line number in the reply
  readonly text: string; // the line as written, cut to MEMORY_COMPACT_SKIPPED_TEXT_MAX characters
  readonly reason: string;
}

/** Read a select reply line by line; `null` when it holds no action line and no NONE line. */
export function readMemoryCompactSelectionLines(
  output: string,
  candidates: readonly MemoryNote[],
): MemoryCompactSelection | null;
```

`memory-compact-lines.ts` imports the `MemoryCompactSelection` type from `./memory-compact` with `import type`, and `memory-compact.ts` imports the reader as a value, so there is no runtime import cycle.

### Surfaces

`<excerpt>` below is the outcome's `reply`, trimmed, with runs of whitespace collapsed to one space, cut to 200 characters, with `...` appended when it was cut.

CLI (`packages/nax/src/cli/memory-compact.ts`):
- `unparseable`: stderr `Error: the compaction model's reply held no RETIRE, MERGE or NONE line; nothing was changed`, then, when the outcome has a non-blank `reply`, the line `  reply began: <excerpt>`. Exit 1.
- The plan lines (dry run and confirmation) gain one line per skipped line, `  skipped line <n>: <text> - <reason>`, after the skipped-merge lines and before the `Notes:` line.
- An applied outcome whose preview has skipped lines gains the line `Skipped <n> unreadable line(s)`, after the `Skipped <n> merge(s)` line when there is one and otherwise immediately after the compacted line, before any `Still at N%` line.
- `--json` documents carry `reply` and `preview.skipped` through the existing `documentOf` spread.

Chat (`packages/nax/src/chat/host-memory-compact.ts`):
- `unparseable` with a non-blank `reply`: `[memory] compaction did not apply: the model's reply held no RETIRE, MERGE or NONE line (reply began: <excerpt>)`. Without one: the same line with no parenthesis.
- `unparseable` with a non-blank `reply` also logs once: `compact()` calls `input.logger.warn(STAGE, "memory compaction reply was unreadable", { reply })` before it returns the not-applied line, where `STAGE` is the module's existing constant and `reply` is the kept text, up to 4000 characters. `notAppliedLine` stays a pure function.
- Applied with skipped lines: the applied line carries `Skipped <n> unreadable line(s). ` after the skipped-merges sentence and before `Undo:`, so the undo stays last.

### Failure Handling

| Case | Behaviour |
|---|---|
| Select reply has no action line and no `NONE` line | outcome `unparseable` with `reply`, no merge call, nothing written |
| Select reply is `NONE` only | outcome `nothing-to-compact` |
| Some action lines are skipped, at least one is accepted | the accepted lines form the selection; the skipped lines are listed in the preview |
| Every action line is skipped | outcome `invalid`, one reason per skipped line (`line <n>: <reason>`), no merge call |
| Select reply stops at the output limit | outcome `truncated`, as today, whatever lines it holds |
| The accepted selection fails skeleton validation | outcome `invalid` with the validator's reasons, as today |
| A merge reply is blank after trimming and unwrapping | that merge dropped with `the reply was empty`, others continue |
| A merge reply is JSON or carries a sentence around the body | the text is taken as the body as written; the validator's body rules still apply |

## Out of Scope

- The nested-fragment fault in `packages/nax/src/utils/llm-json.ts` (nax issue #3115) is not fixed here; the compaction ops stop using that module.
- No retry is added to either compaction op: a select reply with no readable line still ends the compaction.
- No constrained decoding, response format or tool call is used for either reply.
- The select call still receives every candidate's full body, and nothing limits how long a select reply may be.
- A merge reply that is JSON, or that carries a sentence before or after the body, is not detected: the reply text is the body.
- A skipped line is not retried and the model is not asked to correct it.
- A MERGE target equal to the slug of an existing note that is not one of its own sources is not skipped per line: skeleton validation refuses it and the outcome is `invalid` for the whole selection, as today.
- `validateMemoryCompactionPlan`, `applyMemoryCompaction`, the archive, `nax memory undo` and the candidate rules are unchanged.
- The chat approval card's text and the `nax-memory-compact__compact` tool's schema and instructions are unchanged.
- The CLI writes no log record for an unreadable reply; it prints the excerpt, and `--json` carries the kept text.

## Stories

### US-001: A line reader for the select reply

Workdir: `packages/nax`. No dependencies.

Additive, so that every caller still typechecks: add `readMemoryCompactSelectionLines`, `MemoryCompactSkippedLine` and the two constants in the new `operations/memory-compact-lines.ts`, exported from the `@/operations` barrel. `MemoryCompactSelection` gains `skipped`. `memoryCompactOp` and the JSON reader `parseMemoryCompactSelection` stay in use in this story; `parseMemoryCompactSelection` answers `skipped: []`.

### US-002: Compaction reads the select reply as lines

Workdir: `packages/nax`. Depends on US-001.

`memoryCompactOp.parse` reads the reply with `readMemoryCompactSelectionLines` and keeps an unreadable reply's text. `parseMemoryCompactSelection` and its helpers are removed from `operations/memory-compact.ts` and from the operations barrel. `buildMemoryCompactPrompt` asks for the line format. `compactProjectMemory` carries `skipped` to the preview and `reply` to the `unparseable` outcome, and answers `invalid` when every action line was skipped. The CLI and chat text is unchanged in this story.

Verification note: the removal of `parseMemoryCompactSelection` is verified by `bun run typecheck` in `packages/nax`.

### US-003: The merge reply is the note body

Workdir: `packages/nax`. No dependencies.

`parseMemoryCompactMergeBody` takes the reply text as the body, removing one whole-reply code fence. `buildMemoryCompactMergePrompt` asks for the body alone. The dropped-merge reason for a blank reply becomes `the reply was empty`. The header comment of `operations/memory-compact-merge.ts`, which speaks of a JSON repair, is rewritten for the plain-text reply.

### US-004: CLI and chat report skipped lines and an unreadable reply

Workdir: `packages/nax`. Depends on US-002.

`nax memory compact` and the chat compact tool print the lines in "Surfaces" above, and the chat logs the kept reply once.

### Context Files

**US-001**
- `packages/nax/src/operations/memory-compact.ts` — `MemoryCompactSelection`, `parseMemoryCompactSelection`
- `packages/nax/src/operations/index.ts` — the operations barrel
- `packages/nax-agent/src/memory/types.ts` — `MemoryNote`, `MEMORY_SLUG_RE`

**US-002**
- `packages/nax/src/operations/memory-compact.ts` — `memoryCompactOp`, `MemoryCompactReply`, `parseMemoryCompactSelection`
- `packages/nax/src/operations/memory-compact-lines.ts` — `readMemoryCompactSelectionLines` (created by US-001)
- `packages/nax/src/prompts/builders/memory-compact-builder.ts` — `buildMemoryCompactPrompt`, `NAMING_LINES`, `REPLY_SECTION`
- `packages/nax/src/memory/compact-project.ts` — `selectCompaction`, `planCompaction`, `MemoryCompactPreview`, `MemoryCompactOutcome`
- `packages/nax/test/helpers/compact-project.ts` — `makeCompactProjectHarness`, `selectionOf`, `COMPACT_PREVIEW`, `COMPACT_CANDIDATES`

**US-003**
- `packages/nax/src/operations/memory-compact-merge.ts` — `parseMemoryCompactMergeBody`, `memoryCompactMergeOp`
- `packages/nax/src/prompts/builders/memory-compact-merge-builder.ts` — `buildMemoryCompactMergePrompt`, `REPLY_SECTION`
- `packages/nax/src/memory/compact-merges.ts` — `UNPARSEABLE_REASON`, `writeMerge`

**US-004**
- `packages/nax/src/cli/memory-compact.ts` — `textReport`, `planLines`, `appliedLines`, `collapse`, `UNPARSEABLE_LINE`
- `packages/nax/src/chat/host-memory-compact.ts` — `compact`, `notAppliedLine`, `appliedLine`, `oneLine`, `STAGE`, the factory's `logger`
- `packages/nax/src/memory/compact-project.ts` — `MemoryCompactOutcome`, `MemoryCompactPreview` (`reply` and `skipped` added by US-002)
- `packages/nax/test/unit/cli/memory-compact-dropped.test.ts` — the harness the new CLI test file follows
- `packages/nax/test/unit/chat/host-memory-compact-dropped.test.ts` — the fixture the new chat test file follows

### Creates

**US-001**
- `packages/nax/src/operations/memory-compact-lines.ts` — `readMemoryCompactSelectionLines`, `MemoryCompactSkippedLine`, `MEMORY_COMPACT_SKIPPED_TEXT_MAX`, `MEMORY_COMPACT_REPLY_KEEP_MAX`
- `packages/nax/test/unit/operations/memory-compact-lines.test.ts` — the line reader ACs

**US-002**
- `packages/nax/test/unit/memory/compact-skipped-lines.test.ts` — the US-002 `compactProjectMemory` ACs

**US-004**
- `packages/nax/test/unit/cli/memory-compact-skipped.test.ts` — the US-004 CLI ACs; `memory-compact.test.ts` is at 691 lines
- `packages/nax/test/unit/chat/host-memory-compact-skipped.test.ts` — the US-004 chat ACs; `host-memory-compact.test.ts` is at 707 lines

### Modifies

**US-001**
- `packages/nax/test/unit/operations/memory-compact.test.ts` — its `parseMemoryCompactSelection` case "US-003 AC-1" expects exactly `{ retire, merge }`; `MemoryCompactSelection` now carries `skipped`, so the expected value gains `skipped: []`. Its `memoryCompactOp.parse` case "AC-2: parse answers the selection when the stop reason is stop" expects `value` to equal the parsed JSON selection exactly; it now expects that selection with `skipped: []` added. Its barrel case additionally asserts `readMemoryCompactSelectionLines` is exported. The other cases stay as they are in US-001.
- `packages/nax/test/helpers/compact-project.ts` — `selectionOf` builds a `MemoryCompactSelection` without `skipped`; the type now requires it, so `selectionOf` returns `skipped: []`.

**US-002**
- `packages/nax/test/unit/operations/memory-compact.test.ts` — its `parseMemoryCompactSelection` cases feed JSON text and its barrel case asserts `parseMemoryCompactSelection` is exported; that function is removed, so those cases are deleted and the barrel case asserts only `memoryCompactOp` and `readMemoryCompactSelectionLines`. Its `memoryCompactOp.parse` cases feed a JSON selection and expect `{ kind: "unparseable" }` for `"I cannot help"`; they now feed `RETIRE`/`MERGE` lines with the candidates in `input.notes`. Its case "AC-3" expects `{ kind: "unparseable" }` for both `"I cannot help"` and the JSON text `{"retire":"everything"}`; each now answers `{ kind: "unparseable", reply: <that same text> }`.
- `packages/nax/test/unit/prompts/builders/memory-compact-builder.test.ts` — three cases pin the JSON contract. "AC-10" expects `one JSON object` and the `"retire": [` / `"merge": [` keys; it now expects the `RETIRE`, `MERGE` and `NONE` line formats. "US-004 AC-4" expects the JSON `"into": { "slug": ... }` line in the reply section; it now expects the reply section to hold the sentence `Do not write the merged body here`, and still expects every candidate body in the prompt. "AC-11" expects the wording ``Only listed slugs may be named in `retire[].slug` or `merge[].from` `` and `` `merge[].into.slug` may be a new slug ``; it now expects `Only listed slugs may be named on a RETIRE line or as the sources of a MERGE line` and ``The target after `->` may be a new slug``.
- `packages/nax/test/helpers/compact-project.ts` — `COMPACT_PREVIEW` has no `skipped` key, and `planCompaction` now always sets `skipped`; `COMPACT_PREVIEW` gains `skipped: []`, so the existing unit and integration cases that compare a whole preview with `COMPACT_PREVIEW` by exact equality stay unchanged.
- `packages/nax/test/integration/memory/compact-project.test.ts` — the US-002 integration AC is added beside its existing real-`callOp` case, reusing that case's host, store and scripted agent manager setup; the existing cases stay as they are, because a reply with `stopReason: "length"` still answers `truncated` whatever its text holds.

**US-003**
- `packages/nax/test/unit/operations/memory-compact-merge.test.ts` — its cases feed `{"body": "..."}` JSON and expect `"nope"` to be `unparseable`; the reply text is now the body, so `parseMemoryCompactMergeBody("nope")` is `"nope"` and only a blank reply is `null`.
- `packages/nax/test/unit/prompts/builders/memory-compact-merge-builder.test.ts` — its "AC-13" case expects the prompt to hold `{"body": "<Markdown>"}`; that assertion is replaced by one expecting the reply section's sentence `Reply with the merged note's body as Markdown and nothing else`, and the case's other assertions stay as they are.
- `packages/nax/test/unit/memory/compact-merges.test.ts` — its dropped-merge case for an `unparseable` merge reply expects the reason `the reply was not a note body`; the reason is now `the reply was empty`.

**US-004**
- `packages/nax/test/unit/cli/memory-compact.test.ts` — its case "AC-14: an unusable reply is an error on stderr and exit 1" expects stderr `Error: the compaction model returned no usable plan; nothing was changed`; the line is now `Error: the compaction model's reply held no RETIRE, MERGE or NONE line; nothing was changed`.
- `packages/nax/test/unit/chat/host-memory-compact.test.ts` — its AC-37 table expects an `unparseable` outcome to report `[memory] compaction did not apply: unparseable`; that row now expects `[memory] compaction did not apply: the model's reply held no RETIRE, MERGE or NONE line`, and the other rows stay as they are.

### Seams

- US-001 -> US-002: `memoryCompactOp.parse` calls `readMemoryCompactSelectionLines(output, input.notes)`; US-002's op ACs drive `memoryCompactOp.parse` with line text and assert the selection it answers.
- US-002 -> US-004: the CLI and the chat read `preview.skipped` and the `unparseable` outcome's `reply`, which `compactProjectMemory` sets.

## Acceptance Criteria

In the US-001 ACs, the candidates are project notes `a`, `b`, `c` and a reference note `r`.

### US-001

- [unit] `readMemoryCompactSelectionLines("RETIRE a | shipped in v2\nMERGE b, c -> bc | one line", candidates)` returns `{ retire: [{ slug: "a", reason: "shipped in v2" }], merge: [{ from: ["b", "c"], into: { slug: "bc", type: "project", description: "one line" } }], skipped: [] }`.
- [unit] `readMemoryCompactSelectionLines` on the three lines `- retire \`a\` | done`, `2. RETIRE b | done` and `**RETIRE:** c | done` returns retires of `a`, `b` and `c` in that order.
- [unit] `readMemoryCompactSelectionLines("RETIRE a | done\r\nRETIRE b | done\r\n", candidates)` returns two retires whose reasons are both `done`.
- [unit] `readMemoryCompactSelectionLines("RETIRE a | uses a | b pipe", candidates)` returns a retire whose reason is `uses a | b pipe`.
- [unit] `readMemoryCompactSelectionLines("RETIRE a | the \"nax run\" flow shipped, see C:\\work", candidates)` returns a retire whose reason is that text unchanged.
- [unit] `readMemoryCompactSelectionLines("Here is the plan:\n\nRETIRE a | done\nThat is all.", candidates)` returns one retire and `skipped: []`.
- [unit] `readMemoryCompactSelectionLines("Merge these notes when ready\nRETIRE a | done", candidates)` returns one retire and `skipped: []`, because the first line holds no `|`.
- [unit] `readMemoryCompactSelectionLines("NONE", candidates)` returns `{ retire: [], merge: [], skipped: [] }`.
- [unit] `readMemoryCompactSelectionLines("NONE\nRETIRE a | done", candidates)` returns the retire of `a`.
- [unit] `readMemoryCompactSelectionLines("I cannot help", candidates)` returns `null`.
- [unit] `readMemoryCompactSelectionLines("RETIRE a\nRETIRE b | done", candidates)` returns the retire of `b` and `skipped` equal to `[{ line: 1, text: "RETIRE a", reason: "no reason after \"|\"" }]`.
- [unit] `readMemoryCompactSelectionLines("RETIRE zz | done\nRETIRE a | done", candidates)` returns the retire of `a` and one skipped line with reason `"zz" is not a candidate note`.
- [unit] `readMemoryCompactSelectionLines("RETIRE a | done\nMERGE a, b -> ab | d", candidates)` returns the retire of `a` and one skipped line, line 2, with reason `"a" is already named by an earlier line`.
- [unit] `readMemoryCompactSelectionLines("MERGE a, a -> x | d\nRETIRE c | done", candidates)` skips line 1 with reason `"a" is named twice in this line`.
- [unit] `readMemoryCompactSelectionLines("MERGE a, r -> ar | d\nRETIRE c | done", candidates)` returns the retire of `c` and one skipped line with reason `the sources are of different types`.
- [unit] `readMemoryCompactSelectionLines("MERGE a -> x | d\nRETIRE c | done", candidates)` skips line 1 with reason `a merge needs at least 2 sources`.
- [unit] `readMemoryCompactSelectionLines("MERGE a, b | d\nRETIRE c | done", candidates)` skips line 1 with reason `no "->" target`.
- [unit] `readMemoryCompactSelectionLines("MERGE a, b -> Bad_Slug | d\nRETIRE c | done", candidates)` skips line 1 with reason `"Bad_Slug" is not a valid slug`.
- [unit] With a fourth project candidate `d`, `readMemoryCompactSelectionLines("MERGE a, b -> x | d1\nMERGE c, d -> x | d2", candidates)` returns the first merge and skips line 2 with reason `"x" is already the target of an earlier line`.
- [unit] `readMemoryCompactSelectionLines("MERGE a, b -> a | d", candidates)` returns one merge whose `into.slug` is `a` and `skipped: []`.
- [unit] A skipped action line longer than 160 characters is recorded with `text` holding its first 160 characters.
- [unit] `readMemoryCompactSelectionLines` is exported from the `@/operations` barrel as a function.

### US-002

- [unit] `memoryCompactOp.parse("RETIRE a | done", input, ctx)` with `input.notes` holding note `a` returns `{ kind: "reply", value: { retire: [{ slug: "a", reason: "done" }], merge: [], skipped: [] } }`.
- [unit] `memoryCompactOp.parse` with a reply of 5000 characters holding no action line and no `NONE` line returns `{ kind: "unparseable", reply }` where `reply` is the first 4000 characters.
- [unit] `memoryCompactOp.parse("RETIRE a | done", input, ctx, { stopReason: "length" })` returns `{ kind: "truncated" }`.
- [unit] `buildMemoryCompactPrompt` returns a prompt whose reply section holds the lines `RETIRE <listed slug> | <why it no longer matters>` and `Write NONE on a line by itself when no note should be retired or merged.`, and whose reply section (the text from `## Reply` to the end) holds no `{` character.
- [unit] Taking the `RETIRE` and `MERGE` example lines from the reply section of `buildMemoryCompactPrompt`, replacing the three `<listed slug>` placeholders with three distinct project candidate slugs and `<slug>` with `bc`, and passing the two lines to `readMemoryCompactSelectionLines` returns one retire, one merge into `bc` and `skipped: []`.
- [unit] A dry-run compaction whose select reply's selection has one retire and `skipped` equal to `[{ line: 2, text: "RETIRE zz | x", reason: "\"zz\" is not a candidate note" }]` returns a preview whose `skipped` equals that array and whose plan holds the retire.
- [unit] A dry-run compaction whose select reply's selection has `skipped: []` returns a preview whose `skipped` is `[]`.
- [unit] A compaction whose select reply's selection has no retire, no merge and one skipped line with `line: 1` and reason `no reason after "|"` returns `{ kind: "invalid", reasons: ["line 1: no reason after \"|\""] }` and makes no merge dispatch.
- [unit] A compaction whose select reply is `{ kind: "unparseable", reply: "I cannot help" }` returns `{ kind: "unparseable", reply: "I cannot help" }`.
- [unit] A compaction whose select reply is `{ kind: "unparseable" }` with no `reply` returns an outcome deep-equal to `{ kind: "unparseable" }`, with no `reply` key.
- [unit] A compaction whose select reply's selection is `{ retire: [], merge: [], skipped: [] }`, which is what a `NONE` reply reads as, returns `{ kind: "nothing-to-compact", fill }` and makes no merge dispatch.
- [integration] `compactProjectMemory` with `dryRun: true` on a local memory host holding project notes `alpha` and `beta`, with `callOp` going through a scripted agent manager whose complete result for the select call is the text `RETIRE alpha | shipped\nRETIRE not-a-note | x`, returns a `dry-run` outcome whose plan retires `alpha` only and whose `preview.skipped` holds one entry with `line: 2`.

### US-003

- [unit] `parseMemoryCompactMergeBody("# Title\n- keeps \"quotes\" and C:\\paths")` returns that text unchanged.
- [unit] `parseMemoryCompactMergeBody("  \n# T\n- a\n\n")` returns `"# T\n- a"`.
- [unit] `parseMemoryCompactMergeBody("```markdown\n# T\n- a\n```")` returns `"# T\n- a"`.
- [unit] `parseMemoryCompactMergeBody("~~~\n# T\n~~~")` returns `"# T"`.
- [unit] `parseMemoryCompactMergeBody("```ts\na\n```\ntext\n```sh\nb\n```")` returns that text unchanged, because a closing fence line sits between the first and the last line.
- [unit] `parseMemoryCompactMergeBody("intro\n```ts\na\n```")` returns that text unchanged.
- [unit] `parseMemoryCompactMergeBody("   \n ")` returns `null`.
- [unit] `parseMemoryCompactMergeBody("```\n\n```")` returns `null`.
- [unit] `memoryCompactMergeOp.parse("merged text", input, ctx)` returns `{ kind: "reply", value: "merged text" }`.
- [unit] `memoryCompactMergeOp.parse("merged text", input, ctx, { stopReason: "length" })` returns `{ kind: "truncated" }`.
- [unit] `buildMemoryCompactMergePrompt` returns a prompt whose reply section holds the sentence `Reply with the merged note's body as Markdown and nothing else` and the words `no JSON`, and holds no `{"body"` text.
- [unit] A compaction with one retire and one merge whose merge dispatch answers `{ kind: "unparseable" }` returns a dry-run preview whose `dropped` holds that merge with reason `the reply was empty`.

### US-004

- [unit] `nax memory compact` on outcome `{ kind: "unparseable", reply: "  I  cannot\nhelp" }` writes `Error: the compaction model's reply held no RETIRE, MERGE or NONE line; nothing was changed` and then `  reply began: I cannot help` to stderr and exits 1.
- [unit] `nax memory compact` on outcome `{ kind: "unparseable" }` writes only the `Error:` line to stderr and exits 1.
- [unit] `nax memory compact` on an `unparseable` outcome whose `reply` is 300 `x` characters writes a `  reply began: ` line holding 200 `x` characters followed by `...`.
- [unit] `nax memory compact --json` on outcome `{ kind: "unparseable", reply: "I cannot help" }` prints one JSON document with `outcome` `"unparseable"` and `reply` `"I cannot help"`, and exits 1.
- [unit] `nax memory compact --dry-run --json` on a preview with one skipped line prints one JSON document whose `preview.skipped` equals that one-entry array.
- [unit] `nax memory compact --dry-run` on a preview with `skipped` equal to `[{ line: 3, text: "RETIRE zz | x", reason: "\"zz\" is not a candidate note" }]` prints the line `  skipped line 3: RETIRE zz | x - "zz" is not a candidate note` immediately before the `Notes:` line.
- [unit] `nax memory compact` on an applied outcome whose preview has two skipped lines and no dropped merge prints `Skipped 2 unreadable line(s)` immediately after the compacted line.
- [unit] `nax memory compact` on an applied outcome whose preview has one dropped merge and one skipped line prints the `Skipped 1 merge(s)` line and then `Skipped 1 unreadable line(s)`.
- [unit] `nax memory compact` on an applied outcome whose preview has no `skipped` key prints no line holding `unreadable line`.
- [unit] The chat compact tool on outcome `{ kind: "unparseable", reply: "I  cannot\nhelp" }` reports `[memory] compaction did not apply: the model's reply held no RETIRE, MERGE or NONE line (reply began: I cannot help)`.
- [unit] The chat compact tool on outcome `{ kind: "unparseable" }` reports `[memory] compaction did not apply: the model's reply held no RETIRE, MERGE or NONE line`.
- [unit] The chat compact tool on outcome `{ kind: "unparseable", reply: "I cannot help" }` calls `logger.warn` once, with the arguments `"chat"`, `"memory compaction reply was unreadable"` and `{ reply: "I cannot help" }`.
- [unit] The chat compact tool on outcome `{ kind: "unparseable" }` does not call `logger.warn`.
- [unit] The chat compact tool on an applied outcome whose preview has two skipped lines reports one line in which `Skipped 2 unreadable line(s).` sits after the fill and before `Undo: nax memory undo <id>`, which ends the line.
