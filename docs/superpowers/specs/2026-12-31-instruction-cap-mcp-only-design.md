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

- nax sends every `static` provider's instructions in full.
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
  1. `## MCP servers`: the capped entries, with today's caps, truncation marker and omitted-count
     line.
  2. `## nax tools`: static entries, in full.
- A section with no entries is not rendered. With no entries at all the result is `undefined`.
- Control characters are stripped from both kinds, because skill and agent names and descriptions
  come from files on disk.
- The skills and agents indexes flatten every quoted field to one line of at most 200 characters:
  names, descriptions and tool names. An agent's tool list stops at 1,000 characters and counts
  the rest. Before, only descriptions were bounded and the cap hid the gap.
- The budget for repository guides (`AGENTS.md`, `CLAUDE.md`) is charged only for the caller's own
  system prompt. It was charged for provider instructions too, so sending them in full would have
  pushed a project's guides out of the prompt.

## Effects

- Roughly 5,000 more tokens in the system prompt of a chat with a setup like the one measured. This
  is an estimate from character counts. Most of it should be cached after the first message.
- Chat subagents that inherit the chat's tools get the full skills index too.
- `nax run` changes little: skills are off there unless `resources.skillsInRun` is set.
- The MCP section always comes before nax's, whatever the provider order. An ACP agent in `nax run`
  reads this text through its MCP client, which may cut it (Claude Code at 4,096 characters by
  default, 2,048 in older versions). The bounded section goes first, as it did before in runs, and
  nax's own text can still be cut there. ACP chat is not affected: it gets the text in its prompt.
- `sessionWebProviders` still puts web first (#3292). The cap is no longer the reason.
