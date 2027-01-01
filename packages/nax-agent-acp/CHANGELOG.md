# Changelog

All notable changes to `@nathapp/nax-agent-acp` are recorded here. Versions move in
step with `@nathapp/nax-agent`.

## [0.96.29] - 2027-01-01

- The server's native sessions follow `agent.native.gateway.fallback: "direct"` too. See `@nathapp/nax-agent`.
- In the server's native sessions, a sandboxed command refused a built-in credential path such as `~/.kube` gets a note
  naming that path. See `@nathapp/nax-agent`.

## [0.96.29-canary.6] - 2026-12-31

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.29-canary.5] - 2026-12-31

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.29-canary.4] - 2026-12-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.29-canary.3] - 2026-12-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.29-canary.2] - 2026-12-29

- In the server's native sessions, a sandboxed command refused a built-in credential path such as `~/.kube` gets a note
  naming that path. See `@nathapp/nax-agent`.

## [0.96.29-canary.1] - 2026-12-29

- The server's native sessions follow `agent.native.gateway.fallback: "direct"` too. See `@nathapp/nax-agent`.

## [0.96.28] - 2026-12-29

- With a gateway set, the server's native sessions send `openai-codex` requests to it too, unless `providers` is set
  without `openai-codex`. See `@nathapp/nax-agent`.

## [0.96.27] - 2026-12-28

- Sandboxed commands of the server's sessions can no longer write anywhere in `/tmp`: each session has a temp folder of
  its own, where `TMPDIR` points. See `@nathapp/nax-agent`.

## [0.96.26] - 2026-12-27

- On macOS, Claude's sandboxed commands cannot remove a write root or put a link in its place. A write root
  that does not exist yet is not created by a command, as on Linux.

## [0.96.25] - 2026-12-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.24] - 2026-12-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.23] - 2026-12-26

### Added

- The ACP server reads `agent.native.gateway` from `config.json`, with `config.local.json` applied
  over it, and sends provider requests through that gateway (#3245). Routed providers are not offered
  a terminal login.

### Changed

- When a gateway is configured but the config cannot be read or is not valid, the server refuses to
  start instead of falling back to direct provider requests. The same fault on a later reload is
  reported as a problem (#3245).

## [0.96.22] - 2026-12-26

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.21] - 2026-12-25

### Fixed

- A turn's output tokens no longer count thought tokens twice when the reported total already includes them (#3234).

## [0.96.20] - 2026-12-24

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.19] - 2026-12-24

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.18] - 2026-12-23

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.17] - 2026-12-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.16] - 2026-12-22

### Fixed

- The ACP permission broker re-asks a command that differs from the remembered one (#3205).
- The ACP backend writes policy files only into a directory the current user owns (#3206).

## [0.96.15] - 2026-12-21

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.14] - 2026-12-21

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.13] - 2026-12-21

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.12] - 2026-12-20

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.11] - 2026-12-18

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.10] - 2026-12-16

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.9] - 2026-12-15

### Changed

- The `npx` fallbacks used when an agent's ACP adapter is not installed locally now pin
  `@agentclientprotocol/codex-acp@~2.14.1` (was `~2.1.1`),
  `@agentclientprotocol/claude-agent-acp@~0.117.1` (was `~0.85.1`) and `pi-acp@0.0.36` (was
  `0.0.34`). The old Codex pin shipped a Codex that rejected newer models with
  `model_not_in_accessible_catalog` (#3173, #3174, #3175).

## [0.96.8] - 2026-12-12

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.7] - 2026-12-10

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.6] - 2026-12-10

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.5] - 2026-12-09

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.4] - 2026-12-09

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.3] - 2026-12-08

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.2] - 2026-12-08

### Added

- MCP servers a client sends with `type: "sse"` are connected over the 2024-11-05 HTTP+SSE
  transport instead of being skipped, with the same url checks and header handling as
  `type: "http"` (an invalid or non-http(s) url is still skipped with a notice, and an sse
  server's header values are scrubbed from that notice).
- `mcpCapabilities.sse` is advertised as `true` in the `initialize` response, alongside
  `http: true`.

## [0.96.1] - 2026-12-06

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.0] - 2026-12-05

- No changes in this package. Released in lockstep with the other nax packages.

## [0.95.5] - 2026-12-04

- No changes in this package. Released in lockstep with the other nax packages.

## [0.95.4] - 2026-12-03

- No changes in this package. Released in lockstep with the other nax packages.

## [0.95.3] - 2026-12-03

- No changes in this package. Released in lockstep with the other nax packages.

## [0.95.2] - 2026-12-03

- No changes in this package. Released in lockstep with the other nax packages.

## [0.95.1] - 2026-12-01

- No changes in this package. Released in lockstep with the other nax packages.

## [0.95.0] - 2026-12-01

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.9] - 2026-11-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.8] - 2026-11-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.7] - 2026-11-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.6] - 2026-11-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.5] - 2026-11-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.4] - 2026-11-29

### Fixed

- A close that lands while the launch env is being prepared no longer starts an agent process
  (#3082). A failed open waits for the killed process to exit before it rejects.
- Reconnect is single-flight. Callers that need a new process at the same moment share one
  reconnect, and it waits for the old process to exit first. Close waits for a reconnect that is
  still running, so the new process is shut down too.
- A choice form with more than one field, answered in plain text with no `answers`, falls back
  to asking one field at a time instead of being declined.

### Added

- Error code `ACP_FINAL_TRANSCRIPT_FAILED`. Close rejects with it when the final transcript cannot
  be saved, with the store's error in `context.cause`. Before, this failure was indistinguishable
  from a process failure.

## [0.94.3] - 2026-11-28

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.2] - 2026-11-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.1] - 2026-11-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.0] - 2026-11-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.93.0] - 2026-11-24

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.16] - 2026-11-23

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.15] - 2026-11-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.14] - 2026-11-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.13] - 2026-11-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.12] - 2026-11-21

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.11] - 2026-11-20

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.10] - 2026-11-20

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.9] - 2026-11-19

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.8] - 2026-11-19

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.7] - 2026-11-17

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.6] - 2026-11-16

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.5] - 2026-11-15

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.4] - 2026-11-15

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.3] - 2026-11-14

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.2] - 2026-11-14

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.1] - 2026-11-13

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.0] - 2026-11-11

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8] - 2026-11-10

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.7] - 2026-11-10

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.6] - 2026-11-09

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.5] - 2026-11-09

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.4] - 2026-11-05

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.3] - 2026-11-05

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.2] - 2026-11-04

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.1] - 2026-11-03

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7] - 2026-11-01

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.12] - 2026-11-01

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.11] - 2026-10-31

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.10] - 2026-10-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.9] - 2026-10-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.8] - 2026-10-29

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.7] - 2026-10-29

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.6] - 2026-10-28

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.5] - 2026-10-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.4] - 2026-10-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.3] - 2026-10-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.2] - 2026-10-26

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.1] - 2026-10-24

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.6] - 2026-10-24

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.5] - 2026-10-23

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.4] - 2026-10-23

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.3] - 2026-10-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.2] - 2026-10-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.1] - 2026-10-21

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.0] - 2026-10-20

- No changes in this package. Released in lockstep with the other nax packages.

## [0.90.4] - 2026-10-19

- No changes in this package. Released in lockstep with the other nax packages.

## [0.90.3] - 2026-10-19

- No changes in this package. Released in lockstep with the other nax packages.

## [0.90.2] - 2026-10-18

- Shell sandbox for opencode, Cursor and pi under `review` (nax#2589). With the new
  `shellSandbox` option and a session sandbox policy, every shell command those agents run
  is rewritten into `<runtime> <runner> -- <policy file> <command>` and allowed with
  `REVIEW_EXECUTE_REASON`, as for Claude. The rewrite happens through a nax-written pi
  extension that wraps `bash` at spawn, an opencode V2 plugin (opencode runs with
  `OPENCODE_DISABLE_PROJECT_CONFIG=1`, and nax carries the repo's `AGENTS.md` into its config
  dir), and a Cursor `preToolUse` hook under a nax-owned `HOME`, where nax also verifies the
  exact wrapper. `Bash` deny and ask rules still reject a matching command. An unavailable
  sandbox keeps the previous behaviour. Known limitations (documented in the permissions
  guide): extensions, plugins or hooks that run after nax's can rewrite a command, and only
  shell commands are sandboxed.
- Cursor under `review` runs in its `agent` mode when the caller has a `Bash` allow rule,
  instead of `ask`, whose prompt made the model refuse to try any shell command, so the
  operator's allowed commands never reached nax. Writes stay denied by the isolated
  `cli-config.json`, and nax still decides every shell request (nax#2592). In `agent` mode the
  model does try to write, so a repository `.cursor/cli.json` that allows writes (already a known,
  documented override) now lets them land.
- A turn that ends `end_turn` with no reply text, thought or tool call and no tokens now
  ends `errored` with `ACP_EMPTY_TURN`, instead of `completed` with an empty answer. pi-acp
  ends a turn this way when pi's model call fails at the provider (nax#2591).
- pi-acp's startup banner (`_meta.piAcp.startupInfo` on `session/new`) is no longer part of
  the first turn's output or text deltas (nax#2591).

## [0.90.1] - 2026-10-17

- No changes in this package. Released in lockstep with the other nax packages.

## [0.90.0] - 2026-10-17

- No changes in this package. Released in lockstep with the other nax packages.

## [0.89.0] - 2026-10-17

- No changes in this package. Released in lockstep with the other nax packages.

## [0.88.0] - 2026-10-16

- No changes in this package. Released in lockstep with the other nax packages.

## [0.88.0-canary.2] - 2026-10-15

- No changes in this package. Released in lockstep with the other nax packages.

## [0.88.0-canary.1] - 2026-10-13

- No changes in this package. Released in lockstep with the other nax packages.

## [0.87.1] - 2026-10-12

- No changes in this package. Released in lockstep with the other nax packages.

## [0.87.0] - 2026-10-11

- No changes in this package. Released in lockstep with the other nax packages.

## [0.86.0] - 2026-10-10

- No changes in this package. Released in lockstep with the other nax packages.

## [0.85.1] - 2026-10-10

### Added

- The server honours `execution.compaction` from `~/.nax/config.json` and passes it to the native backend. An invalid value is handled like any other invalid section of the file: one warning on stderr and the built-in defaults (#2427).

### Changed

- Behaviour change, from `@nathapp/nax-agent`: editor threads now compact their history by default (see its changelog), so a long thread no longer ends `errored` at the context window. Each compaction adds one billed summary call. Set `execution.compaction.enabled` to `false` in `config.json` for the old behaviour (#2427).

## [0.85.0] - 2026-10-09

### Added

- The mode is a session config option (category `mode`), so editors that render config options show a mode picker; `modes` and `session/set_mode` still work (#2422).
- Login-first onboarding (#2414): with no model configured, `initialize` advertises terminal login for every loginable provider and `session/new` returns `auth_required`. `nax-agent login <provider>` then offers to write `models.native.balanced` into `config.json` from the provider's catalog models. A server with no model re-reads `config.json` on `session/new`, so the retry needs no restart.

### Changed

- The notice that MCP tools are off in `read` and `none` mode, also sent when the mode is switched, reads as one sentence when the client has no notice support (#2422).

## [0.84.0] - 2026-10-09

- Versioning: released in lockstep with `@nathapp/nax`, `@nathapp/nax-ai` and the other agent package at one shared version, starting at 0.84.0 (previously 0.3.x).

### Added

- `nax-agent` binary and the `./server` entry (`main`, `runCli`): an ACP server on stdio over nax-agent's native agent. It reads `~/.nax` (models, auth, optional `agentServer` block) and logs to stderr only (S5-0).
- Streamed text, thinking, tool calls with diffs, usage and compaction updates; transcript replay (S5-1).
- `session/new`, `session/prompt`, `session/cancel`; permission requests with per-session always-allow (keyed on command and subcommand); questions via form elicitation, or a canned answer for clients without it (S5-2).
- File-backed sessions: `session/load` (with replay), `resume`, `list`, `close`, `delete`, `set_mode`, `set_config_option` (model, bash approval). A model switch keeps the conversation (S5-3).
- `nax-agent login <provider>`, terminal `authMethods` for clients that declare `auth.terminal`, `authenticate`, and `auth_required` for missing or rejected credentials, checked before a session opens (S5-4).

### Changed

- A model the agent does not offer verbatim still fails the open with `AGENT_SESSION_CAPABILITY_UNSUPPORTED`; the error now lists the model ids the agent does offer (message and `context.offered`, at most 50, cleaned like other agent text).

## [0.3.1] - 2026-10-07

### Added

- A rate-limited prompt (structured `data.errorKind: "rate_limit"`, as Claude's adapter sends) is `AGENT_SESSION_RATE_LIMITED`, classified from structured error data only. Needs `@nathapp/nax-agent` 0.3.1.
- `effort` option: sets the agent's reasoning effort after the model; skipped with a warning when not offered.
- `onProcess` option (`AcpProcessHooks`): `spawned(pid)` and `exited(pid)` for every agent process, including after a reconnect.
- `tool_result` events carry `resultBytes`: the UTF-8 byte length of the full result before the preview cap (0 for a call the turn never answered).
- `isAgentLaunchable` and `launchCandidateKind`: whether a registered agent's launcher resolves on PATH, and whether only the npx fallback does.
- The agent's heartbeats on a running tool surface as `tool_progress` turn events, at most one per call per 30 s; they are not session events.

### Fixed

- An errored or cancelled turn's `turn_end` carries the usage, cost and `costSource` the turn had already reported, instead of zero (#2367). A cancelled turn whose agent answers within the grace period emits its `usage` event before `turn_end`. A turn that ends with no prompt response (killed after the grace, agent gone, or a JSON-RPC error) reports cost 0 with `costSource: "unpriced"`; any reading it saw is billed to the next priced turn. Needs `@nathapp/nax-agent` 0.3.1.
- Session instructions are no longer lost when the agent dies before it has the prompt. They count as delivered on the first turn-content update or the prompt's response; otherwise the next prompt, after the reconnect, carries them again (#2364).
- Profiles `none` and `read` on Claude no longer use plan mode, which wrote its plan file under `~/.claude/plans/` without a permission request. They run in `default` mode with `Write`, `Edit`, `MultiEdit`, `NotebookEdit` and `EnterPlanMode` removed, and load no Claude settings files, so settings allow rules, hooks and MCP servers cannot act outside the profile. Embedder tools no longer carry `readOnlyHint`. Resuming a 0.3.0 `none`/`read` session may rebuild Claude's agent session (#2366).

## [0.3.0] - 2026-10-06

- Package scaffold: `./client` and `./server` entries, build, gates and release wiring.
- `acpBackend()` on `./client` (S4-2): launches the agent as a process-group leader,
  initializes over `@agentclientprotocol/sdk`, checks capabilities, opens the session,
  applies the profile's mode and the model, and runs text-only `full` turns with
  cancel, crash and close handling. Exports `ACP_STOP_CODES` and the `AcpStopCode`,
  `AcpAgentName`, `AcpAgentSpec` and `AcpBackendOptions` types.
- Profiles `none`, `read`, `ask` and `full` on `acpBackend()` (S4-3). The agent's
  mode is set by profile, and each `session/request_permission` is decided by profile:
  rejected under `none`/`read`, put to the caller through `approval_requested` and
  `answer()` under `ask`, allowed under `full`. Only one-time options are chosen.
  Auto-decisions are recorded with `decidedBy: "profile"`. Agent text in approval
  events is stripped, redacted and capped; oversized or unmaskable text is withheld.
  Pending approvals settle `cancelled` when the turn is cancelled, ends or loses its
  agent process, and a request after `cancel()` is never allowed. Out-of-turn,
  foreign-session and over-cap (16 concurrent) requests are rejected locally.
- Embedder tools on `acpBackend()` (S4-4). A per-session MCP server on `127.0.0.1`
  (ephemeral port, path `/mcp`) serves the session's tools to the agent: bearer
  token compared in constant time, `Host` and `Origin` checks, a 1 MiB body cap,
  at most 8 concurrent calls, no CORS. Claude's adapter pre-approves each tool with
  an exact `mcp__nax__<tool>` rule, so the tool's own `approval` is its only gate.
  Calls run only during a turn, under the turn's signal, and are abandoned when it
  stops. The token is redacted everywhere and never stored; the server stops on
  close. Agents without HTTP MCP or pre-approval refuse tools after `initialize`.
- Turn events, usage and questions on `acpBackend()` (S4-5). Agent thoughts become
  `thinking_delta`. Tool calls become `tool_call` / `tool_result`: sent when the
  call is used, one result per call, calls still running at turn end closed as not
  answered. Each turn ends with one `usage` event with the agent's per-turn tokens
  and the turn's share of its cumulative reported cost (`costSource: "reported"`,
  else `"unpriced"`). Session secret values, the tool host's token included, are
  scrubbed from agent text, thinking and `turn_end.output`, also when split across
  chunks. Form elicitations become `question` events under `ask` and `full`, one per
  field (single- and multi-select, free text, Claude's "Other" box); other forms are
  declined, and an unanswered or abandoned form is cancelled. Needs nax-agent's
  `askQuestion(text, { signal })`.
- Resume and reconnect on `acpBackend()` (S4-6). `resumeAgentSession` restores the
  agent's own session in a new process with `session/resume`, else `session/load`,
  never as a fresh session. The stored record is checked before anything starts:
  backend, agent, session id and directory. A lost session is
  `AGENT_SESSION_NOT_FOUND`, and a different restored session is
  `AGENT_SESSION_TURN_FAILED` (`detail: "identity"`). A `session/load` replay never
  reaches the caller. The mode and model are re-applied, and the tool host restarts
  with a new token. After a crash or kill, the next turn reconnects once the same
  way; otherwise later turns end `AGENT_SESSION_CLOSED`. The cost baseline is saved
  in the transcript (`acp.costUsd`), so the first turn after a resume costs only its
  own share. `AgentSession.backend.capabilities.restoredWith` reports `"resume"` or
  `"load"`.
- Packed-tarball smoke of both packages on Node 22 and 24, and the S4 acceptance
  procedure with its live Claude and initialize-only fixtures (`RELEASING.md`).
- Embedder tools are listed with the MCP annotation `readOnlyHint: true` (#2365).
  Claude's plan mode, used by the `none` and `read` profiles, asked before any MCP
  tool not marked read-only, ahead of the `mcp__nax__<tool>` pre-approval, so the
  profile then denied the session's own tools.
- Under `none` and `read`, Claude sessions disallow `ExitPlanMode` (#2365). Asked
  to change something, Claude asked to leave plan mode, the profile refused, and the
  adapter turned that refusal into an interrupt, so the turn ended
  `ACP_STOP_CANCELLED`. The `_meta` is now sent even when the session has no tools.
