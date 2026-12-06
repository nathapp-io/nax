# SPEC: nax chat result display - search results, more-rows, expanded arrays and diff wraps

## Summary

Make `nax chat` tool results read cleanly at any terminal width. A Grep or Glob card previews
its first result lines as one clipped row each and counts the rest, instead of drawing one
long first line that wraps across a dozen rows. A collapsed card whose result was also cut
short by nax-agent ends with one "more" row that says both things, instead of a truncation row
followed by a second `+N lines` row. The expanded (ctrl+o) key:value view of a provider result
lists a field's array one item per row instead of joining it into one `[a, b, c]` line. A wide
Edit diff line wraps after a space where it can, instead of cutting a word in half.

## Motivation

The 2026-12-06 chat UI audit (round 2, global nax 0.96.1, resumed real sessions under tmux at
140x45 and 80x24, no turn sent) listed F18-F31. Group A (F18-F24) shipped in #3131. This
feature takes group B, the items where a result is shown in an awkward shape. Each cause was
traced on main `c68ac1b09`:

- F21: a Grep card draws its first match line unclipped, so a match in a JSONL file wraps across
  about 14 rows; a Glob card draws its first directory line (`src/ a.ts b.ts c.ts ...`, every
  basename of one directory on one line) as a wrapped paragraph. Neither card says more lines
  exist. A literal search whose pattern holds a regex metacharacter (and a regex search on a
  host without ripgrep) leads its result with a one-line caveat and a blank line before the
  matches. Both tools fall to the `default` branch of `okSummary` (`src/tui/chat/tool-card.ts`),
  `textSummary`, which keeps only the first non-empty line, muted and not clipped, with
  `hidden: 0`. nax-agent's Grep returns one `path:line:text` line per match
  (`packages/nax-agent/src/tools/grep.ts`); Glob returns one `<dir>/ <b1> <b2> ...` line per
  parent directory (`packages/nax-agent/src/tools/glob.ts` `renderGrouped`).
- F25: a collapsed card whose result was cut short shows two "more" rows:
  `… truncated · showing X of Y bytes` (the last summary row, from `truncationRow` in
  `src/tui/chat/result-truncation.ts`) and then `… +N lines (ctrl+o to expand)` (drawn by
  `toolHiddenLine` in `src/tui/chat/layout.ts` from `ToolCardModel.hiddenLines`). Bash, provider
  field, agent answer and error cards all draw the truncation row last.
- F26: the expanded view of a provider result renders a field whose value is an array of
  scalars as one inline line, `argv: [nax, bot, review, 200, --profile, x]`, so a long list is
  one wrapped blob. `inlineValue` in `src/tui/chat/tool-result-fields.ts` puts every non-empty
  all-scalar array inline, collapsed or expanded; `resultFieldLines` takes no expansion state.
- F31: an Edit diff line wider than the terminal wraps mid-word at 80 columns (`computeSom` /
  `ething(...)`). `diffRows` in `src/tui/chat/layout-diff.ts` cuts a wide line with `chunkSpans`
  (`src/tui/chat/wrap.ts`), which breaks at the column budget whatever the character, by design
  (chat-polish, #3129): a diff line's spaces are content and a word wrap would drop them.

## Design

All changes are in `packages/nax` and are display-only. Tool results, the text the model
receives, and stored transcripts are unchanged.

Size limits (`bun run check:file-sizes`, part of `bun run lint`): `src/tui/chat/tool-card.ts` is
at 592 of 600 lines and `src/tui/chat/wrap.ts` at 586 of 600. US-001 moves the provider result
line logic (`providerResultLines` and `repairedFields`, about 25 lines with their comments) out
of `tool-card.ts`, which gives US-002 (about 15 lines) and US-003 (about 10 lines) room for their
additions. No story may leave `tool-card.ts` above 600 lines, and no story adds code to
`wrap.ts`.

### Integration

Symbols read, unchanged:

- `resultOf(entry)`, `resultRows(result, lines, limit, expanded)`, `emptyResult(result)`,
  `truncationTail(result)`, `textLines(text)` and `capped(items, limit, expanded)` in
  `src/tui/chat/tool-card.ts`: a card reads the marker-free body of its result, shows the first
  `limit` lines as clipped plain rows while collapsed (every line, unclipped, when expanded),
  counts the rest in `hidden`, and ends with the muted truncation row when nax-agent cut the
  result short. `emptyResult` is `Done` followed by that row.
- `truncationRow(marker)` in `src/tui/chat/result-truncation.ts`: `… truncated` or
  `… truncated · showing <shown> of <total> bytes`. Its text always begins `… ` (U+2026 then a
  space).
- `closeTruncatedJson(text)` in `src/tui/chat/result-truncation.ts`.
- The chat theme from `resolveChatTheme` (`src/tui/chat/theme.ts`): every layout AC below draws with the default (unicode) theme,
  whose `glyphs.ellipsis` is `…`.
- `chunkSpans(spans, budgets)` in `src/tui/chat/wrap.ts`: cuts at the column budget between
  grapheme clusters, keeping every space.
- `cardRows`, `cardIndent`, `EXPAND_HINT` (`lines (ctrl+o to expand)`) and `HIDDEN_LINE_MARK`
  (`+`) in `src/tui/chat/layout.ts` / `layout-lines.ts`.

Symbols changed. The baseline exists only to locate the code; implement the target.

- `resultFieldLines(text)` in `src/tui/chat/tool-result-fields.ts`.
  Baseline: `resultFieldLines(text: string)`; a field whose value is a non-empty array holding
  no object and no array reads inline, `key: [a, b, c]`.
  Target: `resultFieldLines(text: string, options?: { readonly expanded?: boolean })`. With
  `expanded` unset or `false` the output is exactly as today. With `expanded: true`, a field
  (at any depth) whose value is a non-empty all-scalar array reads as a block: `key:` on its own
  line, then one `- <item>` line per item one level deeper, each item rendered as an item is
  today (a scalar's text, a multi-line string's lines). An array that is itself an item of an
  array (`- [1, 2]`) stays inline. An empty array still reads `key: []`.
- `providerResultLines(result)` and `repairedFields(body)` in `src/tui/chat/tool-card.ts`.
  Baseline: private functions of `tool-card.ts` taking the card's `CardResult`.
  Target: moved to the new leaf module `src/tui/chat/provider-result-lines.ts` as the export
  `providerResultLines(body: string, options: { readonly truncated: boolean; readonly expanded:
  boolean }): readonly string[]`, with the same rules (fields when the body is JSON, else the
  fields of the JSON a truncated body still closes to, else the body's own lines) and passing
  `expanded` to `resultFieldLines`. `providerSummary` in `tool-card.ts` calls it. The module
  never imports `tool-card.ts`: it keeps its own private plain-object check (`isPlainObject`
  stays in `tool-card.ts`, where `askHumanArg` uses it) and takes a body's lines from
  `contentLines` in `card-text.ts`, which is what `textLines` returns.
- `okSummary(entry, expanded)` in `src/tui/chat/tool-card.ts`.
  Baseline: `Grep` and `Glob` take the `default` branch, `textSummary`.
  Target: `Grep` and `Glob` show their result through `resultRows` and `emptyResult`. A body
  with no non-blank line (empty, or only blank lines) is `emptyResult`: `Done`, then the
  truncation row when the result was cut short. Otherwise, collapsed: the body's non-blank lines,
  the first `SEARCH_PREVIEW_LINES` (new exported constant, `3`) of them as clipped plain rows,
  the remaining non-blank lines counted in `hiddenLines` (blank lines are never shown and never
  counted), then the truncation row when cut short. Expanded: every content line of the body
  (inner blank lines kept, trailing ones dropped, as `textLines` gives), unclipped, then the
  truncation row when cut short. Grep's leading caveat line is a result line like any other.
- `ToolCardModel` in `src/tui/chat/tool-card.ts`.
  Baseline: `{ title, arg?, tone, sandbox?, summary, diff, hiddenLines }`.
  Target: adds `readonly endsInTruncationRow?: true`. `toolCardModel` sets it when the entry's
  result was cut short (the `truncated` of `resultOf(entry)`: a marker line, or a preview that
  filled the byte cap) and the last line of `summary` is in the muted tone with text equal to
  `truncationRow` of that result's marker; otherwise the field is absent. This reads the model's
  own summary, so every card that draws the truncation row last gets the flag - Bash, Grep,
  Glob, provider field, agent answer and error cards, a Write or Edit held for project rules
  included - without changing `errorRows`, `agentAnswerRows` or their return types. `summary`
  and `hiddenLines` are unchanged.
- `toolLines(entry, context)` and `toolHiddenLine(model, context)` in `src/tui/chat/layout.ts`.
  Baseline: header, every summary row, the diff, then the hidden row `… +N lines (ctrl+o to
  expand)` when `hiddenLines > 0`.
  Target: when `hiddenLines > 0` and `endsInTruncationRow` is set, the last summary line is not
  drawn as a row of its own; the hidden row instead reads `<ellipsis> +N lines (ctrl+o to
  expand) · <truncation>` where `<truncation>` is that summary line's text with its leading
  `… ` removed (`truncated` or `truncated · showing X of Y bytes`). In every other case the card
  draws as today: a card with `hiddenLines` 0 (every expanded card included) keeps its
  truncation row, and a card without the flag keeps its hidden row unchanged.
- `diffRows(line, context)` in `src/tui/chat/layout-diff.ts`.
  Baseline: a line wider than the text columns is cut at each row's column budget.
  Target: each row of a line that does not fit ends after the last space that lies within the
  row's budget and has at least one non-space character before it on that same row; the space
  stays at the end of the row it ends. A row with no such space (one word wider than the
  budget, or only leading spaces before the budget) is cut at the budget as today. Joining a
  line's rows still gives back its text exactly, every row still fits its budget, and every
  continuation row still repeats the indent and a blank sign column. Budgets and widths are
  measured in display columns, as today. A line that fits is drawn
  as today. A word exactly as wide as the budget and followed by a space is cut at the budget (the
  space is past the budget), so the next row starts with that space. The break search lives in
  `layout-diff.ts`, not in `wrap.ts`.

New exported symbols:

- `SEARCH_PREVIEW_LINES` (`3`) in `src/tui/chat/tool-card.ts`.
- `providerResultLines` in `src/tui/chat/provider-result-lines.ts` (above).

### Failure Handling

| Case | Behaviour |
|:---|:---|
| A Grep or Glob result is empty or only blank lines | The card says `Done`, as `emptyResult` does today for a provider card. |
| A Grep result leads with a caveat line and a blank line | Collapsed, the caveat is the first preview row and the blank line is skipped; expanded, both are drawn. |
| A Grep or Glob result was cut short and its body holds only the marker | `Done`, then the truncation row. |
| A collapsed card's result was cut short but nothing is withheld (`hiddenLines` 0) | The truncation row stays the last summary row and no hidden row is drawn. |
| A diff line has no space a row could end after | That row is cut at its column budget, as today. |
| `resultFieldLines` is given text that is not JSON | `undefined`, expanded or not, as today. |

## Out of Scope

- Tool results and the text the model receives are unchanged: nax-agent's Grep and Glob output, the truncation marker, and every provider result.
- A Grep card does not count matches or files, group matches by file, or highlight the match; it previews result lines as they came.
- A Glob card does not split a directory line into one row per file; a collapsed directory line is clipped and an expanded one wraps.
- The collapsed key:value view keeps all-scalar arrays inline (`key: [a, b, c]`) and clipped; only the expanded view lists them as items.
- Card types that draw no truncation row today (Read, Write, Edit, Skill, Delete, Todo, ask_human, and tools that take `textSummary`) still draw none.
- Word-boundary wrapping applies to Edit diff rows only; Bash, provider, error and agent result rows keep their current clip-or-wrap rules.
- The remaining round-2 audit items: the /resume and jobs list rows (F27), /agents dropped rows (F28), /skills paths and /mcp columns (F29), a /feature picker (F30), and the image placeholder spacing (F17).
- `docs/guides/chat.md` wording is not changed.

## Stories

### US-001: The expanded key:value view lists array items one per row

Workdir: packages/nax. No dependencies.

`resultFieldLines` takes an `expanded` option and, when it is set, lays a field's all-scalar
array out as a block of `- item` lines. The provider result line logic moves out of
`tool-card.ts` into `provider-result-lines.ts`, which passes the card's expansion through.

### US-002: Grep and Glob cards preview clipped result lines and count the rest

Workdir: packages/nax. Depends on US-001.

`okSummary` gives `Grep` and `Glob` a result summary like a Bash card's: the first
`SEARCH_PREVIEW_LINES` lines clipped while collapsed, the rest counted, every line when
expanded, the truncation row when cut short. It depends on US-001 for the line headroom in
`tool-card.ts`.

### US-003: A cut-short collapsed card ends with one more-row

Workdir: packages/nax. Depends on US-002.

`ToolCardModel` says when its last summary line is the truncation row, and the layout folds
that row into the hidden-lines row when both would be drawn. It depends on US-002 because both
add lines to `tool-card.ts` and the Grep/Glob summary is one of the cards the fold applies to.

### US-004: A wide Edit diff line wraps after a space

Workdir: packages/nax. No dependencies.

`diffRows` ends each row of a line that does not fit after the last space the row can take,
falling back to the column cut when there is none.

### Context Files

**US-001**

- `packages/nax/src/tui/chat/tool-result-fields.ts` - `resultFieldLines`, `inlineValue`, `blockLines`, to change.
- `packages/nax/src/tui/chat/tool-card.ts` - `providerResultLines`, `repairedFields`, `providerSummary`.
- `packages/nax/src/tui/chat/result-truncation.ts` - `closeTruncatedJson`.
- `packages/nax/test/unit/tui/chat/tool-result-fields.test.ts` - the existing renderer cases, which keep passing unchanged; the new `expanded` cases are added to this file (129 lines).

**US-002**

- `packages/nax/src/tui/chat/tool-card.ts` - `okSummary`, `resultRows`, `emptyResult`, `bashSummary`.
- `packages/nax-agent/src/tools/grep.ts` - the Grep result format.
- `packages/nax-agent/src/tools/glob.ts` - the Glob result format.
- `packages/nax/src/tui/chat/layout.ts` - how a clipped summary row is drawn.

**US-003**

- `packages/nax/src/tui/chat/tool-card.ts` - `ToolCardModel`, `toolCardModel`, `truncationTail`.
- `packages/nax/src/tui/chat/tool-card-error.ts` - `errorRows` and `heldRows`, which draw the truncation row last.
- `packages/nax/src/tui/chat/tool-card-agent.ts` - `agentAnswerRows`, which draws the truncation row last.
- `packages/nax/src/tui/chat/layout.ts` - `toolLines`, `toolHiddenLine`, `toolSummaryLines`.
- `packages/nax/src/tui/chat/result-truncation.ts` - `truncationRow`.

**US-004**

- `packages/nax/src/tui/chat/layout-diff.ts` - `diffRows`, to change; the break search goes here.
- `packages/nax/src/tui/chat/wrap.ts` - `chunkSpans`, the current cut.
- `packages/nax/test/unit/tui/chat/layout-diff.test.ts` - the existing diff row cases, which keep passing unchanged; the new word-boundary cases are added to this file (115 lines).

### Creates

**US-001**

- `packages/nax/src/tui/chat/provider-result-lines.ts` - `providerResultLines` and its JSON repair step, moved out of `tool-card.ts`; a leaf module that never imports `tool-card.ts`.
- `packages/nax/test/unit/tui/chat/provider-result-lines.test.ts` - tests for the moved function.

**US-002**

- `packages/nax/test/unit/tui/chat/tool-card-search.test.ts` - tests for the Grep and Glob cards (`tool-card.test.ts` is at 724 of 800 lines).

**US-003**

- `packages/nax/test/unit/tui/chat/layout-more-row.test.ts` - model and layout tests for the folded more-row (`layout.test.ts` is at 790 of 800 lines).

### Modifies

**US-001**

None. `resultFieldLines` without the option, and every collapsed provider card, render exactly as today; no existing test renders an expanded provider card whose fields hold an all-scalar array.

**US-002**

- `packages/nax/test/unit/tui/chat/tool-card.test.ts` - the test "shows the first non-empty preview line of any other tool" builds a `Glob` card with preview `3 files\na\nb` and expects the single muted summary row `3 files`. Glob now previews result lines, so that test no longer describes "any other tool". Change its tool to `Git` (input `{ subcommand: "status" }`), which still takes `textSummary`, and keep the expected summary `[{ text: "3 files", tone: "muted" }]`. The neighbouring test "says Done for a tool whose preview is empty" (a `Glob` card with an empty preview) keeps passing unchanged.

**US-003**

None. `summary` and `hiddenLines` are unchanged for every card, so the model tests that pin a truncation row as the last summary line keep passing, and no existing layout test draws a collapsed card that is both cut short and withholding lines.

**US-004**

None. The existing `layout-diff.test.ts` cases cut lines with no inner space (a run of letters, or leading spaces followed by one word), which the column cut still handles.

### Seams

- US-001: `providerResultLines` moves to `provider-result-lines.ts`; `toolCardModel` consumes it through `providerSummary`. The seam ACs enter at `toolCardModel` and at `layoutTranscript`, which passes the transcript's expansion state down.
- US-003: `endsInTruncationRow` is a new field set by `toolCardModel` and read by the layout. The seam ACs enter at `layoutTranscript`, the transcript's outermost layout entry point.

## Acceptance Criteria

### US-001

1. [unit] `resultFieldLines('{"argv":["nax","bot","review"]}')` returns `["argv: [nax, bot, review]"]`.
2. [unit] `resultFieldLines('{"argv":["nax","bot","review"]}', { expanded: false })` returns `["argv: [nax, bot, review]"]`.
3. [unit] `resultFieldLines('{"argv":["nax","bot","review"]}', { expanded: true })` returns `["argv:", "  - nax", "  - bot", "  - review"]`.
4. [unit] `resultFieldLines('{"job":{"argv":["a","b"]}}', { expanded: true })` returns `["job:", "  argv:", "    - a", "    - b"]`.
5. [unit] `resultFieldLines('{"ids":[1,true,null]}', { expanded: true })` returns `["ids:", "  - 1", "  - true", "  - null"]`.
6. [unit] `resultFieldLines('{"tags":[]}', { expanded: true })` returns `["tags: []"]`.
7. [unit] `resultFieldLines('{"rows":[[1,2],"x"]}', { expanded: true })` returns `["rows:", "  - [1, 2]", "  - x"]`, keeping an array that is itself an item inline.
8. [unit] `resultFieldLines('{"log":["a\\nb","c"]}', { expanded: true })` returns `["log:", "  - a", "    b", "  - c"]`.
9. [unit] `resultFieldLines("not json", { expanded: true })` returns `undefined`.
10. [unit] `resultFieldLines('{"jobs":[{"argv":["a"]}]}', { expanded: true })` returns `["jobs:", "  - argv:", "      - a"]`.
11. [unit] `providerResultLines` is importable from `src/tui/chat/provider-result-lines.ts` and, given body `{"a":"1"}` with `{ truncated: false, expanded: false }`, returns `["a: 1"]`.
12. [unit] `providerResultLines` given body `{"a":"1","b":"tw` with `{ truncated: true, expanded: false }` returns `["a: 1"]`.
13. [unit] `providerResultLines` given body `{"a":"1","b":"tw` with `{ truncated: false, expanded: false }` returns `['{"a":"1","b":"tw']`.
14. [unit] `toolCardModel` for a finished, expanded provider entry `nax-jobs__list` whose preview is `{"argv":["nax","bot","review"]}` shows the summary rows `argv:`, `  - nax`, `  - bot`, `  - review`.
15. [unit] `toolCardModel` for the same provider entry collapsed shows the single summary row `argv: [nax, bot, review]`.
16. [unit] `layoutTranscript` at width 100, expanded, for a finished provider entry `nax-jobs__list` whose preview is `{"argv":["a","b"]}` draws the rows `argv:`, `  - a` and `  - b` after the card's result prefix and indent, and no row containing `lines (ctrl+o to expand)`.

### US-002

1. [unit] `SEARCH_PREVIEW_LINES` is importable from `src/tui/chat/tool-card.ts` and equals `3`.
2. [unit] `toolCardModel` for a finished, collapsed `Grep` entry whose preview is five lines `a.ts:1:x` through `e.ts:5:x` shows the summary rows `a.ts:1:x`, `b.ts:2:x`, `c.ts:3:x`.
3. [unit] `toolCardModel` for that collapsed `Grep` entry reports `hiddenLines` `2`.
4. [unit] `toolCardModel` for that collapsed `Grep` entry marks every summary row `clip: true` in the plain tone.
5. [unit] `toolCardModel` for the same `Grep` entry expanded shows all five lines as plain rows with no `clip` flag and reports `hiddenLines` `0`.
6. [unit] `toolCardModel` for a finished, collapsed `Glob` entry whose preview is `src/ a.ts b.ts\ntest/ a.test.ts` shows the summary rows `src/ a.ts b.ts` and `test/ a.test.ts` and reports `hiddenLines` `0`.
7. [unit] `toolCardModel` for a finished `Grep` entry whose preview is `no matches for "foo"` shows the single summary row `no matches for "foo"`.
8. [unit] `toolCardModel` for a finished `Glob` entry whose preview is empty shows the single summary row `Done`.
9. [unit] `toolCardModel` for a finished, collapsed `Grep` entry whose preview is `a.ts:1:x\n... [truncated: showing 10 of 20 bytes]` shows the summary rows `a.ts:1:x` and `… truncated · showing 10 of 20 bytes`.
10. [unit] `toolCardModel` for a finished `Grep` entry whose preview is only `... [truncated]` shows the summary rows `Done` and `… truncated`.
11. [unit] `layoutTranscript` at width 40 for one finished, collapsed `Grep` entry whose preview is one line of 200 characters with no line break draws that result as exactly one summary row, ending in `…`, no wider than 40 columns.
12. [unit] `toolCardModel` for a finished `Read` entry with preview `a\nb` keeps its summary row `Read 2 lines`.
13. [unit] `toolCardModel` for a finished, collapsed `Grep` entry whose preview is `The search was performed literally and regex metacharacters were not interpreted.\n\na.ts:1:x.y\nb.ts:2:x.y` shows the summary rows `The search was performed literally and regex metacharacters were not interpreted.`, `a.ts:1:x.y`, `b.ts:2:x.y` and reports `hiddenLines` `0`.
14. [unit] `toolCardModel` for that same `Grep` entry expanded shows four rows, the second one empty.
15. [unit] `toolCardModel` for a finished `Glob` entry whose preview is `" \n "` shows the single summary row `Done`.

### US-003

1. [unit] `toolCardModel` for a finished, collapsed `Bash` entry whose preview is `l1\nl2\nl3\nl4\nl5\n... [truncated: showing 10 of 20 bytes]` sets `endsInTruncationRow` to `true`.
2. [unit] `toolCardModel` for a finished, collapsed `Bash` entry whose preview is `l1\nl2` has no `endsInTruncationRow` field.
3. [unit] `toolCardModel` for a collapsed `Bash` entry with status `error` whose preview is `exit 2\ne1\ne2\ne3\ne4\ne5\n... [truncated: showing 5 of 9 bytes]` sets `endsInTruncationRow` to `true`.
4. [unit] `toolCardModel` for a finished, collapsed `nax-agents__run` entry whose preview is five answer lines followed by `... [truncated: showing 9 of 40 bytes]` sets `endsInTruncationRow` to `true`.
5. [unit] `toolCardModel` for a finished, collapsed provider entry `nax-jobs__list` whose preview is `{"a":"1","b":"2","c":"3","d":"4","e":"5"}\n... [truncated]` sets `endsInTruncationRow` to `true` and keeps `… truncated` as its last summary line.
6. [unit] `layoutTranscript` with the default (unicode) theme at width 100, collapsed, for a finished `Bash` entry whose preview is `l1\nl2\nl3\nl4\nl5\n... [truncated: showing 10 of 20 bytes]` draws the row `… +2 lines (ctrl+o to expand) · truncated · showing 10 of 20 bytes` after the indent.
7. [unit] `layoutTranscript` for that same collapsed `Bash` entry draws no row whose text after the indent is `… truncated · showing 10 of 20 bytes`.
8. [unit] `layoutTranscript` at width 100, collapsed, for a finished provider entry `nax-jobs__list` whose preview is `{"a":"1","b":"2","c":"3","d":"4","e":"5"}\n... [truncated]` draws the row `… +2 lines (ctrl+o to expand) · truncated` after the indent.
9. [unit] `layoutTranscript` at width 100, collapsed, for a `Bash` entry with status `error` whose preview is `exit 2\ne1\ne2\ne3\ne4\ne5\n... [truncated: showing 5 of 9 bytes]` draws the row `… +2 lines (ctrl+o to expand) · truncated · showing 5 of 9 bytes` as its last row.
10. [unit] `layoutTranscript` at width 100, collapsed, for a finished `Bash` entry whose preview is `l1\n... [truncated: showing 10 of 20 bytes]` draws `… truncated · showing 10 of 20 bytes` as its last row and no `+N lines` row.
11. [unit] `layoutTranscript` at width 100, expanded, for a finished `Bash` entry whose preview is `l1\nl2\nl3\nl4\nl5\n... [truncated: showing 10 of 20 bytes]` draws `… truncated · showing 10 of 20 bytes` as its last row and no `+N lines` row.
12. [unit] `layoutTranscript` at width 100, collapsed, for a finished `Bash` entry whose preview is `l1\nl2\nl3\nl4\nl5` draws `… +2 lines (ctrl+o to expand)` as its last row.
13. [unit] `toolCardModel` for a collapsed `Write` entry with status `error` whose preview is rule delivery text for rule `cli` cut by the preview byte cap with a `... [truncated]` marker line sets `endsInTruncationRow` to `true`.
14. [unit] `layoutTranscript` at width 100, collapsed, for that held and cut `Write` entry draws the danger row `held for project rules: cli` followed by a last row that starts `… +` and ends ` lines (ctrl+o to expand) · truncated`.
15. [unit] `layoutTranscript` at width 100, collapsed, for a finished `nax-agents__run` entry with no children whose preview is five answer lines followed by `... [truncated: showing 9 of 40 bytes]` draws `… +2 lines (ctrl+o to expand) · truncated · showing 9 of 40 bytes` as its last row.
16. [unit] `toolCardModel` for a finished, collapsed `Read` entry whose preview ends with a `... [truncated]` marker line has no `endsInTruncationRow` field.

### US-004

1. [unit] `diffRows` for an added line `alpha beta gamma delta epsilon` at width 30 (24 text columns) returns two rows whose text after the indent is `+alpha beta gamma delta ` and ` epsilon`.
2. [unit] `diffRows` for a removed line `const value = computeSomething(alpha, beta);` at width 30 returns three rows whose text after the indent is `-const value = `, ` computeSomething(alpha, ` and ` beta);`.
3. [unit] `diffRows` for that removed line at width 30 returns rows whose texts, each with the indent and the one sign column removed, join to exactly `const value = computeSomething(alpha, beta);`.
4. [unit] `diffRows` for an added line `    if (x) { return yes; } else { no(); }` at width 30 returns two rows whose text after the indent is `+    if (x) { return ` and ` yes; } else { no(); }`.
5. [unit] `diffRows` for an added line of 30 letters with no space at width 30 returns the rows `+` followed by its first 24 letters and ` ` followed by the last 6, as the column cut gives.
6. [unit] `diffRows` for an added line `    ` followed by 26 letters at width 30 returns the same rows as today's column cut, because no space has a non-space character before it on the first row.
7. [unit] `diffRows` for an added line `a b` at width 30 returns the single row `+a b` after the indent.
8. [unit] `diffRows` for every row it returns for a line of 100 words at width 30 gives a row no wider than 30 display columns.
9. [unit] `diffRows` for an added line `abcdefghijklmnopqrstuvwx yz` (a 24-letter word, a space, `yz`) at width 30 returns two rows whose text after the indent is `+abcdefghijklmnopqrstuvwx` and `  yz`.
10. [unit] `layoutTranscript` at width 30, expanded, for a finished `Edit` entry whose `new_string` is `alpha beta gamma delta epsilon` and `old_string` is `x` draws the added line as the rows `+alpha beta gamma delta ` and ` epsilon` after the indent.
