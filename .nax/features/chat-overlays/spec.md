# SPEC: nax chat overlays - picker rows, /agents, /skills, /mcp, a /feature picker and image placeholder spacing

## Summary

Make the `nax chat` lists and pickers tell their rows apart and wrap less. The /resume
and jobs pickers add a time of day to a date-only row and a short id to rows that share a
label. /agents folds each agent's dropped tools into one row per reason and marks a cut
description with `…`. /skills lines up its name and origin columns and shows each skill's
description instead of its full SKILL.md path, and /mcp lines up its columns. `/feature` with
no name opens a picker of the repo's features instead of printing a usage line. An attached
image's `[Image #N]` placeholder is kept apart from the text around it by a space.

## Motivation

The 2026-12-06 chat UI audit (round 2, global nax 0.96.1, resumed real sessions under tmux at
140x45 and 80x24, no turn sent) listed F18-F31, and the 2026-12-05 audit left F17 open. Group A
(F18-F24) shipped in #3131 and group B (F21, F25, F26, F31) in #3133. This feature takes group
C, the overlay and prompt items. Each cause was traced on main `290c6747b`:

- F27: two saved sessions with the same title draw identical /resume rows, and a session last
  used two or more days ago shows only its date (`Dec 3`), so same-day sessions cannot be told
  apart. `sessionEntry` in `src/tui/chat/picker-model.ts` sets the label from
  `sessionTitleText` and the detail from `relativeTime` alone. The ctrl+g jobs picker has the
  same gap: two runs of one feature both read `run <feature>`, with `failed · Dec 3` (`jobEntry`
  and `taskEntry`, through `ageSuffix`).
- F28: /agents draws one `  dropped: <tool> (<reason>)` row per dropped tool, about seven under
  every Claude Code agent that names tools nax has no equivalent for. Its description is cut at
  200 characters with no mark that it was cut: `agentLines` in `src/chat/chat-agents-listing.ts`
  calls `cleanIndexDescription`, which `.slice`s with no ellipsis.
- F29: each /skills row ends with the skill's absolute `SKILL.md` path
  (`formatSkillsListing` in `src/resources/listing.ts`), so most rows wrap, and the name and
  origin columns are not aligned. /mcp rows (`formatMcpListing` in
  `src/chat/chat-mcp-listing.ts`) join id, source and transport with two spaces each, so the
  status column zigzags.
- F30: `/feature` with no name prints `usage: /feature <name> [message]`
  (`featureMessage` in `src/tui/chat/slash-commands.ts`); the user has to know the feature's
  directory name.
- F17: attaching an image inserts `[Image #N]` at the cursor with no space on either side
  (`attachToDraft` in `src/tui/chat/image-draft.ts`, through `insertAt`), so the next typed
  word runs into it: `[Image #1]what is this`. The image's file name is not shown in the
  prompt, by the image attachment design; that stays.

## Design

All changes are in `packages/nax` and are display-only, except F17, which changes the prompt
text an attach produces (and so the message text sent with the image). The model-facing skill
index (`buildSkillsInstructions`, `cleanIndexDescription`), saved sessions, job records and the
/sessions listing are unchanged.

Size limits (`bun run check:file-sizes`, part of `bun run lint`): `src/tui/chat/ChatApp.tsx` is
over 600 lines and grandfathered, so it may not grow. No story adds a line to it: the feature
picker's choice goes through the picker's existing `runCommand` option, which `ChatApp.tsx`
already wires to submit a typed slash line. `src/tui/chat/picker-model.ts` is at 366 lines,
`src/tui/chat/useChatPicker.ts` at 326 and `src/tui/chat/slash-commands.ts` at 431.

### Integration

Symbols read, unchanged:

- `relativeTime(updatedAt, nowMs)` in `src/tui/chat/relative-time.ts` - `just now`, `N min ago`,
  `N h ago`, `yesterday`, else the UTC `<Mon> <D>` of the timestamp, else `""`.
- `sessionTitleText(title, sessionId)` in `src/chat/session-title.ts`.
- `displayText(text)`, `matchingEntries` in `src/tui/chat/picker-model.ts`.
- `PickerEntry { value, label, detail?, current?, heldPid?, ... }`, `PickerNote { text, tone }`.
- `ChatPickerOptions.runCommand?(name: string): void` in `src/tui/chat/useChatPicker.ts` -
  `ChatApp.tsx` wires it to `submit("/" + name, false)`, which runs the line as if typed.
- `featuresDir(root)` and `featureDir(root, featureId)` in `src/config/paths/index.ts`, exported
  from `@/config`; `featureDir` throws for an invalid feature id.
- `padToColumns(text, columns)` and `widestColumns(texts)` in `src/utils/text-columns.ts`.
- `cleanIndexDescription(text)` in `src/prompts/builders/skills-builder/index.ts` - stays the
  model-facing cleaner; listings stop using it.
- `originLabel(origin)` in `src/resources/listing.ts`.
- `listingTone(text)` in `src/tui/chat/layout-listing.ts`.
- `imagePlaceholder(number)` in `src/tui/chat/image-draft.ts`.

Symbols changed (baseline, then target):

- `PickerKind` in `src/tui/chat/slash-commands.ts`.
  Baseline: `"model" | "resume" | "mode" | "effort" | "jobs" | "help"`.
  Target: adds `"feature"`. Every `Record<PickerKind, string>` gains a `feature` entry:
  `TITLES` in `picker-model.ts` (`feature: "Load a feature"`) and `PICKER_HINTS` in
  `src/tui/chat/esc-layer.ts` (`feature: "esc to close features"`).
- `runSlashCommand`, `case "feature"`.
  Baseline: calls `featureMessage`, which shows `usage: /feature <name> [message]` when no name
  is given.
  Target: with no argument it returns `{ kind: "picker", picker: "feature" }`; with a name it
  runs `featureMessage` as today. The usage line is removed.
- `sessionEntry(row, nowMs)`, `jobEntry(job, nowMs)`, `taskEntry(task, nowMs)` and `ageSuffix`
  in `picker-model.ts`.
  Baseline: detail time from `relativeTime`.
  Target: detail time from the new `pickerTime`; then, after the resume or jobs entries are
  built, every entry whose `label` equals another drawn entry's `label` gets a short id at the
  end of its detail: ` · <first 8 characters of the session id>` for a resume row, ` · <id>`
  (the full job or task id, such as `run-1a2b3c4d`) for a jobs row. A resume row with no
  detail gets the short id as its whole detail.
- `PickerModelInput` and `pickerModel` in `picker-model.ts`.
  Target: a new optional `features?: readonly FeatureRow[]` input (absent while loading) and a
  `feature` branch (below).
- `useChatPicker` in `src/tui/chat/useChatPicker.ts`.
  Target: `open("feature")` loads `listFeatures(host.repoRoot)` the way `open("resume")` loads
  `host.listSessions()` (a load that settles after the picker closed or reopened is dropped; a
  rejection closes the picker and calls `onError`). `choose` on a `feature` row closes the
  picker and calls `runCommand?.("feature " + entry.value)`.
- `formatAgentsListing` / `agentLines` in `src/chat/chat-agents-listing.ts`.
  Baseline: `<name>  <model> (<source>)  tools <tools>  <cleanIndexDescription(description)>`,
  then one `  dropped: <name> (<reason>)` row per dropped tool.
  Target: the description through `listingDescription`, the agent line's trailing spaces
  removed (an empty description ends the line at its tools); then one row per distinct reason, in
  the order the reasons first appear: `  dropped (<reason>): <name>, <name>`, the names in
  their original order.
- `formatSkillsListing` in `src/resources/listing.ts`.
  Baseline: `<qualifiedName>  <origin>  <path>` per skill.
  Target: `<qualifiedName padded>  <origin padded>  <listingDescription(description)>`, with
  trailing spaces removed (a skill with an empty description ends at its origin). Name and
  origin are padded with `padToColumns` to the widest of the listed skills (`widestColumns`).
  Diagnostic lines are unchanged and keep their paths.
- `formatMcpListing` in `src/chat/chat-mcp-listing.ts`.
  Baseline: `<id>  <source>  <transport>  <status>`.
  Target: id, source label and transport each padded to the widest among the listed servers;
  status follows unpadded. Diagnostics and the `(no MCP servers)` placeholder are unchanged.
- `attachToDraft` in `src/tui/chat/image-draft.ts`.
  Baseline: inserts exactly `[Image #N]` at the cursor; the cursor ends right after `]`.
  Target: inserts one space before the placeholder when the character before the cursor exists
  and is not whitespace, and one space after it when the cursor is at the end of the text or
  the character at the cursor is not whitespace. The cursor ends after the inserted text
  (after the trailing space when one was added). Refusals are unchanged.

New symbols:

- `pickerTime(updatedAt: string | null | undefined, nowMs: number): string` in
  `src/tui/chat/relative-time.ts`: `relativeTime`'s result, except that where `relativeTime`
  returns a calendar date it appends a space and the UTC `HH:MM` of the timestamp, both two
  digits (`Dec 3 14:05`). `relativeTime` itself is unchanged, so /sessions keeps its widths.
- `listingDescription(text: string): string` in `src/resources/listing.ts`, exported from the
  `@/resources` barrel, with `LISTING_DESCRIPTION_CHARS = 120`: whitespace characters become
  spaces, the remaining control characters (`\p{Cc}`) are removed, then runs of spaces become one
  space and the result is trimmed; when it is longer
  than `LISTING_DESCRIPTION_CHARS` code points it is cut to the first
  `LISTING_DESCRIPTION_CHARS - 1` code points, trailing spaces removed, plus `…`.
- `src/tui/chat/feature-list.ts`:
  - `interface FeatureRow { readonly name: string; readonly specModifiedAt: string; readonly hasPrd: boolean }`
    (`specModifiedAt` an ISO timestamp).
  - `listFeatures(repoRoot: string): Promise<readonly FeatureRow[]>`: one row per directory
    under `featuresDir(repoRoot)` holding a `spec.md`, newest `spec.md` first (ties by name
    ascending); a name `featureDir` rejects is skipped. When `specDirs` rejects with an error whose
    `code` is `ENOENT` (the default scan throws this for a missing features directory),
    `listFeatures` resolves `[]`; any other rejection propagates.
  - `_featureListDeps` with `specDirs(featuresRoot: string): Promise<readonly string[]>` (the
    directory names holding a `spec.md`; the default scans `*/spec.md` with `Bun.Glob` and an
    explicit `cwd`), `lastModified(path: string): Promise<number | undefined>` and
    `exists(path: string): Promise<boolean>`. The default `lastModified` resolves `undefined` and
    the default `exists` resolves `false` when the path cannot be read, rather than rejecting.
  - `MAX_FEATURE_PICKER_ROWS = 30`.
- The `feature` branch of `pickerModel`: title `Load a feature`; one entry per feature row,
  `value` and `label` the feature name (label through `displayText`), detail
  `<pickerTime(specModifiedAt)> · prd` or `<pickerTime(specModifiedAt)> · spec only`; at most
  `MAX_FEATURE_PICKER_ROWS` entries. Note: `loading…` (muted) while `features` is absent;
  `no features with a spec.md` (muted) for an empty list; `<n> older not shown · type /feature <name>`
  (muted) when rows were left out.

### Failure Handling

- A feature listing that rejects (an unreadable features directory) closes the picker and the
  error reaches `onError`, as a failed session listing does today. A missing features directory
  is not an error: the picker shows `no features with a spec.md`.
- A `spec.md` whose modification time cannot be read keeps its row; its time part is empty, so
  its detail is `prd` or `spec only` alone, and it sorts after every row with a time.
- Choosing a feature row submits `/feature <name>`, so a spec deleted between listing and
  choosing gets today's `no feature <name> (looked in <dir>)` notice.

## Out of Scope

- The model-facing skill index and `cleanIndexDescription` are unchanged; only the /skills and /agents listings use the new `listingDescription`.
- /sessions keeps `relativeTime` and its column widths; only the /resume and jobs pickers use `pickerTime` and the short-id suffix.
- The feature picker does not filter as you type, preview a spec, or offer to add a message; choosing a row sends `/feature <name>` with no message, and `/feature <name> <message>` still works when typed.
- The jobs picker's sorting, row caps, count note and stop key are unchanged.
- `listingTone` is unchanged: a listing line whose description contains `failed` or `connected` is still coloured by that word.
- /plugins, /help and the model, mode and effort pickers are unchanged.
- The prompt still does not show an attached image's file name; only the spacing around `[Image #N]` changes.
- `docs/guides/chat.md` wording is not changed.

## Stories

### US-001: /agents folds dropped tools by reason and marks a cut description

Workdir: packages/nax. No dependencies.

`listingDescription` joins `src/resources/listing.ts`, and `formatAgentsListing` uses it for
each agent's description and draws one dropped row per reason.

### US-002: /skills and /mcp line up their columns, and /skills shows descriptions

Workdir: packages/nax. Depends on US-001.

`formatSkillsListing` pads its name and origin columns and shows `listingDescription` of each
skill in place of its path; `formatMcpListing` pads id, source and transport. It depends on
US-001 for `listingDescription`.

### US-003: /resume and jobs picker rows show a time of day and a short id on shared labels

Workdir: packages/nax. No dependencies.

`pickerTime` joins `relative-time.ts`; the resume and jobs picker entries use it and append a
short id to every row whose label another drawn row shares.

### US-004: /feature with no name opens a feature picker

Workdir: packages/nax. Depends on US-003.

A new `feature` picker kind lists the repo's features from `feature-list.ts`; choosing one
submits `/feature <name>`. It depends on US-003 because both edit `picker-model.ts` and the
feature rows' details use `pickerTime`.

### US-005: An attached image's placeholder is spaced from the text around it

Workdir: packages/nax. No dependencies.

`attachToDraft` adds a space before `[Image #N]` after a non-space character and a space after
it unless whitespace already follows, so the next typed word starts apart from it.

### Context Files

**US-001**

- `packages/nax/src/chat/chat-agents-listing.ts` - `agentLines`, `formatAgentsListing`, to change.
- `packages/nax/src/chat/subagent-tools.ts` - `DroppedSubagentTool`, the two reasons.
- `packages/nax/src/resources/listing.ts` - where `listingDescription` goes.
- `packages/nax/src/prompts/builders/skills-builder/index.ts` - `cleanIndexDescription`, the cleaning rule to mirror without its 200-character cut.
- `packages/nax/test/unit/chat/chat-agents-listing.test.ts` - the existing /agents cases (61 lines).

**US-002**

- `packages/nax/src/resources/listing.ts` - `formatSkillsListing`, `formatPluginsListing` (its padding is the precedent).
- `packages/nax/src/chat/chat-mcp-listing.ts` - `formatMcpListing`.
- `packages/nax/src/utils/text-columns.ts` - `padToColumns`, `widestColumns`.
- `packages/nax/test/unit/resources/listing.test.ts` - the existing /skills cases.
- `packages/nax/test/unit/chat/chat-mcp-listing.test.ts` - the existing /mcp cases.

**US-003**

- `packages/nax/src/tui/chat/picker-model.ts` - `sessionEntry`, `jobEntry`, `taskEntry`, `ageSuffix`, `jobRows`, `pickerModel`.
- `packages/nax/src/tui/chat/relative-time.ts` - `relativeTime`.
- `packages/nax/test/unit/tui/chat/picker-model-jobs.test.ts` - the jobs picker model cases.
- `packages/nax/test/unit/tui/chat/relative-time.test.ts` - the `relativeTime` cases, which keep passing unchanged.

**US-004**

- `packages/nax/src/tui/chat/slash-commands.ts` - `PickerKind`, `runSlashCommand`, `featureMessage`.
- `packages/nax/src/tui/chat/picker-model.ts` - `TITLES`, `PickerModelInput`, `pickerModel`, `resumeNote` (the loading-note precedent).
- `packages/nax/src/tui/chat/useChatPicker.ts` - `open`, `choose`, `modelOf`, `PickerState`.
- `packages/nax/src/tui/chat/esc-layer.ts` - `PICKER_HINTS`.
- `packages/nax/src/tui/chat/ChatApp.tsx` - how `runCommand` and a `picker` outcome are wired; read only, not changed.
- `packages/nax/src/config/paths/index.ts` - `featuresDir`, `featureDir`.

**US-005**

- `packages/nax/src/tui/chat/image-draft.ts` - `attachToDraft`, `insertAt`, `imagesForSend`, `LEADING_PLACEHOLDERS`.
- `packages/nax/src/tui/chat/use-image-attach.ts` - the clipboard, pasted-path and `/image` flows, which all attach through `attachToDraft`.
- `packages/nax/test/unit/tui/chat/image-draft.test.ts` - the existing attach cases.

### Creates

**US-001**

- `packages/nax/test/unit/resources/listing-description.test.ts` - tests for `listingDescription`.

**US-003**

- `packages/nax/test/unit/tui/chat/picker-rows-disambiguate.test.ts` - tests for `pickerTime` and the short-id suffix in the resume and jobs pickers.

**US-004**

- `packages/nax/src/tui/chat/feature-list.ts` - `FeatureRow`, `listFeatures`, `_featureListDeps`, `MAX_FEATURE_PICKER_ROWS`.
- `packages/nax/test/unit/tui/chat/feature-list.test.ts` - tests for `listFeatures`.
- `packages/nax/test/unit/tui/chat/picker-model-feature.test.ts` - tests for the `feature` picker model.
- `packages/nax/test/ui/chat/feature-picker.test.tsx` - screen tests: `/feature` opens the picker, Enter submits `/feature <name>`, Escape closes it.

**US-005**

- `packages/nax/test/unit/tui/chat/image-placeholder-spacing.test.ts` - tests for the spacing rule.

### Modifies

**US-001**

- `packages/nax/test/unit/chat/chat-agents-listing.test.ts` - the tests "AC-5 prints an indented dropped line after the agent line" and "prints rows in order, each followed by its own dropped lines" expect `  dropped: WebFetch (no nax equivalent)` and `  dropped: X (r)`. Dropped rows now read `  dropped (<reason>): <names>`; change those two expected rows to `  dropped (no nax equivalent): WebFetch` and `  dropped (r): X`. Every other test in the file keeps its expectation.

**US-002**

- `packages/nax/test/unit/resources/listing.test.ts` - the tests "US-015 AC-1/2 lists qualified names, all four origin labels and paths" and "US-015 AC-3 appends only SKILL.md diagnostics after skills" expect each skill row to end with its SKILL.md path. Skill rows no longer carry the path; their fixtures have empty descriptions, so the rows become `qualified0  project`, `qualified1  user`, `qualified2  plugin superpowers`, `qualified3  nax-plugin kit` in the first test and `qualified0  project` in the second. Rename the first test to say it lists names and origin labels; the diagnostic lines in the second test keep their paths.

**US-003**

None. Every existing jobs-picker detail assertion builds one row, or rows with distinct labels, and every existing resume row is under two days old with a distinct label, so no expectation changes.

**US-004**

- `packages/nax/test/ui/chat/slash-menu.test.tsx` - the test "F6 downArrow then return in one batch run the row the pointer moved to" runs the feature command with no name and expects the frame to contain the usage line for it. That command with no name now opens the feature picker; change that expectation to the frame containing `Load a feature`, keeping the assertion that `host.resume` was not called. The test's `repoRoot` does not exist, so the default feature scan meets ENOENT and the picker shows its empty-list note rather than an error.

**US-005**

- `packages/nax/test/unit/tui/chat/image-draft.test.ts` - expected editor text and cursor after `attachToDraft` gain the separating spaces (for example an attach into empty text now gives text `[Image #1] ` and cursor 11). Update only expectations that follow an attach, including an `endsWith` check on the last placeholder (such as `[Image #11]`), which now ends with the space; expectations on text the test typed itself are unchanged.
- `packages/nax/test/ui/chat/chat-app-image-attach.test.tsx` - prompt text and sent message text after an attach gain the separating spaces; update only those expectations. Where a test helper assumes the placeholder is the last text in the prompt (a `PLACEHOLDER_CHARS` count of LEFT or BACKSPACE presses, a `deletePlaceholder` helper, an `endsWith` check on the placeholder), update that helper or count to account for the trailing space, keeping what the test checks.
- `packages/nax/test/ui/chat/chat-app-image-send.test.tsx` - prompt text and sent message text after an attach gain the separating spaces; update only those expectations. Where a test helper assumes the placeholder is the last text in the prompt (a `PLACEHOLDER_CHARS` count of LEFT or BACKSPACE presses, a `deletePlaceholder` helper, an `endsWith` check on the placeholder), update that helper or count to account for the trailing space, keeping what the test checks.
- `packages/nax/test/ui/chat/chat-app-image-after-send.test.tsx` - prompt text and sent message text after an attach gain the separating spaces; update only those expectations. Where a test helper assumes the placeholder is the last text in the prompt (a `PLACEHOLDER_CHARS` count of LEFT or BACKSPACE presses, a `deletePlaceholder` helper, an `endsWith` check on the placeholder), update that helper or count to account for the trailing space, keeping what the test checks.
- `packages/nax/test/ui/chat/chat-app-image-command.test.tsx` - prompt text after an attach made by the image command gains the separating spaces; update only those expectations. Where a test helper assumes the placeholder is the last text in the prompt (a `PLACEHOLDER_CHARS` count of LEFT or BACKSPACE presses, a `deletePlaceholder` helper, an `endsWith` check on the placeholder), update that helper or count to account for the trailing space, keeping what the test checks.
- `packages/nax/test/ui/chat/chat-app-placeholder-commands.test.tsx` - prompt text after an attach followed by a slash line gains the separating spaces; update only those expectations. Where a test helper assumes the placeholder is the last text in the prompt (a `PLACEHOLDER_CHARS` count of LEFT or BACKSPACE presses, a `deletePlaceholder` helper, an `endsWith` check on the placeholder), update that helper or count to account for the trailing space, keeping what the test checks.
- `packages/nax/test/ui/chat/message-queue.test.tsx` - the test "AC-22 return keeps the draft, picture included" types ` look` (with a leading space) after an attach and expects `> [Image #1] look`; the attach now leaves a trailing space, so type `look` without the leading space and keep the expected row.

### Seams

- US-004: `listFeatures` is a new module consumed by `useChatPicker.open`; the picker's choice reaches the screen through the existing `runCommand` option. The seam ACs enter at `runSlashCommand` and at the rendered chat screen (`feature-picker.test.tsx`).

## Acceptance Criteria

### US-001

1. [unit] `listingDescription` is importable from `@/resources` and `LISTING_DESCRIPTION_CHARS` from `src/resources/listing.ts`, equal to `120`.
2. [unit] `listingDescription("Reviews\n  diffs\tcarefully")` returns `Reviews diffs carefully`.
3. [unit] `listingDescription("  a\u0007b  ")` returns `ab`.
4. [unit] `listingDescription` of a 120-character string with no whitespace returns it unchanged.
5. [unit] `listingDescription` of a 130-character string of `x` returns 119 `x` followed by `…`.
6. [unit] `listingDescription` of `"a".repeat(118) + " bcdefgh"` (126 characters) returns `"a".repeat(118) + "…"`, the space before the cut removed.
7. [unit] `listingDescription("")` returns the empty string.
8. [unit] `formatAgentsListing` for one row with description `Reviews diffs` and no dropped tools returns `reviewer  a/s (alias)  tools Read  Reviews diffs`.
9. [unit] `formatAgentsListing` for one row with dropped tools `WebFetch` and `WebSearch`, both reason `no nax equivalent`, returns the agent line followed by the single row `  dropped (no nax equivalent): WebFetch, WebSearch`.
10. [unit] `formatAgentsListing` for one row with dropped tools `Task` (reason `subagents cannot start subagents`), `WebFetch` (reason `no nax equivalent`) and `Agent` (reason `subagents cannot start subagents`) returns the agent line, then `  dropped (subagents cannot start subagents): Task, Agent`, then `  dropped (no nax equivalent): WebFetch`.
11. [unit] `formatAgentsListing` for one row whose description is 130 characters of `x` returns an agent line ending in 119 `x` followed by `…`.
12. [unit] `formatAgentsListing` for two rows keeps catalog order, each followed by its own dropped rows.
13. [unit] `cleanIndexDescription` of a 250-character string of `x` still returns 200 `x` with no `…`.
14. [unit] `formatAgentsListing` for one row with an empty description returns `reviewer  a/s (alias)  tools Read`, with no trailing spaces.

### US-002

1. [unit] `formatSkillsListing` for a project skill `a` with description `Does A` and a plugin skill `bb-long` from plugin `sp` with description `Does B` returns `a        project    Does A\nbb-long  plugin sp  Does B`.
2. [unit] `formatSkillsListing` for the same two skills where `a` has an empty description returns `a        project\nbb-long  plugin sp  Does B`, the first row without trailing spaces.
3. [unit] `formatSkillsListing` for a skill whose description is `Line one\nline two` shows `Line one line two` as that row's description.
4. [unit] `formatSkillsListing` for a skill whose description is 130 characters of `x` ends that row with 119 `x` followed by `…`.
5. [unit] `formatSkillsListing` never contains a skill's `path` in a skill row.
6. [unit] `formatSkillsListing` for a catalog with a SKILL.md diagnostic `{ severity: "error", path: "/bad/SKILL.md", message: "bad skill" }` still ends with the line `error  /bad/SKILL.md  bad skill`.
7. [unit] `formatSkillsListing` for a catalog with no skills and no diagnostics returns the empty string, as today.
8. [unit] `formatMcpListing` for servers `a` (source `config`, transport `stdio`) and `long-id` (source `plugin` with plugin `p`, transport `http`), both locked with no events, returns `a        config    stdio  not connected\nlong-id  plugin p  http   not connected`.
9. [unit] `formatMcpListing` for one server `docs` (source `user`, transport `stdio`) with a connected event of 3 tools returns `docs  user  stdio  connected, 3 tools`.
10. [unit] `formatMcpListing` for two servers followed by a diagnostic keeps the diagnostic line `error  /r/.mcp.json  bad` unpadded after the server rows.
11. [unit] `formatMcpListing(undefined)` returns `(no MCP servers)`.
12. [unit] `formatMcpListing` for servers whose ids are `docs` and `文档` pads by display columns, so both rows' source columns start at the same display column.

### US-003

1. [unit] `pickerTime` is importable from `src/tui/chat/relative-time.ts`.
2. [unit] `pickerTime("2026-12-03T14:05:00.000Z", Date.parse("2026-12-06T12:00:00.000Z"))` returns `Dec 3 14:05`.
3. [unit] `pickerTime("2026-12-03T04:07:00.000Z", Date.parse("2026-12-06T12:00:00.000Z"))` returns `Dec 3 04:07`.
4. [unit] `pickerTime` returns exactly what `relativeTime` returns for a timestamp 5 minutes, 3 hours and 30 hours before `nowMs` (`5 min ago`, `3 h ago`, `yesterday`).
5. [unit] `pickerTime(null, nowMs)` and `pickerTime("not a date", nowMs)` return the empty string.
6. [unit] `pickerModel` with kind `resume` and two sessions `11111111-aaaa` and `22222222-bbbb`, both titled `fix the build` and updated `2026-12-03T14:05:00.000Z`, at `nowMs` `2026-12-06T12:00:00.000Z`, gives the details `Dec 3 14:05 · 11111111` and `Dec 3 14:05 · 22222222`.
7. [unit] `pickerModel` with kind `resume` and two sessions titled `alpha` and `beta` updated three days before `nowMs` gives details with a time of day and no ` · ` id suffix.
8. [unit] `pickerModel` with kind `resume` and two sessions both titled `same` with `updatedAt` `null` gives the details `11111111` and `22222222` (the first 8 characters of each id).
9. [unit] `pickerModel` with kind `resume` and two sessions with `title` `null` keeps their labels `untitled <first 8 of id>` and adds no id suffix, because the labels differ.
10. [unit] `pickerModel` with kind `jobs` and two ended `run` jobs `run-0000aaaa` and `run-0000bbbb`, both with target `f1`, gives each row's detail ending in ` · run-0000aaaa` and ` · run-0000bbbb` respectively.
11. [unit] `pickerModel` with kind `jobs` and a `run` job with target `f1`, progress `3/7` and cost `1.2`, sharing its label with another `run f1` job, gives a detail ending in ` · 3/7 · $1.20 · <its id>`.
12. [unit] `pickerModel` with kind `jobs` and one `run f1` job and one `run f2` job adds no id suffix to either detail.
13. [unit] `pickerModel` with kind `jobs` and two background tasks with the same command `bun dev` gives each row's detail ending in ` · <its task id>`.
14. [unit] `pickerModel` with kind `jobs` and a job started three days before `nowMs` gives a detail whose time part is `pickerTime(startedAt, nowMs)`, including the time of day.
15. [unit] `pickerModel` with kind `jobs` compares labels only among the entries it returns: a `run f1` job left out by `MAX_ENDED_JOB_PICKER_ROWS` does not add a suffix to the one drawn `run f1` row.
16. [unit] `relativeTime("2026-12-03T14:05:00.000Z", Date.parse("2026-12-06T12:00:00.000Z"))` still returns `Dec 3`.

### US-004

1. [unit] `runSlashCommand` for `/feature` with no argument returns `{ kind: "picker", picker: "feature" }` and calls `show` with nothing.
2. [unit] `runSlashCommand` for `/feature demo` with a `spec.md` in place still returns a `send` outcome, as today.
3. [unit] `listFeatures` with `_featureListDeps.specDirs` returning `old`, `new` and `mid`, and `lastModified` giving `new` the newest and `old` the oldest `spec.md`, returns rows named `new`, `mid`, `old` in that order.
4. [unit] `listFeatures` sets `hasPrd` true for a feature whose `prd.json` `exists` and false for one whose does not.
5. [unit] `listFeatures` sets `specModifiedAt` to the ISO timestamp of the `spec.md` modification time.
6. [unit] `listFeatures` skips a directory name that `featureDir` rejects.
7. [unit] `listFeatures` returns `[]` when `specDirs` reports no directories, and returns `[]` when `specDirs` rejects with an error whose `code` is `ENOENT`.
8. [unit] `listFeatures` puts a feature whose `lastModified` is `undefined` after every feature with a time, and gives it `specModifiedAt` `""`.
9. [unit] `listFeatures` orders two features with the same modification time by name ascending.
10. [unit] `listFeatures` rejects when `specDirs` rejects with an error whose `code` is `EACCES`.
11. [unit] `pickerModel` with kind `feature` and no `features` input returns title `Load a feature`, no entries and the muted note `loading…`.
12. [unit] `pickerModel` with kind `feature` and an empty `features` list returns the muted note `no features with a spec.md`.
13. [unit] `pickerModel` with kind `feature` and a feature `chat-overlays` with a prd, its spec modified 2 hours before `nowMs`, returns one entry with value and label `chat-overlays` and detail `2 h ago · prd`.
14. [unit] `pickerModel` with kind `feature` and a feature without a prd gives a detail ending in `· spec only`.
15. [unit] `pickerModel` with kind `feature` and a feature whose `specModifiedAt` is `""` gives the detail `prd` or `spec only` alone, with no leading separator.
16. [unit] `pickerModel` with kind `feature` and 35 features returns 30 entries and the muted note `5 older not shown · type /feature <name>`.
17. [unit] `MAX_FEATURE_PICKER_ROWS` is importable from `src/tui/chat/feature-list.ts` and equals `30`.
18. [unit] The esc hint for an open feature picker is `esc to close features`.
19. [integration] In the rendered chat screen, typing `/feature` and Enter, with `_featureListDeps.specDirs` returning `alpha` and `beta`, draws a picker titled `Load a feature` with rows `alpha` and `beta`.
20. [integration] In that picker, moving to `beta` and pressing Enter closes the picker and submits the line `/feature beta`; with `_slashCommandDeps.readText` returning no `spec.md` for `beta`, the frame then shows the notice `no feature beta (looked in` followed by the feature's directory.
21. [integration] In that picker, Escape closes it with nothing submitted and the prompt left as it was.
22. [integration] When `_featureListDeps.specDirs` rejects with an `EACCES` error, the picker closes and the error is shown as an error entry.
23. [integration] When the picker is closed before `_featureListDeps.specDirs` settles, the late result opens nothing.

### US-005

1. [unit] `attachToDraft` into empty text at cursor 0 gives text `[Image #1] ` and cursor 11.
2. [unit] `attachToDraft` into text `what is` at cursor 7 gives text `what is [Image #1] ` and cursor 19.
3. [unit] `attachToDraft` into text `what is ` at cursor 8 gives text `what is [Image #1] ` and cursor 19, adding no second space before the placeholder.
4. [unit] `attachToDraft` into text `ab` at cursor 1 gives text `a [Image #1] b` and cursor 13.
5. [unit] `attachToDraft` into text `a b` at cursor 1 gives text `a [Image #1] b` and cursor 12, adding no space after the placeholder because a space already follows.
6. [unit] `attachToDraft` into text `x\ny` at cursor 2 (the start of the second line) gives text `x\n[Image #1] y`, adding no space before the placeholder because a newline precedes it.
7. [unit] Two attaches in a row into empty text give text `[Image #1] [Image #2] ` with the cursor at its end.
8. [unit] `attachToDraft` into text `😀` at cursor 1 gives text `😀 [Image #1] ` with the cursor counted in code points (cursor 13).
9. [unit] `attachToDraft` still refuses with the count refusal when the text already holds the maximum number of draft images, and leaves the text unchanged.
10. [unit] `imagesForSend` for the text `[Image #1] what is this` and a draft holding image 1 returns the text `[Image #1] what is this` and one image.
11. [integration] In the rendered chat screen, attaching a clipboard image and then typing `what` leaves the prompt reading `[Image #1] what`.
12. [integration] In the rendered chat screen, attaching an image and then typing `/model x` still runs the `/model` command with the picture kept in the prompt.
