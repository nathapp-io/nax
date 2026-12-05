# SPEC: Readable, complete tool cards and code blocks in the nax chat transcript

## Summary

Make the `nax chat` transcript show what a tool call did and what it returned, without losing content.
Bash cards show the real command instead of a `cd <long path> &&` prefix, and draw each collapsed
output line as one clipped row. A result that nax-agent truncated shows a short `… truncated` row
instead of the model-facing spill marker, and a provider tool's JSON that was cut short still reads
as `key: value` fields. A failed call shows its error output, not only its first line. An Agent
card shows the subagent's answer, and a resumed one no longer claims `0 tool uses · 0s`. A fenced
code block in a reply wraps an over-wide line instead of cutting it off.

## Motivation

The 2026-12-05 chat UI audit (global nax 0.96.0, resumed real sessions under tmux at 140x45 and
80x24) found these transcript problems. Each was traced to its cause on main `69cad055e`:

- F1: every Bash card in a `/nax-finish` session reads `Bash(cd /Users/…/nax/r…)`. `rawArg` takes
  the command's first line, the agent's `cd <repo> && ` prefix fills the 60-character
  `TOOL_ARG_LIMIT`, and the command itself is never visible.
- F2: `bashSummary` caps a collapsed Bash result at three LOGICAL lines and draws them unclipped,
  so one minified JSON line from `gh` or `jq` fills 10-15 screen rows. Provider cards already clip
  each collapsed row (`providerRow`), Bash cards do not.
- F3: when nax-agent truncates a tool result for the model (`packages/nax-agent/src/tools/spill.ts`
  `markerShapes`), the marker line
  `... [truncated: full output at .nax/scratchpad/spill/… (open with Read or ScratchpadRead); showing D of N bytes]`
  is drawn in the card as if it were output, and the JSON it cut no longer parses, so a
  `nax jobs · list` card shows raw minified JSON.
- F4: a card's `preview` is capped at `TOOL_RESULT_PREVIEW_BYTES` (4096) by `toolResultPreview`.
  A larger provider result, such as a `nax workflow · state` of ~108 pretty-printed lines, is cut
  mid-JSON, `resultFieldLines` cannot parse it, and the card shows `{` / `"features": [` / `{`.
- F5: an error card shows only its first non-empty line (`nonResultSummary`). A failed
  `cat ledger.md` reads `exit 1` while the cause, `cat: ledger.md: No such file or directory`, is
  dropped, and nothing says more lines exist.
- F9: `layout.ts` `replyLines` asks `renderMarkdown` for `cutCode: true`, which cuts every
  over-wide fenced code line at the frame width. In the audited session the reply's summary line
  `nax-finish: todo-tool — PR … ready · items 4/4 settled (3 fixed, 1 verified) · CI green on 513…`
  lost everything after `ready` at 80 columns, with no mark that anything was cut.
- F10: `history-replay.ts` `replayCall` rebuilds every tool entry with `children: []` and
  `startedAt === endedAt === savedAt`, so a resumed Agent card claims `Done (0 tool uses · 0s)`.
- F11: `agentSummary` shows only `Done (N tool uses · span)` and, expanded, the child calls. The
  subagent's answer is the call's result (a stored one held 2092 characters) and is never drawn,
  even with ctrl+o.

## Design

All changes are display-only, in `packages/nax/src/tui/chat/`. Nothing a model sees changes: tool
results, spill files and stored transcripts are untouched.

`tool-card.ts` is at 562 of the 600-line source limit (`bun run check:file-sizes`). US-001 first
moves the private text helpers `splitLines` and `firstNonEmptyLine` into a new leaf module
`card-text.ts`, which imports nothing from `tool-card.ts`. It then moves `diffLines`, its private
helpers `commonPrefixLength`, `commonSuffixLength` and `diffLine`, and the `DiffLine` interface into
a new `tool-card-diff.ts`, and re-exports `diffLines` and `DiffLine` from `tool-card.ts`, so
`ask-card.ts`, `AskCard.tsx` and `layout.ts` keep their imports unchanged. `tool-card-diff.ts` and
every new module of this feature (`bash-command.ts`, `result-truncation.ts`, `tool-card-error.ts`,
`tool-card-agent.ts`) take value imports only from `card-text.ts` and other leaf modules, never
from `tool-card.ts`, so `bun run check:import-cycles` gains no cycle; a type-only import of
`CardLine` from `tool-card.ts` is fine. Every story then puts its logic in its own new pure module and adds only the dispatch to
`tool-card.ts`.

### Integration

Read-only symbols (verified on `69cad055e`):

- `toolCardModel(entry: ToolEntry, options: { expanded: boolean }): ToolCardModel` in
  `tool-card.ts`: the entry point `layout.ts` calls for every tool row.
- `CardLine { text; tone: "plain" | "muted" | "danger"; clip?: boolean }` in `tool-card.ts`: a
  `clip: true` line is drawn as one row cut at the row width, ending in `…` (`CLIP_MARK`,
  `layout.ts:221`).
- `ToolCardModel.hiddenLines`: the count `layout.ts` draws as `… +N lines (ctrl+o to expand)`
  (`EXPAND_HINT`, `layout.ts:108`).
- `TOOL_RESULT_PREVIEW_BYTES = 4096` and `toolResultPreview(content)` from `@nathapp/nax-agent`.
- `resultFieldLines(text): readonly string[] | undefined` in `tool-result-fields.ts`: a JSON
  object or array as `key: value` lines, undefined for text that is not JSON.
- `layoutTranscript(entries, { width, theme, expanded })` in `layout.ts`.
- `replayHistory(history: ChatHistory): readonly TranscriptEntry[]` in `history-replay.ts`.
- `MIN_LAYOUT_WIDTH = 10` (`styled-line.tsx:30`): `renderMarkdown` floors its width at it unless
  the caller passes `minWidth`.
- nax-agent's three truncation marker shapes (`spill.ts` `markerShapes`), each on a line of its own:
  `... [truncated: full output at <path> (open with Read or ScratchpadRead); showing <D> of <N> bytes]`,
  `... [truncated: showing <D> of <N> bytes]` and `... [truncated]`. The marker follows the kept
  head (head direction) or precedes the kept tail (tail direction), so it can be any line.

Mutated symbols. The baseline only locates the code; the target is what to build.

- `diffLines`, `DiffLine` in `tool-card.ts`.
  Target: defined in `tool-card-diff.ts`, re-exported unchanged from `tool-card.ts`.
- `rawArg` Bash case in `tool-card.ts`.
  Baseline: `if (name === "Bash") return firstLine(stringField(input, "command"));`
  Target: returns `bashCommandArg(command)` from the new `bash-command.ts` for a string command.
- `bashSummary(entry, expanded)` in `tool-card.ts`.
  Baseline: `capped(lines.map(plain), BASH_PREVIEW_LINES, expanded)`.
  Target: collapsed rows carry `clip: true` and expanded rows start with the command (Design § Bash
  card); a truncation marker becomes a trailing truncation row (Design § Truncation marker).
- `providerResultLines(entry)` in `tool-card.ts`.
  Baseline: `resultFieldLines(previewText(entry)) ?? previewLines(entry)`.
  Target: Design § Truncation marker and § Truncated JSON repair.
- `nonResultSummary(entry, tone)` error branch in `tool-card.ts`.
  Baseline: `[danger(firstNonEmptyLine(entry.preview) ?? FAILED)]`.
  Target: Design § Error cards.
- `agentSummary(entry, expanded)` in `tool-card.ts`.
  Baseline: `Done (${children.length} tool uses · ${span})`, children listed when expanded.
  Target: Design § Agent cards.
- The `kind: "tool"` member of `TranscriptEntry` in `transcript-model.ts`.
  Target: gains an optional `replayed?: true`.
- `replayCall` in `history-replay.ts`.
  Target: sets `replayed: true` on the entry it builds.
- `RenderMarkdownOptions.cutCode?: boolean` and `BlockContext.cutCode` in `markdown.ts`.
  Target: renamed `wrapCode`, with the wrapping behaviour of Design § Code blocks; `layout.ts`
  `replyLines` passes `wrapCode: true` instead of `cutCode: true`.

### Bash card

`bash-command.ts` exports two functions:

- `bashCommandArg(command: string): string`. It takes the command's first line, then removes
  leading `cd <target>` segments that end in `&&` or `;` (with or without whitespace around the
  separator), one at a time, where `<target>` is one run of non-whitespace characters other than
  `;` and `&`, or a double-quoted or single-quoted string. It stops before a removal that would
  leave nothing but whitespace, so `cd /a` stays `cd /a` and `cd /a && cd b` becomes `cd b`. Only
  segments at the very start count: `ls && cd /a` is unchanged. `tool-card.ts` elides the result at
  `TOOL_ARG_LIMIT` as today.
- `bashCommandRows(command: string): readonly string[]`: the full command, unstripped and
  unelided, one row per line, the first prefixed `$ ` and each further line indented two spaces.

A collapsed Bash card draws each of its first `BASH_PREVIEW_LINES` result lines as one clipped
plain row (`clip: true`). An expanded Bash card whose input carries a string `command` first lists
`bashCommandRows(command)` as muted rows, then every result line, unclipped. An input without a
string `command` adds no command rows. `hiddenLines` counts withheld result lines only, never
command rows.

### Truncation marker

`result-truncation.ts` exports:

- `splitTruncationMarker(text: string): { readonly body: string; readonly marker?: TruncationMarker }`
  with `TruncationMarker { readonly shownBytes?: number; readonly totalBytes?: number }`. It finds
  the first line that is exactly one of the three marker shapes, removes that line from the text,
  and reports its byte counts when the shape carries them. A line that merely contains
  `[truncated]` among other text is not a marker. Text with no marker comes back unchanged with
  `marker` undefined.
- `truncationRow(marker: TruncationMarker | undefined): string`: `… truncated · showing <D> of <N> bytes`
  when both counts are known, else `… truncated`.

A card result counts as truncated when `splitTruncationMarker` found a marker (US-002), or when
the preview filled the cap, `Buffer.byteLength(preview, "utf8") >= TOOL_RESULT_PREVIEW_BYTES`
(added by US-003 together with the JSON repair). The cap rule is the one `countedLines` already
uses.

Ok Bash cards and provider result cards build their lines from the marker-free body. Collapsed and
expanded, a truncated result ends with one muted row, `truncationRow(marker)`, which `hiddenLines`
does not count. An empty body shows `Done` before the truncation row. A marker line is never a
card's first preview line: every summary that reads the preview of an ok Bash or provider card,
`textSummary` included, reads the marker-free body.

### Truncated JSON repair

`result-truncation.ts` also exports `closeTruncatedJson(text: string): { readonly value: unknown } | undefined`.
It returns the value of a JSON text that was cut short. Text that parses whole returns its value.
Text whose first non-whitespace character is neither `{` nor `[` returns undefined. Otherwise it
scans the text, tracking whether it is inside a string (honouring backslash escapes) and the stack
of open brackets, and records cut points outside strings: right after an opening bracket, right
before a comma, and right after a closing bracket. Each cut point's candidate is the text up to
it, with trailing whitespace dropped, followed by the closing brackets of the stack open there.
Candidates are tried from the last cut point back to the first, and the first one that parses is
returned. When none parses, the result is undefined. An element cut mid-way, including a number,
is dropped whole.

A provider result card whose marker-free body is not JSON (`resultFieldLines(body)` is undefined)
and that counts as truncated calls `closeTruncatedJson(body)`. When that returns a value that is a
non-empty object or a non-empty array, the card's lines are
`resultFieldLines(JSON.stringify(value))`. Otherwise (undefined, or an empty `{}` or `[]`) the
card's lines are the body's own lines, as today. Either way the truncation row follows.

### Error cards

`tool-card-error.ts` exports `errorRows(preview: string | undefined, expanded: boolean)`, which
returns the card's rows and its `hiddenLines`. An error card (status `error`):

- shows the first non-empty line of its marker-free preview, trimmed, in the danger tone, as today;
- collapsed, then shows at most `ERROR_PREVIEW_LINES` (3) of the following non-blank lines, each
  plain and clipped, and counts the remaining non-blank lines in `hiddenLines`;
- expanded, then shows every following line including blank ones, plain and unclipped;
- ends a truncated result with the muted truncation row;
- reads `failed` for a missing or blank preview, as today.

This applies to every tool, not only Bash.

### Agent cards

`tool-card-agent.ts` exports `agentAnswerRows(preview: string | undefined, expanded: boolean)`,
which returns the answer rows and the count of withheld answer lines. A finished `nax-agents__run`
card:

- has a first row `Done` when the entry has `replayed: true`, and `Done (N tool uses · span)`
  otherwise, as today;
- collapsed, then shows the first `AGENT_ANSWER_PREVIEW_LINES` (3) non-blank lines of the preview
  (the subagent's answer, as raw text), each plain and clipped; `hiddenLines` counts the remaining
  non-blank answer lines plus the children;
- expanded, shows the first row, then every child line (muted, as today), then every line of the
  answer including blank ones, plain and unclipped;
- adds no answer rows for an empty or blank preview;
- builds its answer rows from the marker-free body of `splitTruncationMarker(preview)`, and ends
  with the muted `truncationRow(marker)` row when a marker was found or the preview filled
  `TOOL_RESULT_PREVIEW_BYTES`.

Running agent cards are unchanged. `replayCall` sets `replayed: true` on every native tool entry it
rebuilds. ACP replay (`replayAcpLine`) and live entries never carry it.

### Code blocks

With `wrapCode: true`, a fenced code line wider than the width its block has (after any list indent
or quote prefix) is broken into rows of at most that width, measured in display columns
(`displayWidth`), so a wide character is never split. The first row keeps the line's prefix (the
`codeSide` glyph plus a space). Each continuation row starts with the `codeSide` glyph and three
spaces, when the block is at least 12 columns wide. A narrower block's continuation rows use the
first row's prefix. The highlight colours of the spans are kept on both sides of a break. The top
line (`codeTop` plus the language) and the bottom line (`codeBottom`) are cut at the width as
before. Without `wrapCode`, code lines stay whole. The header comment of `markdown.ts` and the doc
comments of `codeBlockLines`, `BlockContext` and `RenderMarkdownOptions`, which say code is never
wrapped, are updated to match.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Bash command that is only `cd <dir>` | Argument is the command's first line unchanged |
| Marker found but the body is empty | Card shows `Done` plus the truncation row |
| Truncated provider JSON that no cut point repairs, or repairs to an empty `{}`/`[]` | Body's own lines, then the truncation row |
| Error card with no preview, or a blank one | Single danger row `failed` (unchanged) |
| Error card whose preview is only a marker line | Danger row `failed`, then the truncation row |
| Agent card with an empty or blank preview | Only the `Done` row |
| Code line that fits its width | One row, unchanged |

## Out of Scope

- Audit items F6 (two blank rows after some cards), F8 (wrapped `-`/`+` diff lines losing their marker), F12-F17 (todo card wording, todo panel placement, `/sessions` empty output, `/plugins` columns, `/help` at 80x24, image placeholder spacing) are not part of this feature.
- An expanded Bash, error or agent row still word-wraps, so a single token wider than the row (a long URL or minified JSON) is still broken mid-token when expanded (audit F7 in the expanded view).
- Raising `TOOL_RESULT_PREVIEW_BYTES` or keeping more of a result for display is out of scope; truncated results are only labelled and, for provider JSON, repaired from what the preview holds.
- The spill file path is never shown in a card, and nothing in the card opens the spill file.
- An agent's answer is drawn as raw text rows, not rendered as Markdown.
- Subagent children and timing are not stored for resume; a resumed Agent card says `Done` and shows its answer, nothing more.
- The `[nax] this command ran INSIDE the sandbox …` line nax-agent adds to a failed sandboxed command stays visible in error cards.
- `RunCommand` cards keep their current argument and summary; only `Bash` gets the command argument and the expanded command rows.
- Code lines are broken by display width only, never at token or word boundaries, and wrapped code gets no line numbers.
- A code block narrower than 3 columns is not specified beyond keeping every row within its width.
- Model-facing tool results, spill files and stored session transcripts do not change.

## Stories

### US-001: Bash cards show the real command and clip collapsed output rows

Workdir: `packages/nax`. No dependencies.

First move `splitLines` and `firstNonEmptyLine` into `card-text.ts`, then `diffLines` and its
helpers into `tool-card-diff.ts`, re-exported from `tool-card.ts`, per Design. Then add `bash-command.ts` with `bashCommandArg` and `bashCommandRows`,
per Design § Bash card, make `tool-card.ts`'s `rawArg` Bash case use `bashCommandArg`, and in
`bashSummary` mark collapsed rows `clip: true` and start an expanded card with the muted
`bashCommandRows` rows.

### US-002: Truncated results show a truncation row instead of the spill marker

Workdir: `packages/nax`. Depends on US-001.

Add `result-truncation.ts` with `splitTruncationMarker` and `truncationRow`, per Design
§ Truncation marker. Make `tool-card.ts`'s ok Bash summary and provider result summary build their
lines from the marker-free body and end a truncated result with the muted truncation row.

### US-003: Truncated provider JSON still reads as fields

Workdir: `packages/nax`. Depends on US-002.

Add `closeTruncatedJson` to `result-truncation.ts`, per Design § Truncated JSON repair, and make
the provider result summary repair a truncated body that does not parse before `resultFieldLines`,
falling back to the body's own lines when the repair fails or yields an empty container. Also
count a preview that filled `TOOL_RESULT_PREVIEW_BYTES` as truncated, per Design § Truncation
marker, so a capped ok Bash or provider result ends with the `… truncated` row.

### US-004: Error cards show the error output

Workdir: `packages/nax`. Depends on US-002, US-003.

Add `tool-card-error.ts` with `errorRows`, per Design § Error cards, using US-002's
`splitTruncationMarker` and `truncationRow`, and make the error branch of `tool-card.ts`'s
`nonResultSummary` use it.

### US-005: Agent cards show the answer, and resumed ones do not invent counts

Workdir: `packages/nax`. Depends on US-002, US-003.

Add `replayed?: true` to the tool member of `TranscriptEntry` and set it in `replayCall`. Add
`tool-card-agent.ts` with `agentAnswerRows`, per Design § Agent cards, using US-002's
`truncationRow`, and make `agentSummary` write `Done` for a replayed entry and add the answer rows.

### US-006: Fenced code lines wrap instead of being cut

Workdir: `packages/nax`. No dependencies.

Rename `cutCode` to `wrapCode` in `markdown.ts` (`RenderMarkdownOptions` and `BlockContext`) and
give it the wrapping behaviour of Design § Code blocks, updating the doc comments that say code is
never wrapped. Make `layout.ts` `replyLines` pass `wrapCode: true` and update its doc comment.

### Context Files

**US-001**
- `packages/nax/src/tui/chat/tool-card.ts` — `rawArg`, `toolArg`, `bashSummary`, `capped`, `diffLines`
- `packages/nax/src/tui/chat/layout.ts` — how `clip` rows and `hiddenLines` are drawn
- `packages/nax/src/tui/chat/ask-card.ts` — imports `diffLines` and `DiffLine` from `tool-card.ts`
- `packages/nax/test/unit/tui/chat/tool-card.test.ts` — existing Bash and diff cases and the `toolEntry`/`okCard` helpers

**US-002**
- `packages/nax/src/tui/chat/tool-card.ts` — `providerResultLines`, `providerSummary`, `bashSummary`, `countedLines`
- `packages/nax-agent/src/tools/spill.ts` — `markerShapes`, the three marker lines
- `packages/nax/test/unit/tui/chat/tool-card-provider.test.ts` — provider card cases and fixtures
- `packages/nax/src/tui/chat/bash-command.ts` — created by US-001, read for the expanded Bash rows

**US-003**
- `packages/nax/src/tui/chat/result-truncation.ts` — created by US-002, extended here
- `packages/nax/src/tui/chat/tool-result-fields.ts` — `resultFieldLines`
- `packages/nax/src/tui/chat/tool-card.ts` — `providerResultLines`
- `packages/nax/test/unit/tui/chat/tool-card-provider.test.ts` — `CAPPED_PRETTY`, `CAPPED_MINIFIED` and the cases using them

**US-004**
- `packages/nax/src/tui/chat/tool-card.ts` — `nonResultSummary`, `firstNonEmptyLine`
- `packages/nax/src/tui/chat/result-truncation.ts` — created by US-002, consumed here
- `packages/nax/src/tui/chat/layout.ts` — `EXPAND_HINT`
- `packages/nax/test/unit/tui/chat/tool-card.test.ts` — the error summary cases

**US-005**
- `packages/nax/src/tui/chat/tool-card.ts` — `agentSummary`, `childLine`
- `packages/nax/src/tui/chat/history-replay.ts` — `replayCall`, `replayAcpLine`
- `packages/nax/src/tui/chat/transcript-model.ts` — the tool entry type
- `packages/nax/src/tui/chat/result-truncation.ts` — created by US-002, consumed here
- `packages/nax/test/unit/tui/chat/history-replay.test.ts` — replay fixtures

**US-006**
- `packages/nax/src/tui/chat/markdown.ts` — `codeBlockLines`, `RenderMarkdownOptions`, `BlockContext`
- `packages/nax/src/tui/chat/wrap.ts` — `cutSpans` and the display-width helpers
- `packages/nax/src/tui/chat/layout.ts` — `replyLines`
- `packages/nax/src/tui/chat/syntax.ts` — `codeLines`
- `packages/nax/test/unit/tui/chat/markdown.test.ts` — the code-block cases and fixtures

### Creates

**US-001**
- `packages/nax/src/tui/chat/card-text.ts` — `splitLines`, `firstNonEmptyLine`, moved from `tool-card.ts`
- `packages/nax/src/tui/chat/tool-card-diff.ts` — `diffLines`, `DiffLine` and their private helpers, moved from `tool-card.ts`
- `packages/nax/src/tui/chat/bash-command.ts` — `bashCommandArg`, `bashCommandRows`
- `packages/nax/test/unit/tui/chat/bash-command.test.ts` — their unit cases
- `packages/nax/test/unit/tui/chat/tool-card-bash.test.ts` — Bash card cases through `toolCardModel` and `layoutTranscript`, and the diff re-export case; `tool-card.test.ts` is at 658 of 800 lines

**US-002**
- `packages/nax/src/tui/chat/result-truncation.ts` — `splitTruncationMarker`, `truncationRow`, `TruncationMarker`
- `packages/nax/test/unit/tui/chat/result-truncation.test.ts` — their unit cases
- `packages/nax/test/unit/tui/chat/tool-card-truncation.test.ts` — truncated Bash and provider card cases

**US-003**
- `packages/nax/test/unit/tui/chat/result-truncation-json.test.ts` — `closeTruncatedJson` cases and the repaired provider card cases

**US-004**
- `packages/nax/src/tui/chat/tool-card-error.ts` — `errorRows`, `ERROR_PREVIEW_LINES`
- `packages/nax/test/unit/tui/chat/tool-card-error.test.ts` — error card cases through `toolCardModel` and `layoutTranscript`

**US-005**
- `packages/nax/src/tui/chat/tool-card-agent.ts` — `agentAnswerRows`, `AGENT_ANSWER_PREVIEW_LINES`
- `packages/nax/test/unit/tui/chat/tool-card-agent.test.ts` — agent card cases through `toolCardModel`, and the resume case through `replayHistory` and `layoutTranscript`

**US-006**
- `packages/nax/test/unit/tui/chat/markdown-code-wrap.test.ts` — code-wrap cases; `markdown.test.ts` is at 682 of 800 lines

### Modifies

**US-001**
- `packages/nax/test/unit/tui/chat/tool-card.test.ts` — the test `shows the first three lines of a Bash result while collapsed` asserts the summary equals three `{ text, tone: "plain" }` lines for l1, l2, l3. This feature clips each collapsed Bash row. Replace the expected lines with the same three texts, each `{ text, tone: "plain", clip: true }`; the invariant that a collapsed card shows the first three result lines in order stays.
- `packages/nax/test/unit/tui/chat/tool-card.test.ts` — the test `shows every Bash line when expanded` asserts the expanded summary texts equal l1 through l5. This feature starts an expanded Bash card with its command row. Replace the expected texts with `$ ls` followed by l1 through l5; keep its assertion that `hiddenLines` is 0.

**US-002**
None. US-002 counts a result as truncated only when it holds a marker line, and no existing test fixture under `packages/nax/test/unit/tui/chat` or `packages/nax/test/ui/chat` contains one, so every existing card is drawn exactly as before. The byte-cap rule, which does change the two capped provider cases, arrives in US-003 with its own entries.

**US-003**
- `packages/nax/test/unit/tui/chat/tool-card-provider.test.ts` — the test `AC-13 falls back to the raw lines of a result the byte cap cut short` asserts that the card for `CAPPED_PRETTY` (a pretty-printed `{ a: 1, b: 2, log: <5000 x> }` cut at 4096 bytes) has the three raw rows `{`, `  "a": 1,`, `  "b": 2,` and `hiddenLines` 1. This feature repairs a truncated JSON result. Rename it `repairs a pretty-printed result the byte cap cut short into fields` and replace the expectations with: summary texts `["a: 1", "b: 2", "… truncated"]`, the last row muted, and `hiddenLines` 0.
- `packages/nax/test/unit/tui/chat/tool-card-provider.test.ts` — the test `AC-12 clips a result the byte cap cut short as raw text, not fields` asserts that the layout of the `CAPPED_MINIFIED` card (`{"log":"xxxx…` cut at 4096 bytes) at width 40 has exactly 2 rows. Its only repair is the empty `{}`, so the card keeps the raw clipped line and adds the truncation row. Replace `toHaveLength(2)` with `toHaveLength(3)` and add that the third row ends in `… truncated`; keep its assertions that the second row starts with `  ⎿  {"log":"`, ends in `…` and is at most 40 columns wide.

**US-004**
- `packages/nax/test/unit/tui/chat/tool-card.test.ts` — the test `shows the first non-empty preview line` asserts that an error card with preview `"\n  boom\nmore"` has the summary `[{ text: "boom", tone: "danger" }]`. This feature shows the error output after the first line. Replace the expected summary with `[{ text: "boom", tone: "danger" }, { text: "more", tone: "plain", clip: true }]`; the invariant that the first non-empty line comes first, trimmed and in the danger tone, stays.

**US-005**
- `packages/nax/test/unit/tui/chat/history-replay.test.ts` — the test `AC-12: tool results are associated and displayed through live helpers` asserts with `toEqual` the exact replayed Read entry. This feature marks every natively replayed tool entry. Add `replayed: true` to the expected entry; every other field stays as it is.

**US-006**
- `packages/nax/test/unit/tui/chat/markdown.test.ts` — the test `cuts an over-wide code line only when the caller asks for it` asserts that with `cutCode: true` the code row lacks `anotherArgument`. This feature renames the option to `wrapCode` and wraps instead of cutting. Rename it `wraps an over-wide code line only when the caller asks for it`, pass `wrapCode: true`, and assert that every row is at most `NARROW_WIDTH` columns wide and that the code rows' text, with each row's two-column first-row prefix (`codeSide` plus a space) removed and the rows joined, contains `anotherArgument`; at `NARROW_WIDTH` 10 the block is under 12 columns, so continuation rows carry that same prefix. Its assertion that without the option the code row contains `anotherArgument` stays.
- `packages/nax/test/unit/tui/chat/markdown.test.ts` — the test `cuts a code line nested in a list to the width it has there` passes `cutCode: true` and asserts the rendering has exactly 4 lines. With wrapping the over-wide nested line takes more than one row. Rename it `wraps a code line nested in a list to the width it has there`, pass `wrapCode: true`, and replace the 4-line assertion with: more than 4 lines; keep its assertion that every line is at most `NARROW_WIDTH` columns wide.
- `packages/nax/test/unit/tui/chat/layout.test.ts` — the test `cuts a code line wider than the layout at the layout's width` asserts the reply renders as exactly 3 lines (frame, cut code line, frame). Replies now wrap code. Rename it `wraps a code line wider than the layout at the layout's width` and replace the 3-line assertion with: more than 3 lines; keep its assertion that every line is at most `NARROW_WIDTH` wide. The file is at 790 of 800 lines: the rewrite must not add lines (rewrite the comment in place).
- `packages/nax/test/unit/tui/chat/layout.test.ts` — the test `keeps a code line nested in a list to one line` asserts the long code line takes no more lines than the short one. Replies now wrap code. Rename it `wraps a code line nested in a list within the width` and replace the equal-length assertion with: the long rendering has more lines than the short one; keep its assertion that every line is at most `NARROW_WIDTH` wide. The rewrite must not add lines.
- `packages/nax/test/unit/tui/chat/layout.test.ts` — the test `keeps a code line nested in a blockquote to one line` asserts the long code line takes no more lines than the short one. Replies now wrap code. Rename it `wraps a code line nested in a blockquote within the width` and replace the equal-length assertion with: the long rendering has more lines than the short one; keep its assertion that every line is at most `NARROW_WIDTH` wide. The rewrite must not add lines.

### Seams

- US-001 `bashCommandArg` and `bashCommandRows` are consumed by `tool-card.ts` in the same story; the arg and expanded-row ACs prove them through `toolCardModel`. The moved `diffLines` stays reachable through `tool-card.ts`.
- US-002 `splitTruncationMarker` and `truncationRow` are consumed by `tool-card.ts` in US-002, by `tool-card-error.ts` in US-004 and by `tool-card-agent.ts` in US-005, each proven through `toolCardModel` card ACs in its story.
- US-003 `closeTruncatedJson` is consumed by the provider result summary in the same story, proven through `toolCardModel`.
- US-005 `replayed` is produced by `replayHistory` and consumed by `agentSummary`; the stored-session `layoutTranscript` AC proves the path.
- US-006 `wrapCode` is consumed by `layout.ts` `replyLines`; the reply-entry `layoutTranscript` AC proves it.

## Acceptance Criteria

### US-001

1. [unit] `diffLines("a\nb", "a\nc")`, imported from `tool-card-diff.ts`, returns `[{ sign: " ", text: "a" }, { sign: "-", text: "b" }, { sign: "+", text: "c" }]`, and the `diffLines` imported from `tool-card.ts` returns the same for the same input.
2. [unit] `bashCommandArg("cd /a/b && nax spec lint -f x")` returns `"nax spec lint -f x"`.
3. [unit] `bashCommandArg('cd "/a b/c" && ls -la')` returns `"ls -la"`.
4. [unit] `bashCommandArg("cd '/a b' && ls")` returns `"ls"`.
5. [unit] `bashCommandArg("cd /a; git status")` returns `"git status"`.
6. [unit] `bashCommandArg("cd /a && cd b && ls")` returns `"ls"`.
7. [unit] `bashCommandArg("cd /a && cd b")` returns `"cd b"`.
8. [unit] `bashCommandArg("cd /a")` returns `"cd /a"`.
9. [unit] `bashCommandArg("cd /a && ")` returns `"cd /a && "`, the first line unchanged, because only whitespace would remain.
10. [unit] `bashCommandArg("ls && cd /a")` returns `"ls && cd /a"`.
11. [unit] `bashCommandArg("cd /a && python3 - <<'PY'\nprint(1)\nPY")` returns `"python3 - <<'PY'"`.
12. [unit] `bashCommandRows("python3 - <<'PY'\nprint(1)\nPY")` returns `["$ python3 - <<'PY'", "  print(1)", "  PY"]`.
13. [unit] `toolCardModel` of an ok Bash entry with input command `cd /Users/x/repo && gh pr view 1` has `arg` equal to `gh pr view 1`.
14. [unit] `toolCardModel` of an ok Bash entry whose command is `cd /r && ` followed by 70 `a` characters has `arg` equal to 60 `a` characters followed by `…`.
15. [unit] `toolCardModel` of an ok, collapsed Bash entry whose preview has five lines l1 to l5 has the summary `[{ text: "l1", tone: "plain", clip: true }, { text: "l2", tone: "plain", clip: true }, { text: "l3", tone: "plain", clip: true }]` and `hiddenLines` 2.
16. [unit] `layoutTranscript` at width 80, collapsed, of an ok Bash entry whose preview is one line of 300 `x` characters draws that result as exactly one row, ending in `…`.
17. [unit] `toolCardModel` of an ok, expanded Bash entry with command `cd /r && ls` and preview `l1\nl2` has the summary `[{ text: "$ cd /r && ls", tone: "muted" }, { text: "l1", tone: "plain" }, { text: "l2", tone: "plain" }]` and `hiddenLines` 0.
18. [unit] `toolCardModel` of an ok, expanded Bash entry with command `true` and an empty preview has summary texts `["$ true", "Done"]`.
19. [unit] `toolCardModel` of an ok, expanded Bash entry whose input is `{ command: 42 }` and whose preview is `l1` has summary texts `["l1"]`.

### US-002

1. [unit] `splitTruncationMarker("a\n... [truncated: full output at .nax/scratchpad/spill/Bash-c1.txt (open with Read or ScratchpadRead); showing 2178 of 2879 bytes]")` returns `{ body: "a", marker: { shownBytes: 2178, totalBytes: 2879 } }`.
2. [unit] `splitTruncationMarker("exit 0\n... [truncated: showing 10 of 20 bytes]\nl1")` returns `{ body: "exit 0\nl1", marker: { shownBytes: 10, totalBytes: 20 } }`.
3. [unit] `splitTruncationMarker("a\n... [truncated]")` returns `{ body: "a", marker: {} }`.
4. [unit] `splitTruncationMarker("a\nb")` returns `{ body: "a\nb" }` with no `marker`.
5. [unit] `splitTruncationMarker("see ... [truncated] here")` returns `{ body: "see ... [truncated] here" }` with no `marker`.
6. [unit] `truncationRow({ shownBytes: 2178, totalBytes: 2879 })` returns `"… truncated · showing 2178 of 2879 bytes"`.
7. [unit] `truncationRow(undefined)` returns `"… truncated"`.
8. [unit] `truncationRow({})` returns `"… truncated"`.
9. [unit] `toolCardModel` of an ok, collapsed Bash entry whose preview is `exit 0\n... [truncated: showing 10 of 20 bytes]\nl1\nl2` has summary texts `["exit 0", "l1", "l2", "… truncated · showing 10 of 20 bytes"]`.
10. [unit] In that card, the last summary row is `{ text: "… truncated · showing 10 of 20 bytes", tone: "muted" }`, with no `clip` flag.
11. [unit] `toolCardModel` of an ok, collapsed Bash entry whose preview is the line `... [truncated]` followed by five lines l1 to l5 has `hiddenLines` 2.
12. [unit] `toolCardModel` of an ok, collapsed provider entry (`nax-jobs__list`) whose preview is `alpha\nbeta` followed by the line `... [truncated: full output at .nax/scratchpad/spill/x.txt (open with Read or ScratchpadRead); showing 5 of 9 bytes]` has summary texts `["alpha", "beta", "… truncated · showing 5 of 9 bytes"]`.
13. [unit] In that card no summary row contains `.nax/scratchpad/spill`.
14. [unit] `toolCardModel` of an ok provider entry whose preview is the complete JSON `{"state":"running"}` has summary texts `["state: running"]`.
15. [unit] `toolCardModel` of an ok, collapsed provider entry whose preview is the line `... [truncated]` alone has summary texts `["Done", "… truncated"]`.
16. [unit] `toolCardModel` of an ok, expanded Bash entry with command `ls` whose preview is `l1\n... [truncated]` has summary texts `["$ ls", "l1", "… truncated"]`.

### US-003

1. [unit] `closeTruncatedJson('{"a":1,"b":{"c":2,"d":"xy')` returns `{ value: { a: 1, b: { c: 2 } } }`.
2. [unit] `closeTruncatedJson("[1,2,3")` returns `{ value: [1, 2] }`.
3. [unit] `closeTruncatedJson('{"a":"x\\",y')`, whose only comma sits inside a string with an escaped quote, returns `{ value: {} }`.
4. [unit] `closeTruncatedJson('{"a":[1,2],"b')` returns `{ value: { a: [1, 2] } }`.
5. [unit] `closeTruncatedJson('{"a":1}')` returns `{ value: { a: 1 } }`.
6. [unit] `closeTruncatedJson("exit 0")` returns undefined.
7. [unit] `toolCardModel` of an ok, collapsed `nax-jobs__list` entry whose preview is `{"jobs":[{"id":"plan-1","state":"succeeded"},{"id":"run-2","st` followed by the line `... [truncated: showing 2178 of 2879 bytes]` has summary texts `["jobs:", "  - id: plan-1", "    state: succeeded", "… truncated · showing 2178 of 2879 bytes"]`.
8. [unit] That card has `hiddenLines` 1, for the withheld `  - id: run-2` field line.
9. [unit] `toolCardModel` of an ok, collapsed `nax-workflow__state` entry whose preview is the first 4096 bytes of the pretty-printed JSON of an object `{ features: [...] }` holding 60 objects `{ name: "feature-<i>", spec: ".nax/features/feature-<i>/spec.md", stage: "not-started" }` has a first summary row `features:`.
10. [unit] In that card the last summary row is `… truncated` in the muted tone.
11. [unit] The expanded card of that entry has summary texts equal to `resultFieldLines` of the JSON text of the repaired value, followed by `… truncated`.
12. [unit] `toolCardModel` of an ok, collapsed provider entry whose preview is `{"log":"` followed by 5000 `x` characters, cut at 4096 bytes, has a first summary row starting `{"log":"` with `clip: true`, and a last summary row `… truncated`.
13. [unit] `toolCardModel` of an ok, collapsed provider entry whose preview is `[1,` followed by the line `... [truncated]` and that is under the byte cap has summary texts `["- 1", "… truncated"]`, where `- 1` is `resultFieldLines("[1]")`.
14. [unit] `toolCardModel` of an ok, collapsed Bash entry whose preview is 4096 bytes of `l` lines with no marker line has a last summary row `… truncated` in the muted tone.

### US-004

1. [unit] `toolCardModel` of a collapsed error Bash entry with preview `exit 1\n\ncat: ledger.md: No such file or directory\n` has the summary `[{ text: "exit 1", tone: "danger" }, { text: "cat: ledger.md: No such file or directory", tone: "plain", clip: true }]` and `hiddenLines` 0.
2. [unit] `toolCardModel` of a collapsed error entry with preview `exit 2\ne1\ne2\ne3\ne4\ne5` has summary texts `["exit 2", "e1", "e2", "e3"]` and `hiddenLines` 2.
3. [unit] `toolCardModel` of an expanded error entry with preview `exit 1\n\nerr` has the summary `[{ text: "exit 1", tone: "danger" }, { text: "", tone: "plain" }, { text: "err", tone: "plain" }]`.
4. [unit] `toolCardModel` of an error entry with no preview has the summary `[{ text: "failed", tone: "danger" }]`.
5. [unit] `toolCardModel` of an error entry whose preview is `"\n   \n"` has the summary `[{ text: "failed", tone: "danger" }]`.
6. [unit] `toolCardModel` of a collapsed error Bash entry whose preview is `exit 1\n... [truncated: showing 5 of 9 bytes]\nerr` has summary texts `["exit 1", "err", "… truncated · showing 5 of 9 bytes"]`.
7. [unit] `toolCardModel` of a collapsed error `nax-agents__run` entry with preview `agent failed\nreason one` has summary texts `["agent failed", "reason one"]`.
8. [unit] `toolCardModel` of an error entry whose preview is only the line `... [truncated]` has summary texts `["failed", "… truncated"]`, the first in the danger tone.
9. [unit] `toolCardModel` of a collapsed error Bash entry whose preview is 4096 bytes of `e` lines with no marker line has a last summary row `… truncated` in the muted tone.
10. [unit] `layoutTranscript` at width 80, collapsed, of an error Bash entry with preview `exit 2\ne1\ne2\ne3\ne4\ne5` draws a row ending in `+2 lines (ctrl+o to expand)` below the row ending in `e3`.

### US-005

1. [unit] `replayHistory` of an assistant message with one `nax-agents__run` call and its stored result returns a tool entry with `replayed: true`.
2. [unit] `replayHistory` of an ACP assistant message `"x\n[tool] Read"` returns a tool entry that has no `replayed` key.
3. [unit] `toolCardModel` of a collapsed, ok `nax-agents__run` entry with `replayed: true`, no children and an empty preview has the summary texts `["Done"]`.
4. [unit] `toolCardModel` of a collapsed, ok `nax-agents__run` entry with two children, startedAt `2026-10-01T00:00:00.000Z`, endedAt `2026-10-01T00:00:38.000Z` and the preview `Found 2 issues.\n\n- a\n- b\n- c` has summary texts `["Done (2 tool uses · 38s)", "Found 2 issues.", "- a", "- b"]`.
5. [unit] In that card each answer row has the plain tone and `clip: true`.
6. [unit] That card has `hiddenLines` 3: the one withheld non-blank answer line plus the two children.
7. [unit] The expanded card of the same entry (children `Read` on `a.ts` and `Bash` running `ls`) has summary texts `["Done (2 tool uses · 38s)", "Read(a.ts)", "Bash(ls)", "Found 2 issues.", "", "- a", "- b", "- c"]`, with no row clipped.
8. [unit] `toolCardModel` of a collapsed, ok `nax-agents__run` entry with two children, the same timestamps and a blank preview `"\n  \n"` has summary texts `["Done (2 tool uses · 38s)"]` and `hiddenLines` 2.
9. [unit] `toolCardModel` of a collapsed, ok `nax-agents__run` entry with no children whose preview is 4096 bytes of `answer line` rows has a last summary row `… truncated` in the muted tone.
10. [unit] `toolCardModel` of a collapsed, ok `nax-agents__run` entry with no children whose preview is `Found it.\n... [truncated: showing 9 of 40 bytes]` has summary texts `["Done (0 tool uses · 0s)", "Found it.", "… truncated · showing 9 of 40 bytes"]`.
11. [unit] `layoutTranscript` at width 80, collapsed, of the entries `replayHistory` returns for a stored `nax-agents__run` call whose stored result is `Review clean.\nNo blockers.` draws a row ending in `Done`, a row ending in `Review clean.` and a row ending in `No blockers.`, and no row containing `tool uses`.

### US-006

1. [unit] `renderMarkdown` of a `ts` fence holding one 120-column code line, at width 40 with `wrapCode: true`, draws every row at most 40 display columns wide.
2. [unit] In that rendering, the code rows' text, with each row's `codeSide` prefix and continuation indent removed and the rows joined, equals the original 120-column line.
3. [unit] In that rendering, the first code row starts with the `codeSide` glyph and one space, followed by the first character of the code line.
4. [unit] In that rendering, every continuation row starts with the `codeSide` glyph followed by three spaces.
5. [unit] `renderMarkdown` of a `ts` fence holding a 20-column code line, at width 40 with `wrapCode: true`, draws exactly one code row between the top and bottom lines.
6. [unit] `renderMarkdown` of a `ts` fence holding a 120-column code line, at width 40 without `wrapCode`, draws that code line as one row containing the whole line.
7. [unit] `renderMarkdown` of a fence holding a line of 30 two-column CJK characters (60 columns), at width 20 with `wrapCode: true`, draws every row at most 20 display columns wide, and the code rows, prefixes removed and joined, equal the original line.
8. [unit] With `_markdownDeps.highlight` stubbed to colour the whole line as one keyword span, a `ts` fence holding one 120-column code line, rendered at width 40 with `wrapCode: true`, carries that keyword colour on the code text of every code row, continuation rows included.
9. [unit] `renderMarkdown` of a `typescript` fence holding a 30-column line, at width 8 with `minWidth: 8` and `wrapCode: true`, draws every row, the top line included, at most 8 display columns wide.
10. [unit] In that width-8 rendering, every continuation row starts with the `codeSide` glyph followed by one space.
11. [unit] `layoutTranscript` at width 80 of a reply entry whose text is a `ts` fence holding a 150-column line ending in the word `TAILWORD` draws no row wider than 80 display columns, and some row contains `TAILWORD`.
