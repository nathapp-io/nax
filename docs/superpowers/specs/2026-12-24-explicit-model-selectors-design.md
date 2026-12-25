# Explicit model selectors: `{ agent, tier }` and `{ agent, model }`

Status: APPROVED 2026-12-24. Issue: #2572 (follow-up to #2571).

## Intent

Today `{ agent, model }` means a tier or a model id depending on which tier names
exist in the resolved `models` map. Adding a tier can silently change what an
existing pin runs, and a config line cannot be read on its own. After this work the
shape of the selector says which one it is.

## Goals (release N, this feature)

1. `{ agent, tier, effort? }` is accepted wherever `{ agent, model }` is.
2. The runtime resolver reads the shape and never guesses.
3. Existing configs behave exactly as before, with one warning per old spelling.
4. A higher config layer replaces a lower layer's selector instead of mixing with it.
5. `nax config migrate` rewrites old spellings.

## Non-goals

- The N+1 cutover (separate issue, described below).
- Changing the bare string form: `"powerful"` stays a tier of the default agent.
- Effort on routing profile targets and fallback targets. A ladder rung carries no
  effort today, and adding it touches persisted PRD routing, escalation and fallback
  identity. `effort` there is a load error, not silently dropped.
- New CLI syntax. `--model <agent>:<name>` keeps its current meaning.
- Retired config keys (`debate`, `acceptance`): ignored today, left alone.

Anti-goal: a config that loads today must not fail to load in release N, or dispatch
a different model, unless it contains a selector with both `tier` and `model`, a stray `effort` key
(ignored today), or a selector layered as described under "Layer merging".

## Approaches

| | Approach | Trade-off |
|---|---|---|
| A (picked) | Two releases: N converts and warns, N+1 makes `model` literal | The guess survives one more release, only in the load-time converter |
| B | One hard cut: a tier in `model` fails at load | Least code, but stops every unmigrated config; nax exits 0 on config errors, so scripts can miss it |
| C | Add `tier`, keep guessing for `model` | No migration, but does not fix the defect |

Picked by the user on 2026-12-24, with two changes to the issue's plan: N+1 fails
at load instead of only warning, and the layer-merging fix is part of this feature.

## Design

### Schema

- `ConfiguredModel` becomes `string | { agent, tier, effort? } | { agent, model }`.
- A selector naming both `tier` and `model`, or `effort` with `model`, is a load
  error that names the config path.
- `tier` must not carry an `[effort]` suffix; the error points at `effort`.
- Routing profile targets accept `{ agent, tier }` or `{ agent, model }`. Fallback
  targets already accept both.

### Load-time conversion

One converter runs on the merged config, after alias expansion and before schema
validation, on the root path and on the shared per-package path. Bake-off merges raw
profiles itself, so it runs the converter too. For each known
selector site holding `{ agent, model }`:

- `model` names a tier under today's rules: rewrite to `{ agent, tier, effort? }`
  and warn once, giving the path and the new spelling.
- otherwise: leave it alone.

On a profile or fallback target a suffix is dropped with a warning, as today. The
sites come from one list shared with `nax config migrate`; a test fails when a
schema field takes a selector and is missing from the list.

### Resolver

`resolveConfiguredModel` branches on shape. `{ tier }` and bare strings resolve
through the same tier lookup, and `effort` replaces any effort on the tier entry.
`{ model }` never reads `models`. The routing profile resolver, the fallback target
resolver and the profile-to-ladder check also branch on shape.

Callers that build selectors outside config (`--model`, chat memory compaction) must
produce the right shape themselves. They use the existing classification helper, which
is otherwise used only by the converter.

The default-agent fallback for a tier the named agent lacks stays in release N, but now
warns for every cross-agent borrow, not only across the native/ACP boundary.

### Layer merging

Verified on main: base `{ agent, model }` plus overlay `{ agent, tier }` merges to an
object with both keys. When an overlay sets `tier` or `model` on a selector, the
lower layer's `model`, `tier` and `effort` are all dropped: effort belongs to the choice
it was written with. An overlay that sets only `agent` or only `model` still inherits the rest.
This applies to every layer, including package overlays, which merge onto a root
config that has already been converted.

### `nax config migrate`

- Covers global and project `config.json` and `config.local.json`, both `profiles/`
  folders, and `.nax/mono/*` package configs and profiles.
- Dry run by default: prints file, path, old and new selector. `--write` applies it.
- Rewrites a selector only when `model` names a tier of that same agent. Tier names
  come from the file's own `models` plus the global and project ones.
- Reports, without rewriting: borrowed tiers, suffixed tiers on profile and fallback
  targets, and `$VAR` values.
- Prints only selectors, never other file contents. Writes atomically, and leaves a
  file with nothing to change byte-identical.
- Warns that older nax versions cannot read the new spelling. Upgrade every nax that
  shares `~/.nax` (runners included) before using `--write`.

## Release N+1 (#3228)

- The converter is removed. `model` is always an id.
- A `model` that names a tier its agent declares is a load error, even when the name is
  also a model id such as `opus`: release N ran the tier, so reading it as the model would
  change what the config runs without a word. A provider-prefixed id never collides.
- A `model` that names a tier only the default agent declares is a load error unless the
  agent knows it as a model id.
- `{ agent, tier }` no longer borrows the default agent's tier. This covers
  `agent.fallback.map` rungs, which release N left unchecked, and `--model agent:tier`.
  A bare tier string still falls back.

## Left to the spec

Story split, exact function names, warning text, and the documentation edits to
`docs/guides/configuration.md`.
