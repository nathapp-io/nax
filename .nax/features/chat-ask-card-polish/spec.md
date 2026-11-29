# SPEC: Ask card polish in nax chat

## Summary

nax chat's ask cards — the choice card an agent's structured questions draw, the free-text
question card, and the approval and host-choice cards — are hard to read. This feature fixes how
they draw: single-select options lose the empty radio box they never fill, option descriptions
move to their own row instead of being cut on the label's row, the tab strip marks the active
and answered questions without relying on colour, Tab switches tabs, the card gets breathing
room and a bold question line, the review step separates question from answer, the countdown
moves onto the title row, the free-text card stops stacking four rules, host cards for nax jobs
get readable titles, and the transcript keeps every answer an `ask_human` call received.

## Motivation

A 2026-11-29 audit rendered the cards with `ink-testing-library` from main `2f53ad13f` (the
v0.94.3 release) and resumed stored sessions in tmux. The owner confirmed the ask
question/answer UI is the part of nax chat they are not satisfied with. Verified problems:

1. Every single-select option draws `( ) ` (`SINGLE_OFF`, `choice-question-layout.ts:40`), the
   focused one included; the box only fills on a tab revisited after choosing, so the pointer
   is the only real cue and the empty circles read as broken radio buttons.
2. An option's description is drawn on the label's row after two spaces (`DESCRIPTION_GAP`) and
   cut with an ellipsis (`optionRow`, `choice-question-layout.ts:193`): at 100 columns
   "Squash-merge with --admin as on earlier nax PRs; CI is 12/12 gr…".
3. The tab strip `[Spec writer] [Spec reviewer] [Submit]` marks the active tab with bold only
   and an answered tab with the success colour only (`tabStripRows`, line 174). At colour level
   0 the three states look identical. Tab does nothing: `choiceKey` returns `undefined` for it
   (`ChoiceQuestionCard.tsx:58`); only left/right switch.
4. Title, tab strip, the multi-line prompt, the question, the options, the hint and the
   countdown are drawn as one block with no blank row, and the question line has the same weight
   as the prompt above it.
5. The review step draws each question as a bold header and then the whole
   `formatChoiceAnswers` line `Who should draft the spec? -> This chat`, so question and answer
   run together.
6. The free-text card draws its own top rule, the answer box's two rules (`ChatInput`,
   `INPUT_RULE_ROWS = 2`), the countdown, and its own bottom rule: four rules for one question.
   Every card spends a full row on `expires in 9:59`.
7. Host cards are titled by raw tool id. A nax-jobs launch approval shows
   `MCP tool nax-jobs__bot_fix` (`mcpTitle`), although `nax-jobs` is nax's own provider, not an
   MCP server, and draws a summary (`nax bot fix #3078`) right under a command that already
   says the same thing. A host choice is titled `sanitizeText(ask.tool)` (`askCardModel`), so the
   close prompt reads `nax-close`, the memory-compaction offer `nax-memory-compact`, and a
   routed run ask `nax-run__ask`.
8. A native `ask_human` call emits no tool events (`turn-event.ts:21`), so its card exists only
   when a stored session is replayed (`history-replay.ts`). That card shows only the first line
   of the result (`textSummary`, `tool-card.ts`), so the answer to every question after the
   first is hidden with no `+N lines` marker, and it is titled `ask_human`.

## Design

All drawing changes are in `packages/nax/src/tui/chat/`; no change reaches nax-agent, the ask
controller's contract, or the answers sent to a session. Every drawn string stays sanitised by
`askCardModel` as today.

### Integration

Read-only (verified 2026-11-29 on `2f53ad13f`):

- `ChoiceQuestion`, `ChoiceAnswer`, `formatChoiceAnswers(questions, answers)` from
  `@nathapp/nax-agent` (`packages/nax-agent/src/session/choice-questions.ts`). One answer line
  reads `<question> -> <answer>`; an empty non-required entry reads `(skipped)`.
- `ChoiceState` and `reduceChoiceKey` (`packages/nax/src/tui/chat/choice-question.ts`). A digit
  key `1`-`9` already picks that option (`DIGIT`, `charKey`).
- `countdownRows(expiresAt, nowMs, context)` and `countdownLabel` (`packages/nax/src/tui/chat/countdown.ts`).
- `HostApprovalCard` / `HostChoiceCard` (`packages/nax/src/chat/ask-controller.ts`): the host
  passes `tool`, `summary`, `command` and `reason` through to the pending ask unchanged.
- nax-jobs tool names: `nax-jobs__<kind>` for a launch (`jobs-launch.ts:475`, kinds `plan`,
  `run`, `bot_review`, `bot_fix`, `publish`), `nax-jobs__cancel` (`jobs-provider.ts:89`) and
  `nax-jobs__chain` (`chain-tools.ts:401`).

Changed. The baseline locates the code and is never the interface to implement.

- `optionRow` in `choice-question-layout.ts`. Baseline: one row, `pointer` + box + `N. label` +
  `  description`. Target: single-select draws no box; a multi-select keeps `[ ] `/`[x] `; a
  chosen single-select option ends with a space and the theme's `check` glyph; a description is
  a second row (see Option rows).
- `tabStripRows`. Baseline: `[Header]` for every tab, style-only states. Target: see Tab strip.
- `reviewGroups`. Baseline: header row + `formatChoiceAnswers` line. Target: see Review step.
- `choiceKey` in `ChoiceQuestionCard.tsx`. Baseline: `key.tab` returns `undefined`. Target: a
  plain Tab returns `{ kind: "right" }`; shift+Tab still returns `undefined`.
- `ChatGlyphs` (`theme.ts`). Target: gains `check` — Unicode `✓`, ASCII `+`.
- `askCardModel` titles (`ask-card.ts`). Target: see Host card titles.
- `toolTitle` / `okSummary` (`tool-card.ts`). Target: see Transcript.

### File-size budget

`choice-question-layout.ts` is 569 lines against the 600-line source cap, and `AskCard.tsx` is
682 lines (grandfathered by `check:file-sizes`, so it may not grow). New row-drawing code goes
in two new modules, and `choice-question-layout.ts` imports from them, never the reverse (no
runtime import cycle for `check:import-cycles`):

- `packages/nax/src/tui/chat/choice-question-rows.ts` owns the row builders (option rows, tab
  strip, review groups, the hint) and the small helpers they share, moved and exported from
  there: `cutRow`, `ellipsis`, `pointer`, `textRows`, `elidedRow`, `answerOf`, `markerRow`.
- `packages/nax/src/tui/chat/choice-question-window.ts` owns the option and review windowing,
  moved from the layout: `windowStart`, `windowRows`, `reviewRun`, `reviewRunRows`,
  `groupRows`, `widenReview`, `reviewWindow`.

The framed card's title-with-countdown row goes in a new
`packages/nax/src/tui/chat/ask-card-title.ts`. `AskCard.tsx` must end no longer than it starts.
None of the new modules is exported from a barrel.

### Option rows

- Single-select: `<pointer or blank> N. <label>`; when chosen (a revisited tab), the row ends
  with `<space><check>`. Multi-select: `<pointer or blank>[ ] N. <label>` / `[x]`.
- An option whose description is absent, empty or whitespace-only draws no second row.
- An option with a description draws a second row: blank columns up to where the option's
  number starts, then the description in the muted style, flattened to one line and cut to the
  width with the theme's ellipsis. The label row no longer carries the description.
- The option window treats an option and its description row as one item: a window edge never
  shows a description row without its label row, and the `more above` / `more below` markers
  count options, not rows.
- `choiceQuestionMeasurement` counts description rows in `desired`, and its floor reserves the
  tallest option item (2 rows when any option of the question set has a description) instead of
  `ONE_OPTION_ROW`, so at `minimum` the cursor option is drawn with its description.

### Tab strip

Shown only for two or more questions, as today. Each question tab reads `<check> <header>` when
answered and `<header>` when not. The active tab is wrapped in brackets around that label, so
an active answered tab reads `[<check> <header>]`; the others are not bracketed. Tabs are
separated by two spaces. The last tab reads `Submit`, unbracketed; the review step draws no tab
strip, as today. Bold, success and muted styles stay as today on top of these marks.

### Keys and hint

- Tab (no shift) does what right does in every state except editing `Other...`, where it is
  ignored and leaves the draft unchanged.
- `HINT_TABS` becomes `tab or left/right for tabs`.
- A single-select question's hint adds `1-N picks` after `enter chooses`, N being its option
  count capped at 9 (a parsed question always has at least two options, so N is 2 or more).

### Spacing and emphasis

- One blank row after the title row, or after the tab strip when there is one.
- One blank row between the prompt and the question when the prompt is not empty.
- The question row is bold.
- One blank row between the last option row (or `Other...` row) and the hint.
- The review step draws the blank row after the title row and the blank row before the hint,
  and none between question groups.
- A blank row is a row holding one space span (the `CARD_BLANK` convention of `AskCard.tsx`),
  never an empty `StyledLine`, which Ink renders as no row at all.
- Blank rows are the first rows withheld when the budget is short, in this order: the one before
  the hint, then the one between prompt and question, then the one after the title row or tab
  strip. Only when all are withheld does the card cut any text, option, hint or countdown row.
- `choiceQuestionMeasurement` returns `minimum = min(floor, desired - blankRows)`, where
  `blankRows` is how many blank rows the largest measured state draws; the floor itself counts
  no blank row. `desired` counts them.

### Review step

Each question is three rows: its header (bold), its question text (muted, flattened and cut to
one row with the theme's ellipsis), and its answer indented by two spaces. The answer row is the `formatChoiceAnswers([question], [answer])` line
with its leading `<question> -> ` removed, so a skipped question reads `(skipped)`.

### Countdown on the title row

Every card (approval, host choice, free-text question, choice question) draws its countdown at
the right end of its title row when the title fits one row and `drawn title row + two spaces +
countdown label` fits the width. The drawn title row is everything the card puts on its first
title row today: the title, an approval's subagent tag, and the ` · outside the sandbox`
suffix. Blank columns fill the space between. The card then draws no separate countdown row,
and `choiceQuestionMeasurement`'s floor stops counting the countdown rows. When the title wraps
or the countdown does not fit, the countdown keeps its own row exactly as today. The countdown
keeps its warning style below `COUNTDOWN_WARNING_SECONDS`.

### Free-text card

The free-text question card draws no bottom rule of its own: the answer box's bottom rule
closes the card. With the countdown on the title row its rows read: top rule, title row, the
question text, the answer box (its two rules included). When the countdown cannot join the
title row, its row(s) sit between the question text and the answer box, so the box's bottom
rule still closes the card.

### Host card titles

`askCardModel` titles an approval whose tool is `nax-jobs__<kind>` with `JOB_CARD_TITLES`:
`plan` -> `nax plan`, `run` -> `nax run`, `bot_review` -> `nax bot review`, `bot_fix` ->
`nax bot fix`, `publish` -> `nax publish`, `cancel` -> `Cancel nax job`, `chain` -> `nax chain`.
An unknown kind reads `nax <kind with _ as space>`. Any other provider-qualified tool keeps
`MCP tool <tool>`.

For an approval whose tool is one of the single-launch kinds (`nax-jobs__plan`, `__run`,
`__bot_review`, `__bot_fix`, `__publish`) and whose command is non-empty, the model's summary
is the empty string, so the card draws the command (which states exactly what will run) and
not the near-duplicate summary. A chain approval keeps its summary (`full run of N steps: …`
says what the argv list does not). The command text itself is unchanged.

A host choice is titled with `HOST_CHOICE_TITLES`: `nax-close` -> `Quit nax chat`,
`nax-memory-compact` -> `Compact memory`, `nax-run__ask` -> `nax run asks`. Any other host
choice keeps its sanitised tool id.

### Transcript

This card is drawn for a replayed session (`nax chat --resume`, `history-replay.ts`); a live
`ask_human` exchange emits no tool events and keeps no transcript entry, which this feature does
not change. `toolTitle("ask_human")` returns `Asked`. A finished `ask_human` card shows every line of its
result in the muted style, up to `ASK_PREVIEW_LINES` (4) collapsed, with the rest counted as
hidden lines the layout advertises the way it does for Bash; expanded, it shows every line. An
empty result shows `Done`. Every other tool keeps its current summary.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| A label, header, description or answer with a line break | Flattened to one row, as `oneLine` does today |
| Width too narrow for title + countdown | Countdown keeps its own row (on a free-text card, above the answer box) |
| Budget below the card's desired rows | Blank rows withheld first; existing elision rules apply after |
| `ask_human` result empty or whitespace | `Done` |

## Out of Scope

- Cost or cost-limit lines on billed launch cards: no pre-launch cost estimate exists to show; that is a separate feature.
- Shortening the command a nax-jobs approval card draws: it stays the exact argv, so an approval shows exactly what will run (`jobs-launch.test.ts` "command is the exact argv display").
- The free-text and choice question cards' title `nax asks` is unchanged.
- shift+Tab inside a choice card: it keeps cycling the chat mode.
- Mouse or click selection of options.
- Transcript cards of ACP agents' questions, which do not go through an `ask_human` tool call.
- A transcript record of an `ask_human` exchange in a live session: a native `ask_human` call emits no tool events, so recording it needs a new transcript entry kind; separate feature.
- `choiceKey` test fixtures: Ink's `Key` has every field required, so the US-002 tests build a full `Key` with a helper; no production change follows from that.
- The other 2026-11-29 audit items (slash menu, `/help`, trust prompt, model picker, transcript JSON rendering): separate features.

## Stories

### US-001: Choice card option rows and windowing

Workdir: `packages/nax`. No dependencies.

Create `choice-question-rows.ts` and `choice-question-window.ts` per Design § File-size budget,
moving the row builders, their shared helpers and the windowing out of
`choice-question-layout.ts`, and change the option rows per Design § Option rows. Add the
`check` glyph to both glyph sets. The option window and the measurement treat an option and its
description row as one item: this story owns the floor's tallest-item rule in
`choiceQuestionMeasurement`.

### US-002: Choice card tab strip, review step, keys and hint

Workdir: `packages/nax`. Depends on US-001.

Change the tab strip and the review step per Design § Tab strip and § Review step, and the keys
and hint per Design § Keys and hint.

### US-003: Choice card spacing

Workdir: `packages/nax`. Depends on US-002.

Add the blank rows and the bold question of Design § Spacing and emphasis, withheld first under
a short budget. This story owns `minimum = min(floor, desired - blankRows)` in
`choiceQuestionMeasurement`.

### US-004: Countdown on the title row and the free-text card's rules

Workdir: `packages/nax`. Depends on US-003.

Create `ask-card-title.ts` for the title row with the countdown, used by the framed cards and
the choice card per Design § Countdown on the title row; this story owns the floor no longer
counting countdown rows when the countdown is on the title row. The free-text card drops its
bottom rule per Design § Free-text card. `AskCard.tsx` ends no longer than it starts.

### US-005: Host card titles and the duplicate launch summary

Workdir: `packages/nax`. No dependencies.

`askCardModel` titles nax-jobs approvals and host choices and drops a single-launch nax-jobs
approval's duplicate summary per Design § Host card titles.

### US-006: Transcript card for answered asks

Workdir: `packages/nax`. No dependencies.

`tool-card.ts` titles `ask_human` `Asked` and shows every answer line, capped and counted, on
the card a replayed session draws, per Design § Transcript.

### Context Files

**US-001**
- `packages/nax/src/tui/chat/choice-question-layout.ts`
- `packages/nax/src/tui/chat/theme.ts`
- `packages/nax/src/tui/chat/ask-card.ts`
- `packages/nax-agent/src/session/choice-questions.ts`
- `packages/nax/test/unit/tui/chat/choice-question-layout.test.ts`

**US-002**
- `packages/nax/src/tui/chat/ChoiceQuestionCard.tsx`
- `packages/nax/src/tui/chat/choice-question.ts`
- `packages/nax/src/tui/chat/choice-question-rows.ts` — created by US-001, changed here
- `packages/nax/src/tui/chat/choice-question-window.ts` — created by US-001, read here
- `packages/nax/test/ui/chat/choice-question-card.test.tsx`

**US-003**
- `packages/nax/src/tui/chat/choice-question-layout.ts`
- `packages/nax/src/tui/chat/choice-question-rows.ts` — created by US-001, changed here
- `packages/nax/src/tui/chat/AskCard.tsx`
- `packages/nax/test/unit/tui/chat/choice-question-layout.test.ts`

**US-004**
- `packages/nax/src/tui/chat/AskCard.tsx`
- `packages/nax/src/tui/chat/countdown.ts`
- `packages/nax/src/tui/chat/choice-question-layout.ts`
- `packages/nax/src/tui/chat/ChatInput.tsx`
- `packages/nax/test/ui/chat/ask-card.test.tsx`

**US-005**
- `packages/nax/src/tui/chat/ask-card.ts`
- `packages/nax/src/chat/jobs/jobs-launch.ts`
- `packages/nax/src/chat/close-confirm.ts`
- `packages/nax/src/chat/memory-compact-offer.ts`
- `packages/nax/src/chat/jobs/run-asks.ts`

**US-006**
- `packages/nax/src/tui/chat/tool-card.ts`
- `packages/nax/src/tui/chat/layout.ts`
- `packages/nax/src/tui/chat/history-replay.ts`

### Creates

**US-001**
- `packages/nax/src/tui/chat/choice-question-rows.ts`
- `packages/nax/src/tui/chat/choice-question-window.ts`
- `packages/nax/test/unit/tui/chat/choice-question-rows.test.ts`

**US-002**
- `packages/nax/test/unit/tui/chat/choice-question-tabs.test.ts`

**US-003**
- `packages/nax/test/unit/tui/chat/choice-question-spacing.test.ts`

**US-004**
- `packages/nax/src/tui/chat/ask-card-title.ts`
- `packages/nax/test/unit/tui/chat/ask-card-title.test.ts`
- `packages/nax/test/ui/chat/ask-card-polish.test.tsx`

**US-005**
- `packages/nax/test/unit/tui/chat/ask-card-host-titles.test.ts`
- `packages/nax/test/ui/chat/ask-card-host-titles.test.tsx`

**US-006**
- `packages/nax/test/unit/tui/chat/tool-card-ask-human.test.ts`

### Modifies

**US-001**
- `packages/nax/test/unit/tui/chat/choice-question-layout.test.ts` — assertions that a single-select option row starts with `( ) ` or `(*) ` and that a description follows the label on the same row. The invariant that replaces them: single-select rows carry no box and a chosen one ends with the `check` glyph; a description is its own muted row under the label, and the option window and floor treat the two rows as one item.
- `packages/nax/test/ui/chat/choice-question-card.test.tsx` — frame assertions that read single-select rows as `( ) N. label` or `(*) N. label`, or a description on the label's row. Same replacement invariant as the layout test above.

**US-002**
- `packages/nax/test/unit/tui/chat/choice-question-layout.test.ts` — assertions that every tab reads `[<header>]`; that a review group's second row is the whole `<question> -> <answer>` line, including the review reachability test near lines 414-440 whose groups become three rows; and that the hint reads "left/right for tabs" or "enter chooses" alone. The replacement: only the active tab is bracketed and an answered tab starts with the `check` glyph; a review group is header, question, then the answer indented by two spaces; the hint reads "tab or left/right for tabs" and a single-select hint adds "1-N picks".
- `packages/nax/test/ui/chat/choice-question-card.test.tsx` — frame assertions that read tabs as `[Header]` or review rows as `<question> -> <answer>`. Same replacement invariant as the layout test above.

**US-003**
- `packages/nax/test/unit/tui/chat/choice-question-layout.test.ts` — the assertion near lines 204-212 that a card drawn at `minimum` draws `desired` rows, and assertions on exact row counts or row indexes of a drawn card or on the question row being unstyled. The replacement: `minimum = min(floor, desired - blankRows)`, so at `minimum` the card withholds its blank rows; drawn rows include the blank rows of the spacing rules when the budget allows; the question row is bold.
- `packages/nax/test/ui/chat/choice-question-card.test.tsx` — frame assertions that depend on rows directly following each other with no blank row between them. The replacement: the blank rows of Design § Spacing and emphasis appear where the budget allows.

**US-004**
- `packages/nax/test/ui/chat/ask-card.test.tsx` — assertions that the countdown (`expires in …`) is its own row between the options and the bottom rule; that a free-text card ends with its own bottom rule, including the narrow free-text cases near lines 930-941 and 972-973 whose last three rows are the countdown and the card's rule; the row sum near line 849 (`2+1+3+2`); and the narrow-width measurement near lines 944-956 (`narrow.minimum == fitted.minimum + 1`). The replacement: when it fits, the countdown is at the right end of the title row and no countdown row is drawn; when it does not, a free-text card draws it above the answer box and ends with the box's bottom rule; the row sums and the narrow-minus-fitted difference follow from those rows.
- `packages/nax/test/ui/chat/chat-app-frame.test.tsx` — the row-boundary assertions around the open ask card (the 9-row boundary near lines 99-110), which shift when the countdown joins the title row and the free-text card drops its bottom rule. The replacement: the same boundaries computed from the card's new row count.
- `packages/nax/test/unit/tui/chat/choice-question-layout.test.ts` — assertions that the countdown is a tail row of the choice card or that the floor counts countdown rows. The replacement: it is on the title row when it fits, and the floor then counts no countdown row.
- `packages/nax/test/ui/chat/choice-question-card.test.tsx` — frame assertions that read the countdown as its own row. The replacement: it is on the title row when it fits.
- `packages/nax/test/ui/chat/chat-app-layout.test.tsx` — the rule-row count of a screen with an open free-text ask (5 today, near line 655), and the exact-row assertions that a row equals `nax asks` or `Bash command` (near lines 643 and 695). The replacement: one rule fewer, and the title row starts with `nax asks` / `Bash command` and ends with the countdown label when it fits.

**US-005**
- `packages/nax/test/unit/tui/chat/ask-card.test.ts` — any assertion that an approval with a `nax-jobs__` tool is titled `MCP tool nax-jobs__…`, that a host choice is titled with the raw id `nax-close`, `nax-memory-compact` or `nax-run__ask` (the `toEqual` near line 358), or that a single-launch `nax-jobs__` approval with a command keeps its summary. The replacement: `JOB_CARD_TITLES` / `HOST_CHOICE_TITLES` title them and a single-launch approval's summary is empty when a command is present; other MCP titles are unchanged.
- `packages/nax/test/ui/chat/ask-card.test.tsx` — the host-choice frame assertion near line 777 that the drawn card contains `nax-close`. The replacement: the card's title reads `Quit nax chat`.

**US-006**
None. No existing test asserts on an `ask_human` card, and every other tool's summary is unchanged; the story's tests live in its new test file.

### Seams

- US-001 creates `choice-question-rows.ts` and `choice-question-window.ts`; US-002 to US-004
  reach them through `choiceQuestionLayout`. They are module-internal to `src/tui/chat/` (no
  barrel export), so every seam is exercised through `choiceQuestionLayout`,
  `choiceQuestionMeasurement` and the mounted card.
- Three stories change `choiceQuestionMeasurement`: US-001 the tallest-item floor, US-003 the
  blank-row minimum, US-004 the countdown rows. Each story's ACs pin only its own rule.
- US-004 creates `ask-card-title.ts`; `askCardLayout` (framed cards) and `choiceQuestionLayout`
  (choice card) call it. US-004's ACs drive both through `askCardLayout` / a mounted `AskCard`.
- US-005 changes only `askCardModel`'s output; its ACs call `askCardModel` and mount `AskCard`.

## Acceptance Criteria

### US-001

- [unit] `choiceQuestionLayout` for a single-select question with options `bun` and `vitest`, nothing chosen, at colour level 0, draws the cursor row as `<pointer> 1. bun` and the other as blank columns then `2. vitest`, with no `( ) ` on either row.
- [unit] `choiceQuestionLayout` for a single-select question whose state has option 1 selected (a revisited tab) draws that option's row ending with a space and `theme.glyphs.check`.
- [unit] `choiceQuestionLayout` for a multi-select question with option 0 selected draws `[x] 1. <label>` for it and `[ ] 2. <label>` for the other.
- [unit] `choiceQuestionLayout` for an option with description `Squash-merge with --admin` draws the label row without the description and, on the next row, blank columns up to the column where `1.` starts followed by `Squash-merge with --admin` in the muted style.
- [unit] `choiceQuestionLayout` at width 40 for a description longer than the row draws the description row exactly 40 columns wide, ending with `theme.glyphs.ellipsis`.
- [unit] `choiceQuestionLayout` for a description containing a line break draws it as one row with the break flattened.
- [unit] `choiceQuestionLayout` with a budget that fits only part of a long option list never draws a description row as the first row of the option window without its label row directly above it.
- [unit] `choiceQuestionLayout` with a budget that fits only part of a long list of described options never draws a label row as the last row of the option window without its description row directly below it.
- [unit] `choiceQuestionLayout` with a budget that fits only part of a long option list draws a `more below` marker that states the number of withheld options, not withheld rows.
- [unit] `choiceQuestionLayout` for a question whose options all have descriptions, at a budget equal to `choiceQuestionMeasurement(...).minimum`, draws the cursor option's label row and its description row, the hint, and the countdown.
- [unit] `choiceQuestionMeasurement` for three options that each have a description reports desired rows three greater than for the same options without descriptions.
- [unit] `resolveChatTheme` with Unicode glyphs has `glyphs.check` equal to `✓`, and with ASCII glyphs `+`.
- [unit] `choiceQuestionLayout` for an option whose description is the whitespace-only string `   ` draws the label row and no second row for that option.

### US-002

- [unit] `choiceQuestionLayout` for two questions with tab 0 active draws the tab strip with the first header in brackets, `[Runner]`, and the second header with no brackets.
- [unit] `choiceQuestionLayout` for two questions with question 0 answered and tab 1 active draws the first tab as `theme.glyphs.check` + space + `Runner`, unbracketed, and the second tab bracketed.
- [unit] `choiceQuestionLayout` for two questions with question 0 answered and tab 0 active draws the first tab as `[` + `theme.glyphs.check` + space + `Runner]`.
- [unit] `choiceQuestionLayout` draws the tab strip's last tab as `Submit` with no brackets, and separates tabs by two spaces.
- [unit] `choiceQuestionLayout` in the review step draws each question as three rows: its header, its question text, then its answer indented by two spaces.
- [unit] In the review step, the answer row for `Which checks?` with `lint` and `tests` selected reads `  lint, tests`, without the question text.
- [unit] In the review step, the answer row of a skipped non-required question reads `  (skipped)`.
- [unit] `choiceQuestionLayout` in the review step at width 40 draws a question text longer than the row as one row ending with `theme.glyphs.ellipsis`.
- [unit] `choiceKey("\t", { tab: true })` returns `{ kind: "right" }`.
- [unit] `choiceKey("", { tab: true, shift: true })` returns `undefined`.
- [integration] A mounted `AskCard` for a two-question choice ask, after a plain Tab, draws the second question's text.
- [integration] A mounted `AskCard` with the `Other...` text box open holding draft `den`, after a plain Tab, still shows the draft `den` and stays on the same tab.
- [unit] `choiceQuestionLayout` at width 160 for two questions draws a hint row containing `tab or left/right for tabs`.
- [unit] `choiceQuestionLayout` at width 160 for a single-select question with three options draws a hint row starting with `enter chooses · 1-3 picks`.
- [unit] `choiceQuestionLayout` at width 160 for a single-select question with twelve options draws `1-9 picks` in its hint row.
- [unit] `choiceQuestionLayout` at width 160 for a multi-select question draws no `picks` text in its hint row.
- [unit] `choiceQuestionLayout` draws a blank row between the last option row (the `Other...` row when allowed) and the first hint row.

### US-003

- [unit] `choiceQuestionLayout` with an unlimited budget for one question with a non-empty prompt draws a blank row directly after the title row.
- [unit] `choiceQuestionLayout` for two questions draws a blank row directly after the tab strip and none between the title row and the tab strip.
- [unit] `choiceQuestionLayout` with a non-empty prompt draws a blank row between the last prompt row and the question row.
- [unit] `choiceQuestionLayout` with an empty prompt draws the question row directly after the blank row that follows the title row.
- [unit] `choiceQuestionLayout` draws the question row bold.
- [unit] For one single-select question with a one-row prompt, three options without descriptions and `allowOther: false`, at width 100, `choiceQuestionMeasurement` reports `desired` minus `minimum` equal to 3, the number of blank rows that card draws.
- [unit] For that same card, `choiceQuestionLayout` at a budget equal to `minimum` draws all three option rows, the hint and no blank row.
- [unit] For that same card, `choiceQuestionLayout` at a budget of `desired` minus 1 draws no blank row before the hint and keeps the other two blank rows.
- [unit] For that same card, `choiceQuestionLayout` at a budget of `desired` minus 2 keeps only the blank row after the title row.
- [unit] `choiceQuestionLayout` in the review step with an unlimited budget draws a blank row after the title row, a blank row before the hint, and no blank row between question groups.
- [integration] A mounted `AskCard` for a choice ask with a prompt draws, in its frame, a row that is empty after trimming between the title row and the first prompt row.

### US-004

- [unit] `askCardLayout` for a Bash approval at width 80 draws the title row as `Bash command`, blank columns, then the countdown label ending at column 80, and no other row contains the countdown label.
- [unit] `askCardLayout` for a Bash approval at a width where the title, two spaces and the countdown label do not fit draws the countdown on its own row as today.
- [unit] `askCardLayout` for a host choice ask at width 80 draws the countdown at the right end of its title row.
- [unit] `askCardLayout` for a free-text question at width 80 draws the countdown at the right end of the `nax asks` title row.
- [unit] `choiceQuestionLayout` at width 80 draws the countdown at the right end of the `nax asks` title row and draws no separate countdown row.
- [unit] `askCardLayout` with fewer than `COUNTDOWN_WARNING_SECONDS` left draws the countdown on the title row in the warning style the countdown row uses today.
- [unit] `askCardLayout` for an approval raised by a subagent (reason starting `[agent explore] `) at width 80 draws the title row as the title, the tag, blank columns, then the countdown label ending at column 80.
- [unit] `askCardLayout` for an approval whose title, tag and countdown label do not fit one row at width 40 draws the countdown on its own row as today.
- [integration] A mounted `AskCard` for a free-text question at width 80 draws exactly three rule rows: the card's top rule and the answer box's two rules.
- [integration] A mounted `AskCard` for a free-text question at width 10, where the countdown cannot join the title row, draws the countdown row(s) above the answer box and ends with the answer box's bottom rule.

### US-005

- [unit] `askCardModel` for a host choice ask with tool `nax-close` returns title `Quit nax chat`.
- [unit] `askCardModel` for a host choice ask with tool `nax-memory-compact` returns title `Compact memory`.
- [unit] `askCardModel` for a host choice ask with tool `nax-run__ask` returns title `nax run asks`.
- [unit] `askCardModel` for a host choice ask with tool `some-other-tool` returns title `some-other-tool`.
- [unit] `askCardModel` for an approval with tool `nax-jobs__bot_fix` returns title `nax bot fix`, not `MCP tool nax-jobs__bot_fix`.
- [unit] `askCardModel` titles approvals with tools `nax-jobs__plan`, `nax-jobs__run`, `nax-jobs__bot_review`, `nax-jobs__publish`, `nax-jobs__cancel` and `nax-jobs__chain` as `nax plan`, `nax run`, `nax bot review`, `nax publish`, `Cancel nax job` and `nax chain`.
- [unit] `askCardModel` titles an approval with tool `nax-jobs__new_kind` `nax new kind`.
- [unit] `askCardModel` for an approval with tool `github__create_issue` keeps title `MCP tool github__create_issue`.
- [unit] `askCardModel` for an approval with tool `nax-jobs__bot_fix`, command `nax bot fix 3078 --profile bot-astra` and summary `nax bot fix #3078` returns summary `""` and the command unchanged.
- [unit] `askCardModel` for an approval with tool `nax-jobs__cancel`, no command and summary `cancel nax run f (run-1)` keeps that summary.
- [unit] `askCardModel` for an approval with tool `nax-jobs__chain`, a non-empty command and summary `full run of 2 steps: plan → run` keeps that summary.
- [integration] A mounted `AskCard` for an approval with tool `nax-jobs__bot_fix` and a command draws the command row and no row reading the summary text.

### US-006

- [unit] `toolTitle("ask_human")` returns `Asked`.
- [unit] The tool card for a finished `ask_human` entry whose preview is `Who should draft the spec? -> This chat` and `Who should review it? -> acp:codex` on two lines shows both lines, in that order, in the muted style.
- [unit] The tool card for a finished `ask_human` entry with a six-line preview, collapsed, shows the first `ASK_PREVIEW_LINES` (4) lines and its card model has `hiddenLines` 2.
- [unit] The same entry expanded shows all six lines and its card model has `hiddenLines` 0.
- [unit] The tool card for a finished `ask_human` entry with a whitespace-only preview shows `Done`.
- [unit] The tool card for a finished entry of a tool named `nax-memory__search` with a two-line preview still shows only its first line.
