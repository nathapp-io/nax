# SPEC: nax chat transcript honesty - notices, held writes and card headers say what happened

## Summary

Make `nax chat` cards and rows show what actually happened instead of text written for the model.
A background-command notice whose command spans several lines collapses to its one summary row
like every other notice, instead of appearing as a long message the user seems to have typed. A
Write or Edit that project rules held back says so in one row naming the rules, instead of
dumping the rule bodies as red error text. A Bash header skips leading `export NAME=value;`
segments as it already skips `cd <dir> &&`. A provider (MCP) tool header skips an absolute path
field when the call has a more telling argument. Scratchpad cards name their file, an `Asked`
card names its question, and a Delete card drops the staging hint meant for the model. A job's
detail result names nax as `nax` instead of the absolute runtime and bundle paths.

## Motivation

The 2026-12-06 chat UI audit (round 2, global nax 0.96.1, resumed real sessions under tmux at
140x45 and 80x24, no turn sent) listed F18-F31. This feature takes group A, the items where the
transcript shows wrong or misleading text. Each cause was traced on main `77497a471`:

- F18: a `[nax-tasks]` notice whose command is a multi-line script (a heredoc) is drawn as a user
  row: the whole script, then the model-facing line `Read its output with nax-tasks__output, report
  the outcome to the user and propose the next step.` `summarizeBackgroundNotice`
  (`src/prompts/builders/notice-summary.ts`) recognises a task notice only when its FIRST line
  matches `TASK_LINE`, which needs the whole `(<command>) ended: <state>,` on that line. A command
  with a newline pushes `) ended:` to a later line, so the function returns `undefined` and
  `sentEntries` (`src/tui/chat/mention-send.ts`) falls back to a user row. Live turns and resumed
  sessions share `sentEntries`, so both show it.
- F19 (held write): when a Write or Edit targets a file governed by project rules not yet shown to
  the session, rule delivery (`src/context/rules/rule-delivery/index.ts` `deliver`) refuses the
  call once with `{ kind: "block", content: <buildRuleDeliveryText write text>, isError: true }`.
  The card is an error card, so `errorRows` (`src/tui/chat/tool-card-error.ts`) draws the first
  line `Rules that apply to ruling-D-5.txt:` in the danger tone and previews the rule bodies under
  it. Nothing says the write was held and will be retried.
- F19 (Delete): a Delete card reads `deleted <path> -- stage the removal by passing the same path
  to GitCommit`. The second half is guidance for the model (nax-agent `tools/delete.ts`).
- F19 (Asked): an `Asked` card has no argument, so a card whose answer is `No human operator is
  available for this run. Proceed on your best judgement.` never says what was asked. `rawArg` in
  `src/tui/chat/tool-card.ts` has no case for `ask_human`, whose input carries the question as
  `text` (required) and optional choice `questions[]`, each with its own `question`
  (nax-agent `native/session/ask-human.ts`).
- F20: a Bash header reads `Bash(export PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$PATH"; e…)`.
  `bashCommandArg` (`src/tui/chat/bash-command.ts`) strips leading `cd <dir> &&` / `cd <dir>;`
  segments only.
- F22: a provider tool header reads `codebase memory · search graph(/Users/…/koda/rep…)`.
  `providerArg` (`src/tui/chat/tool-card.ts`) takes the input's first field that reads as an
  argument, and that tool's first field is the absolute project path.
- F23: `ScratchpadRead` and `ScratchpadWrite` cards have no argument (`ScratchpadRead ⎿ [10
  lines]`). Both tools take a `path` field, but `PATH_TOOLS` lists only Read, Write, Edit and
  Delete.
- F24: the detail result of `nax-jobs__list` for one job shows `argv: [/Users/…/.bun/bin/bun,
  /Users/…/@nathapp/nax/dist/nax.js, bot, review, 200…`. The provider returns the job record
  (`src/chat/jobs/jobs-provider.ts` `inspectionTool`) with `argv` as spawned, which starts with
  the host's `naxEntry` tokens.

## Design

All changes are in `packages/nax`. Every change is display-only, except US-001's job detail
result (F24), which the model also reads: it gets the same `argv` with the runtime entry shown as
`nax`. Notices, rule delivery text, Delete results and stored transcripts are unchanged.

Size limits (`bun run check:file-sizes`, part of `bun run lint`): `src/tui/chat/tool-card.ts` is
at 597 of 600 lines. US-003 moves the provider-argument logic it changes out to a new module, so
the file ends below its current length. No story may leave `tool-card.ts` above 600 lines.

### Integration

Symbols read, unchanged:

- `buildBackgroundTaskNotice(tasks)` in `src/prompts/builders/background-builder.ts`: one line per
  task, `[nax-tasks] background command <id> (<command>) ended: <state>, exit code <n>, log <path>`
  (an agent task reads `background agent <id> (<command>) ended: <state>, log <path>`), then the
  line `Read its output with \`nax-tasks__output\`, report the outcome to the user and propose the
  next step.` The command is embedded as is, newlines included.
- `sentEntries(message, images?, missing?)` in `src/tui/chat/mention-send.ts`: a message with no
  images that `summarizeBackgroundNotice` summarises becomes one `{ kind: "background", summary,
  text }` entry; otherwise user rows. Replay of a stored user message goes through it too.
- `buildRuleDeliveryText({ path, delivered, listedOnly, mode })` in
  `src/prompts/builders/rules-index-builder.ts`: first line `Rules that apply to <path>:`, then
  one block per delivered rule headed `### <ruleId> (<displayPath>)` followed by the rule body,
  then one line `Also applies (not shown, open the file): <ruleId> (<displayPath>)` per rule kept
  out by the byte cap, then (write mode) `No files were changed. Review these rules and retry the
  tool call.`
- `toolTitle(name)`, `toolCardModel(entry, { expanded })` and `TOOL_ARG_LIMIT` (60) in
  `src/tui/chat/tool-card.ts`; `isProviderTool(name)` in `src/tui/chat/tool-titles.ts`.
- `ChatJob` in `src/chat/jobs/job-types.ts` (`argv: readonly string[]`) and
  `JobsProviderOptions.naxEntry` in `src/chat/jobs/jobs-provider.ts`.

Symbols changed. The baseline exists only to locate the code; implement the target.

- `summarizeBackgroundNotice(text)` in `src/prompts/builders/notice-summary.ts`.
  Baseline: a task notice is recognised only when the first line matches the whole `TASK_LINE`;
  task lines are read one line at a time.
  Target: a task notice is recognised when the first line STARTS a task line
  (`[nax-tasks] background command <id> (` or `[nax-tasks] background agent <id> (`) and the text,
  read across lines, completes it with `) ended: <state>,`. Each task is read from where its
  `[nax-tasks] background` line starts to the first `) ended: <state>,` after it, newlines
  included; a `[nax-tasks] background` start that falls inside that span is part of the command,
  not a task of its own, so each `) ended: <state>,` closes exactly one task. The first line still decides the kind: a run ask or a job notice is classified
  exactly as before, and text whose first line starts no notice is not a notice.
- `errorRows(preview, expanded)` in `src/tui/chat/tool-card-error.ts`.
  Baseline: the first non-empty line in the danger tone, then a preview of the following lines.
  Target: when `summarizeRuleHold(body)` (new, below) recognises the marker-free body of the
  result as a rule hold, the collapsed card shows one danger row `held for project rules: <ids>`
  (`<ids>` = the rule ids in order, joined with `, `; the row is `held for project rules` when it
  found none), then the truncation row when nax-agent cut the result short, and counts the
  non-blank lines of the marker-free body as withheld (the truncation row is not counted, as
  today). Expanded, the card draws every line as today. Any other error result draws as today.
  The rule applies to any failed card whose result is a rule hold: `errorRows` takes no tool
  name, and only a Write or Edit hold produces that text. Put the hold branch in its own small
  function so `errorRows` stays within the complexity gate, and update the module's header
  comment, which says it imports values only from leaf modules: it now also imports
  `summarizeRuleHold` from the `@/prompts` barrel (never a deep `@/prompts/builders/...` path).
- `bashCommandArg(command)` in `src/tui/chat/bash-command.ts`.
  Baseline: strips leading `cd <target>` segments ended by `&&` or `;`.
  Target: strips leading segments of either kind, in any order: `cd <target>`, `export
  NAME=value [NAME=value ...]`, or a bare `NAME=value`, each ended by `&&` or `;`. `NAME` is
  `[A-Za-z_][A-Za-z0-9_]*`. A value is a
  double-quoted string, a single-quoted string, or a run of characters that are neither
  whitespace nor `;` nor `&`. An assignment with no separator after it (`FOO=1 bun test`) is part
  of the command and stays. A bare segment is exactly one `NAME=value`, so `A=1 B=2; cmd` keeps
  everything; only `export` takes several assignments. `export NAME;` with no value is not an
  assignment segment and stays. The existing rule that a command made only of such segments keeps
  them still holds.
- `rawArg(name, input, call)` in `src/tui/chat/tool-card.ts`.
  Target additions: `ScratchpadRead` and `ScratchpadWrite` take `input.path`, as the PATH_TOOLS
  do; `ask_human` takes `input.text` when it is a non-blank string, else the `question` of the first entry of `input.questions` when that is a non-blank string, else no argument (`text` wins when both are present). `toolArg` flattens and elides both as it does every
  argument.
- `providerArg(input)`, moved from `src/tui/chat/tool-card.ts` to the new
  `src/tui/chat/provider-arg.ts` and exported from there.
  Baseline: the first own field, in key order, that is a non-blank string or a finite number.
  Target: the first such field that is not an absolute path; when every such field is an
  absolute path, the first one, as today. An absolute path is a string that starts with `/`,
  with `~/`, or with a drive letter followed by `:\` or `:/`. `provider-arg.ts` is a leaf
  module: it takes `fieldArg` along with `providerArg` and keeps its own private plain-object
  check, and it never imports `tool-card.ts` (which imports it). `isPlainObject` stays in
  `tool-card.ts` for its other callers.
- Delete card summary in `toolCardModel`.
  Baseline: the first preview line, `deleted <path> -- stage the removal by passing the same path
  to GitCommit`.
  Target: the text before the first ` -- ` of a finished Delete card's first line, so the row
  reads `deleted <path>`. A result line with no ` -- ` is shown as today. The helper lives in the
  new `src/tui/chat/tool-card-delete.ts` (`deletedSummaryText(preview)`), so `tool-card.ts`
  changes only its dispatch.
- Job detail result of `nax-jobs__list` with a `job` id, in `src/chat/jobs/jobs-provider.ts`.
  Baseline: `JSON.stringify({ ...job, logTail })`.
  Target: the same object, but when `options.naxEntry` is non-empty and `job.argv` starts with every token of it,
  those leading tokens are replaced by the single token `nax`. Any other argv is returned as is.
  The list without a job id is unchanged (it never carries argv).

New exported symbol:

- `summarizeRuleHold(text): { readonly path: string; readonly ruleIds: readonly string[] } |
  undefined` in `src/prompts/builders/rules-index-builder.ts`, exported from the `@/prompts`
  barrel. It returns a value when the first non-blank line of `text` is `Rules that apply to
  <path>:`. `ruleIds` lists, in order of appearance, the id of every line that is exactly `###
  <ruleId> (<displayPath>)` (both parts without spaces or parentheses) and of every `Also applies
  (not shown, open the file): <ruleId> (<displayPath>)` line. Any other text returns `undefined`.
  The builder and this reader share the module so the format has one owner. A rule whose id or
  display path contains a space or a parenthesis is not counted.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| A task notice line starts on line 1 but no `) ended: <state>,` follows anywhere | Not a notice: `summarizeBackgroundNotice` returns `undefined` and the message keeps its user row, as any non-notice text does. |
| A rule-hold result was cut short by the preview byte cap | `summarizeRuleHold` reads the ids still present; the collapsed card names those, and the truncation row is drawn as for every cut result. |
| A rule-hold result carries no rule heading | The collapsed row reads `held for project rules`. |
| A job's argv does not start with the host's `naxEntry` | The detail result shows the argv unchanged. |

## Out of Scope

- The text the model receives is unchanged: background notices, rule delivery text, the Delete result, ask_human answers and the job list without a job id. The one model-visible change is the single-job detail result of `nax-jobs__list` (US-001).
- A rule body line that is exactly a `### <id> (<path>)` heading or an `Also applies (not shown, open the file): <id> (<path>)` line is read as a rule id by `summarizeRuleHold`; the delivery format is not changed to escape rule bodies.
- The `command:` field of a `nax tasks · output` card still shows any leading `export` segments; only the Bash card header strips them.
- A Read whose result starts with the rules nudge is unchanged; only a failed card whose result is a rule hold (in practice a Write or Edit) is summarised.
- A multi-line command whose own text contains `) ended: <word>,` can still shift how a coalesced notice is counted; the notice line format is not changed to escape commands.
- Leading `source <file>`, `set -e`, `pushd <dir>` and similar shell segments stay in the Bash header.
- The other round-2 audit items: Grep and Glob result clipping (F21), the doubled truncation rows (F25), arrays in the expanded key:value view (F26), the /resume and jobs list rows (F27), /agents dropped rows (F28), /skills paths and /mcp columns (F29), a /feature picker (F30), mid-word wraps in narrow Edit diffs (F31), and the image placeholder spacing (F17).
- The live jobs panel (ctrl+g) and its job output view are unchanged.

## Stories

### US-001: Multi-line task notices collapse to one row, and job details name nax

Workdir: packages/nax. No dependencies.

`summarizeBackgroundNotice` reads a task notice across lines, so a notice for a multi-line command
becomes one background row live and on resume. The single-job detail result of `nax-jobs__list`
shows the host's nax entry as `nax`.

### US-002: A Write or Edit held by project rules says so in one row

Workdir: packages/nax. No dependencies.

`summarizeRuleHold` reads the rule delivery text, and `errorRows` draws a held write as one danger
row naming the rules while collapsed.

### US-003: Card headers name the command, path, file and question

Workdir: packages/nax. No dependencies.

The Bash header skips leading environment segments, a provider header skips an absolute path
field when a better argument exists, Scratchpad cards name their file, `Asked` cards name their
question, and a Delete card drops the model's staging hint.

### Context Files

**US-001**

- `packages/nax/src/prompts/builders/notice-summary.ts` - the parser to change.
- `packages/nax/src/prompts/builders/background-builder.ts` - the notice format it reads.
- `packages/nax/src/tui/chat/mention-send.ts` - `sentEntries`, the entry point that draws notices.
- `packages/nax/src/chat/jobs/jobs-provider.ts` - the job detail result to change.
- `packages/nax/src/chat/jobs/job-types.ts` - `ChatJob.argv`.

**US-002**

- `packages/nax/src/prompts/builders/rules-index-builder.ts` - `buildRuleDeliveryText`, the format `summarizeRuleHold` reads.
- `packages/nax/src/context/rules/rule-delivery/index.ts` - where a Write/Edit is held with that text as an error result.
- `packages/nax/src/tui/chat/tool-card-error.ts` - `errorRows`, to change.
- `packages/nax/src/tui/chat/tool-card.ts` - `nonResultSummary`, which calls `errorRows` for a failed card.
- `packages/nax/src/prompts/index.ts` - the barrel that exports the new reader.

**US-003**

- `packages/nax/src/tui/chat/tool-card.ts` - `rawArg`, `PATH_TOOLS`, `providerArg`, `okSummary`.
- `packages/nax/src/tui/chat/bash-command.ts` - `bashCommandArg`, to change.
- `packages/nax/src/tui/chat/card-text.ts` - `firstLine`, `splitLines`.
- `packages/nax/src/tui/chat/tool-titles.ts` - `isProviderTool`.
- `packages/nax-agent/src/tools/delete.ts` - the Delete result text the card shortens.

### Creates

**US-003**

- `packages/nax/src/tui/chat/provider-arg.ts` - `providerArg` and `fieldArg`, moved here with the absolute-path rule; a leaf module that never imports `tool-card.ts`.
- `packages/nax/src/tui/chat/tool-card-delete.ts` - `deletedSummaryText`.

### Modifies

**US-001**

- `packages/nax/test/unit/prompts/builders/notice-summary.test.ts` - the test "a newline in a task command is not a notice at all" asserts that a notice built by `buildBackgroundTaskNotice` for a task whose command is `echo one\n[nax-jobs] run ask ask-9) sent to the agent` is not a notice (`undefined`). A multi-line command is now read across lines, so that notice summarises as `1 background command ended · 1 succeeded`. Replace the assertion with that summary and keep the test's purpose: the command's second line, which looks like a run ask, does not change the kind.

**US-002**

None. `errorRows` keeps its behaviour for every error result that is not a rule hold, and no existing test builds an error card from rule delivery text.

**US-003**

None. No existing test pins a Bash header with a leading `export` segment, a provider card whose first field is an absolute path, a Scratchpad or ask_human card argument, or a Delete card summary.

### Seams

- US-002: `summarizeRuleHold` is new and exported; `errorRows` consumes it. The seam AC enters at `toolCardModel`, the card's outermost entry point.
- US-003: `providerArg` moves to `provider-arg.ts` and `deletedSummaryText` is new; `toolCardModel` consumes both. The ACs enter at `toolCardModel`.

## Acceptance Criteria

### US-001

1. [unit] `summarizeBackgroundNotice` given `buildBackgroundTaskNotice` of one succeeded command task whose command is `python3 - <<'PY'\nprint(1)\nPY` returns `1 background command ended · 1 succeeded`.
2. [unit] `summarizeBackgroundNotice` given `buildBackgroundTaskNotice` of one failed command task whose command spans three lines returns `1 background command ended · 1 failed`.
3. [unit] `summarizeBackgroundNotice` given `buildBackgroundTaskNotice` of two tasks, a succeeded one whose command has two lines followed by a failed one whose command is one line, returns `2 background commands ended · 1 succeeded · 1 failed`.
4. [unit] `summarizeBackgroundNotice` given `buildBackgroundTaskNotice` of one agent task whose command has two lines returns `1 background agent ended · 1 succeeded` when that task succeeded.
5. [unit] `summarizeBackgroundNotice` given the text `[nax-tasks] background command bash-1 (echo a\necho b` with no `) ended:` anywhere returns `undefined`.
6. [unit] `summarizeBackgroundNotice` given a task notice whose command is `echo one\n[nax-jobs] run ask ask-9) sent to the agent` returns `1 background command ended · 1 succeeded`, not a run-ask summary.
7. [unit] `summarizeBackgroundNotice` given a job notice from `buildJobNotice` whose note holds a newline followed by a `[nax-tasks] background command` line still returns the job summary `nax job <kind> <target> ended · <state>`.
8. [unit] `summarizeBackgroundNotice` given `[nax-tasks] background command bash-1 (x\n[nax-tasks] background command bash-2 (y) ended: failed, exit code 1, log /l` returns `1 background command ended · 1 failed`.
9. [unit] `summarizeBackgroundNotice` given `hello\n[nax-tasks] background command bash-1 (x) ended: succeeded, exit code 0` returns `undefined`, because the first line starts no notice.
10. [unit] `sentEntries` given the `buildBackgroundTaskNotice` text of one task whose command has three lines and no images returns exactly one entry, of kind `background`, whose `summary` is `1 background command ended · 1 succeeded` and whose `text` is the whole notice.
11. [unit] The `nax-jobs__list` tool run with `{ job: <id> }`, for a job whose `argv` is `["/x/bin/bun", "/x/nax.js", "bot", "review", "200"]` and a provider whose `naxEntry` is `["/x/bin/bun", "/x/nax.js"]`, returns JSON whose `argv` is `["nax", "bot", "review", "200"]`.
12. [unit] The `nax-jobs__list` tool run with `{ job: <id> }`, for a job whose `argv` is `["other", "run"]` and a provider whose `naxEntry` is `["/x/bin/bun", "/x/nax.js"]`, returns JSON whose `argv` is `["other", "run"]`.
13. [unit] The `nax-jobs__list` tool run with `{ job: <id> }`, for a job whose `argv` is `["bot", "review"]` and a provider whose `naxEntry` is `[]`, returns JSON whose `argv` is `["bot", "review"]`.
14. [unit] The `nax-jobs__list` tool run with `{ job: <id> }` returns JSON that still carries the job's `id`, `kind`, `target`, `state` and the `logTail` the jobs store returned.

### US-002

1. [unit] `summarizeRuleHold` given `buildRuleDeliveryText({ path: "apps/cli/a.ts", delivered: [rule "cli" at ".nax/rules/cli.md"], listedOnly: [], mode: "write" })` returns `{ path: "apps/cli/a.ts", ruleIds: ["cli"] }`.
2. [unit] `summarizeRuleHold` given write delivery text with two delivered rules `cli` and `common` and one listed-only rule `big` returns `ruleIds` `["cli", "common", "big"]`.
3. [unit] `summarizeRuleHold` given write delivery text for rule `cli` whose body contains the line `### API Client` returns `ruleIds` `["cli"]`, not counting the body heading.
4. [unit] `summarizeRuleHold` given only the first line `Rules that apply to a.ts:` returns `{ path: "a.ts", ruleIds: [] }`.
5. [unit] `summarizeRuleHold` given `exit 1\nRules that apply to a.ts:` returns `undefined`, because the first non-blank line is not the delivery line.
6. [unit] `summarizeRuleHold` is importable from the `@/prompts` barrel and is a function.
7. [unit] `toolCardModel` for a collapsed `Write` entry with status `error` whose preview is the write delivery text for rules `cli` and `common` shows exactly one summary row, `held for project rules: cli, common`, in the danger tone.
8. [unit] `toolCardModel` for that same collapsed held `Write` entry reports `hiddenLines` equal to the number of non-blank lines in the delivery text.
9. [unit] `toolCardModel` for a collapsed `Edit` entry with status `error` whose preview is write delivery text for rule `cli` shows the summary row `held for project rules: cli`.
10. [unit] `toolCardModel` for the held `Write` entry expanded shows every line of the delivery text as rows, its first row being `Rules that apply to <path>:`.
11. [unit] `toolCardModel` for a collapsed `Write` entry with status `error` whose preview is `Rules that apply to a.ts:` alone shows the summary row `held for project rules`.
12. [unit] `toolCardModel` for a collapsed `Bash` entry with status `error` whose preview is `exit 1\ncat: x: No such file` still shows `exit 1` in the danger tone followed by `cat: x: No such file`.
13. [unit] `toolCardModel` for a collapsed held `Write` entry whose preview is the write delivery text cut by the preview byte cap with a nax-agent truncation marker shows the `held for project rules: <ids>` row followed by the truncation row.
14. [unit] `toolCardModel` for that same cut held `Write` entry reports `hiddenLines` equal to the number of non-blank lines of the delivery text before the truncation marker, not counting the marker line.

### US-003

1. [unit] `toolCardModel` for a `Bash` entry whose command is `export PATH="$HOME/bin:$PATH"; npm test` has the argument `npm test`.
2. [unit] `toolCardModel` for a `Bash` entry whose command is `export A=1 B='two words' && export C=3; bun run lint` has the argument `bun run lint`.
3. [unit] `toolCardModel` for a `Bash` entry whose command is `cd /repo && NODE_ENV=test; bun test` has the argument `bun test`.
4. [unit] `toolCardModel` for a `Bash` entry whose command is `export NODE_OPTIONS=--experimental-vm-modules; cd /repo && npm exec turbo build` has the argument `npm exec turbo build`.
5. [unit] `toolCardModel` for a `Bash` entry whose command is `FOO=1 bun test` has the argument `FOO=1 bun test`.
6. [unit] `toolCardModel` for a `Bash` entry whose command is `export A=1;` alone has the argument `export A=1;`.
7. [unit] `toolCardModel` for a `Bash` entry whose command is `ls && export A=1; pwd` has the argument `ls && export A=1; pwd`.
8. [unit] `toolCardModel` for a provider tool `codebase-memory__search_graph` whose input is `{ project: "/Users/u/repo", name_pattern: "Foo" }` has the argument `Foo`.
9. [unit] `toolCardModel` for a provider tool `acme__get` whose input is `{ root: "~/work/repo", query: "status" }` has the argument `status`.
10. [unit] `toolCardModel` for a provider tool `acme__get` whose input is `{ root: "C:\\work\\repo", id: 7 }` has the argument `7`.
11. [unit] `toolCardModel` for a provider tool `acme__get` whose input is `{ project: "/Users/u/repo", limit: true }` has the argument `/Users/u/repo`, the only field that reads as an argument.
12. [unit] `toolCardModel` for a provider tool `nax-workflow__state` whose input is `{ feature: "my-feature" }` has the argument `my-feature`.
13. [unit] `providerArg` is importable from `src/tui/chat/provider-arg.ts` and, given `{ path: "/a", name: "b" }`, returns `b`.
14. [unit] `toolCardModel` for a `ScratchpadRead` entry whose input is `{ path: "notes/plan.md" }` has the argument `notes/plan.md`.
15. [unit] `toolCardModel` for a `ScratchpadWrite` entry whose input is `{ path: "ruling.txt", content: "x" }` has the argument `ruling.txt`.
16. [unit] `toolCardModel` for an `ask_human` entry whose input is `{ text: "Merge PR #583 now?" }` has the argument `Merge PR #583 now?`.
17. [unit] `toolCardModel` for an `ask_human` entry whose `text` is 80 characters on one line has an argument of the first 60 characters followed by `…`.
18. [unit] `toolCardModel` for an `ask_human` entry whose input is `{}` has no argument.
19. [unit] `toolCardModel` for an `ask_human` entry whose input is `{ text: " ", questions: [{ question: "Which reviewer?", options: [] }] }` has the argument `Which reviewer?`.
20. [unit] `toolCardModel` for an `ask_human` entry whose input is `{ text: "Pick one", questions: [{ question: "Which reviewer?", options: [] }] }` has the argument `Pick one`.
21. [unit] `toolCardModel` for a finished `Delete` entry whose preview is `deleted src/a.ts -- stage the removal by passing the same path to GitCommit` shows the summary row `deleted src/a.ts`.
22. [unit] `toolCardModel` for a finished `Delete` entry whose preview is `deleted src/a.ts` shows the summary row `deleted src/a.ts`.
23. [unit] `deletedSummaryText` from `src/tui/chat/tool-card-delete.ts` given `deleted a -- b -- c` returns `deleted a`.
24. [unit] `toolCardModel` for a finished `Read` entry whose preview contains ` -- ` keeps its usual `Read <n> lines` summary.
