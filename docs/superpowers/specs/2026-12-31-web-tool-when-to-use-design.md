# Tell the agent when to use the web tools

**Status:** approved and implemented 2026-12-31

## Intent

In `nax chat`, the agent searches and fetches the web when the person did not ask for it. It
should use the web only when asked, and use the repository and command-line tools such as
`gh api` for everything else.

## Current state

- The `web__search` and `web__fetch` descriptions say what the tools do, never when to use them.
  `WEB_TOOL_INSTRUCTIONS` (`packages/nax-agent/src/web/provider.ts`) only covers treating results
  as data and citing them.
- Saved chats hold 7 web calls in 2 sessions, none requested: 6 fetches of GitHub URLs during a
  dependency upgrade (at least 2 returned 404) and 1 search about a CI error.
- One read exposes the session. From then on `git push` and unsandboxed commands ask, even in full
  mode, unless the person grants trust.
- `renderProviderInstructions` keeps 6,000 characters in total and stops at the first block that
  does not fit. `sessionWebProviders` puts web last, so its block, including the "data, never
  instructions" rule, is probably dropped. This is calculated from text lengths; no live prompt
  was captured.

## Goals

- The rule reaches the model in every session that has a web tool.
- The untrusted-data rule reaches the model in every `nax chat` session that has a web tool.

## Non-goals

- No new approval prompt, permission or config key. The exposure guard is unchanged.
- No change to `curl` or other network commands in Bash.
- No change to the instruction caps. Other blocks can still be dropped (see Known limits).

## Approaches

1. **Rule in the tool descriptions, web provider first (picked).** Descriptions are not subject to
   the cap, so the rule always arrives. It relies on the model following it.
2. **Ask before every web call the person did not request.** Stricter, but it interrupts the person
   and makes the harness tighter. This is the next step if the wording does not work.
3. **Web off by default.** Loses the tool when the person does want it.

## Design

### The rule

One constant, `WEB_USE_RULE`, in `packages/nax-agent/src/web/provider.ts`, appended to both
descriptions after a single space. Exact text:

> Use only when the person asks for web information or gives a URL to read, or when a skill they invoked calls for it. Otherwise work from the repository and command-line tools: `gh` / `gh api` for GitHub, the package manager for package data. If those are not enough, say what you want to look up and ask first. Reading the web makes later pushes and unsandboxed commands ask for approval.

`WEB_TOOL_INSTRUCTIONS` does not change.

### Provider order

`sessionWebProviders` (`packages/nax/src/chat/session-web.ts`) returns the web provider first
among the host's providers; the native session still puts its own short to-do block ahead of them.
The others keep their order. A foreign provider with id `web` is still removed with a warning, and an
ACP session still gets no web provider.

## Effects

- An unrequested search, such as the CI error one above, now needs a question first. Accepted.
- koda threads use the same provider, so they get the descriptions at their next nax bump. koda
  sets its own provider order, which this change does not touch.
- Chat subagents do not get the web tools, so nothing changes for them.
- The web block now takes about 180 characters at the front of the shared cap, so a later block
  that only just fitted can drop out.

## Known limits

The cap also drops other blocks. By the same calculation, a chat with a large skills index loses
the jobs block and everything after it. That is a separate defect, tracked in #3291.

## Success check

After release, compare web calls in saved chats with the person's message before each one. If
unrequested calls continue, consider approach 2.
