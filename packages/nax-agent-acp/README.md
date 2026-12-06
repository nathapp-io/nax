# @nathapp/nax-agent-acp

ACP (Agent Client Protocol) backend for `@nathapp/nax-agent` sessions. It lets the
nax-agent session API (`createAgentSession`, `send()`, `answer()`, `cancel()`, `close()`)
drive external coding agents such as Claude Code over ACP.

**Status:** released in lockstep with `@nathapp/nax` (see CHANGELOG.md). `./client`: `acpBackend()` drives external ACP agents (Claude Code and others) as
nax-agent sessions. `./server` and the `nax-agent` binary: nax-agent's own native coding agent as an
ACP server for editors (Zed) and headless clients (acpx). See "The nax-agent ACP server" below.

```ts
import { createAgentSession, createMemoryTranscriptStore } from "@nathapp/nax-agent";
import { acpBackend } from "@nathapp/nax-agent-acp/client";

const session = await createAgentSession({
  backend: acpBackend({ agent: "claude", allowUnsandboxed: true }),
  profile: "full",
  workdir: "/path/to/repo",
  transcriptStore: createMemoryTranscriptStore(),
});
for await (const event of session.send("Summarise this repository")) {
  if (event.type === "text_delta") process.stdout.write(event.text);
}
await session.close();
```

What to know:
- **The agent runs unsandboxed on the host.** That is why `allowUnsandboxed: true` is required.
- **Environment.** The agent gets an allowlist: `PATH`, `HOME`, `USER`, `SHELL`,
  `TMPDIR`, `LANG`, `LC_*`, `TERM`, the agent's auth variables, and `env`.
  `inheritEnv: true` hands it your whole environment instead, credentials included.
- **Instructions** are prepended to the first prompt only; ACP has no system prompt.
- **Stop reasons.** A turn that stops for anything but `end_turn` ends `errored` with
  an `ACP_STOP_*` code (`ACP_STOP_CODES`). An `end_turn` with no reply text, thought or
  tool call and no tokens ends `errored` with `ACP_EMPTY_TURN`: an agent that swallows
  its model call's failure ends a turn this way (pi-acp on a provider error).
- **Model and effort.** `model` and `effort` are set through `session/set_config_option`,
  after the profile's mode: the model only when the agent offers it (else
  `AGENT_SESSION_CAPABILITY_UNSUPPORTED`), the effort through the agent's `thought_level`
  option (or its known effort option) and skipped with a warning when the value is not offered.
- **Agent processes.** `onProcess: { spawned(pid), exited(pid) }` is called for every agent
  process, including a reconnect's; not when the spawn fails. A throwing hook is logged and ignored.
- **Rate limits.** A prompt the agent rejects with structured `data.errorKind: "rate_limit"`
  (as Claude's adapter does) ends `AGENT_SESSION_RATE_LIMITED`. It is read from structured error
  data only, never from message text; Claude's adapter sends no retry-after.
- **Usage.** Each turn ends with one `usage` event: the tokens the agent reports for
  the turn, and the cost it reports (`costSource: "reported"`). An agent that reports
  no cost gives `costUsd: 0` with `costSource: "unpriced"`. Never sum `unpriced`
  rows as a cost. See "Events and usage on ACP".
- **A crashed or killed agent is reconnected once.** The next turn starts a new agent
  process and restores the session in it. See "Resume and reconnect". A cancel the
  agent ignores for `cancelGraceMs` kills it.
- **A crash between `session/new` and the first save** loses the agent's session
  id. The next `createAgentSession` with the same id starts fresh.

## Is the agent installed?

`isAgentLaunchable(agent, env?)` is true when one of the agent's registry launch
candidates resolves on `PATH`, using the same resolution the backend uses at spawn.
`launchCandidateKind(agent, env?)` says which: `"local"` for the agent's own launcher,
`"npx"` when only the npx fallback resolves (the first open then downloads the
launcher), or `undefined`.

## Resume and reconnect

```ts
const store = createFileTranscriptStore("/path/to/transcripts");
const session = await resumeAgentSession(sessionId, {
  backend: acpBackend({ agent: "claude", allowUnsandboxed: true }),
  profile: "full",
  workdir: "/path/to/repo", // the directory the session was created in
  transcriptStore: store,
});
```

- **The agent keeps the history.** The transcript document holds the agent's
  session id, its directory and the cost baseline, not the messages. A resume asks
  the agent to restore its own session: `session/resume` when it supports it, else
  `session/load`. It never starts a fresh session in its place.
- **What can fail:**
  - The agent supports neither: `AGENT_SESSION_CAPABILITY_UNSUPPORTED` (`capability: "resume"`).
  - The agent no longer has the session: `AGENT_SESSION_NOT_FOUND`.
  - It restores a different one: `AGENT_SESSION_TURN_FAILED` (`detail: "identity"`).
  - The document was written by another backend: `AGENT_SESSION_BACKEND_MISMATCH`.
  - Its ACP record is damaged: `TRANSCRIPT_CORRUPT`.
- **Same directory.** `workdir` must be the directory the session was created in.
  Another spelling of it (a symlink, a trailing slash) is fine. A `none` session
  created without `workdir` cannot be resumed, so pass a `workdir` if you will
  resume it.
- **`session.backend.capabilities.restoredWith`** is `"resume"` or `"load"` for a
  restored agent process.
- **History is not replayed into your events.** A `session/load` replay never
  reaches `send()`, and requests the agent makes during it are refused.
- **Instructions** are sent again only when the session never ran a turn.
- **Cost after a resume.** The baseline is saved in the document after each priced
  turn, so the first turn after a resume costs only its own share, even when the
  agent's running total includes the earlier turns.
- **Reconnect.** When the agent process dies (a crash, or a kill after an ignored
  cancel), the turn that was running ends `errored`. The next `send()` starts a new
  process and restores the session once:
  - The tool host gets a new token.
  - A cancel or `close()` while it starts stops the attempt; the next `send()` tries again.
  - If the agent supports neither resume nor load, or the reconnect fails, later
    turns end `AGENT_SESSION_CLOSED`.

## Profiles on ACP

ACP enforces a profile in two layers: the agent's own setup, and this client's
answer to each permission request the agent sends.

| Profile | Claude's setup | Permission requests |
|---|---|---|
| `none` | `default` mode, write tools removed, no settings files | rejected, recorded as `decidedBy: "profile"` |
| `read` | `default` mode, write tools removed, no settings files | rejected, recorded as `decidedBy: "profile"` |
| `ask` | `default` mode | `approval_requested`; you decide with `answer()` |
| `full` | `default` mode | allowed, recorded as `decidedBy: "profile"` |

- **Only Claude supports `none` and `read`.** Other agents have no read-only enforcement here yet,
  so those profiles fail with `AGENT_SESSION_CAPABILITY_UNSUPPORTED` before any prompt.
- **The guarantees are narrower than the native backend's.** Only actions the agent
  routes through a permission request are decided here.
  - Under `none` and `read`, Claude may still run tools it does not ask about, such
    as reads and search. `none` means no permitted side effects, not no reads.
  - Under `none` and `read`, Claude has no `Write`, `Edit`, `MultiEdit`,
    `NotebookEdit` or `EnterPlanMode` tool, and loads no user, project or local Claude
    settings: their allow rules, hooks and MCP servers would act without asking. The
    project's `CLAUDE.md` is not loaded either; pass what Claude needs as
    `instructions`. A Bash command Claude does not treat as read-only asks first and
    is refused. Changing these options changes what Claude's adapter compares on
    resume, so resuming under another profile may rebuild the agent's session.
  - Under `ask`, actions Claude's `default` mode allows without asking (reads and
    other non-mutating tools) are not shown to you.
- **Only one-time options are chosen.** "Always allow" is never chosen, because it
  would outlive the session. An agent that offers no allow-once option is denied.
- **Expiry and failure deny.** An unanswered approval expires to a deny after
  `approvalTimeoutMs`. A cancelled turn or a dead agent process answers `cancelled`.
- **What you see is display data.** The request's title, command and paths come from
  the agent. They are redacted and capped, and they never decide anything.
- **Some requests are denied without being shown under `ask`.** This happens when a
  secret cannot be masked safely next to shell syntax, or the agent's text is too large
  to check. Some legitimate commands are caught too, for example `FOO_TOKEN=x; cmd`.
- **A cancelled turn starts nothing new.** A permission request that arrives after
  `cancel()`, while the agent is still stopping, is answered `cancelled` under every
  profile, `full` included.
- **The agent process is unsandboxed** under every profile.

nax-agent-acp and `@nathapp/nax-agent` share one version and are released together.

## Embedder tools on ACP

Tools you pass as `createAgentSession({ tools })` reach the agent through a small
MCP server this client runs for the session.

- **Claude only.** The agent needs HTTP MCP support and a way to pre-approve the
  tools. Other agents fail with `AGENT_SESSION_CAPABILITY_UNSUPPORTED`
  (`capability: "tools"`) after `initialize`.
- **Loopback only.** The server listens on `127.0.0.1` on a random port. Every
  request needs the session's bearer token; requests with another `Host`, any
  `Origin`, or a body over 1 MiB are refused, so browser pages cannot reach it. It
  stops when the session closes.
- **The token is not a secret from your own processes.** Claude's adapter hands
  the server's headers to the Claude CLI on its command line, so any process
  running as your user (including the agent's own shell) can read the token from
  the process table. Treat your tools' `approval` as their real gate.
- **Where the token is redacted.** Errors, the agent's stderr, approval displays,
  tool summaries, tool events, and the agent's own text and thinking. It is never
  stored in the transcript.
- **The name `nax` is reserved.** If your Claude user or project settings define an
  MCP server named `nax`, it can collide with this one. Rename yours.
- **Pre-approved at the agent.** Claude is told to allow exactly `mcp__nax-<8 hex>__<tool>`
  for each of your tools, so it never asks permission for them. Your tool's own
  `approval` is the only gate: `"always"` asks you through `approval_requested` and
  `answer()` under every profile; `"never"` runs under every profile.
- **Calls run inside a turn.** A call outside a running turn gets an error and the
  tool does not run. When the turn is cancelled, times out, ends or loses the agent
  process, the call's signal aborts and the agent is told the call was abandoned.
  At most 8 calls run at once.
- **Tool input is not validated** against your `inputSchema`, as on the native
  backend. Check it in `run`.
- **A permission request that names one of your tools is not trusted as such.** The
  agent's tool title is display data. If an agent asks permission for an MCP tool
  anyway, it is decided by profile like any other request.

## Events and usage on ACP

A turn on ACP emits the same event types as on the native backend, with these
differences.

- **Text and thinking** arrive as `text_delta` and `thinking_delta`, always with
  `round: 0`. `stream_reset` and `compaction` never occur.
- **Your secrets are scrubbed from the agent's text.** The values of `env` keys
  named like `KEY`, `TOKEN`, `SECRET` or `PASSWORD` (8 characters or more) and the
  tool host's token show as `[REDACTED]` in `text_delta`, `thinking_delta` and
  `turn_end.output`, also when a value arrives split across two chunks. To catch
  that, up to one such value's length of text is held back until the next chunk;
  without such values nothing is held. Other secrets are not pattern-redacted in
  text, as on the native backend.
- **Tool calls.** `tool_call` is sent when the agent uses the call: it asks
  permission for it, reports progress, or finishes. It is not sent when the call is
  first mentioned, because Claude fills in a call's input after mentioning it.
  `name` is the agent's tool name (with Claude: `Read`, `Bash`, `mcp__nax-<8 hex>__<tool>`).
  Every `tool_call` is followed by exactly one `tool_result`. A call still running
  when the turn ends gets `isError: true` and `"Not answered: the turn ended."`. A
  call the agent mentions but never uses produces no events.
- **Inputs and previews** are capped and redacted best-effort, as on the native
  backend. A file edit shows as `edit <path> (+added -removed)` lines.
- **Usage.** One `usage` event per turn, after the turn's last delta and tool
  result, also when the turn stops for a reason other than `end_turn`.
  - Tokens are the agent's numbers for the turn. Output tokens include thinking
    tokens. Cache fields appear only when the agent reports them.
  - Cost: the agent reports a running total for the session, and each turn's cost
    is the difference. Spend between turns, or in a turn that ends without the
    agent's final answer (cancel, crash), is counted in the next turn that reports
    a cost.
  - A turn that ends `errored` has zero `usage` in `turn_end`; read its `usage`
    event instead.

## Questions from the agent

Under `ask` and `full` this client tells the agent it can show forms. Claude uses
forms for its AskUserQuestion tool and for some model-fallback prompts. Under `none`
and `read` forms are not offered, and one that arrives anyway is declined.

- **Each form field is one `question` event.** Answer it with
  `answer(requestId, { text })`.
  - Choices are numbered. Reply with a number or the choice's text, in any case.
  - A multi-select takes a comma-separated list.
  - Claude's "Other" box: a reply that is not one of the choices becomes your own
    answer.
  - An empty reply skips an optional field.
- **Declined forms.** Forms with number, boolean or other field types, more than 16
  fields or more than 32 choices, and requests to open a URL are declined. You see
  an informational `question` that starts with `declined:`; `answer()` on it
  returns `"cancelled"`. A reply that matches no choice (when there is no "Other"
  box, or the field is required) and an empty reply to a required field also
  decline the form, with a note.
- **No answer cancels.** An unanswered question after `approvalTimeoutMs`, a
  cancelled turn, the turn ending or the agent process dying cancels the whole form,
  and later fields are not asked. `answer()` on that question returns `"cancelled"`.
- **Question text comes from the agent.** Control characters are stripped, your
  secrets scrubbed, and it is capped at 4 KiB.

## The nax-agent ACP server

`nax-agent` is an ACP server on stdio. It runs nax-agent's native coding agent: tools run locally
under nax-agent's profiles and sandbox, and edits reach the editor as diffs.

```sh
npm install -g @nathapp/nax-agent @nathapp/nax-agent-acp
nax-agent --version
```

It reads `~/.nax/config.json`, the same file nax uses:
- `models.native.balanced` is the default model. `fast`, `balanced` and `powerful` are the models offered in the editor.
- `auth` controls where credentials come from.
- An optional `agentServer` block sets `defaultMode`, `bashApproval` and `sessionsDir`.
- `execution.compaction` (`enabled`, `compactAtPercent`, `keepRecentPercent`) is honoured, with the same meaning as in nax. Editor threads compact their history by default when it nears the model's context window, and a context overflow is compacted and retried once; set `{ "enabled": false }` to turn it off. A value nax would reject (for example `compactAtPercent` outside 50-99) is treated like any other invalid section: the server logs a warning to stderr and uses its built-in defaults. Changes need a restart.

Flags (`--model`, `--mode`, `--bash-approval`, `--config-dir`, `--sessions-dir`) and `NAX_AGENT_<OPTION>`
environment variables override the file. Sessions are stored under `~/.nax/.agent-server/sessions/`.

### Credentials

Log in once on a terminal. The credential lands in `~/.nax`, shared with `nax auth login`:

```sh
nax-agent login anthropic            # asks for a method; --method api-key|oauth to choose
```

A provider's environment variable (for example `ANTHROPIC_API_KEY`) also works when nothing is stored.

Before opening a session, the server checks for a credential for the session model's provider. A missing
one fails the request with `auth_required` before anything is billed, and so does a rejected one during a
turn. Editors that support terminal auth then offer "Log in to <provider>", which runs
`nax-agent login <provider>` in a terminal.

### Zed

In Zed's `settings.json` (`~/.config/zed/settings.json`; `zed: open settings` from the command palette):

```json
{
  "agent_servers": {
    "nax-agent": {
      "type": "custom",
      "command": "nax-agent",
      "args": ["acp"],
      "env": {}
    }
  }
}
```

Zed started from the Dock or Finder does not see your shell's `PATH`. If `node` comes from a version
manager such as nvm, `nax-agent` fails to start there (its script runs `#!/usr/bin/env node`). Use
absolute paths instead, from `which node` and the global install's `bin/nax-agent.js`:

```json
"command": "/Users/you/.nvm/versions/node/v22.22.2/bin/node",
"args": ["/path/to/node_modules/@nathapp/nax-agent-acp/bin/nax-agent.js", "acp"]
```

First run with an empty `~/.nax` (no model configured): the thread fails with `auth_required`, and Zed offers
"Log in to <provider>" for every provider that supports login. That runs `nax-agent login <provider>`; after
the credential is stored it lists the provider's catalog models and writes your pick as
`models.native.balanced` in `config.json` (in `--config-dir` / `NAX_AGENT_CONFIG_DIR` if set). The write is
atomic and keeps the file's mode (0600 for a new file; the credentials file is not touched). It re-serialises
`config.json` as 2-space JSON: every other key is kept, but any custom formatting is not. Without a terminal,
when `config.json` is malformed, or when it changed while you were picking, nothing is written and the command
prints the line to add.

Then retry in the editor. A server that started with no model re-reads `config.json` on the next new thread, so
no restart is needed. That retry re-reads only the model and tiers (`models.native`); changes to catalog
overrides, `auth` or `agentServer` need a restart. A model set with `--model` or
`"env": { "NAX_AGENT_MODEL": "<provider>/<model>" }` always wins over the file, and then login does not offer
one. If `config.json` cannot be used, the `auth_required` message says why.

Open the agent panel and start a "nax-agent" thread.
- **Modes:** the thread's mode picker (a session config option of category `mode`; `modes` and `session/set_mode` still work for other clients) switches between `ask` (default), which asks before each edit or command, `full`, which runs without asking, `read`, which is read-only, and `none`, which has no tools.
- **Model:** switch it from the thread's model picker; the conversation is kept.
- **Persistence:** threads are saved and can be reopened after a restart.

### acpx (headless)

Add an agent to `~/.acpx/config.json`:

```json
{ "agents": { "nax-agent": { "argv": ["nax-agent", "acp"] } } }
```

```sh
acpx nax-agent sessions new                              # once per directory: creates the session
acpx --approve-all nax-agent "add a test for parseCli"   # prompts the session
acpx nax-agent "now run it"                              # continues the same session
acpx nax-agent sessions                                  # list sessions
acpx nax-agent exec "what does this repo do"             # one-shot, no saved session
```

acpx refuses a prompt until `sessions new` has created a session for the directory. A missing credential
shows up at `sessions new` as an authentication-required error.

Questions from the agent need a client with form elicitation. A client without it (acpx) gets a notice,
and the agent is told to proceed on its best judgement.

### MCP servers

Clients can pass MCP servers with `session/new`, `session/load` and `session/resume`
(Zed passes its context servers). nax-agent connects them and offers their tools to the
model as `<server>__<tool>`.

- **Transports:** stdio, streamable HTTP and SSE. Only ACP-tunnelled servers are skipped with a notice for their
  transport; a server whose URL is invalid or not http(s), one with a duplicate name and one past the session
  limits are still skipped, each with its own notice.
- **Approval:** `ask` asks before every MCP tool call; `full` runs them without asking; `read` and `none` do not offer them
  (the servers stay connected, so switching back to `ask` or `full` brings the tools back).
- **Startup:** servers connect in parallel when the session opens, each within
  `--mcp-connect-timeout` seconds (default 30; `NAX_AGENT_MCP_CONNECT_TIMEOUT`,
  `agentServer.mcpConnectTimeoutSeconds`). A server that fails is skipped; the session
  opens anyway and a notice names it, with the end of its stderr.
- **Limits:** 20 servers and 200 MCP tools per session. Tool schemas must be JSON objects of
  type `object` within 32 KiB; a server whose schemas the model provider rejects can still
  fail turns, so remove it.
- **Not saved:** MCP servers are never written to the session files; a reopened session
  connects to the servers the client sends at that time. A server that exits mid-session is
  reported once; reopen the session to reconnect it.
- **Large results:** each call reads at most 1 MiB of result text.
- **Secrets:** values of env vars whose names contain `KEY`, `TOKEN`, `SECRET` or `PASSWORD`
  (any case), every HTTP header value and an HTTP URL's password and query values are scrubbed
  from notices and tool results. Values shorter than 8 characters are not scrubbed by value.

### Not supported yet

- No image or audio prompts.
- No logout or provider management over ACP. Use `nax auth list` / `nax auth rm`.
