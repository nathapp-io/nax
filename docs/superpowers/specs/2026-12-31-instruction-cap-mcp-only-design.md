# Apply the instruction cap to MCP servers only

**Status:** approved 2026-12-31 · **Issue:** #3291

## Intent

nax chat drops its own instructions, because they share a size cap meant for text written by MCP
servers. nax's own text should always reach the model. The cap should keep limiting MCP text.

## Current state

`renderProviderInstructions` (`packages/nax-agent/src/tools/provider-instructions.ts`) cuts each
block at 2,000 characters and stops at the first block that would pass 6,000 in total. It was added
for MCP servers (#2517), and nax's own providers later went through it too.

Measured on a setup with 77 skills and 12 agents, with web on and default workflow settings:

| | With the cap | Without it on nax's own text |
| --- | --- | --- |
| Total size | about 5,500 characters | about 25,000 characters |
| Skills listed | about 9 | 77 |
| Agents listed | 0 | 12 |
| Jobs, tasks and memory-compact rules | dropped | sent |
| Workflow rules | cut at 2,000 | complete |

## Goals

- Every `static` provider's instructions reach the model in full.
- MCP text keeps its limits, and nax's own text no longer uses up its space.

## Non-goals

- No change to the cap values, the skills and agents index limits (150 entries, 200 characters per
  description), or which providers a session gets.
- No new config key.

## Approaches

1. **Cap by provider kind (picked).** Providers already declare `static` or `discovered`.
2. **Raise the cap.** Lets MCP servers send more untrusted text, and nax's text is dropped again as
   the skills index grows.
3. **List skill names without descriptions.** Cheaper, but the model picks skills by description.
   A possible follow-up if the added tokens matter.

## Design

- `ResolvedProviderTools.instructions` entries gain `kind: ProviderKind`, set from the provider.
- `renderProviderInstructions` accepts an optional `kind` on each entry. Only `"static"` is exempt
  from the caps. An entry without a kind is treated as MCP text, so a caller that does not pass one
  stays capped.
- Output is up to two sections, separated by a blank line, each in provider order:
  1. `## nax tools`: static entries, in full.
  2. `## MCP servers`: the rest, with today's caps, truncation marker and omitted-count line.
- A section with no entries is not rendered. With no entries at all the result is `undefined`.
- Control characters are stripped from both kinds, because skill and agent names and descriptions
  come from files on disk.

## Effects

- Roughly 5,000 more tokens in the system prompt of a chat with a setup like the one measured. This
  is an estimate from character counts. Most of it should be cached after the first message.
- Chat subagents that inherit the chat's tools get the full skills index too.
- `nax run` changes little: skills are off there unless `resources.skillsInRun` is set.
- nax's section always comes before the MCP section, whatever the provider order.
- `sessionWebProviders` still puts web first (#3292). The cap is no longer the reason.
