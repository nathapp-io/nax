# SPEC: nax chat polish - card rows, wrapping, todo panel, listings and pickers

## Summary

Polish the `nax chat` screen where the 2026-12-05 UI audit found it reads badly. A tool result's
trailing blank lines no longer add empty rows under its card, and the todo card states its count
once. A long token with no spaces (minified JSON, a URL) wraps after punctuation instead of in the
middle of a word, and a wrapped Edit diff line keeps its `-`/`+` column. The todo panel opens with
a rule header and indents its items, so it no longer reads as transcript text. `/sessions` says when
there are none and lists title, time and id in aligned columns; `/plugins` aligns its columns and
drops zero counts. `/help` shows one key per row with its action in one column, and its bottom rule says how
many rows the window withholds.

## Motivation

The 2026-12-05 chat UI audit (global nax 0.96.0, resumed real sessions under tmux at 140x45 and
80x24) listed F1-F17. F1-F5 and F9-F11 shipped in #3128. This feature takes the rest except F17.
Each cause was traced on main `c9c670422`:

- F6: a Bash card is followed by two blank rows instead of one. Reproduced 12-06 by resuming
  session f74aed0b: the `gh pr checks` result is stored as `exit 0\n[{"bucket":"pass","n":11}]\n\n`.
  `tool-card.ts` `textLines` calls `splitLines`, which removes only ONE trailing newline, so the
  result keeps an empty last line. That line is drawn as an indent-only row, then
  `layoutTranscript` adds its one-row separator between entries.
- F7: an expanded Bash row of minified JSON or a long URL breaks mid-word (`SUCC|ESS`, `ht|tps`).
  `wrap.ts` `fill` splits words only at spaces. A token wider than the row is cut glyph by glyph
  at the row width, whatever it contains.
- F8: a wrapped `-`/`+` diff line loses its marker column. `layout.ts` `toolDiffLines` draws
  `sign + text` as one span behind the card indent and wraps it with `prefixedLine`. The
  continuation rows get unstyled blanks as wide as the indent only, so the text continues in the
  sign column and outside the diff band.
- F12: the todo card reads `Todo ⎿ Todo · 2/3`. The card title is `Todo` (`TITLES`) and
  `todoSummary` starts its summary with `Todo · ` again.
- F13: the todo panel is drawn as plain rows directly under the transcript: the header `Todo 1/3`
  at column 0 and items at column 1 (`layout-todo.ts` `todoPanelLines`), with no rule or colour.
  Under a `※ resumed` line it reads as transcript text.
- F14: `/sessions` prints nothing when there are no sessions (the `sessions` case in
  `slash-commands.ts` loops over the rows and calls `show` once per row). Otherwise it prints raw
  `<uuid> <title>` lines with no time and nothing aligned.
- F15: `/plugins` lines are `<id>  skills 1, commands 0, agents 2, mcp 1`. Ids of different
  lengths leave the counts ragged, and every zero count is printed.
- F16: `/help` at 80x24 shows the built-ins and hides the keyboard rows below the window. Nothing
  says rows were withheld. Each keyboard row is a whole line of several `key  action` pairs
  (`help-text.ts` `CHAT_KEYBOARD_HELP`), so no key column lines up.

## Design

All changes are display-only, in `packages/nax`. Nothing a model sees changes: tool results,
transcripts, session storage and the catalog are untouched.

Size limits (`bun run check:file-sizes`): `tool-card.ts` is at 600 of 600 lines and must not
grow, and `ChatApp.tsx` is grandfathered at 1551 lines and must not grow. Every story below puts
new logic in the small modules it names and changes only call sites in those two files.

### Integration

Symbols read, unchanged:

- `cardIndent(theme)` and `resultPrefix(theme)` in `packages/nax/src/tui/chat/layout-lines.ts`: the
  card indent (five columns at the default glyphs) and the `  ⎿  ` result prefix.
- `chunkSpans(spans, budgets)` in `packages/nax/src/tui/chat/wrap.ts`: cuts styled spans into rows
  by display width, keeping every space; the code-line rule `wrapCode` already uses.
- `DiffLine` (`{ sign: " " | "-" | "+"; text: string }`) and `diffLines` in
  `packages/nax/src/tui/chat/tool-card-diff.ts`.
- `relativeTime(updatedAt, nowMs)` in `packages/nax/src/tui/chat/relative-time.ts`: `""` for a
  null or unparsable time, otherwise `just now`, `N min ago`, `N h ago`, `yesterday` or `Mon D`.
- `sessionTitleText(title, sessionId)` from `@/chat`: `untitled <first 8 of id>` for a null title.
- `ChatSessionRow` (`sessionId`, `title`, `updatedAt`, optional `heldByPid`) from `@/chat`.
- `displayWidth` and `sanitizeText` from `packages/nax/src/tui/chat/styled-line.ts`.
- `theme.glyphs.rule` (`─`, ASCII `-`) in `packages/nax/src/tui/chat/theme.ts`.

Symbols this feature changes. The baseline only locates the code. The target is the interface to
implement.

- `splitLines` in `card-text.ts`. Baseline: the only text-splitting helper; it removes one
  trailing newline. Target: unchanged, and a new sibling `contentLines(text: string): readonly
  string[]` in the same leaf module returns `splitLines(text)` with every trailing line that is
  empty or whitespace-only removed (inner blank lines are kept). A blank text has none.
- `textLines` in `tool-card.ts`. Baseline: `text.trim() === "" ? [] : splitLines(text)`.
  Target: returns `contentLines(text)`. The import of `card-text.ts` gains `contentLines`, so
  the file's line count does not grow. `textLines` also feeds provider results and agent answers,
  and the change applies to them on purpose: no card draws a result's trailing blank lines.
- `todoSummary` in `tool-card.ts`. Baseline: `Todo · done/total`, `Todo · cleared`,
  `Todo · updated`. Target: `done/total done` (for example `1/3 done`), `cleared`, `updated`,
  still one muted line, and its doc comment says so in place. The card title stays `Todo`.
- `fill` in `wrap.ts` (private, reached through `wrap` and `wrapSpans`). Baseline: words split at
  spaces; a word wider than the row is cut glyph by glyph. Target: see § Break points. `fill` is
  shared, so the rule applies everywhere it wraps: card rows, reply paragraphs and headings,
  table cells, the job panel and choice questions.
- `toolDiffLines` in `layout.ts`. Baseline: `prefixedLine([styled(sign + text, style)],
  [styled(indent, style)], context)` per diff line; `diffStyle` is private to `layout.ts`.
  Target: `model.diff.flatMap((line) => diffRows(line, context))`, with `diffRows` and the
  moved `diffStyle` in a new module `layout-diff.ts`. See § Diff rows.
- `TodoGlyphs` and `todoPanelLines` in `layout-todo.ts`. Baseline: glyphs `done`, `active`,
  `pending`, `more`; header `Todo d/t` (or `Todo t/t done`) at column 0, item rows
  ` <glyph> <text>`, overflow row `<more> N more`. Target: `TodoGlyphs` gains `rule: string`, and
  the rows are as § Todo panel states. `TODO_PANEL_MAX_ROWS` and the windowing are unchanged.
- `todoPanelRows` in `todo-panel.ts`. Baseline: returns `readonly string[]`. Target: returns
  `readonly StyledLine[]`. Row 0 (the header) is one span coloured `muted`, and every other row is
  one span with no colour. It passes `rule: theme.glyphs.rule` in the glyphs. `ChatApp.tsx` draws
  each row with `line={row}` in place of `line={[{ text }]}`, and keeps using `.length` for the
  desired panel rows.
- The `sessions` case of `runSlashCommand` in `slash-commands.ts`. Baseline: one `show` per row,
  nothing for no rows. Target: exactly one
  `show(formatSessionsListing(await host.listSessions(), Date.now()))`, where
  `formatSessionsListing` is new in `session-listing.ts`. See § Sessions listing.
- `packageLines`, `packageCounts` and `formatPluginsListing` in
  `packages/nax/src/resources/listing.ts`. Target: § Plugins listing.
- `CHAT_KEYBOARD_HELP` in `help-text.ts`. Baseline: a literal ten-line string. Target: derived
  from the new export `CHAT_KEYS: readonly KeyHelp[]` (`interface KeyHelp { readonly key: string;
  readonly action: string }`) as `Keyboard` followed by one `<key>  <action>` line per entry.
- `keyboardEntries` in `help-picker.ts`. Baseline: `{ value: "", label: <whole line> }` per line
  of the block. Target: `{ value: "", label: <key padded to KEY_COLUMNS>  <action> }` per
  `CHAT_KEYS` entry, with no `detail`, where `KEY_COLUMNS` is the widest key in `CHAT_KEYS` (13,
  `shift+up/down`). Keyboard entries carry no `detail`, so `labelColumns` still measures only the
  built-ins and their descriptions stay at the column they use today. The heading entry
  `{ value: "", label: "Keyboard" }` stays.
- `pickerLayout` in `Picker.tsx`. Baseline: the closing rule is `ruleRow` across the picker.
  Target: for the `help` kind only, § Help window cue.

### Break points

`fill` gains one rule, applied only to a word wider than the whole row (`width`). A word that
fits within `width` is placed exactly as today, even when it contains a break character.

An over-wide word is split into pieces after each break character. The break characters are
`,` `;` `/` `&` `?` `|`, and the break character stays at the end of its piece. The first piece
carries the word's separator and the later pieces carry none. Each piece is then placed by the
ordinary greedy rule: it joins the current row when it fits, otherwise it starts a new row. A
piece that is itself wider than `width` is cut at the row width exactly as an over-wide word is
cut today. No other character is a break point. `:` `.` `-` `=` and `"` are not, so
`"conclusion":"SUCCESS"` never breaks inside its quotes.

### Diff rows

`diffRows(line: DiffLine, context: LayoutContext): readonly StyledLine[]` in the new
`packages/nax/src/tui/chat/layout-diff.ts`. With `indent = cardIndent(context.theme)`,
`style = diffStyle(line.sign, context.theme)` and `text = oneLine(sanitizeText(line.text))`:

- When `indent`, the sign and `text` fit in `context.width` display columns, the result is one
  row, `indent` + `line.sign` + `text`, exactly as today: leading and trailing spaces are kept.
- Otherwise `text` is cut into pieces by display width with `chunkSpans`, every piece fitted to
  `max(1, context.width - displayWidth(indent) - 1)` columns. This is the code-line rule, not a
  word wrap: no space is dropped or moved, and joining the pieces restores `text`.
- The first row is `indent`, then `line.sign`, then the first piece. Every continuation row is
  `indent`, then one space in the sign column, then the next piece, so its text starts in the
  same column as the first row's text.
- Every span of every row, indent and sign column included, carries `style`. A banded line is
  banded across its whole drawn width on every row.
- An empty text is one row: `indent` and the sign.

`diffStyle` moves unchanged: no style for `" "`, the `diffRemove`/`diffAdd` background when the
theme defines it, otherwise the `danger`/`success` colour.

### Todo panel

`todoPanelLines(list, { maxRows, width, glyphs })`, with `R = glyphs.rule`:

- The header is `R R Todo d/t ` (two rules, a space, the count, a space) followed by `R`
  repeated to fill `width` display columns. When every item is done the count reads
  `Todo t/t done`, as now. A header wider than `width` is cut at `width`.
- An item row is two spaces, the item's glyph, a space and the sanitized text, cut to `width`.
- The overflow row is two spaces, then `<more> N more`, cut to `width`.
- Row counts, windowing, focus and the all-done single row are unchanged.

### Sessions listing

`formatSessionsListing(rows: readonly ChatSessionRow[], nowMs: number): string` in the new
`packages/nax/src/tui/chat/session-listing.ts`:

- No rows: the single line `no saved sessions in this directory`.
- Otherwise one line per row, in the given order: title column, two spaces, time column, two
  spaces, the full `sessionId`, then `  in use by pid N` when `heldByPid` is set.
- The title is `singleRow(sessionTitleText(title, sessionId))` (controls stripped, line breaks
  made spaces). A title wider than `SESSION_TITLE_COLUMNS` (24) display columns is cut to 23
  columns plus `…`. Titles are padded with spaces to the widest displayed title in the list. With
  a 36-character id and the widest time (`NN min ago`, 10 columns) a row is at most 74 columns, so
  it fits an 80-column chat without wrapping; a held row's `  in use by pid N` suffix may wrap.
- The time is `relativeTime(updatedAt, nowMs)`, or `-` when that is empty, padded to the widest
  time in the list.
- Padding is measured in display columns, so a wide-character title still aligns.

### Plugins listing

In `formatPluginsListing`:

- A Claude Code package line is `<id padded>  <counts>`. Ids are padded to the widest package id
  in the Claude Code section. Diagnostic lines and the hooks note are unchanged.
- `<counts>` lists only the non-zero counts of `skills`, `commands`, `agents`, `mcp`, in that
  order, joined by `, `. A package with hooks still ends with `hooks N (not run by nax)`. A
  package with no non-zero count and no hooks reads `nothing declared`.
- A nax plugin line is `<name padded>  <provides joined by ", ">`, names padded to the widest
  nax plugin name.

### Help keys

`CHAT_KEYS`, in this order:

| key | action |
|:---|:---|
| `enter` | `send` |
| `shift+enter` | `newline (also alt+enter, ctrl+j)` |
| `pgup/pgdn` | `scroll a page` |
| `shift+up/down` | `scroll a line` |
| `home/end` | `top / latest` |
| `ctrl+o` | `expand/collapse details` |
| `ctrl+g` | `jobs` |
| `shift+tab` | `cycle mode` |
| `ctrl+t` | `cycle reasoning effort` |
| `ctrl+v` | `paste image` |
| `esc` | `close overlay or interrupt turn` |
| `ctrl+b` | `move the running command to the background (twice in tmux)` |
| `ctrl+c` | `quit when idle; interrupt when running (again to quit)` |
| `ctrl+s` | `steer the running turn (or interrupt and send)` |
| `up` | `edit queued messages (empty prompt)` |

Each keyboard entry's label is the key padded to `KEY_COLUMNS` (13), two spaces and the action, so
every action starts at the same column. The longest row is `ctrl+b`'s: the 2-column pointer, 13,
2 and 58 columns, 75 in all, so it fits 80 columns.

### Help window cue

For the `help` picker kind only, `pickerLayout` computes `first` and `rows` as today. With
`above = first` and `below = entries.length - first - rows`, the closing rule row becomes:

- Both zero: `ruleRow` across the picker, as today.
- Otherwise: two rule glyphs, a space, the cue, a space, then the rule glyph repeated to the
  picker's columns. The cue is `N more below` (only `below`), `N more above` (only `above`) or
  `A above · B below` (both). The rule glyphs keep the `border` colour; the cue and the spaces around it are `muted`.
- The row is cut to the picker's columns like every row. No row is added, and
  `pickerRows`/`measurePicker` are unchanged. Every other picker kind draws its closing rule as
  today.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Result made only of blank lines | No result rows (the card's own empty-result rule applies, as today) |
| Over-wide word with no break character | Cut at the row width, as today |
| Diff line at a width that leaves no text column | Pieces of one column each; every row still starts with the indent and sign column |
| Todo panel width narrower than the header text | Header cut at the width |
| `listSessions()` returns no rows | One line `no saved sessions in this directory` |
| Session with null `updatedAt` | Time column `-` |
| Help picker with every entry drawn | Plain closing rule |

## Out of Scope

- Audit item F17 (the `[Image #N]` placeholder runs into typed text, and the image's name is not shown before send) is not part of this feature: the image-attachments design deliberately shows no path in the prompt, and adding a space around the placeholder changes about 40 exact prompt-text assertions across seven UI test files; it gets its own spec if wanted.
- `layout-lines.ts` `wrapText` and `cutWord` (used by listings and wrapped source text) keep their current hard cut of an over-wide word; break points apply only to `wrap.ts` `fill`.
- Fenced code blocks keep wrapping by display width (`wrapCode`), never at break characters.
- Listings stay at column 0 under their bold title; no listing gains an indent.
- The todo panel's row allocation, maximum rows and windowing do not change, and no blank row is added above it.
- `/sessions` keeps the host's row order and adds no sorting, filtering or paging; `/resume` still takes the full id.
- `docs/guides/chat.md` keeps its `ctrl+b ctrl+b` wording; the shorter `(twice in tmux)` help text is deliberate and the guide is not edited by this feature.
- Only the `/help` overlay gets the withheld-rows cue; the model, mode, effort, resume and jobs pickers keep their plain closing rule, and no picker title changes.
- The help cue adds no keys and no rows; scrolling the overlay works exactly as today.
- Diff lines are cut by display width when they do not fit, never at word or break-character boundaries, and get no line numbers.
- `nax plugins` and every CLI output outside the chat are unchanged except through the shared `formatPluginsListing`.
- Tool results, stored transcripts and model-facing text do not change.

## Stories

### US-001: Cards drop trailing blank result lines and the todo card states its count once

Workdir: `packages/nax`. No dependencies.

Add `contentLines` to `card-text.ts` and make `tool-card.ts` `textLines` return it (§ Integration).
Change `todoSummary`'s three texts to `d/t done`, `cleared` and `updated`. `tool-card.ts` must not
grow past 600 lines.

### US-002: Long tokens wrap after punctuation and wrapped diff lines keep their column

Workdir: `packages/nax`. No dependencies.

Add the break-point rule to `wrap.ts` `fill` (§ Break points). Create `layout-diff.ts` with
`diffRows` and the moved `diffStyle` (§ Diff rows), and make `layout.ts` `toolDiffLines` call it.

### US-003: The todo panel opens with a rule header and indents its items

Workdir: `packages/nax`. No dependencies.

Give `TodoGlyphs` a `rule` glyph and draw the rows per § Todo panel. Make `todoPanelRows` return
styled rows with a muted header, and draw them in `ChatApp.tsx` with `line={row}`, net zero lines.

### US-004: /sessions and /plugins list aligned columns

Workdir: `packages/nax`. No dependencies.

Create `session-listing.ts` with `formatSessionsListing` (§ Sessions listing) and call it once from
the `sessions` case of `runSlashCommand`. Change `formatPluginsListing` per § Plugins listing.

### US-005: /help lists one key per row and says how many rows its window withholds

Workdir: `packages/nax`. No dependencies.

Add `CHAT_KEYS` and derive `CHAT_KEYBOARD_HELP` from it (§ Help keys), build the keyboard entries
from `CHAT_KEYS` in `help-picker.ts`, and add the help window cue to `pickerLayout`
(§ Help window cue).

### Context Files

**US-001**
- `packages/nax/src/tui/chat/tool-card.ts` — `textLines`, `bashSummary`, `resultRows`, `todoSummary`, `TITLES`
- `packages/nax/src/tui/chat/card-text.ts` — `splitLines`, the leaf module that gains `contentLines`
- `packages/nax/src/tui/chat/layout.ts` — `layoutTranscript` and its one-row entry separator
- `packages/nax/test/unit/tui/chat/tool-card-bash.test.ts` — Bash card fixtures and helpers
- `packages/nax/test/unit/tui/chat/tool-card-todo.test.ts` — todo card fixtures and helpers

**US-002**
- `packages/nax/src/tui/chat/wrap.ts` — `fill`, `splitWords`, `glyphPieces`, `wrap`, `wrapSpans`
- `packages/nax/src/tui/chat/layout.ts` — `toolDiffLines`, `diffStyle`
- `packages/nax/src/tui/chat/layout-lines.ts` — `cardIndent`, `oneLine`, `prefixedLine`
- `packages/nax/test/unit/tui/chat/wrap.test.ts` — existing wrap cases
- `packages/nax/test/unit/tui/chat/layout.test.ts` — Edit card diff fixtures

**US-003**
- `packages/nax/src/tui/chat/layout-todo.ts` — `TodoGlyphs`, `todoPanelLines`
- `packages/nax/src/tui/chat/todo-panel.ts` — `todoPanelRows`
- `packages/nax/src/tui/chat/ChatApp.tsx` — the panel's `FixedRow` map and `todoDesiredRows`
- `packages/nax/test/unit/tui/chat/layout-todo.test.ts` — panel fixtures and glyph sets
- `packages/nax/test/ui/chat/chat-todo-panel.test.tsx` — mounted-chat panel tests

**US-004**
- `packages/nax/src/tui/chat/slash-commands.ts` — the `sessions` case and `LISTING_TITLES`
- `packages/nax/src/resources/listing.ts` — `packageLines`, `packageCounts`, `formatPluginsListing`
- `packages/nax/src/tui/chat/relative-time.ts` — `relativeTime`
- `packages/nax/test/ui/chat/slash-commands.test.tsx` — the `/sessions` tests and the mounted host stub
- `packages/nax/test/unit/resources/listing.test.ts` — plugin listing fixtures

**US-005**
- `packages/nax/src/tui/chat/help-text.ts` — `CHAT_KEYBOARD_HELP`
- `packages/nax/src/tui/chat/help-picker.ts` — `keyboardEntries`, `helpPickerModel`
- `packages/nax/src/tui/chat/Picker.tsx` — `pickerLayout`, `windowStart`, `visibleEntries`, `labelColumns`
- `packages/nax/test/unit/tui/chat/help-picker.test.ts` — help model and layout tests
- `packages/nax/test/ui/chat/chat-help-overlay-keys.test.tsx` — help overlay at 80x24 and its row constants

### Creates

**US-002**
- `packages/nax/src/tui/chat/layout-diff.ts` — `diffRows`, `diffStyle`
- `packages/nax/test/unit/tui/chat/layout-diff.test.ts` — diff row tests

**US-004**
- `packages/nax/src/tui/chat/session-listing.ts` — `formatSessionsListing`, `SESSION_TITLE_COLUMNS`
- `packages/nax/test/unit/tui/chat/session-listing.test.ts` — sessions listing tests

### Modifies

**US-001**
- `packages/nax/test/unit/tui/chat/tool-card-todo.test.ts` — the tests 'AC-18 counts completed over total', 'AC-19 empty list is cleared' and 'AC-21 truncated input is updated' assert the summaries 'Todo · 1/3', 'Todo · cleared' and 'Todo · updated'. This feature states the word Todo only in the title. Replace them with '1/3 done', 'cleared' and 'updated'; the invariant that the summary is one muted line counting completed over total stays, and 'AC-20 title' is unchanged.

**US-002**
None. No existing test wraps a word wider than its row that contains a break character (`wrap.test.ts` has no such case), and the Edit diff tests in `layout.test.ts` use lines that fit, which `diffRows` draws exactly as today. The new tests go in the created `layout-diff.test.ts`, `wrap.test.ts` and `layout.test.ts` cases.

**US-003**
- `packages/nax/test/unit/tui/chat/layout-todo.test.ts` — the tests 'AC-2' through 'AC-11', 'clips wide characters by display width without splitting them' and 'B2: control characters and tabs are sanitized' assert rows in the old shape: header 'Todo d/t' at column 0, items ' <glyph> <text>', overflow '<more> N more'. Every fixture's glyph set gains 'rule'. Replace the expected rows with § Todo panel's shape for the same list and width (header 'R R Todo d/t ' filled with 'R' to the width, items and overflow behind two spaces); the invariants on row counts, windowing, focus, the all-done row, clipping by display width and sanitizing stay.

**US-004**
- `packages/nax/test/ui/chat/slash-commands.test.tsx` — the test 'AC-16 sessions renders null and legacy titles' asserts the frame contains 'fba63185-0000 untitled fba63185' and 'legacy /superpowers:brainstorming' (id, one space, title). This feature puts the title first in an aligned column, then the time, then the id. Replace the two expectations with: the frame contains 'untitled fba63185', 'brainstorm', 'fba63185-0000' and 'legacy' (the legacy title is 26 columns and is cut to 23 plus '…' by the 24-column cap), and the row holding 'fba63185-0000' holds 'untitled fba63185' before it. 'AC-9 AC-10' stays.
- `packages/nax/test/unit/resources/listing.test.ts` — the tests 'US-015 AC-4/5 lists package counts, deferred capabilities, diagnostics and nax extensions', 'US-005 AC-1 a hook-declaring package ends its line with the hook count', 'US-005 AC-2 a package with no hooks ends its line at the mcp count' and 'US-005 AC-4 the note follows every package and diagnostic line' assert package lines that print every zero count with unpadded ids ('sp@m  skills 1, commands 0, agents 2, mcp 1, hooks 1 (not run by nax)', 'sp@m  skills 1, commands 0, agents 2, mcp 0', 'other@m  skills 0, commands 0, agents 0, mcp 0, hooks 1 (not run by nax)'). This feature drops zero counts and pads ids to the widest in the section. Replace each expected line with § Plugins listing's shape for the same packages (for example 'sp@m  skills 1, agents 2, mcp 1, hooks 1 (not run by nax)' alone, the same with 'hooks 2' for the two-hook fixture, 'sp@m  skills 1, agents 2' for the no-hooks, no-MCP fixture, 'sp@m     skills 1, agents 2, mcp 1, hooks 1 (not run by nax)' beside 'other@m  hooks 1 (not run by nax)'); the order of package, diagnostic, note and nax lines stays.

**US-005**
- `packages/nax/test/unit/tui/chat/help-text.test.ts` — the tests 'AC-1 is the ten-line block the spec fixes, joined with newlines' and 'names the ten rows the block has, Keyboard first' pin the old ten-line literal. This feature derives the block from 'CHAT_KEYS'. Replace the target with 'Keyboard' followed by the fifteen '<key>  <action>' lines of § Help keys, and the row count with 16; 'AC-13' (last row 'up  edit queued messages (empty prompt)') stays.
- `packages/nax/test/unit/tui/chat/help-picker.test.ts` — the tests 'AC-9 the keyboard rows follow it, one per line of the block after its first' and 'the entries are the built-ins, the heading and the nine keyboard rows' assert keyboard entries '{ value: "", label: <whole line> }' and 28 entries. This feature builds them from 'CHAT_KEYS'. Replace them with one entry per 'CHAT_KEYS' entry whose label is the key padded to 13 columns, two spaces and the action, with no detail, and a total of 'COMMANDS.length + 1 + CHAT_KEYS.length' (34); 'AC-15' keeps its forty-row budget with its count updated from 28 to 34, and 'AC-16' (built-in descriptions at column 13) is unchanged.
- `packages/nax/test/ui/chat/chat-help-overlay-keys.test.tsx` — the constant 'LAST_KEYBOARD_ROW' is 'up  edit queued messages (empty prompt)', the whole last keyboard line, and the test that pages to the end asserts the pointer row and 'HELP_ENTRIES.at(-1)?.label' equal it. This feature pads each key to 13 columns. Set the constant to 'up', eleven spaces, two spaces and 'edit queued messages (empty prompt)'; the invariants that paging lands on the last row and that one more page moves nothing stay. The test 'AC-1 the overlay draws fewer than 28 help entry rows' asserts 'HELP_ENTRIES' has length 28 and its comment says the list is 28 rows; the list is now 34, so rename it 'AC-1 the overlay draws fewer than 34 help entry rows' and change the length and the comment to 34; its assertions that the window draws some rows and fewer than all stay.
- `packages/nax/test/ui/chat/chat-steering.test.tsx` — the constant 'STEER_HINT' is 'ctrl+s  steer the running turn (or interrupt and send)', and the tests 'AC-20' and 'AC-21' of '%s ends with the ctrl+s line, after the built-in commands' resize to 80x40 and require an overlay row equal to it. This feature pads each key to 13 columns and grows the overlay to 34 entries, which no longer fit 40 rows, so the hint row is withheld. Set the constant to 'ctrl+s', seven spaces, two spaces and 'steer the running turn (or interrupt and send)', and resize to 80x50 so the whole overlay is drawn; the invariants that the hint follows the last built-in and that no built-in comes after it stay.

### Seams

- US-001 `contentLines` is consumed by `tool-card.ts` `textLines` in the same story; proven through `toolCardModel` and `layoutTranscript`.
- US-002 `diffRows` is consumed by `layout.ts` `toolDiffLines`; proven through `layoutTranscript` of an Edit entry. The break-point rule is reached through `layoutTranscript` of an expanded Bash entry.
- US-003 `todoPanelRows`'s styled rows are consumed by `ChatApp.tsx`; proven by the mounted-chat panel test.
- US-004 `formatSessionsListing` is consumed by `runSlashCommand`'s `sessions` case; proven by running `/sessions` against a host stub.
- US-005 `CHAT_KEYS` is consumed by `help-picker.ts`; the help window cue is reached by typing `/help` in a mounted chat at 80x24.

## Acceptance Criteria

### US-001

1. [unit] `contentLines("a\nb\n\n")`, imported from `card-text.ts`, returns `["a", "b"]`.
2. [unit] `contentLines("a\n\n  \n")` returns `["a"]`.
3. [unit] `contentLines("a\n\nb\n")` returns `["a", "", "b"]`: an inner blank line is kept.
4. [unit] `contentLines("\n \n")` returns `[]`.
5. [unit] `toolCardModel` of an ok, collapsed Bash entry whose preview is `exit 0\n[{"n":11}]\n\n` has the summary texts `["exit 0", "[{\"n\":11}]"]` and `hiddenLines` 0.
6. [unit] `toolCardModel` of an ok, expanded Bash entry with input command `ls` whose preview is `a\n\n\n` has the summary texts `["$ ls", "a"]`.
7. [unit] `layoutTranscript` at width 80, collapsed, of an ok Bash entry whose preview is `exit 0\nok\n\n` followed by a reply entry `next` has exactly one empty row between the card's `ok` row and the reply's first row.
8. [unit] `toolCardModel` of an ok `nax-todo__todo` entry whose input `items` holds three items, one with status `completed`, has title `Todo` and the summary texts `["1/3 done"]`, tone `muted`.
9. [unit] `toolCardModel` of an ok `nax-todo__todo` entry whose input `items` is empty has the summary texts `["cleared"]`.
10. [unit] `toolCardModel` of an ok `nax-todo__todo` entry whose input has no `items` array has the summary texts `["updated"]`.
11. [unit] `layoutTranscript` at width 80 of an ok `nax-todo__todo` entry whose input `items` holds three items, one completed, draws `Todo` exactly once across all of the card's rows.

### US-002

1. [unit] `wrap` of the one span `{"conclusion":"SUCCESS","name":"nax"}` at width 30 returns two rows whose texts are `{"conclusion":"SUCCESS",` and `"name":"nax"}`.
2. [unit] `wrap` of the one span `see https://example.com/a/b/c` at width 16 returns three rows whose texts are `see https://`, `example.com/a/b/` and `c`.
3. [unit] For each break character `,` `;` `/` `&` `?` `|`, `wrap` of `aaa<c>bbb` at width 5 returns the rows `aaa<c>` and `bbb`.
4. [unit] `wrap` of `aaa:bbb` at width 5 returns the rows `aaa:b` and `bb`: `:` is not a break character.
5. [unit] `wrap` of `ab,cd ef` at width 5 returns the rows `ab,cd` and `ef`: a word that fits is never split at a break character.
6. [unit] `wrap` of `aaaaaaaaaa,b` at width 4 returns the rows `aaaa`, `aaaa` and `aa,b`: a piece wider than the row is cut at the row width.
7. [unit] `wrap` of one span styled `bold` holding `x,y` at width 2 returns the rows `x,` and `y`, and every span of both rows is `bold`.
8. [unit] `layoutTranscript` at width 40, expanded, of an ok Bash entry with command `gh` whose preview is `{"conclusion":"SUCCESS","name":"nax","url":"https://example.com/x"}` draws a row containing `"SUCCESS",`, and every row is at most 40 display columns wide.
9. [unit] `diffRows`, imported from `layout-diff.ts`, of `{ sign: "+", text: "abcdefghijklmnopqrstuvwxyz0123" }` at width 30 with the default glyphs returns two rows whose texts are the five-column card indent followed by `+abcdefghijklmnopqrstuvwx`, and the card indent followed by one space and `yz0123`.
10. [unit] With a theme that defines `diffAdd`, every span of both rows of `diffRows` of `{ sign: "+", text: "abcdefghijklmnopqrstuvwxyz0123" }` at width 30 has background `diffAdd`, indent and sign column included.
11. [unit] With a theme that defines neither `diffAdd` nor `diffRemove`, every span of every row of `diffRows` of `{ sign: "-", text: "abcdefghijklmnopqrstuvwxyz0123" }` at width 30 has colour `danger`.
12. [unit] `diffRows` of `{ sign: "-", text: "    x" }` at width 30 returns one row: the card indent followed by `-    x`, its four leading spaces kept.
13. [unit] `diffRows` of `{ sign: "+", text: "   " }` at width 30 returns one row: the card indent followed by `+` and three spaces.
14. [unit] `diffRows` of `{ sign: "+", text: <four spaces then 26 a characters> }` at width 30 returns two rows whose texts are the card indent, `+`, four spaces and 20 `a`; and the card indent, one space and 6 `a`.
15. [unit] `diffRows` of `{ sign: " ", text: "short" }` at width 30 returns one row: the card indent, a space and `short`, with no style.
16. [unit] `diffRows` of `{ sign: "-", text: "" }` at width 30 returns one row: the card indent and `-`.
17. [unit] `layoutTranscript` at width 30, expanded, of an ok Edit entry with `old_string` `x` and `new_string` `abcdefghijklmnopqrstuvwxyz0123` draws a row that is the card indent, one space and `yz0123`.

### US-003

1. [unit] `todoPanelLines` of the items `a` completed, `b` in_progress, `c` pending with `maxRows` 6, width 20 and glyphs done `✓`, active `▸`, pending `○`, more `…`, rule `─` returns `["── Todo 1/3 ────────", "  ✓ a", "  ▸ b", "  ○ c"]`.
2. [unit] `todoPanelLines` of two completed items at width 20 with glyphs done `✓`, active `▸`, pending `○`, more `…`, rule `─` returns the one row `── Todo 2/2 done ───`.
3. [unit] `todoPanelLines` of ten pending items, the second in_progress, with `maxRows` 6 and width 20 returns six rows whose last is `  … 6 more`.
4. [unit] `todoPanelLines` of one pending item at width 8 returns a header row of exactly 8 display columns starting with `── Todo`.
5. [unit] `todoPanelLines` of one pending item `a` at width 16 with ASCII glyphs (pending `-`, rule `-`) returns `["-- Todo 0/1 ----", "  - a"]`.
6. [unit] `todoPanelLines` of one pending item whose text is 30 `x` characters at width 10 returns an item row of exactly 10 display columns starting with two spaces.
7. [unit] `todoPanelLines` of three pending items with `maxRows` 1 returns only the header row.
8. [unit] `todoPanelRows` of the items `a` completed, `b` in_progress, `c` pending with the default theme returns styled rows whose header row is one span coloured `muted` and whose item rows carry no colour.
9. [integration] A mounted chat that receives a `todo_list` event with `Read` completed and `Fix` in_progress draws a row starting with `── Todo 1/2`, and the next rows start with `  ✓ Read` and `  ▸ Fix`.

### US-004

1. [unit] `formatSessionsListing([], 0)` returns `no saved sessions in this directory`.
2. [unit] `formatSessionsListing` of rows `{ sessionId: "abc", title: "first title", updatedAt: <5 minutes before nowMs> }` and `{ sessionId: "def", title: "a", updatedAt: null }` returns two lines: `first title  5 min ago  abc` and `a` padded to 11 columns, two spaces, `-` padded to 9 columns, two spaces, `def`.
3. [unit] A row with `heldByPid` 4242 ends its line with `  in use by pid 4242`.
4. [unit] A row whose title is 50 `t` characters shows a title of 23 `t` characters followed by `…`.
5. [unit] A row with a null title and id `fba63185-0000` shows the title `untitled fba63185`.
6. [unit] Rows titled `日本` and `ab` pad both titles to 4 display columns, so both times start at display column 6, counting from 0.
7. [unit] A row whose title is `two\nlines` shows the title `two lines` on one line.
8. [unit] A row with a 50-character title, `updatedAt` 5 minutes before `nowMs` and a 36-character id is at most 73 display columns wide.
9. [integration] Running the `/sessions` slash command through `runSlashCommand` against a host whose `listSessions` resolves `[]` calls `show` exactly once, with `no saved sessions in this directory`.
10. [integration] Running `/sessions` against a host whose `listSessions` resolves the rows `{ sessionId: "abc", title: "first title", updatedAt: null }` and `{ sessionId: "def", title: "a", updatedAt: null }` calls `show` exactly once, with a two-line text whose first line starts with `first title` and ends with `abc`.
11. [unit] `formatPluginsListing` of a Claude Code package `sp@m` with one skill, no commands, two agents, one MCP server and no hooks prints the package line `sp@m  skills 1, agents 2, mcp 1`.
12. [unit] `formatPluginsListing` of a Claude Code package `z@m` with no skills, commands, agents, MCP servers or hooks prints the package line `z@m  nothing declared`.
13. [unit] `formatPluginsListing` of a Claude Code package `other@m` with only one hook prints the package line `other@m  hooks 1 (not run by nax)`.
14. [unit] `formatPluginsListing` of Claude Code packages `sp@m` and `other@m` prints both package lines with their counts starting at display column 9, counting from 0.
15. [unit] `formatPluginsListing` of nax plugins `kit` providing `resources` and `longname` providing `loop-handlers` prints `kit       resources` and `longname  loop-handlers`.

### US-005

1. [unit] `CHAT_KEYS`, imported from `help-text.ts`, equals the fifteen `{ key, action }` pairs of § Help keys in that order.
2. [unit] `CHAT_KEYBOARD_HELP` is `Keyboard` followed by one `<key>  <action>` line per `CHAT_KEYS` entry, sixteen lines joined by newlines.
3. [unit] `helpPickerModel({})` entries after the `Keyboard` heading are one per `CHAT_KEYS` entry in order, each `{ value: "", label }` with no `detail`, the label being the key padded to 13 columns, two spaces and the action (`enter` gives `enter          send`).
4. [unit] `pickerLayout` of `helpPickerModel({})` at width 80 with budget 40 starts every key action at display column 17, counting from 0.
5. [unit] `pickerLayout` of `helpPickerModel({})` at width 80 with budget 40 starts every built-in description at display column 13, counting from 0, as today.
6. [unit] `pickerLayout` of `helpPickerModel({})` at width 80 with budget 40 draws the `ctrl+b` row whole, ending with `(twice in tmux)`, and no row wider than 80 display columns.
7. [unit] `pickerLayout` of `helpPickerModel({})` at width 80, budget 20 and selected 0 draws its closing rule row as `── 17 more below ` followed by `─` to 80 display columns: three frame rows leave 17 of the 34 entries.
8. [unit] The same help picker with selected 33 draws its closing rule row as `── 17 more above ` followed by `─` to 80 columns.
9. [unit] The same help picker with selected 20 draws its closing rule row as `── 4 above · 13 below ` followed by `─` to 80 columns.
10. [unit] In the help picker at width 80, budget 20 and selected 0, the closing rule row's cue text is coloured `muted` and its rule glyphs `border`.
11. [unit] `pickerLayout` of `helpPickerModel({})` at width 80 with budget 40 draws its closing rule row as `─` across 80 columns.
12. [unit] `pickerLayout` of a `model` picker with 20 entries at width 80 and budget 12 draws its closing rule row as `─` across 80 columns: only the help picker carries the cue.
13. [integration] A mounted chat at 80 columns and 24 rows that runs `/help` draws a row that starts with `── ` and contains `more below`.
