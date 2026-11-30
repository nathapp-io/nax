# SPEC: Slash menu, /help overlay and hooks notice polish in nax chat

## Summary

Three `nax chat` problems from the 2026-11-29 UI audit (items 9, 11 and 14), re-checked live on
0.94.7. The slash menu lists shadowed copies of a skill or command (one row per package that
declares it), lists a skill whose `/name` actually runs a command or built-in of the same name,
cuts long descriptions with no ellipsis, and shows at most 7 rows plus `… N more` even on a tall
terminal. `/help` prints an unaligned block into the transcript, so on a short terminal its top
has already scrolled away, and `/compact`'s description is lowercase. Every chat start prints
`hooks declared by N package(s) are not executed by nax`, which names nothing, and `/plugins`
prints `hooks 0 (not executed)` even for packages that declare no hooks. This feature makes the
menu list one row per name (the entry `/name` runs), ends a cut description with the theme's
ellipsis, lets a tall terminal show more menu rows, turns `/help` into a scrollable overlay
drawn by the picker (aligned columns, Return runs the chosen command, Esc closes), moves the
hooks message into `/plugins`, and removes the startup notice.

## Motivation

Live check on the global 0.94.7 install (tmux, 150x50, no model turn):

- Typing `/code` listed `/code-review (command)` twice and `/codebase-memory (skill)` twice.
  `catalogItems` in `slash-menu.ts` maps `catalog.commands` and `catalog.skills`, which hold
  every loaded resource including shadowed ones (`ResourceCatalog.skills` doc: "including
  shadowed resources"). `buildResourceCatalog` only records a `shadowed by` warning. The same
  list showed `/code-review (skill)`: Enter on it runs the `/code-review` command, because
  `catalogCommand` in `slash-commands.ts` tries `findCommand` before `findSkill`.
- Long descriptions stop at the terminal edge mid-word: `menuRow` in `SlashMenu.tsx` uses
  `cutSpans`, which drops clusters with no marker.
- A bare `/` drew 7 rows and `… 118 more` on a 50-row screen: `slashMenuQueryState` asks for
  `slashMenuRows(matches.length)`, capped by the constant `SLASH_MENU_MAX_ROWS = 8`.
- `/help` on a 24-row terminal landed with its command rows above the viewport; its rows read
  `/help  Show commands and skills`, `/sessions  List saved sessions` (no column), and
  `/compact  compact the conversation history`. `formatHelp` in `slash-commands.ts` joins
  `/${name}  ${description}` with no padding, and `COMMAND_DESCRIPTIONS.compact` is lowercase.
- The hooks notice is accurate (agent hooks from #2766 run only `.nax/hooks.json`; Claude Code
  hooks are parsed for event names only, `src/resources/parse-hooks.ts`), but it repeats on
  every start and names no package. `/plugins` already lists packages, but prints
  `hooks 0 (not executed)` on every one of them.

Audit item 10 (a no-argument command needing two Enters) did not reproduce on 0.94.7: one Enter
ran `/help`, `/cost`, `/clear` and an arrow-selected `/mode` at typing delays of 0 to 0.5 s.
`SlashMenu.tsx`'s key handling has not changed since 0.94.3 (its last change, #2729, predates the audit), so the audit's hit was a tmux artefact.

## Design

### Slash menu: one row per name (US-001)

The menu lists, in order: the built-ins (`COMMANDS` order, unchanged), then each catalog command
that `/name` runs, then each catalog skill that `/name` runs. "Runs" follows today's dispatch
order in `runSlashCommand` (a built-in first, then `catalogCommand`: `findCommand`, then
`findSkill`):

- A catalog command is listed when `catalog.findCommand(command.name)` is that same command
  object (it is the winner for its name) and its name is not a built-in name.
- A catalog skill is listed when `catalog.findSkill(skill.name)` is that same skill object, its
  name is not a built-in name, and `catalog.findCommand(skill.name)` is undefined.

A shadowed resource stays reachable by its qualified name (`/<plugin>:<name>`) through
`findSkill` / `findCommand`, which index qualified names too; the menu does not list it.

A new export in `slash-menu.ts` owns the rule, so the menu and `/help`'s counts agree:

```typescript
/** The catalog's commands and skills that `/name` runs: one per name, in catalog order. */
export interface CatalogMenuEntries {
  readonly commands: readonly CommandResource[];
  readonly skills: readonly SkillResource[];
}

/** The winners `slashMenuItems` lists; empty lists for an absent catalog. */
export function catalogMenuEntries(catalog: ResourceCatalog | undefined): CatalogMenuEntries;
```

`catalogItems` builds its items from `catalogMenuEntries(catalog)`. A command whose description
is absent, empty or whitespace-only reads `(command)` with nothing after it (today it reads
`(command) ` with a trailing space). A skill's description is required by its parser, so its
`(skill) <description>` form is unchanged.

### Slash menu: ellipsis and height (US-002)

`menuRow` in `SlashMenu.tsx` cuts a row that is wider than the terminal with `elideSpansEnd`
(already exported by `wrap.ts`) and the marker `styled(theme.glyphs.ellipsis, { color: "muted" })`,
so a cut row ends in `…` (Unicode theme) or `...` (ASCII theme) and is at most `width` columns
wide, exactly `width` when the cut does not fall on a blank. A row that fits is drawn as today.

The menu's height follows the terminal. A new export in `slash-menu.ts`:

```typescript
/** The most rows the menu asks for on a terminal `terminalRows` tall: a third of it, never under SLASH_MENU_MAX_ROWS. */
export function slashMenuMaxRows(terminalRows?: number): number;
// slashMenuMaxRows(undefined) === 8, slashMenuMaxRows(24) === 8, slashMenuMaxRows(50) === 16
```

It returns `Math.max(SLASH_MENU_MAX_ROWS, Math.floor(terminalRows / 3))` for a finite positive
`terminalRows`, and `SLASH_MENU_MAX_ROWS` otherwise. `slashMenuQueryState` gains an optional
`terminalRows` input and reports `rows: slashMenuRows(matches.length, slashMenuMaxRows(terminalRows))`
while open. `ChatApp.tsx` passes `terminalRows: size.rows` at its one `slashMenuQueryState` call.
The frame allocator (`allocateChatFrame`) already sheds menu rows before the transcript's reserved
row, and `SlashMenu` already draws into `regions.menus.rows`, so a short terminal still shows
fewer rows. `SLASH_MENU_MAX_ROWS` stays 8 and keeps its meaning as the floor and as the default
of `slashMenuRows` / `slashMenuWindow`; `use-mention-menu.ts` keeps using it unchanged.
`use-slash-menu-keys.ts` also calls `slashMenuQueryState`, but reads only `.open`, which
`terminalRows` does not affect, so it needs no change.

### /help overlay (US-003, US-004)

`/help` stops printing into the transcript. It answers `{ kind: "picker", picker: "help" }`, and
the screen's existing picker machinery draws it. `PickerKind` gains `"help"`.

A new module `packages/nax/src/tui/chat/help-picker.ts`:

```typescript
/** The help overlay's rows: built-ins with aligned descriptions, then the keyboard rows; `summary` is its note. */
export function helpPickerModel(input: { readonly summary?: string }): PickerModel;

/** The catalog summary `/help` shows, or undefined on an ACP brain or for an empty catalog. */
export function helpSummary(host: Pick<ChatHost, "catalog"> & Partial<Pick<ChatHost, "current">>): string | undefined;
```

`helpPickerModel` returns `{ kind: "help", title: "Help", entries, note? }`:

1. One entry per built-in, in `COMMANDS` order: `value` is the name, `label` is `/<name>` padded
   with spaces to the widest built-in label (`/sessions`, 9 columns), `detail` is
   `COMMAND_DESCRIPTIONS[name]`. Because every label has the same width, the picker's existing
   `entryRow` (label, `COLUMN_GAP`, detail) puts every description in one column.
2. One entry `{ value: "", label: "Keyboard" }`.
3. One entry per line of `CHAT_KEYBOARD_HELP` split on `\n`, every line after its first
   (`Keyboard`), `{ value: "", label: <line> }`, in order.
4. `note` is `{ text: summary, tone: "muted" }` when `summary` is defined, and absent otherwise.

`helpSummary(host)` returns undefined when `acpBrainOf(host)` is defined (an ACP brain shows
built-ins and keys only, as today). Otherwise it returns `resourceHelp(commands, skills)` with the
counts of `catalogMenuEntries(host.catalog)`, so the summary counts the same rows the menu lists
(`resourceHelp` already returns undefined for 0 and 0).

Wiring:

- `pickerModel` (`picker-model.ts`) returns `helpPickerModel({ summary: input.helpSummary })` for
  kind `help`. `PickerModelInput` gains `helpSummary?: string`. `TITLES.help` is `"Help"`.
- `modelOf` in `useChatPicker.ts` passes `helpSummary: helpSummary(host)` when the state's kind
  is `help`.
- `useChatPicker`'s `choose`, for kind `help`, closes the picker (as every choice does) and takes
  no host action (US-003). US-004 adds: it then calls the new optional `ChatPickerOptions.runCommand?(name: string): void` with `entry.value`
  when that value is non-empty. An entry with an empty value only closes. It never reaches
  `actionFor` or `runControl`.
- (US-004) `ChatApp.tsx` passes a `runCommand` to `useChatPicker` that runs `/name` through the same
  submit path a typed line takes (for example `submit(\`/${name}\`, false)`), so a chosen command
  meets the busy guard and the listing sink exactly as if it were typed.
- `Picker.tsx`: a `help` picker's entry window is bounded by the budget only, not by
  `PICKER_MAX_ROWS` (`visibleEntries` and `measurePicker` use `model.entries.length` as the cap
  for kind `help`, `PICKER_MAX_ROWS` for every other kind) (US-003). The picker also owns `pageUp` and
  `pageDown` for every kind: each moves the pointer by the number of entry rows the window shows
  (at least 1), clamped to the first and last entry, the same clamp the arrows use (US-004).
- `esc-layer.ts`: `PICKER_HINTS.help` is `"esc to close help"`.
- `slash-commands.ts`: `case "help"` returns the picker outcome; `formatHelp` is deleted, and so
  are its imports of `CHAT_KEYBOARD_HELP` and `resourceHelp` (now read by `help-picker.ts`).
  `LISTING_TITLES` loses its `help` entry, since `/help` shows no listing. `COMMAND_DESCRIPTIONS.compact`
  becomes `"Compact the conversation history"`.

`ChatApp.tsx` is a `.tsx` file, which `check:file-sizes` does not scan (it globs `src/**/*.ts`).
US-002 and US-004 each add one line to it, and US-006 removes the notice effect.

### Hooks in /plugins, not at start (US-005, US-006)

`formatPluginsListing` (`src/resources/listing.ts`, called only by `/plugins` in
`slash-commands.ts`):

- `packageLines` writes `, hooks N (not run by nax)` after `mcp M` only when the package declares
  hooks (`pkg.hooks.length > 0`). A package with no hooks ends at `mcp M`.
- When any catalog package whose origin kind is `claude-plugin`, `claude-user` or
  `claude-project` declares hooks, the Claude Code section ends with one more line, the exported
  constant `CLAUDE_HOOKS_NOTE`:
  `hooks from Claude Code settings and plugins are not run by nax; nax runs agent hooks from .nax/hooks.json (project) and ~/.nax/hooks.json (global)`.
  It follows the package and discovery-diagnostic lines (after `(none)` when no plugin package is
  listed). A `nax-plugin` package's hooks do not add it.

US-006 then deletes the startup notice: `ChatHost.resourceNotice` (`chat-host-types.ts`), its
implementation and `resourceNoticeRead` field in `chat-host.ts`, and the `useEffect` in
`ChatApp.tsx` that appends it. Nothing else reads it.

### Integration

Symbols this feature only reads:

- `packages/nax/src/resources/catalog.ts`: `buildResourceCatalog(packages)`, whose
  `findSkill(name)` / `findCommand(name)` return the first package's resource for a name and
  also index each `qualifiedName`.
- `packages/nax/src/resources/types.ts`: `ResourceCatalog`, `CommandResource` (`description?`),
  `SkillResource` (`description`), `ResourcePackage` (`hooks`, `origin`).
- `packages/nax/src/tui/chat/wrap.ts`: `elideSpansEnd(spans, columns, marker): StyledLine`.
- `packages/nax/src/tui/chat/help-text.ts`: `CHAT_KEYBOARD_HELP`, `resourceHelp(commands, skills)`.
- `packages/nax/src/tui/chat/slash-commands.ts`: `acpBrainOf(host)`, `COMMANDS`, `runSlashCommand`.
- `packages/nax/src/tui/chat/frame-layout.ts`: `allocateChatFrame` (sheds menu rows on a short
  terminal; unchanged).

Symbols this feature changes. The baseline only locates the code; it is never the interface to
implement:

- `catalogItems(catalog)` in `slash-menu.ts`.
  Baseline: maps every entry of `catalog.commands` then `catalog.skills`.
  Target: maps `catalogMenuEntries(catalog)`; an empty command description reads `(command)`.
- `slashMenuQueryState(input)` in `slash-menu.ts`.
  Baseline: input `{ items, query, dismissed?, blocked }`; `rows: slashMenuRows(matches.length)`.
  Target: input adds `terminalRows?: number`; `rows: slashMenuRows(matches.length, slashMenuMaxRows(input.terminalRows))`.
- `menuRow(item, options)` in `SlashMenu.tsx`.
  Baseline: `cutSpans([...], width)`.
  Target: `elideSpansEnd([...], width, <muted ellipsis span>)`.
- `PickerKind` in `slash-commands.ts`.
  Baseline: `"model" | "resume" | "mode" | "effort" | "jobs"`.
  Target: adds `"help"`.
- `runSlashCommand` `case "help"` in `slash-commands.ts`.
  Baseline: `show(formatHelp(host, brain))`.
  Target: `return { kind: "picker", picker: "help" }`.
- `pickerModel(input)` in `picker-model.ts`.
  Baseline: dispatches `jobs`, `mode`, `effort`, `model`, else `resume`.
  Target: kind `help` returns `helpPickerModel({ summary: input.helpSummary })` first.
- `visibleEntries(model, budget)` and `measurePicker(model)` in `Picker.tsx`.
  Baseline: cap `PICKER_MAX_ROWS` for every kind.
  Target: cap `model.entries.length` for kind `help`, `PICKER_MAX_ROWS` otherwise.
- `ownsPickerKey` / `applyEntryKey` in `Picker.tsx`.
  Baseline: escape, return, up, down (+ left/right for model, ctrl+x for jobs).
  Target: also `pageUp` / `pageDown`, which move by the window's entry rows.
- `ChatPickerOptions` and `choose` in `useChatPicker.ts`.
  Baseline: no `runCommand`; `choose` dispatches jobs, held resume, else `actionFor`.
  Target: optional `runCommand(name)`; kind `help` closes and calls it for a non-empty value.
- `packageLines(pkg)` and `formatPluginsListing(catalog, naxPlugins)` in `listing.ts`.
  Baseline: `hooks N (not executed)` on every package line; no hooks note.
  Target: hooks part only when N > 0, reading `hooks N (not run by nax)`; `CLAUDE_HOOKS_NOTE`
  line when a Claude-origin package declares hooks.
- `ChatHost.resourceNotice?()` (`chat-host-types.ts:123`), `resourceNotice()` and
  `resourceNoticeRead` (`chat-host.ts`), and the notice `useEffect` (`ChatApp.tsx` ~602).
  Baseline: present. Target: deleted (US-006).

Patterns to follow: picker kinds already branch in `pickerModel`, `fixedRows` and `choose`; the
jobs picker (`jobsPickerModel`) is the precedent for a kind built by its own function. Lookups
stay `ReadonlyMap` / `Record` as today.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Host has no catalog | The menu lists the built-ins only; `/help` has no note row |
| `/help` while a turn runs | Unchanged: `runControl` refuses it with the busy notice, as for every command today |
| Return on a `/help` command while a turn runs | The overlay closes; the command meets the same busy notice as if typed |
| Terminal too short for the help overlay's frame and one entry | The frame's existing diagnostic row (`TERMINAL_TOO_SMALL`) |
| `/help` on an ACP brain | The overlay opens with built-ins and keys and no note |
| Command row in the menu with an empty description | `(command)` |

## Out of Scope

- Audit item 10 (no-argument slash commands needing two Enters) is dropped: it did not reproduce on 0.94.7, and `SlashMenu.tsx`'s key handling predates the audit.
- Audit items 6, 8, 12 and 13 (Skill result noise, resume layout, trust prompt, model picker column alignment) are separate work.
- The mention menu (`use-mention-menu.ts`, `MentionMenu.tsx`) keeps its 8-row cap and its own row rendering.
- `/skills` keeps listing every loaded skill, shadowed ones included, with their diagnostics (`formatSkillsListing` is unchanged).
- The precedence between a built-in, a catalog command and a catalog skill of the same name is unchanged; the menu only stops listing the entries that precedence hides.
- nax does not start executing hooks declared by Claude Code settings or plugins; only the wording and placement of the message change.
- No help text is added for catalog commands or skills inside `/help`; the summary line points at `/` search and `/skills`, as today.
- `CHAT_KEYBOARD_HELP` keeps its exact ten-line text (pinned by `help-text.test.ts`).
- The picker gains no home/end keys and no filtering for the help kind.
- US-004 only: a command chosen in the help overlay while a turn runs meets the same submit busy guard as a typed line; the typed-line case is pinned by the existing `slash-commands.test.tsx` case `AC-19 blocks /%s during turn`, so no new AC.
- US-003 only: `/help` typed while a turn runs keeps today's busy notice from `runControl`, pinned by the existing `slash-commands.test.tsx` case `AC-19 blocks /%s during turn`, so no new AC.
- US-003 only: a terminal too short for the help overlay's frame and one entry shows the frame's existing `TERMINAL_TOO_SMALL` diagnostic row, which `frame-layout` already tests; no new AC.

## Stories

### US-001: Slash menu lists one row per name

Workdir: `packages/nax`. No dependencies.

Add `catalogMenuEntries` to `slash-menu.ts` per Design § Slash menu: one row per name, build
`catalogItems` from it, and read an absent, empty or whitespace-only command description as
`(command)`.

### US-002: Slash menu ends cut rows with an ellipsis and grows on tall terminals

Workdir: `packages/nax`. No dependencies.

Add `slashMenuMaxRows` and the `terminalRows` input of `slashMenuQueryState` per Design § Slash
menu: ellipsis and height, make `menuRow` elide with the theme ellipsis, and pass
`terminalRows: size.rows` from `ChatApp.tsx`.

### US-003: /help opens an aligned overlay

Workdir: `packages/nax`. Depends on US-001.

Add `help-picker.ts` (`helpPickerModel`, `helpSummary`) and the `help` picker kind per Design
§ /help overlay: `/help` returns the picker outcome, `pickerModel` builds the help list, the
picker's window for a `help` list is bounded by the budget only, the footer hint reads
`esc to close help`, and Return on any help row closes the overlay with no host action (US-004
makes a command row run its command). Fix `COMMAND_DESCRIPTIONS.compact`. `helpSummary` counts
US-001's `catalogMenuEntries`. Delete `formatHelp`, its `CHAT_KEYBOARD_HELP` and `resourceHelp`
imports in `slash-commands.ts`, and the `help` entry of `LISTING_TITLES`; in the tests, delete
`BUILTIN_ROWS` (`slash-commands-acp.test.ts`), `PREVIOUS_HELP_ROWS` (`slash-memory.test.ts`) and
both files' `CHAT_KEYBOARD_HELP` imports once nothing reads them. Removals are verified by the
build/static gate (`bun run typecheck`, `bun run lint`), not by an AC.

### US-004: Page through pickers and run a command from the help overlay

Workdir: `packages/nax`. Depends on US-003.

Per Design § /help overlay: the picker owns `pageUp` / `pageDown` for every kind, each moving the
pointer by the window's entry rows; `ChatPickerOptions` gains the optional `runCommand(name)`;
`choose` for a `help` row with a non-empty value closes the overlay and calls it; and
`ChatApp.tsx` passes a `runCommand` that runs `/name` through the typed-line submit path.

### US-005: /plugins shows hooks only where declared, with one note on where nax runs hooks

Workdir: `packages/nax`. No dependencies.

In `listing.ts`, write the hooks part of a package line only for a package with hooks, as
`hooks N (not run by nax)`, and add the exported `CLAUDE_HOOKS_NOTE` line to the Claude Code
section when a Claude-origin package declares hooks, per Design § Hooks in /plugins.

### US-006: Remove the startup hooks notice

Workdir: `packages/nax`. Depends on US-005.

Terminal cleanup: delete `ChatHost.resourceNotice`, its implementation and `resourceNoticeRead`
in `chat-host.ts`, and the `ChatApp.tsx` effect that appends it, now that US-005 puts the
message in `/plugins`. Removal is verified by the build/static gate: `bun run typecheck` (and
`bun run lint`) in `packages/nax` fail on any remaining reference.

### US-007: Document the menu, /help and hooks behaviour in the chat guide

Workdir: `.`. Depends on US-001, US-002, US-003, US-004, US-005, US-006.

**No-test:** documentation only.

Update `docs/guides/chat.md`: the `/help` row, the slash menu description, and a hooks sentence
in "Skills, commands and subagents".

### Context Files

**US-001**
- `packages/nax/src/tui/chat/slash-menu.ts`
- `packages/nax/src/resources/catalog.ts`
- `packages/nax/src/resources/types.ts`
- `packages/nax/test/unit/tui/chat/slash-menu.test.ts`

**US-002**
- `packages/nax/src/tui/chat/slash-menu.ts`
- `packages/nax/src/tui/chat/SlashMenu.tsx`
- `packages/nax/src/tui/chat/wrap.ts`
- `packages/nax/src/tui/chat/frame-layout.ts`
- `packages/nax/test/ui/chat/slash-menu.test.tsx`

**US-003**
- `packages/nax/src/tui/chat/Picker.tsx`
- `packages/nax/src/tui/chat/picker-model.ts`
- `packages/nax/src/tui/chat/useChatPicker.ts`
- `packages/nax/src/tui/chat/slash-commands.ts`
- `packages/nax/src/tui/chat/help-text.ts`

**US-004**
- `packages/nax/src/tui/chat/Picker.tsx`
- `packages/nax/src/tui/chat/useChatPicker.ts`
- `packages/nax/src/tui/chat/ChatApp.tsx`
- `packages/nax/src/tui/chat/help-picker.ts` — created by US-003, its rows are what Return acts on
- `packages/nax/test/ui/chat/picker.test.tsx`

**US-005**
- `packages/nax/src/resources/listing.ts`
- `packages/nax/src/resources/types.ts`
- `packages/nax/test/unit/resources/listing.test.ts`

**US-006**
- `packages/nax/src/chat/chat-host.ts`
- `packages/nax/src/chat/chat-host-types.ts`
- `packages/nax/src/tui/chat/ChatApp.tsx`
- `packages/nax/test/unit/chat/chat-host-resources.test.ts`

**US-007**
- `docs/guides/chat.md`
- `packages/nax/src/resources/listing.ts` — US-005's `CLAUDE_HOOKS_NOTE` wording, quoted by the guide

### Creates

**US-001**
- `packages/nax/test/ui/chat/slash-menu-winners.test.tsx` — the mounted menu over a catalog with a shadowed command

**US-002**
- `packages/nax/test/ui/chat/slash-menu-height.test.tsx` — the mounted menu's height at 120x50 and 80x24

**US-003**
- `packages/nax/src/tui/chat/help-picker.ts` — `helpPickerModel`, `helpSummary`
- `packages/nax/test/unit/tui/chat/help-picker.test.ts` — model, summary and picker-row cases
- `packages/nax/test/ui/chat/chat-help-overlay.test.tsx` — the mounted overlay: open, hint, Return closes, note

**US-004**
- `packages/nax/test/ui/chat/chat-help-overlay-keys.test.tsx` — paging the help and model pickers, and Return running a command

**US-005**
None.

**US-006**
- `packages/nax/test/ui/chat/chat-app-no-hooks-notice.test.tsx` — the mounted screen over a real host with hook packages

### Modifies

**US-001**
- `packages/nax/src/tui/chat/slash-menu.ts` — add "catalogMenuEntries" and build "catalogItems" from the winners; an absent, empty or whitespace-only command description reads "(command)".
- `packages/nax/test/unit/tui/chat/slash-menu.test.ts` — add this story's "catalogMenuEntries", deduped "slashMenuItems" and "(command)" cases to the file. Every existing assertion stays: its fixtures declare each name once, so the winners are every entry.

**US-002**
- `packages/nax/src/tui/chat/slash-menu.ts` — add "slashMenuMaxRows" and the "terminalRows" input of "slashMenuQueryState".
- `packages/nax/src/tui/chat/SlashMenu.tsx` — "menuRow" elides with the theme ellipsis instead of "cutSpans".
- `packages/nax/src/tui/chat/ChatApp.tsx` — pass "terminalRows: size.rows" to its "slashMenuQueryState" call.
- `packages/nax/test/unit/tui/chat/slash-menu.test.ts` — add this story's "slashMenuMaxRows", "terminalRows" and ellipsis-row cases to the file. Every existing assertion stays: they call "slashMenuQueryState" and "slashMenuRows" without "terminalRows", whose default is still 8.
- `packages/nax/test/ui/chat/slash-menu.test.tsx` — the test "AC-10 eighteen matches draw eight rows" (80x30 screen) expects seven command rows from "/help" to "/clear" and "  … 11 more". On a 30-row terminal the menu now asks for "slashMenuMaxRows(30)" = 10 rows. Retitle it "AC-10 eighteen matches draw ten rows on a 30-row terminal" and expect nine command rows from "/help" to "/feature" (adding "  /cost      Show session cost" and "  /feature   Load a feature spec into the conversation" after "/clear") followed by "  … 9 more".

**US-003**
- `packages/nax/src/tui/chat/slash-commands.ts` — "PickerKind" adds "help"; the "help" case returns the picker outcome; delete "formatHelp" and its two help-text imports; delete the "help" entry of "LISTING_TITLES"; "COMMAND_DESCRIPTIONS.compact" becomes "Compact the conversation history".
- `packages/nax/src/tui/chat/picker-model.ts` — "PickerModelInput.helpSummary", "TITLES.help", and the "help" branch of "pickerModel".
- `packages/nax/src/tui/chat/Picker.tsx` — budget-only window for kind "help" in "visibleEntries" and "measurePicker".
- `packages/nax/src/tui/chat/useChatPicker.ts` — "helpSummary" in "modelOf", and a "help" branch of "choose" that closes the picker and takes no host action.
- `packages/nax/src/tui/chat/esc-layer.ts` — "PICKER_HINTS.help" is "esc to close help".
- `packages/nax/test/ui/chat/slash-commands.test.tsx` — the tests "AC-16 US-024 AC-14 help lists every command with its description", "effort help appears between model and sessions", "US-008 AC-21 US-024 AC-14 help lists /image and /mcp after /plugins", "US-002 AC-5 /help renders exactly one listing titled Commands" and "US-011 AC-15 US-024 AC-15 help lists /agents between /mcp and /quit" assert that the transcript holds "/name  description" rows joined by newlines, or one "Commands" listing title. This feature draws "/help" as the help picker. Replace each with the same order invariant read from the help overlay's rows at the same terminal size: each named built-in's row is its "/name" label padded to 9 columns, two spaces, then its description (for "/compact", "Compact the conversation history"), and the rows appear in "COMMANDS" order; for "US-002 AC-5", the frame shows the "Help" title row once. Keep the line "expect(ui.host.catalog).toBeUndefined()"; the line asserting "ui.host.resourceNotice" is US-006's.
- `packages/nax/test/ui/chat/jobs-picker.test.tsx` — the test "AC-6 help lists the new description" asserts the frame holds "/jobs  Show nax jobs and background tasks". The help overlay pads labels to 9 columns, and at 80x24 the "/jobs" entry (index 15) sits outside its window. Define a local resize(columns, rows) in the test file (the Object.defineProperty + stdout.emit("resize") form used in slash-commands.test.tsx), resize to 80x40, then submit "/help" and assert the frame holds a row containing "/jobs      Show nax jobs and background tasks" (the label padded to 9 columns, then two spaces).
- `packages/nax/test/ui/chat/chat-compact.test.tsx` — the test "AC-18 between /agents and /jobs" looks for a row starting "/compact  compact the conversation history". The overlay rows start with the pointer column, the description is capitalised, and at 80x24 the window ends before "/jobs". Define a local resize(columns, rows) in the test file (the Object.defineProperty + stdout.emit("resize") form used in slash-commands.test.tsx), resize to 80x40 before "/help", then replace the prefixes with row matches on "/agents", "/compact   Compact the conversation history" and "/jobs" (trimmed of the two-column pointer prefix); keep the order assertion agents < compact < jobs.
- `packages/nax/test/ui/chat/chat-app-image-command.test.tsx` — the test "AC-7 /help lists the image command directly after /plugins" asserts the frame holds "/plugins  List plugins and what they provide\n/image  Attach an image to the next message". Define a local resize(columns, rows) in the test file (the Object.defineProperty + stdout.emit("resize") form used in slash-commands.test.tsx) and resize to 80x40 before "/help"; replace the assertion with: the help overlay's "/image" row directly follows its "/plugins" row, each label padded to 9 columns. Drop the pageUp key press, which scrolled the transcript.
- `packages/nax/test/ui/chat/slash-resources.test.tsx` — the test "help summarizes resources and exposes keyboard controls" expects the transcript frame to show "pgup/pgdn", "shift+enter" and "ctrl+o" at the default 80x24 size, where the overlay's window does not reach the keyboard rows. Define a local resize(columns, rows) in the test file (the Object.defineProperty + stdout.emit("resize") form used in slash-commands.test.tsx) and resize to 80x40 before "/help"; keep the checks for "type / to search", "pgup/pgdn", "shift+enter" and "ctrl+o", now read from the overlay's rows.
- `packages/nax/test/unit/tui/chat/slash-commands-acp.test.ts` — the tests "AC-6 AC-7 /help lists exactly the built-ins, an empty line and the keyboard block" (ACP host) and "AC-5 /help with no catalog has no summary line and ends with the keyboard block" (native host) read the text "runSlashCommand" passes to "show" for "/help", built from "BUILTIN_ROWS" and "CHAT_KEYBOARD_HELP". "/help" now shows nothing and answers the help picker. Replace each with: the outcome is { kind: "picker", picker: "help" } and "shown" is empty. Delete "BUILTIN_ROWS" and the "CHAT_KEYBOARD_HELP" import once nothing reads them; the row text is pinned by the help-picker tests instead.
- `packages/nax/test/unit/tui/chat/slash-memory.test.ts` — the test "AC-21 inserts only the memory row, between jobs and quit" compares the text "/help" shows with "PREVIOUS_HELP_ROWS" plus the memory row and "CHAT_KEYBOARD_HELP". "/help" now shows nothing. Rewrite it against "helpPickerModel({})": its entry with value "memory" (detail "Show memory notes and sync status") sits directly after the entry "jobs" and directly before the entry "quit". Delete "PREVIOUS_HELP_ROWS" and the "CHAT_KEYBOARD_HELP" import once nothing reads them.
- `packages/nax/test/ui/chat/chat-steering.test.tsx` — the tests "AC-20 / AC-21 ends with the ctrl+s line, after the built-in commands" (native and ACP models) find the transcript row equal to "STEER_HINT" and the last row starting with a slash equal to "LAST_BUILTIN" ("/quit  Quit nax chat"). The overlay's rows carry the two-column pointer prefix, pad labels to 9 columns, and at 80x24 its window ends before the keyboard rows. Define a local resize(columns, rows) in the test file (the Object.defineProperty + stdout.emit("resize") form used in slash-commands.test.tsx), resize to 80x40 before "/help", and assert on the overlay's rows with the two-column prefix removed and trailing blanks trimmed: a row equals "/quit     Quit nax chat", a later row equals "Keyboard", a later row equals "STEER_HINT", and no row after the "STEER_HINT" row starts with a slash. Update "LAST_BUILTIN" to the padded form. The test "AC-17 a slash line calls neither steer, cancel nor send" (which steers "/help" during a turn) asserts only on steer, cancel and send, which this feature leaves unchanged, so it stays as is.
- `packages/nax/test/ui/chat/chat-help-summary.test.tsx` — comment only: its header says the summary row is drawn in the transcript; reword it to say the help overlay's note row. Its assertions stay: the note row still reads "1 command · 0 skills — type / to search" and lists no "/deploy".

**US-004**
- `packages/nax/src/tui/chat/Picker.tsx` — "pageUp" / "pageDown" handling for every kind in "ownsPickerKey" and "applyEntryKey"; and the module header's key paragraph (which says pageUp / pageDown stay with the transcript viewport) now says the picker owns pageUp / pageDown while home / end stay with the viewport.
- `packages/nax/src/tui/chat/useChatPicker.ts` — "ChatPickerOptions.runCommand", and the "help" branch of "choose" calls it with a non-empty entry value after closing.
- `packages/nax/src/tui/chat/ChatApp.tsx` — pass a "runCommand" to "useChatPicker" that submits "/name" through the typed-line path.

**US-005**
- `packages/nax/src/resources/listing.ts` — hooks part only when declared, "CLAUDE_HOOKS_NOTE", and the note line.
- `packages/nax/test/unit/resources/listing.test.ts` — add this story's hooks-part and "CLAUDE_HOOKS_NOTE" cases to the file. The test "US-015 AC-4/5 lists package counts, deferred capabilities, diagnostics and nax extensions" expects the exact listing whose package line ends "hooks 1 (not executed)"; replace that line's ending with "hooks 1 (not run by nax)" and insert "CLAUDE_HOOKS_NOTE" as the line after the package's diagnostic line, before the blank line. The test "US-002 AC-12 hooks stay listed as not executed" expects "hooks 1 (not executed)"; replace with "hooks 1 (not run by nax)". The test "US-015 AC-6 non-Claude packages do not populate Claude section" stays as is: a "nax-plugin" package's hooks add no note.

**US-006**
- `packages/nax/src/chat/chat-host-types.ts` — delete "resourceNotice?(): string | undefined".
- `packages/nax/src/chat/chat-host.ts` — delete "resourceNotice()" and the "resourceNoticeRead" field.
- `packages/nax/src/tui/chat/ChatApp.tsx` — delete the "useEffect" that appends "host.resourceNotice?.()".
- `packages/nax/test/unit/chat/chat-host-resources.test.ts` — delete the tests "US-015 AC-11/12 counts hook packages rather than events and consumes notice once" and "US-015 AC-15 returns no resource notice repeatedly without hooks or resources", which call the deleted "resourceNotice"; the hooks message is pinned by US-005's listing tests instead.
- `packages/nax/test/ui/chat/chat-app.test.tsx` — the test "US-015 AC-13 hooks notice appears once across real host resume" asserts the frame shows "hooks declared by 2 package(s) are not executed by nax" once before and after "/resume other". Replace with: before and after "/resume other", the frame holds no row mentioning "not executed by nax", and the interrupted-turn notice still appears after the resume.
- `packages/nax/test/ui/chat/chat-app-session.test.tsx` — the fake host sets "resourceNotice: () => options.resource", and the tests "AC-9 resource mount notice follows replay" and "sandbox mount warning follows opening replay without erasing other mount notices" order the frame around "resource notice". Delete the "resource" option and the "resourceNotice" field, delete "AC-9", and in the sandbox test drop the "resource" option and the "resource notice" item from the "inOrder" list, keeping the order of the remaining notices.
- `packages/nax/test/ui/chat/slash-commands.test.tsx` — the test "AC-16 US-024 AC-14 help lists every command with its description" asserts "ui.host.resourceNotice" is undefined, which no longer type-checks against "ChatHost"; delete that one line.

**US-007**
- `docs/guides/chat.md` — the "/help" table row, the menu paragraph under Built-in commands, and a new hooks sentence under Skills, commands and subagents.

### Seams

- US-003's `helpSummary` consumes US-001's `catalogMenuEntries`. The seam AC mounts the screen over a catalog whose two packages both declare the command `deploy`, runs `/help`, and asserts the overlay's note reads `1 command · 0 skills`, which only holds if the count goes through the deduped winners.
- US-002's `slashMenuMaxRows` is consumed by `ChatApp.tsx` through `slashMenuQueryState`. The seam AC mounts the screen at 120x50, types `/`, and asserts 15 command rows are drawn.
- US-004's `ChatPickerOptions.runCommand` is consumed by `ChatApp.tsx`. The seam AC chooses `/cost` in the mounted overlay and asserts the transcript shows the `Cost` listing.
- US-005's `CLAUDE_HOOKS_NOTE` is reached from `/plugins` through `runSlashCommand`; the existing `slash-commands.test.tsx` case compares `/plugins` output to `formatPluginsListing`, and US-005 adds a mounted `/plugins` AC.

## Acceptance Criteria

### US-001

1. [unit] `catalogMenuEntries` over `buildResourceCatalog` of two `claude-project` packages that both declare the command `deploy` (descriptions `A` then `B`) returns `commands` equal to the one-element list holding the `deploy` described `A`.
2. [unit] `catalogMenuEntries` over two packages that both declare the skill `review` (descriptions `First` then `Second`) returns `skills` equal to the one-element list holding the `review` described `First`.
3. [unit] `catalogMenuEntries` over a catalog with the command `deploy` and the skill `deploy` returns an empty `skills` list.
4. [unit] `catalogMenuEntries` over a catalog with a command named `help` returns an empty `commands` list.
5. [unit] `catalogMenuEntries` over a catalog with a skill named `mode` returns an empty `skills` list.
6. [unit] `catalogMenuEntries(undefined)` returns `{ commands: [], skills: [] }`.
7. [unit] `slashMenuItems` for a host whose catalog has two packages that both declare the command `deploy` returns exactly one item named `deploy`.
8. [unit] `slashMenuItems` for a host whose catalog has two packages that both declare the skill `review` returns exactly one item named `review`.
9. [unit] `slashMenuItems` for a catalog holding a skill named `skills` returns exactly one item named `skills`, whose description is `List skills`.
10. [unit] `slashMenuItems` gives a catalog command whose description is the empty string the description `(command)`.
11. [unit] `slashMenuItems` gives a catalog command whose description is `"   "` the description `(command)`.
12. [unit] `slashMenuItems` gives a catalog command with no `description` field the description `(command)`.
13. [integration] The mounted `ChatApp` over a catalog whose two packages both declare the command `deploy` (templates `first $ARGUMENTS` then `second $ARGUMENTS`), after typing `/dep`, draws exactly one menu row whose text starts with `❯ /deploy`.
14. [integration] In that mounted screen, pressing Return on the `/deploy` row calls the host's `send` once with a message that starts with `first`.

### US-002

1. [unit] `slashMenuLayout` at width 30 with the Unicode theme, for an item whose description is 60 `x` characters with no spaces, draws a row exactly 30 columns wide.
2. [unit] That row's last character is `…`.
3. [unit] `slashMenuLayout` at width 30 with the ASCII theme, for the same item, draws a row that ends in `...`.
4. [unit] `slashMenuLayout` at width 80, for an item whose row fits, draws the row ending with the last character of its description.
5. [unit] `slashMenuMaxRows` returns 8 for `undefined`, for 0, for -5 and for `NaN`.
6. [unit] `slashMenuMaxRows` returns 8 for 24, 16 for 50 and 20 for 60.
7. [unit] `slashMenuQueryState` for the query `/` over 30 items returns `rows` 16 when given `terminalRows: 50`.
8. [unit] `slashMenuQueryState` for the query `/` over 30 items returns `rows` 8 when given no `terminalRows`.
9. [integration] The mounted `ChatApp` over a host with no catalog, at 120 columns by 50 rows, after typing `/`, draws 15 command rows from `/help` to `/compact` in `COMMANDS` order.
10. [integration] That menu's last row is `  … 3 more`.
11. [integration] The mounted `ChatApp` over a host with no catalog, at 80 columns by 24 rows, after typing `/`, draws 7 command rows from `/help` to `/clear`.
12. [integration] That menu's last row is `  … 11 more`.

### US-003

1. [unit] `runSlashCommand` for `/help` on a native host returns `{ kind: "picker", picker: "help" }`.
2. [unit] `runSlashCommand` for `/help` on a native host calls `show` zero times.
3. [unit] `COMMAND_DESCRIPTIONS.compact` is `Compact the conversation history`.
4. [unit] `helpPickerModel({})` returns a model whose `kind` is `help` and whose `title` is `Help`.
5. [unit] The first 18 entries of `helpPickerModel({})` have the built-in names as `value`, in `COMMANDS` order.
6. [unit] Each of those 18 entries has as `label` its `/name` padded with spaces to 9 columns.
7. [unit] Each of those 18 entries has as `detail` its `COMMAND_DESCRIPTIONS` text.
8. [unit] The 19th entry of `helpPickerModel({})` is `{ value: "", label: "Keyboard" }`.
9. [unit] The entries after the 19th are, in order, one per line of `CHAT_KEYBOARD_HELP` split on `\n` after its first line, each with `value` `""` and that line as `label`.
10. [unit] `helpPickerModel({ summary: "2 commands · 1 skill — type / to search; /skills for details" })` has the note `{ text: <that summary>, tone: "muted" }`.
11. [unit] `helpPickerModel({})` has no note.
12. [unit] `helpSummary` for a host whose catalog has two packages both declaring the command `deploy` and one declaring the skill `review` returns `1 command · 1 skill — type / to search; /skills for details`.
13. [unit] `helpSummary` returns undefined for a host with no catalog.
14. [unit] `helpSummary` returns undefined for a host whose current model is `acp:codex` and whose catalog holds one command.
15. [unit] `pickerRows` for `helpPickerModel({})` with a budget of 40 returns 31: three frame rows and all 28 entries.
16. [unit] `pickerLayout` of `helpPickerModel({})` at width 80 and budget 40 draws every built-in row with its description starting after the same 13 columns (the two-column pointer prefix, the 9-column label and the two-space gap).
17. [integration] The mounted `ChatApp` at 80 columns by 40 rows, after `/help` and Return, draws the row `❯ /help      Show commands and skills`.
18. [integration] In that screen the frame holds a row reading `Help`, the overlay's title.
19. [integration] With the help overlay open at 80 columns by 40 rows, the footer hint reads `esc to close help`.
20. [integration] With the help overlay open, pressing Return on the `/help` row closes the overlay and the input prompt row is drawn again.
21. [integration] Pressing Return on the `/help` row of the open overlay calls the host's `resume` zero times.
22. [integration] The mounted `ChatApp` over a catalog whose two packages both declare the command `deploy`, after `/help`, draws the note row `1 command · 0 skills — type / to search; /skills for details`.
23. [integration] The mounted `ChatApp` on an `acp:codex` model with a catalog holding one command, after `/help`, draws the help overlay's `/help` row.
24. [integration] In that ACP screen, the overlay draws no row holding `type / to search`.

### US-004

1. [integration] The mounted `ChatApp` at 80 columns by 24 rows, after `/help`, draws fewer than 28 help entry rows.
2. [integration] In that overlay, pressing pageDown once moves the pointer down by the number of entry rows the window shows.
3. [integration] Pressing pageUp once after that returns the pointer to the `/help` row.
4. [integration] With the help overlay open, pressing pageDown until the pointer stops leaves it on the last keyboard row, `up  edit queued messages (empty prompt)`.
5. [integration] With the help overlay open over a host whose session cost is 0, moving the pointer to `/cost` and pressing Return closes the overlay.
6. [integration] After that Return, the transcript shows the `Cost` listing with `$0.00`.
7. [integration] With the help overlay open, moving the pointer to `/mode` and pressing Return opens the `Permission mode` picker.
8. [integration] With the help overlay open, moving the pointer to the `Keyboard` row and pressing Return closes the overlay.
9. [integration] That Return on the `Keyboard` row calls the host's `send` zero times.
10. [integration] The mounted `ChatApp` at 80 columns by 24 rows over a host with 20 models, after `/model`, pressing pageDown once moves the pointer to the 9th model.
11. [integration] In that model picker, pressing pageUp once after that returns the pointer to the 1st model.

### US-005

1. [unit] `formatPluginsListing` for a `claude-plugin` package `sp@m` with 1 skill, 2 agents, 1 MCP server and 2 hook declarations writes its package line as `sp@m  skills 1, commands 0, agents 2, mcp 1, hooks 2 (not run by nax)`.
2. [unit] `formatPluginsListing` for a `claude-plugin` package with no hooks writes its package line ending at `mcp 0`, with nothing after it.
3. [unit] `CLAUDE_HOOKS_NOTE` is `hooks from Claude Code settings and plugins are not run by nax; nax runs agent hooks from .nax/hooks.json (project) and ~/.nax/hooks.json (global)`.
4. [unit] `formatPluginsListing` for a catalog whose `claude-plugin` package declares hooks returns the lines `Claude Code plugins`, the package line, the package's diagnostic lines, `CLAUDE_HOOKS_NOTE`, an empty line, `nax plugins`, in that order.
5. [unit] `formatPluginsListing` for a catalog with only a `claude-user` package that declares hooks returns `Claude Code plugins`, `(none)`, `CLAUDE_HOOKS_NOTE`, an empty line, `nax plugins`, `(none)`.
6. [unit] `formatPluginsListing` for a catalog with only a `claude-project` package that declares hooks includes `CLAUDE_HOOKS_NOTE` as the line after `(none)`.
7. [unit] `formatPluginsListing` for a catalog whose only hook-declaring package is a `nax-plugin` package returns `Claude Code plugins\n(none)\n\nnax plugins\n(none)`.
8. [unit] `formatPluginsListing` for a catalog where no package declares hooks returns a listing with no `CLAUDE_HOOKS_NOTE` line.
9. [integration] The mounted `ChatApp` over a catalog whose `claude-plugin` package declares hooks, after `/plugins`, shows the `Plugins` listing with the package line ending `hooks 1 (not run by nax)`.
10. [integration] In that listing, the `CLAUDE_HOOKS_NOTE` text is wrapped at word boundaries by the listing layout: the listing's rows, trimmed and joined with single spaces, include the whole note.

### US-006

1. [integration] The mounted `ChatApp` over a host built by `createChatHost` whose catalog holds two `claude-project` packages that each declare hooks, once started, draws the same transcript rows as the same host built with packages that declare no hooks: the welcome rows and no notice row.
2. [integration] The same mounted host, after `/resume other`, draws the interrupted-turn notice.
3. [integration] After that resume, the frame holds no row mentioning `not executed by nax`.

### US-007

**No-test:** documentation only.

1. [review] `docs/guides/chat.md`, Built-in commands table: the `/help` row says it opens a help overlay listing the commands and keyboard controls, where Return runs a command and Esc closes it.
2. [review] `docs/guides/chat.md`, Built-in commands intro: says the `/` menu lists one row per name, the entry that `/name` runs, and that a shadowed plugin skill or command is reached by its qualified name `/<plugin>:<name>`.
3. [review] `docs/guides/chat.md`, Skills, commands and subagents: says `/plugins` lists the plugin packages that declare hooks and adds a note when settings or plugin hooks exist, saying nax does not run them and runs agent hooks from `.nax/hooks.json` (project) and `~/.nax/hooks.json` (global).
