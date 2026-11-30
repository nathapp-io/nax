# SPEC: Readable provider tool cards in the nax chat transcript

## Summary

In the `nax chat` transcript, a tool card for a provider tool (an MCP server's tool or one of
nax's own providers, named `provider__tool`) is hard to read. A JSON result is shown as one
minified line that wraps across many rows and is cut inside words. A pretty-printed JSON
result collapses to its first line, `{`, and ctrl+o reveals nothing more. A multi-line string
inside JSON shows its line breaks as a literal `\n`. The card title is the raw tool id
(`nax-jobs__bot_fix`) and no argument is shown. This feature renders a provider tool's JSON
result as `key: value` lines with a three-line collapsed preview and the usual
`+N lines (ctrl+o to expand)` hint. It gives provider tools readable titles: nax-jobs launches
reuse the approval card's words (`nax bot fix`) for the seven launch kinds that card maps, and
every other provider tool reads `provider · tool words` (so `nax-jobs__chain_stop` reads
`nax jobs · chain stop` here). It also shows the call's first string or number input as the argument.

## Motivation

The 2026-11-29 chat UI audit (on 0.94.3) listed these as items 1 to 5. They reproduce on main
`9a0e433e3` by laying a transcript out through `layoutTranscript` at width 80:

- `nax-jobs__list` with a minified JSON result draws six rows, and the cuts fall mid-token
  (`"bo|t"`, `/.nax|/p`, `B|LOCKED`). `textSummary` in `tool-card.ts` returns the first
  non-empty preview line for any tool it has no case for, and minified JSON has no spaces, so
  `wrapText` can only cut inside words.
- `nax-workflow__state` returns `JSON.stringify(state, null, 2)`
  (`src/chat/workflow/workflow-provider.ts:90`), so the card shows `{` alone. Expanding changes
  nothing, because `textSummary` reports `hidden: 0` and the expanded card has the same one line.
- `nax-jobs__status` carries `logTail` as one JSON string, so its line breaks read `\n`.
- `toolTitle` maps only `nax-agents__run` (Agent) and `nax-skills__load` (Skill). Every other
  provider tool is titled by its raw id. `rawArg` derives no argument for it, so the header is
  `⏺ nax-jobs__list` with nothing beside it. The approval card already names the same job tools
  readably (`JOB_CARD_TITLES` in `ask-card.ts`), so the transcript and the approval card
  disagree.

Audit item 7 (user turns look like the input prompt) is dropped by user ruling 2026-11-30. On
256-colour and truecolour terminals a user turn already carries the `userBand` background. The
audit's plain-text captures could not show it.

## Design

### Which tools this changes

A **provider tool** is a tool whose name contains `__` with a non-empty part on each side of the
first `__`. The `provider` is the part before it and the `tool` is the part after. Two provider
tools keep their existing cards, unchanged: `nax-agents__run` (the Agent card) and
`nax-skills__load` (the Skill card). Built-in tools (`Read`, `Bash`, `Edit`, `Grep`, `ask_human`,
...) are unchanged.

### Result fields (US-001)

A new pure module `packages/nax/src/tui/chat/tool-result-fields.ts` exports:

```typescript
/**
 * A tool result's text as `key: value` lines, or undefined when the text is not JSON
 * the card can lay out this way.
 */
export function resultFieldLines(text: string): readonly string[] | undefined;
```

Parsing:

1. The whole trimmed text is parsed as JSON. If the value is an object or an array, it is
   rendered.
2. Otherwise, if the trimmed text's first line (up to the first line break) parses as an object
   or an array, that value is rendered. The remaining lines follow it verbatim, one output line
   each: they split on `\r\n`, `\r` or `\n`, one trailing line break is dropped, and a blank
   line is kept as an empty line. Results like `{"chain":"c1",...}\nCall step 1 now ...` (`chain-tools.ts:365`) are this
   shape.
3. Otherwise the result is `undefined`. This covers text that is not JSON, a JSON scalar
   (`"ok"`, `42`, `true`, `null`), and JSON that the 4096-byte preview cap cut short.

The parse is a plain `JSON.parse` inside a `try`/`catch` whose failure returns `undefined`. The
text is a tool's own result, not an LLM response, so `parseLLMJson` (which hunts for JSON in
fenced or padded model output) does not apply. A top-level empty object or empty array renders
as the single line `{}` or `[]`, so the card shows it rather than `Done`.

Line breaks inside a string: `\r\n`, `\r` and `\n` each count as one line break. A string's one
trailing line break is dropped first; a string with no line break left after that is a scalar
(`"done\n"` reads `key: done`). An empty line inside a multi-line string is an empty output
line, with no indentation, so no line ends in spaces.

Rendering a value. Two-space indentation per level; keys are written verbatim in their JSON order:

- An object field whose value is a **scalar** reads `key: value`. A string is unquoted. An empty
  string reads `""`. A number, a boolean or `null` reads as its JSON text.
- A field whose value is an **empty object** reads `key: {}`, and one whose value is an **empty
  array** reads `key: []`.
- A field whose value is an **array of scalars only** reads inline: `key: [a, b, c]`, items
  joined by `, `, strings unquoted. Such a string drops one trailing line break first, then each
  remaining line break reads as a space.
- A field whose value is a **string with line breaks** reads `key:`, then each of the string's
  lines indented two spaces deeper. One trailing line break is dropped first, so it does not add
  an empty last line.
- A field whose value is a **non-empty object**, or an **array holding any object or array**,
  reads `key:`, then the value's own lines indented two spaces deeper.
- An array in block form renders each item as its own lines. The item's first line is prefixed
  `- ` and every later line `  `. An item's own lines are: a scalar's text; a multi-line
  string's lines; `[a, b]` for a scalar-only array; `{}` or `[]` when empty; otherwise the item
  rendered by these same rules. So `[{"id":"j1","kind":"run"}]` reads `- id: j1` / `  kind: run`.
- A top-level array renders in block form at indent 0.

Worked example. Input:

```json
{"jobs":[{"id":"j-123","argv":["nax","bot","fix","#3078"],"state":"succeeded"}],"logTail":"line one\nline two\n","meta":{},"note":""}
```

Output lines:

```text
jobs:
  - id: j-123
    argv: [nax, bot, fix, #3078]
    state: succeeded
logTail:
  line one
  line two
meta: {}
note: ""
```

### Provider result card (US-003)

In `tool-card.ts`, `okSummary` gains a provider-tool case, selected by `isProviderTool(entry.name)`
(from `tool-titles.ts`) with `nax-agents__run` and `nax-skills__load` excluded, that runs before its
`default` (`textSummary`) branch:

- The source lines are `resultFieldLines(preview)` when it returns lines. Otherwise they are the
  preview's own lines (`previewLines(entry)`, the rule a Bash card uses).
- When there are no source lines (empty or blank preview), the card keeps today's
  `textSummary`, which reads `Done`.
- Each source line becomes a `plain` `CardLine`. Collapsed, the card shows the first
  `PROVIDER_PREVIEW_LINES` (3) lines, each with `clip: true`, so one long line takes one row
  ending in `…`. The rest are counted in `hiddenLines`, which the layout already draws as
  `… +N lines (ctrl+o to expand)`. Expanded, every line is shown without `clip`, so a long line
  wraps.
- A running or failed provider call is unchanged (`nonResultSummary`).

`CardLine.clip`'s doc comment, which today says only a running Bash call's live tail sets it, is
updated to name this case too.

### Provider titles and argument (US-002)

A new module `packages/nax/src/tui/chat/tool-titles.ts` holds the names both cards use:

```typescript
/** The title of a `nax-jobs` launch tool (`nax-jobs__bot_fix` -> `nax bot fix`), or undefined. */
export function jobLaunchTitle(tool: string): string | undefined;

/** Whether a name is `provider__tool`: it has a `__` with a non-empty part on each side of the first one. */
export function isProviderTool(name: string): boolean;

/** A provider tool's readable title, or undefined for a name that is not `provider__tool`. */
export function providerToolTitle(tool: string): string | undefined;
```

`isProviderTool` is the one definition of a provider tool (§ Which tools this changes).
`providerToolTitle` returns undefined exactly when `isProviderTool` is false, and the result card's
`okSummary` case uses `isProviderTool(entry.name)` with `nax-agents__run` and `nax-skills__load`
excluded, so no second `__` test exists.

- `JOB_CARD_TITLES` (module-private, not exported) and the `nax-jobs__` prefix (exported as
  `JOB_TOOL_PREFIX`) move from `ask-card.ts` into `tool-titles.ts`, with the same entries. `jobLaunchTitle` returns the mapped title for a `nax-jobs__<kind>` whose kind is in
  the map (`plan`, `run`, `bot_review`, `bot_fix`, `publish`, `cancel`, `chain`). Any other name
  returns undefined.
- `ask-card.ts`'s `jobTitle` becomes `jobLaunchTitle(tool) ?? <today's "nax <kind words>"
  fallback>`. Its behaviour is unchanged, and the existing ask-card tests pin it.
- `providerToolTitle(tool)` returns `jobLaunchTitle(tool)` when that is defined. Otherwise it
  returns `<provider> · <tool>`, where every `-` in the provider reads as a space and every `_`
  in the tool reads as a space, and each run of spaces this yields collapses to one
  (`nax-jobs__chain_stop` -> `nax jobs · chain stop`, `github__create_issue` ->
  `github · create issue`, `a__b__c` -> `a · b c`), and the result is trimmed. The name splits at its first `__`. It returns undefined when the name has no
  `__` or either side of the first `__` is empty, as with `__proto__`.

In `tool-card.ts`:

- `toolTitle(name)` becomes `TITLES.get(name) ?? providerToolTitle(name) ?? name`. `TITLES` is
  checked first, so `Agent`, `Skill` and `Asked` keep their titles. `toolTitle` is already used by
  the card header, by an agent card's child lines (`childLine`), and by the working line's
  `Running <title>…` (`workingVerb` in `chat-status.ts`). All three pick up the new titles with
  no change of their own.
- `rawArg` gains a provider-tool case, after the `nax-agents__run` and `nax-skills__load`
  cases. The argument is the value of the input's first own field, in key order, whose value is
  a non-blank string or a finite number (a number written as its decimal text). It is undefined
  when the input is not a plain object (`null` or an array) or has no such field. The existing `toolArg` then flattens it
  to one line and elides it at `TOOL_ARG_LIMIT`.

### Integration

Symbols this feature only reads:

- `packages/nax/src/tui/chat/layout.ts`: `layoutTranscript(entries, { width, theme, expanded })
  : readonly StyledLine[]` (the outermost entry point every AC below renders through).
  `toolLines`, `toolHeader`, `toolSummaryLines` (honours `CardLine.clip` via `clippedRow`), and
  `toolHiddenLine` (draws `… +N lines (ctrl+o to expand)` from `hiddenLines`).
- `packages/nax/src/tui/chat/chat-status.ts`: `workingLine(status, nowMs, glyphs)`, which reaches
  `toolTitle` through `workingVerb` for `phase: "tool"`.
- `packages/nax/src/tui/chat/theme.ts`: `resolveChatTheme({ env, colorLevel })`.
- `packages/nax/src/tui/chat/tool-card.ts`: `previewLines(entry)`, `textSummary(entry)`,
  `capped(items, limit, expanded)`, `toolArg(name, input, call)`, `TOOL_ARG_LIMIT`, and the
  `AGENT_RUN_TOOL` / `SKILL_LOAD_TOOL` constants.

Symbols this feature changes. The baseline only locates the code; it is never the interface to
implement:

- `toolTitle(name: string): string` in `tool-card.ts`.
  Baseline: `TITLES.get(name) ?? name`.
  Target: `TITLES.get(name) ?? providerToolTitle(name) ?? name`.
- `okSummary(entry, expanded)` in `tool-card.ts`.
  Baseline: a `switch` over built-in names whose `default` is `textSummary(entry)`.
  Target: the same `switch`, where a provider tool (other than `nax-agents__run` and
  `nax-skills__load`) takes the provider result summary in § Provider result card before
  `default`.
- `rawArg(name, input, call)` in `tool-card.ts`.
  Baseline: returns undefined for any provider tool except `nax-agents__run` and
  `nax-skills__load`.
  Target: a provider tool returns its first non-empty string or finite number input field.
- `jobTitle(tool)` in `ask-card.ts`.
  Baseline: `JOB_CARD_TITLES.get(kind) ?? "nax <kind words>"` with the map declared in
  `ask-card.ts`.
  Target: `jobLaunchTitle(tool) ?? "nax <kind words>"` with the map imported from
  `tool-titles.ts`. The returned titles are identical.

Patterns to follow: `tool-card.ts` already keeps its lookups in `ReadonlyMap`s, so an
`Object` member name never answers. `tool-titles.ts` keeps `JOB_CARD_TITLES` as a `ReadonlyMap`.
`tool-card.ts` is at 449 of 600 lines, so the field rendering lives in its own module.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Preview is not JSON | `resultFieldLines` returns undefined; the card shows the preview's own lines with the same 3-line clipped collapse |
| Preview is JSON cut short by the 4096-byte cap | `JSON.parse` fails, so the card treats it as text, as in the row above: a minified result shows one clipped row, a pretty-printed one its first three raw lines (`{`, ...). Accepted: the preview carries no more |
| Preview is a JSON scalar | Treated as text |
| Preview is empty or blank | `Done`, as today |
| Call failed or still running | Unchanged: the first non-empty error line in `danger`, or nothing / an agent's children |
| Input is not an object, or has no string or number field | No argument; the header is the title alone |

## Out of Scope

- Audit item 7 (user turns drawn like the input prompt on 16-colour and no-colour terminals) is dropped by user ruling 2026-11-30; `userLines` in `layout.ts` is unchanged.
- Audit items 6 and 8 to 14 (Skill result noise, resume layout, slash menu, `/help`, trust prompt, model picker, hooks notice) are separate work.
- The approval card's titles for non-job provider tools stay `MCP tool <id>` (`mcpTitle` in `ask-card.ts`); only its job-title lookup moves to `tool-titles.ts`.
- Built-in tool cards (`Read`, `Write`, `Edit`, `Bash`, `Grep`, `Glob`, `Git`, `RunCommand`, `ask_human`), the Agent card (`nax-agents__run`) and the Skill card (`nax-skills__load`) keep their summaries and arguments.
- A failed or running provider call's card is unchanged.
- `wrapText` and `wrapSpans` keep their word-wrap rules; a single token wider than the row (a long path in an expanded card) is still cut where it overflows.
- No JSON syntax colouring in a card's result lines.
- An expanded result line too wide for its row wraps without keeping its own leading indentation on the first row (the wrap engine's rule); lines that fit keep it.
- A collapsed card whose three or fewer lines include a clipped one shows no ctrl+o hint, because `hiddenLines` counts lines, not cut characters.
- Provider results are not re-fetched or re-parsed beyond the 4096-byte preview the session already carries.

## Stories

### US-001: Render a JSON tool result as `key: value` lines

Workdir: `packages/nax`. No dependencies.

Add the pure module `tool-result-fields.ts` exporting `resultFieldLines(text)`, per Design
§ Result fields: parse the whole text or its first line as an object or array, render it by
the field rules, and return undefined for anything else.

### US-002: Readable provider tool titles and a first-field argument

Workdir: `packages/nax`. No dependencies.

Add `tool-titles.ts` with `isProviderTool`, `jobLaunchTitle` and `providerToolTitle`, per Design § Provider titles
and argument. Move `JOB_CARD_TITLES` and the `nax-jobs__` prefix into it from `ask-card.ts`
without changing ask-card's titles. Make `toolTitle` fall back to `providerToolTitle`, and give
`rawArg` a provider-tool case that returns the input's first non-empty string or finite number
field.

### US-003: Provider tool result card with a collapsed field preview

Workdir: `packages/nax`. Depends on US-001, US-002.

In `tool-card.ts`, give `okSummary` a provider-tool case per Design § Provider result card, selected by US-002's `isProviderTool` with `nax-agents__run` and `nax-skills__load` excluded.
Its source lines are `resultFieldLines(preview)` or the preview's own lines. Collapsed, it shows
three clipped plain lines and counts the rest in `hiddenLines`. Expanded, it shows every line
unclipped. An empty preview keeps `Done`. Update `CardLine.clip`'s doc comment.

### Context Files

**US-001**
- `packages/nax/src/tui/chat/tool-card.ts` — the summary module that will consume it; read for style and constants

**US-002**
- `packages/nax/src/tui/chat/tool-card.ts`
- `packages/nax/src/tui/chat/ask-card.ts`
- `packages/nax/src/tui/chat/chat-status.ts`
- `packages/nax/test/unit/tui/chat/tool-card.test.ts`
- `packages/nax/test/unit/tui/chat/ask-card-host-titles.test.ts`

**US-003**
- `packages/nax/src/tui/chat/tool-card.ts`
- `packages/nax/src/tui/chat/layout.ts`
- `packages/nax/src/tui/chat/tool-result-fields.ts` — created by US-001, consumed here
- `packages/nax/src/tui/chat/tool-titles.ts` — created by US-002; `isProviderTool` consumed here
- `packages/nax/test/unit/tui/chat/tool-card-ask-human.test.ts`

### Creates

**US-001**
- `packages/nax/src/tui/chat/tool-result-fields.ts` — `resultFieldLines`
- `packages/nax/test/unit/tui/chat/tool-result-fields.test.ts` — its unit cases

**US-002**
- `packages/nax/src/tui/chat/tool-titles.ts` — `isProviderTool`, `jobLaunchTitle`, `providerToolTitle`, `JOB_TOOL_PREFIX` (and the module-private `JOB_CARD_TITLES`)
- `packages/nax/test/unit/tui/chat/tool-titles.test.ts` — their unit cases and the provider title and argument cases through `toolCardModel` and `layoutTranscript`

**US-003**
- `packages/nax/test/unit/tui/chat/tool-card-provider.test.ts` — the provider result card cases; `tool-card.test.ts` is at 654 of 800 lines

### Modifies

**US-002**
- `packages/nax/src/tui/chat/tool-card.ts` — `toolTitle` falls back to `providerToolTitle`, and `rawArg` gains the provider-tool case returning the input's first non-empty string or finite number field.
- `packages/nax/test/unit/tui/chat/tool-card.test.ts` — the test `has no arg for a tool it does not know` asserts that the card for the provider tool acme__get with input path src/a.ts has an undefined arg. This feature gives a provider tool its first string field as the argument. Replace the assertion with: that card's arg is src/a.ts; and add that the card for a non-provider tool it does not know (named Frobnicate) with the same input has an undefined arg. Also, the test `titles a child that has no arg with its name alone` asserts that an agent card whose child is `acme__ping` with input `{}` has summary lines `["acme__ping"]`. This feature titles provider tools readably. Replace the expected lines with `["acme · ping"]`; the invariant that a child with no argument is drawn as its title alone, with no parentheses, stays.
- `packages/nax/test/unit/tui/chat/layout.test.ts` — the test `draws the title alone when the call carries no argument` asserts that the header of `okEntry({ name: "acme__get", input: {} })` is `<bullet> acme__get`. This feature titles provider tools readably. Replace the expected header with `<bullet> acme · get`; keep its assertion that the header contains no `(`.
- `packages/nax/src/tui/chat/ask-card.ts` — remove the JOB_CARD_TITLES map and the JOB_TOOL_PREFIX constant, and import JOB_TOOL_PREFIX and jobLaunchTitle from the new tool-titles module (its jobKind keeps using the prefix). No ask-card test assertion changes, because every title it returns is unchanged, which the existing ask-card host-titles tests already pin (nax bot fix, nax new kind, MCP tool github__create_issue).

**US-003**
- `packages/nax/src/tui/chat/tool-card.ts` — add the provider-tool case to `okSummary` and update the `CardLine.clip` doc comment.
- `packages/nax/test/unit/tui/chat/tool-card-ask-human.test.ts` — the test `AC-6 leaves other tool summaries as their first preview line` builds an ok nax-memory__search entry (a provider tool) with preview `Found 3 memories` then `second line`, and expects the summary to be the single muted line `Found 3 memories`. This feature gives provider tools the field preview. Rename the entry's tool to Frobnicate (a non-provider tool the card has no case for) and keep the assertion: a tool with no case of its own still shows its first preview line, muted.

### Seams

- US-003 consumes US-001's `resultFieldLines`. The seam ACs lay out a transcript holding a provider tool entry through `layoutTranscript`, the entry point the chat view draws from. They assert on the drawn rows, which carry `key: value` lines only if `okSummary` calls `resultFieldLines`.
- US-003 consumes US-002's `isProviderTool` to select the provider result card; the same `layoutTranscript` seam ACs (an `acme__get` and a `nax-jobs__list` entry get the field preview, a `nax-skills__load` entry keeps `textSummary`) can pass only if `okSummary` asks it.
- US-002's `providerToolTitle` is consumed by `toolTitle`, which three existing callers reach. The seam ACs assert the readable title in a `layoutTranscript` header, in an agent card's child line, and in `workingLine`'s `Running <title>…`.

## Acceptance Criteria

### US-001

1. [unit] `resultFieldLines('{"state":"succeeded","id":"j-1"}')` returns `["state: succeeded", "id: j-1"]`, with string values unquoted and fields in their JSON order.
2. [unit] `resultFieldLines('{"n":3,"ok":true,"gone":null}')` returns `["n: 3", "ok: true", "gone: null"]`.
3. [unit] `resultFieldLines('{"note":""}')` returns `['note: ""']`.
4. [unit] `resultFieldLines('{"meta":{},"tags":[]}')` returns `["meta: {}", "tags: []"]`.
5. [unit] `resultFieldLines('{"argv":["nax","bot","fix","#3078"]}')` returns `["argv: [nax, bot, fix, #3078]"]`.
6. [unit] `resultFieldLines('{"argv":["a\\nb","c"]}')` (a string item holding a line break) returns `["argv: [a b, c]"]`.
7. [unit] `resultFieldLines('{"logTail":"line one\\nline two\\n"}')` returns `["logTail:", "  line one", "  line two"]`: each line of the string indented two spaces, with the one trailing line break dropped.
8. [unit] `resultFieldLines('{"job":{"id":"j-1","state":"running"}}')` returns `["job:", "  id: j-1", "  state: running"]`.
9. [unit] `resultFieldLines('{"jobs":[{"id":"j-1","kind":"run"},{"id":"j-2","kind":"plan"}]}')` returns `["jobs:", "  - id: j-1", "    kind: run", "  - id: j-2", "    kind: plan"]`.
10. [unit] `resultFieldLines('[{"id":"j-1"},"x",[1,2],{}]')` (a top-level array) returns `["- id: j-1", "- x", "- [1, 2]", "- {}"]`.
11. [unit] Given `JSON.stringify({ phase: "review", stories: [{ id: "US-001", status: "passed" }] }, null, 2)`, `resultFieldLines` returns `["phase: review", "stories:", "  - id: US-001", "    status: passed"]`, the same lines as for its minified form.
12. [unit] `resultFieldLines('{"chain":"c1","state":"active"}\nCall step 1 now.')` returns `["chain: c1", "state: active", "Call step 1 now."]`: the first line's JSON rendered, then each remaining line verbatim.
13. [unit] `resultFieldLines` returns undefined for `"exit 0"` (not JSON), for `'"ok"'`, `"42"` and `"null"` (JSON scalars), and for `'{"jobs":[{"id":"j-1"'` (JSON cut short).
14. [unit] `resultFieldLines` returns undefined for the empty string and for a whitespace-only string.
15. [unit] `resultFieldLines('{}')` returns `["{}"]` and `resultFieldLines('[]')` returns `["[]"]`.
16. [unit] `resultFieldLines('{"out":"done\\n"}')` (a string whose only line break is its trailing one) returns `["out: done"]`.
17. [unit] `resultFieldLines('{"log":"a\\n\\nb"}')` returns `["log:", "  a", "", "  b"]`: the empty line inside the string carries no indentation.
18. [unit] `resultFieldLines('{"log":"a\\r\\nb","argv":["x\\r\\ny"]}')` returns `["log:", "  a", "  b", "argv: [x y]"]`: `\r\n` counts as one line break.
19. [unit] `resultFieldLines('{"a":1}\r\nx\r\n\r\ny\n')` returns `["a: 1", "x", "", "y"]`: the prose after the JSON line splits on `\r\n`, keeps its blank line, and drops one trailing line break.
20. [unit] `resultFieldLines('{"argv":["x\\n","y"]}')` returns `["argv: [x, y]"]`: a scalar-array string drops its trailing line break before line breaks read as spaces.

### US-002

1. [unit] `jobLaunchTitle` returns `nax plan`, `nax run`, `nax bot review`, `nax bot fix`, `nax publish`, `Cancel nax job` and `nax chain` for `nax-jobs__plan`, `nax-jobs__run`, `nax-jobs__bot_review`, `nax-jobs__bot_fix`, `nax-jobs__publish`, `nax-jobs__cancel` and `nax-jobs__chain`.
2. [unit] `jobLaunchTitle` returns undefined for `nax-jobs__list`, `nax-jobs__chain_stop`, `nax-workflow__state` and `Bash`.
3. [unit] `providerToolTitle("nax-jobs__bot_fix")` returns `nax bot fix`.
4. [unit] `providerToolTitle` returns `nax jobs · list` for `nax-jobs__list`, `nax jobs · chain stop` for `nax-jobs__chain_stop`, `nax workflow · state` for `nax-workflow__state` and `github · create issue` for `github__create_issue`, and `a · b c` for `a__b__c`.
5. [unit] `providerToolTitle` returns undefined for `Bash`, `__proto__`, `acme__` and `__get`.
6. [unit] `isProviderTool` returns true for `acme__get`, `nax-jobs__list` and `a__b__c`, and false for `Bash`, `__proto__`, `acme__` and `__get`.
7. [unit] `toolTitle` returns `Agent` for `nax-agents__run`, `Skill` for `nax-skills__load`, `Asked` for `ask_human`, `nax jobs · list` for `nax-jobs__list`, and `__proto__` and `constructor` for themselves.
8. [unit] `toolCardModel` for a `nax-workflow__state` entry with input `{ "feature": "my-feature" }` has `arg` `my-feature`.
9. [unit] `toolCardModel` for a `nax-jobs__status` entry with input `{ "verbose": true, "id": "j-123" }` has `arg` `j-123`, the first field whose value is a non-empty string or a finite number.
10. [unit] `toolCardModel` for a `nax-jobs__bot_fix` entry with input `{ "pr": 3078 }` has `arg` `3078`.
11. [unit] `toolCardModel` for an `acme__get` entry has no `arg` when its input is `{}`, when it is `{ "name": "" }`, when it is `{ "name": "   " }`, when it is `{ "flag": true }`, when it is `["x"]`, and when it is `null`.
12. [unit] `toolCardModel` for an `acme__get` entry whose input's first string field is 80 characters long has an `arg` of the first `TOOL_ARG_LIMIT` (60) characters followed by `…`.
13. [integration] `layoutTranscript` at width 80 for an ok `nax-jobs__run` entry with input `{ "feature": "f1" }` with the theme `resolveChatTheme({ env: {}, colorLevel: 3 })` draws the header `⏺ nax run(f1)` as plain text.
14. [integration] `layoutTranscript` at width 80, expanded, for an ok `nax-agents__run` entry whose children include `nax-workflow__state` with input `{ "feature": "f1" }` draws a child row reading `nax workflow · state(f1)`.
15. [unit] `workingLine`, called with no width, for a running status with `phase: "tool"` and `toolName: "nax-jobs__list"` draws text that contains `Running nax jobs · list`.

### US-003

1. [unit] `toolCardModel` for an ok `nax-jobs__list` entry whose preview is `'{"a":"1","b":"2","c":"3","d":"4","e":"5"}'`, collapsed, has summary texts `["a: 1", "b: 2", "c: 3"]` and `hiddenLines` 2.
2. [unit] `toolCardModel` for an ok `nax-jobs__list` entry whose preview is `'{"a":"1","b":"2","c":"3","d":"4","e":"5"}'`, collapsed, gives every summary line tone `plain` and `clip` true.
3. [unit] `toolCardModel` for an ok `nax-jobs__list` entry whose preview is `'{"a":"1","b":"2","c":"3","d":"4","e":"5"}'`, expanded, has summary texts `["a: 1", "b: 2", "c: 3", "d: 4", "e: 5"]`, `hiddenLines` 0, and no summary line with `clip` true.
4. [unit] An ok `acme__get` entry whose preview is `"alpha\nbeta"` (not JSON), collapsed, has summary texts `["alpha", "beta"]`, each `plain` with `clip` true, and `hiddenLines` 0.
5. [unit] An ok `acme__get` entry whose preview is `"one\ntwo\nthree\nfour"`, collapsed, has summary texts `["one", "two", "three"]` and `hiddenLines` 1.
6. [unit] An ok `acme__get` entry whose preview is the empty string has summary `[{ text: "Done", tone: "muted" }]` and `hiddenLines` 0.
7. [unit] An ok `nax-skills__load` entry whose preview is `'{"a":"1"}'` keeps today's summary: its single summary line is `{"a":"1"}` in tone `muted`, as `textSummary` gives.
8. [unit] An `acme__get` entry with status `error` and preview `'{"error":"boom"}'` has the single summary line `{"error":"boom"}` in tone `danger`, unchanged from today.
9. [integration] `layoutTranscript` at width 80, collapsed, with the theme `resolveChatTheme({ env: {}, colorLevel: 3 })` (Unicode glyphs), for an ok `nax-workflow__state` entry whose preview is `JSON.stringify({ feature: "f1", phase: "review", stories: [{ id: "US-001", status: "passed" }] }, null, 2)`, draws a card whose rows after the header read, as plain text, `  ⎿  feature: f1`, `     phase: review`, `     stories:`, then the hidden-lines row `     … +2 lines (ctrl+o to expand)`.
10. [integration] `layoutTranscript` at width 40, collapsed, for an ok `nax-jobs__list` entry whose preview is a minified JSON object holding one field `log` whose value is a 120-character string with no spaces, draws exactly one summary row for that field: it starts `  ⎿  log: ` and ends in `…`, and is no wider than 40 columns.
11. [integration] `layoutTranscript` at width 40, expanded, for an ok `nax-jobs__list` entry whose preview is a minified JSON object holding one field `log` whose value is a 120-character string with no spaces, draws the `log` field across more than one row and draws no `… +` hidden-lines row.
