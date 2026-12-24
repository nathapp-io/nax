# SPEC: Explicit model selectors

Closes: #2572

## Summary

A config selector `{ agent, model }` means a tier or a model id depending on which tier names exist in the resolved `models`
map. This feature adds an explicit tier shape, `{ agent, tier, effort? }`, converts old spellings to it once at config load
(with a warning), and makes everything after config load read the shape instead of guessing. A higher config layer now replaces
a lower layer's selector instead of mixing with it, and `nax config migrate` rewrites old spellings in config files.

## Motivation

- Adding a tier named `deepseek` to `models.native` silently turns every `{ "agent": "native", "model": "deepseek" }` pin into a
  tier lookup, and an id equal to a tier name can never be pinned.
- A config line cannot be read alone: tier or model depends on `models[agent]`, the default agent's map and the profile chain.
- Pins do not escalate and tiers do, but the config does not show which one a line is.
- Two ACP agents can borrow each other's tier with no warning.
- Layers merge key by key. Reproduced: a base `{ agent, model }` under an overlay `{ agent, tier }` merges to one object with
  both keys.

## Design

Applies to: all stories.

nax is a Bun-workspace monorepo. US-001 to US-004 work in `packages/nax`; US-005 edits `docs/guides/` at the repository root. Source files are limited to 600 lines and test files to
800. `src/config/schemas.ts` (555 lines) and `src/config/loader.ts` (591 lines) are close to the limit, so new logic goes into
new files.

### Selector shapes

Applies to: US-001, US-005.

Baseline: `ConfiguredModel` in `src/config/schema-types.ts` is a tier string or `{ agent, model }`. The baseline only locates
the code.

Target:

| Shape | Meaning |
|---|---|
| `"powerful"` | a tier, for the preferred agent; unchanged |
| `{ agent, tier, effort? }` | that tier of that agent; `effort` replaces any effort the tier entry carries |
| `{ agent, model }` | after US-003, always a model id |

Refusals, at every selector site, at config load. Each message names the config path and the offending keys. A plain union of
strict objects reports only "Invalid input", so it does not meet this rule.

- both `tier` and `model`
- `effort` together with `model`
- a `tier` carrying an `[effort]` suffix; the message says to use `effort`, or on a profile target to remove the suffix
- `{ agent, tier }` naming a tier that neither that agent nor the default agent declares in `models`

Routing profile targets and `agent.fallback.map` rungs refuse `effort` too: a ladder rung carries none. A fallback rung is
exempt from the last two refusals, because `{ agent, tier }` rungs are accepted there today. Any other unknown key inside a
selector is still ignored, as today.

A selector that carried an ignored `effort` key loads today and is refused after this feature. That is intended.

### Reading a tier selector (US-001)

These read a selector or profile target and must treat `{ agent, tier }` as a tier:

- `resolveConfiguredModel` in `src/config/schema-types.ts`
- `resolveAgentAssignment` in `src/agents/shared/agent-profile-resolver.ts`
- the profile-to-ladder check in `src/config/schemas.ts`
- `buildLadder` in `src/routing/ladder.ts`, which compares `p.target.model` with a rung's tier
- `collectConfiguredModelPins` in `src/precheck/checks-model-resolution-walk.ts`
- `OneShotPromptBuilder.agentCapabilityCards`, which prints `p.target.model` in the Tier column
- `isCoolingFor` and `describeModel` in `src/advisor/service-helpers.ts`
- the two private `modelString` helpers, in `src/memory/compact-project.ts` and `src/chat/host-memory-compact.ts`

The type checker may not flag the last two groups, so check each by hand. Until US-003, `{ agent, model }` keeps today's
meaning in all of them.

### Layer merging

Applies to: US-002, US-005.

The rule lives in `deepMergeConfig` (`src/config/merger.ts`). When the lower value is a selector (an object with a string `agent`
and a string `model` or `tier`) and the overlay object sets `tier` or `model`, the lower value's `model`, `tier` and `effort`
are dropped before the merge. Everything else merges as today. The effort goes too, because it belongs to the choice it was
written with. An overlay that itself holds both keys keeps both, so the load refuses it.

`mergePackageConfig` (`src/config/merge.ts`) replaces a selector whole and needs no change.

### Conversion at load (US-003)

A new module in `src/config/` owns the list of selector sites and the converter.

Sites: `plan.model`, `routing.llm.model`, `routing.agents.profiles[].target`, `agent.fallback.map.*[]`, `review.semantic.model`,
`review.adversarial.model`, `review.fixReview.model`, `finish.reviewers.{spec,quality,narrative,fix}`,
`workflow.models.{storyReview,branchReview,branchFix}`, `bot.models.{review,fix,checks,rulings}`, `advisor.model`,
`advisor.fallbackModels[]`, `memory.compact.model`.

The converter takes the merged raw config and a `warn: (msg: string) => void` sink, and never mutates its input. It runs at
three places:

- `finalizeAndValidateRootConfig` in `src/config/loader.ts`, on the output of `expandConfigModelAliases` and before
  `NaxConfigSchema.safeParse`, warning through `defaultConfigWarn`. Config loads before the logger is initialised, so a direct
  logger call would lose the warning.
- `validatePackageConfig` in `src/config/package-layer.ts`, at the same point, warning through `warnDedupe.warn`.
- `buildContestantConfig` in `src/bakeoff/preflight.ts`, on its merged result, warning through `defaultConfigWarn`. Bake-off
  merges a raw profile onto a loaded config and never parses the result.

For each site holding `{ agent, model }` with neither a `tier` nor an `effort` key (the schema refuses those two):

1. Classify with `classifyModelSelector` against the `models` map as `ModelMapSchema` parses it (it also accepts a legacy flat
   map) and the config's default agent. If `models` does not parse, convert nothing; the schema reports the error.
2. A tier becomes `{ agent, tier, effort? }`, with one warning naming the path, the old value and the new spelling.
3. On a profile target or fallback rung an effort suffix is dropped, and the warning says so.
4. A model id is left alone.

After this story `classifyModelSelector` is called only inside the converter's module, which also exports one helper for
selectors that do not come from config. The helper takes the models map, the default agent and a `ConfiguredModel`, returns the explicit shape, and returns the same
object when nothing changes. Its callers:

- `botModel` and `checkBotModelOverride` in `src/bot/models.ts`, after alias expansion, so the early check and the dispatch agree
- `--model <agent>:<name>` in `src/cli/advisor-replay.ts`, after alias expansion
- the `model` override of `compactProjectMemory`, which is where `acp:<agent>/<name>` arrives from the CLI and chat

`compactModelOf("acp:<agent>")` with no model returns `{ agent, tier: "balanced" }`. `fixModelFor` in `src/workflow/fix-round.ts`
returns `{ agent, tier }` for an agent-qualified rung. Neither is a type error today, so neither shows up in a typecheck.

`resolveFallbackDispatchTarget` keeps its warning for a `model` that is not a recognisable id.

Borrowed tiers: a tier the named agent lacks still resolves from the default agent's map. `resolveConfiguredModel` and
`resolveAgentAssignment` now warn on every such borrow by an object selector, not only across the native/ACP boundary. Each keeps
its existing message without the words "across a protocol boundary".

### CLI Behavior

Applies to: US-004, US-005.

`nax config migrate [-d <dir>] [--write]`

The parent `config` command also declares `-d`, and commander gives the value to the parent, so read it with `optsWithGlobals()`
as `parentDir` in `src/cli/agents-run.ts` does. Register it from its own file, not inline in `bin/nax.ts`.

Files, each only when it exists:

- `config.json`, `config.local.json` and `profiles/*.json` in the global config dir
- the same three under the project's `.nax/`
- `.nax/mono/<package>/config.json` at any depth, and `<package>/.nax/profiles/*.json` for each package that has such a config

With no project at `<dir>`, only the global files are read.

Tier names for a file come from its own `models` merged over the lower layers' and the built-in defaults: the global
`config.json` for a global file, plus the project's `config.json` for a project or package file, plus the package's
`.nax/mono/<package>/config.json` for a package profile. The `models` of a `config.local.json` count only for that file itself,
so a shared file is never rewritten to a tier that only one machine declares. The default agent for a file is `agent.default`
from the same merge. A selector is rewritten only when `model` names a tier of that same agent. The command classifies through
the converter's module.

Reported, never rewritten: a tier borrowed from the default agent; a `model` naming a suffixed tier on a profile target or fallback
rung; a tier declared only by the same directory's `config.local.json`; a value
containing `$`; a selector that holds `model` together with `tier` or `effort`.

Output goes to stdout, errors to stderr:

```
~/.nax/profiles/full-agents.json
  rewrite  routing.agents.profiles[0].target  { agent: native, model: fast } -> { agent: native, tier: fast }
  skip     agent.fallback.map.pi[0]  { agent: pi, model: cheap }  tier "cheap" is declared only by the default agent
1 selector to rewrite in 1 file, 1 skipped. Dry run: nothing written, use --write to apply.
Upgrade every nax that shares these files first: older versions cannot read the tier spelling.
```

Only selectors are printed, never other file content. A rewritten file is saved atomically, through a temporary
file created with the original's permission mode and then renamed, as two-space JSON with its key order, its final newline (or
lack of one) and its permission mode kept. `atomicWriteText` does not keep the mode, and a config file can hold secrets. Exit code is 0 when every file was handled and 1 when any file could
not be read, parsed or written.

### Failure Handling

Applies to: US-003, US-004.

| Case | Behaviour | Owner |
|---|---|---|
| `models` does not parse | convert nothing; the load fails with today's schema error | US-003 |
| a config file is not valid JSON | name the file on stderr, handle the others, exit 1 | US-004 |
| a file's merged `models` map does not parse | name the file on stderr, handle the others, exit 1 | US-004 |
| a write fails | name the file on stderr, handle the others, exit 1 | US-004 |
| a config file is a symlink | report it as skipped, never write through or replace it | US-004 |

## Out of Scope

- The follow-up release that makes `model` always literal: removing the load-time converter, failing the load on a tier-naming `model`, and removing the default-agent fallback for `{ agent, tier }`.
- Effort on routing profile targets and `agent.fallback.map` rungs, including carrying it through persisted PRD routing and escalation.
- Any new `--model` syntax: `<agent>:<name>` keeps naming a tier or a model id.
- The bare tier string form, which keeps its meaning and its default-agent fallback.
- The retired `debate` and `acceptance` config keys: neither the converter nor `nax config migrate` touches them.
- Editing this repository's own `.nax/config.json`: a maintainer runs `nax config migrate` after the release.
- `nax setup` output: `src/operations/setup-generate.ts` keeps validating generated config with the schema alone, without the converter.
- US-004 only: selectors under legacy key locations that a load-time shim still lifts, such as `finish.autoFlow.reviewers`; they are converted at load but not rewritten on disk.
- US-004 only: a selector fragment with a `model` but no `agent`, which inherits its agent from a lower layer, is not rewritten or reported.
- US-004 only: another process editing a config file between the command's read and its write is not detected.
- US-004 only: preserving hand formatting such as one-line arrays in a rewritten file.

## Stories

### US-001: The explicit tier shape is accepted and read as a tier

Workdir: `packages/nax`. No dependencies.

Add the shape to the types and schemas, refuse the invalid combinations with a readable message, and make every listed reader
treat it as a tier. Old spellings keep working exactly as today.

### US-002: A higher layer replaces a lower layer's selector

Workdir: `packages/nax`. Depends on US-001.

### US-003: Old spellings are converted at load and nothing guesses afterwards

Workdir: `packages/nax`. Depends on US-001, US-002.

Tests this story may modify: each keeps its intent. Only the spelling of a tier changes, unless that file's reason says otherwise.

### US-004: `nax config migrate` rewrites old spellings

Workdir: `packages/nax`. Depends on US-003.

### US-005: The documentation describes the two shapes

Workdir: `.`. Depends on US-003, US-004.

**No-test:** documentation only.

### Context Files

**US-001**

- `packages/nax/src/config/schema-types.ts`
- `packages/nax/src/config/schemas-model.ts`
- `packages/nax/src/config/schemas-infra.ts` — `AgentRoutingProfileSchema`, `FallbackTargetSchema`
- `packages/nax/src/config/schemas.ts` — the profile-to-ladder check in the final `superRefine`
- `packages/nax/src/precheck/checks-model-resolution-walk.ts`

**US-002**

- `packages/nax/src/config/merger.ts`
- `packages/nax/src/config/merger-special-cases.ts` — `isPlainObject`
- `packages/nax/test/integration/config/merger.test.ts`

**US-003**

- `packages/nax/src/config/schema-types.ts`
- `packages/nax/src/config/package-layer.ts`
- `packages/nax/src/config/model-alias-expand.ts` — a non-mutating walk over the same raw config
- `packages/nax/src/agents/fallback-model-identity.ts`
- `packages/nax/src/bakeoff/preflight.ts` — `buildContestantConfig`

**US-004**

- `packages/nax/src/config/model-selector-convert.ts` — created by US-003: the site list and the classification to reuse
- `packages/nax/src/config/profile.ts` — `listProfiles`
- `packages/nax/src/config/secret-scan.ts` — `configPaths`, how package configs are found
- `packages/nax/src/cli/agents-run.ts` — command registration and `parentDir`
- `packages/nax/src/utils/json-file.ts` — `atomicWriteText`, the temp-then-rename pattern to follow

**US-005**

- `docs/guides/configuration.md`
- `docs/guides/cli-reference.md`

### Creates

**US-003**

- `packages/nax/src/config/model-selector-convert.ts` — the site list, the converter and the helper
- `packages/nax/test/unit/config/model-selector-convert.test.ts`

**US-004**

- `packages/nax/src/cli/config-migrate.ts`
- `packages/nax/test/unit/cli/config-migrate.test.ts`

### Modifies

Every entry was found by running the full suite against a prototype of US-003. Each test keeps its intent; only the spelling of a
tier changes, unless the reason says otherwise.

**US-003**

- `packages/nax/test/unit/config/schema-types.test.ts` — the `resolveConfiguredModel`, `resolveTierMembership` and nax#2571 cases pass a tier as `{ agent, model: "<tier>" }`. They pass `{ agent, tier }`, and `effort` in place of a suffix. The two "across a native/ACP boundary" cases expect the new warning text.
- `packages/nax/test/unit/config/schemas.test.ts` — the two profile-to-ladder cases that expect an error for a tier target with no rung spell the target `{ agent, model: "<tier>" }`. They use `{ agent, tier }`.
- `packages/nax/test/unit/config/schemas-profile-binding-shorthand.test.ts` — "a suffixed tier target still needs its rung" parses the schema directly. The suffix is now split off by the converter, so the case runs the converter before the schema and still expects the missing-rung error.
- `packages/nax/test/unit/agents/shared/agent-profile-resolver.test.ts` — tier targets use `{ agent, tier }`. The "suffixed tier name is still that tier, and the dropped effort is reported" case moves to the converter's test, since the resolver no longer sees a suffix.
- `packages/nax/test/unit/agents/fallback-dispatch-target-shorthand.test.ts` — the cases where a tier-naming `model` becomes a tier target now assert that the target stays a pin. The suffix case moves to the converter's test.
- `packages/nax/test/unit/agents/fallback-model-targets.test.ts` — "a `.model` target naming a tier is selected exactly like the `.tier` spelling" describes the removed guess. It asserts that the `.model` target is selected as a pin.
- `packages/nax/test/unit/agents/manager-complete.test.ts` — "backfills models so an injected AgentManager resolves a { agent, model } tier-naming rung" uses that rung to show the backfill. A `{ agent, tier }` rung is returned the same with or without `models`, so the case must observe the backfill another way: map two tiers of one agent to one model id, and show that marking one tier unavailable makes the other unavailable only after `configureRuntime`.
- `packages/nax/test/unit/agents/hop-endpoint-marking.test.ts` — the fallback map rung `{ agent: "native", model: "powerful" }` becomes `{ agent: "native", tier: "powerful" }`.
- `packages/nax/test/unit/agents/ladder-across-ops.test.ts` — the tier-naming fallback rung becomes `{ agent, tier }`.
- `packages/nax/test/unit/agents/ladder-cross-transport-composite.test.ts` — the two tier-naming fallback rungs become `{ agent, tier }`.
- `packages/nax/test/unit/routing/ladder.test.ts` — the profile helper builds `target: { agent, model }` with a tier name. It builds `{ agent, tier }`.
- `packages/nax/test/unit/plan/strategies/finalize-routing.test.ts` — the two tier targets in the shared profiles become `{ agent, tier }`; the literal pin target stays.
- `packages/nax/test/unit/pipeline/stages/routing-story-router-apply.test.ts` — the three tier targets become `{ agent, tier }`; the `literal-pin` target stays.
- `packages/nax/test/unit/workflow/implement.test.ts` — "agent-qualified ladders carry the agent" expects `{ agent: "claude", model: "balanced" }` from `fixModelFor`. It expects `{ agent: "claude", tier: "balanced" }`.
- `packages/nax/test/unit/chat/compact-model.test.ts` — "AC-2: an agent with no model resolves that agent's balanced tier" expects a `model` key. It expects `{ agent, tier: "balanced" }`.

### Seams

- US-001 -> US-003: the converter emits the shape US-001's schema and readers accept.
- US-003 -> US-004: the command reuses the converter's site list, so a new site cannot be missed by one of them.

## Acceptance Criteria

### US-001

1. `[unit]` `ConfiguredModelSchema` accepts `{ agent: "native", tier: "powerful" }` and returns it with both keys.
2. `[unit]` `ConfiguredModelSchema` accepts `{ agent: "native", tier: "powerful", effort: "high" }` and keeps `effort`.
3. `[integration]` `loadConfig` on a project whose `plan.model` holds both `tier` and `model` throws `CONFIG_SCHEMA_INVALID` with a message containing `plan.model`, `tier` and `model`.
4. `[integration]` `loadConfig` on a project whose `plan.model` is `{ agent: "native", model: "powerful", effort: "high" }` throws `CONFIG_SCHEMA_INVALID` with a message containing `plan.model` and `effort`.
5. `[unit]` `NaxConfigSchema` refuses `plan.model` `{ agent: "native", tier: "powerful[high]" }` with a message containing `effort`.
6. `[unit]` `NaxConfigSchema` refuses `advisor.model` `{ agent: "native", tier: "missing" }`, when no agent declares `missing`, with an issue whose path is `advisor.model`.
7. `[unit]` `NaxConfigSchema` accepts `advisor.model` `{ agent: "pi", tier: "cheap" }` when only the default agent declares `cheap`.
8. `[unit]` `NaxConfigSchema` accepts an `agent.fallback.map` rung `{ agent: "native", tier: "missing" }`, as it does today.
9. `[unit]` `NaxConfigSchema` refuses an `agent.fallback.map` rung `{ agent, tier, effort }` with a message containing `effort`.
10. `[unit]` `NaxConfigSchema` refuses a routing profile target `{ agent, tier, effort }` with a message containing `effort`.
11. `[unit]` `NaxConfigSchema` accepts `plan.model` `{ agent, model, note: "x" }` and drops `note`.
12. `[unit]` `resolveConfiguredModel` with `{ agent: "claude", tier: "powerful" }` returns the same `modelDef` and `modelTier` as the string `"powerful"` with preferred agent `claude`.
13. `[unit]` `resolveConfiguredModel` with `{ agent, tier: "powerful", effort: "low" }`, when the tier entry is `x/y[high]`, returns a `modelDef.model` of `x/y[low]`.
14. `[unit]` `resolveAgentAssignment` for a profile whose target is `{ agent: "claude", tier: "balanced" }` returns `profileModelTier` `balanced` and no `profileModelPin`.
15. `[unit]` `NaxConfigSchema` refuses a profile target `{ agent: "claude", tier: "balanced" }` when `autoMode.escalation.tierOrder` has no `claude`/`balanced` rung.
16. `[unit]` `buildLadder` attaches the profile whose target is `{ agent: "native", tier: "fast" }` to the `native`/`fast` rung.
17. `[unit]` `collectConfiguredModelPins` for `plan.model` `{ agent: "native", tier: "powerful" }` returns a pin with `tierReference: true` and the id of `models.native.powerful`.
18. `[unit]` `collectConfiguredModelPins` for `plan.model` `{ agent: "pi", tier: "cheap" }`, declared only by the default agent, returns a pin with the default agent's id for `cheap`.
19. `[unit]` `OneShotPromptBuilder.agentCapabilityCards` prints `balanced` in the Tier column for a target `{ agent: "claude", tier: "balanced" }`.
20. `[unit]` The predicate from `isCoolingFor` calls `agentManager.isUnavailable` with `("native", "powerful", undefined)` for the model `{ agent: "native", tier: "powerful" }`.
21. `[unit]` `describeModel({ agent: "native", tier: "powerful" })` returns `native:powerful`.
22. `[unit]` `compactProjectMemory` with `memory.compact.model` `{ agent: "native", tier: "balanced" }` passes `model: "native/balanced"` to the host's `applyCompaction`.

### US-002

1. `[unit]` `deepMergeConfig` of `{ agent: "native", model: "x/y" }` under `{ agent: "native", tier: "fast" }` at one key returns `{ agent: "native", tier: "fast" }` for that key.
2. `[unit]` `deepMergeConfig` of `{ agent: "native", tier: "fast", effort: "high" }` under `{ agent: "native", model: "x/y" }` returns `{ agent: "native", model: "x/y" }`.
3. `[unit]` `deepMergeConfig` of `{ agent: "native", tier: "powerful", effort: "high" }` under `{ tier: "fast" }` returns `{ agent: "native", tier: "fast" }`.
4. `[unit]` `deepMergeConfig` of `{ agent: "native", model: "x/y" }` under `{ model: "x/z" }` returns `{ agent: "native", model: "x/z" }`.
5. `[unit]` `deepMergeConfig` of `{ agent: "native", model: "x/y" }` under `{ agent: "pi" }` returns `{ agent: "pi", model: "x/y" }`.
6. `[unit]` `deepMergeConfig` of `{ agent: "native", tier: "powerful", effort: "high" }` under `{ effort: "low" }` returns `{ agent: "native", tier: "powerful", effort: "low" }`.
7. `[unit]` `deepMergeConfig` of a selector under an overlay holding both `tier` and `model` returns an object holding both overlay values.
8. `[unit]` `deepMergeConfig` of `{ provider: "p", model: "m" }`, which has no `agent`, under `{ model: "n" }` returns `{ provider: "p", model: "n" }`.
9. `[unit]` `deepMergeConfig` leaves the base selector object unchanged after a merge that drops its `model`.
10. `[integration]` `loadConfig` with a global `plan.model` of `{ agent: "native", model: "openai/gpt-5.4-mini" }` and a profile setting `{ agent: "native", tier: "powerful" }` returns `plan.model` equal to `{ agent: "native", tier: "powerful" }`.

### US-003

1. `[integration]` `loadConfig` with `plan.model` `{ agent: "native", model: "powerful" }` returns `plan.model` equal to `{ agent: "native", tier: "powerful" }`.
2. `[unit]` The converter turns `{ agent: "native", model: "powerful[high]" }` at `plan.model` into `{ agent: "native", tier: "powerful", effort: "high" }`.
3. `[unit]` The converter leaves `{ agent: "native", model: "openai/gpt-5.4-mini" }` equal to its input and does not warn.
4. `[unit]` The converter warns exactly once for one tier-naming selector at `advisor.fallbackModels[1]`, with a message containing that path and `"tier": "powerful"`.
5. `[unit]` The converter turns a profile target `{ agent: "native", model: "fast[high]" }` into `{ agent: "native", tier: "fast" }` with a warning containing `high`.
6. `[unit]` The converter turns the `agent.fallback.map` rung `{ agent: "native", model: "powerful" }` into `{ agent: "native", tier: "powerful" }`.
7. `[unit]` The converter does not mutate the raw config it is given.
8. `[unit]` The converter recognises a tier of `claude` declared through a legacy flat `models` map.
9. `[unit]` The converter returns every selector unchanged when `models` is not a valid map.
10. `[integration]` `loadConfigForWorkdir` for a package whose `review.semantic.model` is `{ agent: "native", model: "fast" }` returns `{ agent: "native", tier: "fast" }` there.
11. `[integration]` `loadConfig` where a profile declares the custom tier `cheap` for `native` and the project's `plan.model` is `{ agent: "native", model: "cheap" }` returns `{ agent: "native", tier: "cheap" }`.
12. `[unit]` The converter's site list contains every path at which `NaxConfigSchema` uses `ConfiguredModelSchema`, found by walking the schema, plus `routing.agents.profiles[].target` and `agent.fallback.map.*[]`.
13. `[unit]` `resolveConfiguredModel` with `{ agent: "native", model: "powerful" }` returns no `modelTier` and a `modelDef.model` of `powerful`, although `models.native.powerful` exists.
14. `[unit]` `resolveFallbackDispatchTarget` returns `{ agent: "native", model: "powerful" }` unchanged although `models.native.powerful` exists.
15. `[unit]` `resolveAgentAssignment` for a target `{ agent: "native", model: "powerful" }` returns `profileModelPin` `powerful` and no `profileModelTier`.
16. `[unit]` `resolveConfiguredModel` with `{ agent: "pi", tier: "cheap" }`, declared only by the ACP default agent `opencode`, warns once with `pi`, `cheap` and `opencode` in its data.
17. `[unit]` `resolveAgentAssignment` for a target `{ agent: "pi", tier: "cheap" }`, declared only by the default agent `opencode`, warns with the profile id in its data.
18. `[unit]` `botModel` with the override `{ agent: "native", model: "powerful" }` returns `{ agent: "native", tier: "powerful" }`.
19. `[unit]` `checkBotModelOverride` for `{ agent: "native", model: "powerful" }` returns `undefined` and logs no unrecognised-model warning.
20. `[integration]` `nax advisor replay --model native:powerful`, run through its command function with the advisor call stubbed, asks the advisor with the model `{ agent: "native", tier: "powerful" }`.
21. `[unit]` `compactProjectMemory` with the override `{ agent: "claude", model: "powerful" }` passes `callOp` an input whose `model` is `{ agent: "claude", tier: "powerful" }`.
22. `[unit]` `compactModelOf("acp:claude")` returns `{ agent: "claude", tier: "balanced" }`.
23. `[unit]` `fixModelFor` on an agent-qualified ladder that steps to the `claude`/`balanced` rung returns `{ agent: "claude", tier: "balanced" }`.
24. `[unit]` `buildContestantConfig` with profile data whose `plan.model` is `{ agent: "native", model: "powerful" }` returns `plan.model` equal to `{ agent: "native", tier: "powerful" }`.

### US-004

1. `[cli]` `nax config migrate -d <project>` with a tier-naming `plan.model` in the project's `config.json` prints a `rewrite` line containing `plan.model`.
2. `[cli]` The same dry run leaves the file's bytes unchanged.
3. `[cli]` With `--write`, the project's `plan.model` on disk becomes `{ agent: "native", tier: "powerful" }`.
4. `[unit]` A rewrite keeps the order of the file's top-level keys.
5. `[unit]` A rewritten file ends with a newline exactly when the original did.
6. `[unit]` A rewritten file whose permission mode was `0600` still has mode `0600`.
7. `[unit]` With `--write`, a file with nothing to rewrite keeps its exact bytes, including one-line arrays.
8. `[unit]` A tier-naming selector is rewritten in each of the global `config.local.json` and a global `profiles/x.json`.
9. `[unit]` A tier-naming selector in `.nax/mono/packages/a/config.json` is rewritten.
10. `[unit]` A selector in `packages/a/.nax/profiles/x.json` naming a tier declared only in `.nax/mono/packages/a/config.json` is rewritten.
11. `[unit]` `{ agent: "native", model: "powerful[high]" }` at `plan.model` is rewritten to `{ agent: "native", tier: "powerful", effort: "high" }`.
12. `[unit]` A global profile naming a tier declared only in the project's `models` is not rewritten.
13. `[unit]` A selector in the project's `config.json` naming a tier declared only in the project's `config.local.json` is printed as `skip` and not rewritten.
14. `[unit]` A selector whose tier only the default agent declares is printed as `skip` and not rewritten.
15. `[unit]` `{ agent, model: "powerful[high]" }` is printed as `skip` and not rewritten on each of an `agent.fallback.map` rung and a routing profile target.
16. `[unit]` A selector whose `model` contains `$` is printed as `skip` and not rewritten.
17. `[unit]` A selector holding `model` together with `tier` or `effort` is printed as `skip` and not rewritten.
18. `[unit]` Migrating a file whose `auth` block holds the value `sk-test` prints no text that includes `sk-test`.
19. `[unit]` A file that is not valid JSON, or whose `models` map does not parse, is named on stderr and the command returns 1.
20. `[unit]` With one invalid file and `--write`, the other files are still rewritten.
21. `[unit]` When a write fails, the command names the file on stderr and returns 1.
22. `[unit]` With `--write`, a config file that is a symlink is printed as `skip` and stays a symlink with its target's bytes unchanged.
23. `[unit]` A dry run that finds a rewrite prints the line telling the user to upgrade every nax that shares the files.
24. `[unit]` With no project at the directory, the command handles the global files and returns 0.

### US-005

1. `[review]` `docs/guides/configuration.md`, in the section that today begins "How `{ agent, model }` is read", describes `{ agent, tier, effort? }` as a tier and `{ agent, model }` as a model id.
2. `[review]` The same section says a tier-naming `model` is still converted at load with a warning, and that a later release will refuse it.
3. `[review]` The same section says a higher layer that sets `tier` or `model` replaces the lower layer's choice and its effort.
4. `[review]` The tier/alias table in `docs/guides/configuration.md` spells its object tier reference `{ "agent": "claude", "tier": "powerful" }`.
5. `[review]` The `nax config` section of `docs/guides/cli-reference.md` documents `nax config migrate`, its dry-run default, `--write` and its exit codes.
6. `[review]` The same entry says to upgrade every nax that shares `~/.nax` before using `--write`.
