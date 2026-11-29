# SPEC: Submit tab reachable by Tab, and a cue for a queued mode switch in nax chat

## Summary

Two `nax chat` keyboard fixes found in the 0.94.4 live check of the ask card. First, on a
choice ask with two or more questions, the tab strip ends with a `Submit` tab, but Tab and the
right arrow stop at the last question, so the review step is reachable only by Enter. Right
(and Tab, which is right) on the last question will open the review step. Second, shift+tab
during a running turn queues a permission-mode switch that is applied only when the turn ends,
and nothing on screen says so. The footer's mode segment will show the queued mode while the
turn runs.

## Motivation

Live check on 2026-11-29 (global 0.94.4, a real `nax chat` session with a two-question choice
ask):

- On the `Extras` tab (the last question), Tab, shift+tab and the right arrow all left the card
  on `Extras`. The strip reads `✓ Database  [✓ Extras]  Submit`, so `Submit` looks like a tab the
  arrow keys reach, but `changeTab` in `choice-question.ts` clamps the tab to
  `questions.length - 1`. Only Enter (via `advance`) opens the review step.
- A shift+tab pressed while the card was open queued a mode switch. The session started in
  `guarded`; the footer kept reading `⏵ guarded` for the rest of the turn, and only after the
  reply did a `※ mode: full` notice appear and the footer change to `⏵⏵ full`. A queued switch to
  `full` (the mode that stops asking before risky actions) is the one most worth seeing before it
  lands. `useChatKeys.cycleMode` stores it in a ref (`queued.current`) and does not redraw.

## Design

### Integration

Symbols this feature only reads:

- `packages/nax/src/tui/chat/choice-question.ts`: `reduceChoiceKey(state, questions, key): ChoiceReduction`,
  `ChoiceState` (fields `tab`, `cursor`, `selected`, `other`, `editing`, `draft`, `review`),
  `initialChoiceState(questions)`, and the private helpers `advance`, `onTab`,
  `reduceReviewKey`, `reviewReturn`, `reduceEditingKey`.
- `packages/nax/src/tui/chat/ChoiceQuestionCard.tsx`: `choiceKey(input, key)` already maps a
  plain Tab to `{ kind: "right" }` and refuses shift+tab (returns `undefined`). Unchanged.
- `packages/nax/src/tui/chat/status-layout.ts`: `fittedFooterModel(input: FooterInput & { width })`
  passes its whole input to `footerSegments`, where `FooterInput` is
  `Parameters<typeof footerModel>[0]`. A field added to `footerModel`'s input therefore reaches
  `footerSegments` with no change to `status-layout.ts`.
- `packages/nax/src/chat`: `ChatMode` (`"guarded" | "full"`) and `nextChatMode`.

The baseline below exists only to locate the code; it is never the interface to implement.

- `changeTab` in `choice-question.ts`.
  Baseline: `if (questions.length < 2) return { ...state }; const tab = Math.min(Math.max(state.tab + delta, 0), questions.length - 1);` so right on the last question returns an unchanged state.
  Target: with two or more questions, right (`delta` 1) on the last question returns the review
  state `{ ...state, review: true, cursor: 0 }` (the same shape `advance` produces from the last
  question), and nothing else changes. Left and right between questions, and the single-question
  case, keep today's behaviour.
- `useChatKeys` in `packages/nax/src/tui/chat/useChatKeys.ts`.
  Baseline: returns `{ locked, close, quitArmed, canControl, runControl, finishTurn }`; `cycleMode`
  sets `queued.current = { ...queued.current, mode }` while a turn runs and does not call `refresh`.
  Target: the return value adds `queuedMode(): ChatMode | undefined`, the mode `queued.current`
  holds, or `undefined` when none is queued or when the queued mode equals `host.current().mode`.
  `cycleMode` calls `refresh()` after it queues a mode, so the footer redraws on the keypress.
  `finishTurn` and `close` already clear `queued.current`; the footer reads `undefined` after
  either.
- `modeSpan` in `packages/nax/src/tui/chat/chat-status.ts`.
  Baseline: `modeSpan(state: ChatHostState, glyphs: ChatGlyphs): Span`, text
  `<glyph> <label>`, colour `danger` for `full` and `muted` for `guarded`.
  Target: `modeSpan(state, glyphs, queuedMode?: ChatMode): Span`. With no `queuedMode`, or one equal
  to `state.mode`, the span is exactly today's. Otherwise its text is
  `<glyph> <label> -> <queued glyph> <queued label> after turn`, for example
  `⏵ guarded -> ⏵⏵ full after turn`, and its colour is `danger` when either mode is `full`.
- `footerModel` input in `chat-status.ts`.
  Baseline: `{ state, status, hint, copiedChars?, layerHint?, glyphs?, jobs?, tasks? }`.
  Target: adds `queuedMode?: ChatMode`. `leftLine` (unfitted) and `leftSegments` in
  `packages/nax/src/tui/chat/footer-segments.ts` (fitted) both pass it to `modeSpan`.
- The `footerModel({...})` call in `packages/nax/src/tui/chat/ChatApp.tsx` (the fitted
  `footerModel` imported from `./status-layout`).
  Baseline: passes `width, jobs, tasks, state, status, hint, copiedChars, layerHint, glyphs`.
  Target: also passes `queuedMode: keys.queuedMode()`.

### Keys

- Right or Tab on the last question of a two-or-more-question ask opens the review step even
  when that question is required and unanswered. Review's Return already reopens the first
  required question still unanswered (`reviewReturn`), so nothing can be submitted without a
  required answer. Enter on a required unanswered question keeps holding the person on it, as
  today.
- Test fixtures: the existing `question()` helpers in `choice-question.test.ts` and `choice-question-card.test.tsx` default to `required: true`, so a review step with every question unanswered reopens tab 0 on Return. An AC that expects a submit or a reopen of a later tab states the fixture that makes it so.
- Right or Tab while the inline `Other...` box is open does nothing, as today (the editing
  reducer ignores right).
- Right or Tab in the review step does nothing, as today. Left in the review step returns to the
  last question, as today.
- The hint rows are unchanged: a question tab already reads `tab or left/right for tabs`, and the
  review step reads `enter submits · up/down scrolls · left goes back`.

### Footer cue

- The cue shows only while a mode switch is queued, which happens only while a turn or a compaction runs.
  When idle, shift+tab switches at once and no cue is drawn.
- Two shift+tabs during one turn queue the mode the session already has. `queuedMode()` then
  returns `undefined` and the footer reads exactly today's mode segment.
- The cue is the mode segment's own text, so the fitted footer drops it with the `mode` role
  when the row is too narrow, as it drops the mode today. The cue is about 20 columns longer than today's mode text, so on a row that fits today's footer the fitter drops right-side segments (the model, then the context) sooner.
- A queued model or effort switch (ctrl+t) gets no cue in this feature.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Queued mode equals the current mode | `queuedMode()` returns `undefined`; the footer draws today's segment. `finishTurn` still calls `switchTo` with that same mode, as today; this feature does not change it. |
| Turn ends | `finishTurn` clears the queue, applies the switch, and the footer reads the new mode with no cue. |

## Out of Scope

- Shift+Enter inserting a newline in the chat input is deferred: Terminal.app and tmux with `extended-keys off` send a bare carriage return for it, so no change in nax can tell it apart from Enter.
- A footer cue for a queued model or reasoning-effort switch (ctrl+t during a turn) is not part of this feature.
- Changing what shift+tab does while an ask card is open: it keeps cycling the permission mode, as it has since the chat choice asks feature.
- Changing the hint row wording on the choice card or the review step.
- Applying a queued mode switch before the turn ends.

## Stories

### US-001: Tab and right on the last question open the review step

Workdir: `packages/nax`. No dependencies.

Change `changeTab` in `choice-question.ts` so right on the last question of a two-or-more-question
ask opens the review step, per Design § Integration and § Keys. Tab already maps to right in
`choiceKey`, so a mounted card reaches `Submit` by Tab and by the right arrow.

### US-002: Footer cue for a mode switch queued during a turn

Workdir: `packages/nax`. No dependencies.

Expose the queued mode from `useChatKeys` as `queuedMode()`, redraw on queueing, take an optional
`queuedMode` in `modeSpan` and in `footerModel`'s input, and pass it from `ChatApp`, per Design
§ Integration and § Footer cue.

### Context Files

**US-001**
- `packages/nax/src/tui/chat/choice-question.ts`
- `packages/nax/src/tui/chat/ChoiceQuestionCard.tsx`
- `packages/nax/test/unit/tui/chat/choice-question.test.ts`
- `packages/nax/test/ui/chat/choice-question-card.test.tsx`

**US-002**
- `packages/nax/src/tui/chat/useChatKeys.ts`
- `packages/nax/src/tui/chat/chat-status.ts`
- `packages/nax/src/tui/chat/footer-segments.ts`
- `packages/nax/src/tui/chat/ChatApp.tsx`
- `packages/nax/test/ui/chat/effort-keys.test.tsx`

### Creates

**US-002**
- `packages/nax/test/unit/tui/chat/chat-status-mode.test.ts` — the `modeSpan` and `footerModel` unit cases; `chat-status.test.ts` is at 777 of 800 lines

### Modifies

**US-001**
- `packages/nax/test/ui/chat/choice-question-card.test.tsx` — add the Tab and right-arrow cases that reach the review step and submit from it; no existing assertion in this file changes.
- `packages/nax/test/unit/tui/chat/choice-question.test.ts` — add the new `right` reducer cases. Also: the test `AC-12 right and left move between tabs and right on the last tab stays` asserts that right on the last tab of a two-question ask leaves `tab` at 1 and `cursor` at 1. This feature makes right on the last question open the review step. Replace that assertion with: right on the last tab returns a state with `review` true and `cursor` 0; keep its assertions that right from the first tab moves to tab 1 with `review` false and that left from tab 1 returns to tab 0.

**US-002**
- `packages/nax/test/unit/tui/chat/footer-segments.test.ts` — add the `footerSegments` case with `queuedMode`; no existing assertion changes, because `queuedMode` is optional and an omitted one draws exactly today's footer.
- `packages/nax/test/ui/chat/effort-keys.test.tsx` — add the mounted-screen cases for the queued-mode cue next to its existing shift+tab-during-a-turn cases; no existing assertion changes.

### Seams

- US-002: `ChatApp` is the consumer of the new `useChatKeys().queuedMode()`. The seam AC mounts the chat screen, submits a turn, presses shift+tab, and asserts the drawn footer carries the cue, which can only come from `ChatApp` passing `queuedMode` into the footer. The fixture is `mount` from `@test/helpers` (`test/helpers/chat-picker.tsx`), as in `effort-keys.test.tsx`: `submit("work")` holds the turn running until `finish()`, `press("\x1b[Z")` sends shift+tab, and `rows()` reads the frame; its `switchTo` is given an implementation that copies the switch onto `host.current()`, as `effort-keys.test.tsx` does.

## Acceptance Criteria

### US-001

- [unit] `reduceChoiceKey` with key `{ kind: "right" }` on tab 1 of a two-question ask (not editing, not in review) returns a state whose `review` is true and `cursor` is 0, and no `outcome`.
- [unit] `reduceChoiceKey` with key `{ kind: "right" }` on the last tab leaves `selected` and `other` equal to the values they had before the key.
- [unit] `reduceChoiceKey` with key `{ kind: "right" }` on the last tab of a two-question ask whose first question has option 0 selected and whose second question is `required` and unanswered returns a state whose `review` is true.
- [unit] From the review state reached by `{ kind: "right" }` in the previous case (first question answered, second required and unanswered), `reduceChoiceKey` with `{ kind: "return" }` returns a state whose `review` is false and `tab` is 1, and no `outcome`.
- [unit] `reduceChoiceKey` with key `{ kind: "right" }` on tab 0 of a three-question ask returns a state whose `tab` is 1 and `review` is false.
- [unit] `reduceChoiceKey` with key `{ kind: "right" }` on a single-question ask returns a state whose `tab` is 0 and `review` is false, and no `outcome`.
- [unit] `reduceChoiceKey` with key `{ kind: "right" }` on a last question with `allowOther: true` put into editing (down to the `Other...` row, Return, then typing `den`) returns a state whose `editing` is true, `draft` is `den` and `review` is false.
- [unit] `reduceChoiceKey` with key `{ kind: "right" }` in the review step returns a state whose `review` is true and whose `cursor` equals the cursor before the key.
- [unit] From the review state reached by `{ kind: "right" }`, `reduceChoiceKey` with `{ kind: "left" }` returns a state whose `review` is false and `tab` is the last question's index.
- [integration] A mounted `ChoiceQuestionCard` for a two-question ask whose second question's header is `Scope`, after the right arrow (`\x1b[C`) twice, draws a frame containing `enter submits` and not containing the option row `1. unit`.
- [integration] A mounted `ChoiceQuestionCard` for a two-question ask, after a plain Tab (`\t`) twice, draws a frame containing `enter submits`.
- [integration] A mounted `ChoiceQuestionCard` for a two-question ask whose questions are both `required: false`, after a plain Tab twice and then Return, calls the card's answer callback once with one answer per question.

### US-002

- [unit] `modeSpan` with a `guarded` state and no `queuedMode` returns text `⏵ guarded` and colour `muted`, using the default Unicode glyphs.
- [unit] `modeSpan` with a `guarded` state and `queuedMode` `guarded` returns text `⏵ guarded` and colour `muted`.
- [unit] `modeSpan` with a `guarded` state and `queuedMode` `full` returns text `⏵ guarded -> ⏵⏵ full after turn` and colour `danger`.
- [unit] `modeSpan` with a `full` state and `queuedMode` `guarded` returns text `⏵⏵ full -> ⏵ guarded after turn` and colour `danger`.
- [unit] `footerSegments` with a `guarded` state, hint `busy` and `queuedMode` `full` returns a left segment with role `mode` whose text is `⏵ guarded -> ⏵⏵ full after turn`.
- [unit] `footerModel` with a `guarded` state, hint `busy` and `queuedMode` `full` returns a `left` line whose first span's text is `⏵ guarded -> ⏵⏵ full after turn`.
- [integration] A mounted chat screen with a host in mode `guarded`, after a submitted turn that is still running and one shift+tab (`\x1b[Z`), draws a frame containing `guarded -> ⏵⏵ full after turn` before the turn finishes.
- [integration] In the same fixture, after the running turn finishes and the screen settles (`finish()` then `settle()`), the drawn frame has no `after turn` cue and contains `⏵⏵ full`, and the host's `switchTo` was called once with `{ mode: "full" }`; the fixture's `switchTo` applies the switch to `host.current()`.
- [integration] A mounted chat screen with a host in mode `guarded`, after a submitted turn that is still running and two shift+tabs, draws a frame whose text has no `after turn` cue.
- [integration] A mounted chat screen with a host in mode `guarded` and no running turn, after one shift+tab, calls the host's `switchTo` with `{ mode: "full" }` and draws a frame whose text has no `after turn` cue.
