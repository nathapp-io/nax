# SPEC: MCP and untrusted input hardening (2026-12-21 review, F2)

## Summary

Fix the HIGH finding H1 and the six MEDIUM findings M8, M9, M10, M16, M22 and M23 of the 2026-12-21 whole-repo
review. They share one theme: input nax does not control (a fetched web page, an MCP server and its OAuth store, a
committed PR template, a shared temp directory, LLM-authored text) is trusted where it should not be. After this
feature, `htmlToText` converts a hostile page in linear time. The MCP lock pins each tool's description and each
server's instructions, not only the input schema. The MCP OAuth store serialises its writes and never replaces a file
it could not read. A url (http/sse) MCP connection whose session is lost is evicted and reconnected. The PR template is
read only from a regular file inside the repository, with secrets redacted. The ACP backend writes its policy files
only into a directory the current user owns. Run-start, story-start and run-end console output strips terminal
control sequences from every model-, PRD-, repo- or server-authored value it interpolates.

## Motivation

The review (`projects/nax/docs/20261221-review-nax-whole-repo.md` in the maintainer workspace) found these gaps, each
confirmed by an adversarial verifier. Every one was re-verified at `357bf1388`:

- H1: `readTag` (`packages/nax-agent/src/web/html-text.ts:402`) scans to the end of the input when no unquoted `>`
  follows a `<`, and `nextTag` (`:250`) and `renderInto` (`:378`) call it again for the next `<`. `htmlToText` runs
  about sixteen such walks per page (`dropRawText`, a `dropPaired` and a `dropLoneTags` walk per dropped element
  name, and `renderInto`). Measured at HEAD: `"<a '"` x2500 (10 KB) 1.0 s; `"<a "` x5000 (15 KB) 3.5 s;
  `"<title x"` x20000 (160 KB) 127 s. The walk is synchronous, so the fetch deadline and abort signal cannot fire, and
  the default `maxBytes` is 200,000. A page with many unclosed `<title>` or `<pre>` elements is also quadratic
  (`"<title>x"` x20000, 160 KB: 1.3 s, roughly x4 per doubling), through the lazy `TITLE_ELEMENT` / `PRE_ELEMENT`
  patterns (`:64`, `:67`). The `href` lookup is quadratic too: `ATTRIBUTE` (`:101`), run by `attributeValue`
  (`:442`) over an `<a>` tag's attribute text, restarts inside a run of name characters with no `=`
  (`"<a " + "a".repeat(100000) + ">"`: 5.1 s; about 20 s at 200 KB).
- M8: `schemaHash` (`packages/nax-agent/src/mcp/lock.ts:36-41`) hashes only `inputSchema`, truncated to 16 hex
  characters, and `applyLock` (`:101-116`) compares only that. A locked server can later return the same schema with a
  changed `description`, or changed `initialize` instructions (`provider.ts:94-98`), carrying prompt-injection text;
  both reach the model without the re-lock gate firing.
- M9: `writeMcpOAuthEntry` and `deleteMcpOAuthEntry` (`packages/nax/src/mcp/oauth-store.ts:91-116`) read the whole
  store, change one entry and write it back with no lock, and `readServers` (`:119-122`) reads a read error, bad JSON or
  another version as `{}`. Two refreshes of different servers (one process or two) lose one rotated refresh token, and
  a transient read failure followed by a write replaces every other server's session.
- M10: `trackLife` (`packages/nax-agent/src/mcp/connect.ts:86-95`) reports a close only for `stdio`, and the pool's
  `call` (`pool.ts:514-567`) evicts and retries only a connection that reported a close. After a remote restart (the
  server answers HTTP 404 for an unknown session id) every later call on that `(server, workdir)` fails for the rest of
  the run while the dead connection stays cached.
- M16: `findPrTemplate` (`packages/nax/src/forge/template.ts:25-36`) reads the template through `deps.readText`, which
  follows symlinks, and `buildBody` (`plugins/builtin/auto-pr/pr-body.ts:121`) embeds it unredacted. An agent that
  commits `.github/PULL_REQUEST_TEMPLATE.md` as a symlink to a file its sandbox denies makes nax (unsandboxed) publish
  that file in the PR body.
- M22: `DEFAULT_STATE_DIR` (`packages/nax-agent-acp/src/client/options.ts:26`) is `join(tmpdir(), "nax-agent-acp")`,
  and `writeAtomic` (`client/policy-files.ts:60`) neither checks the owner nor narrows the mode of an existing
  directory. nax's chat ACP sessions pass no `stateDir` (`packages/nax/src/chat/acp/acp-session-options.ts:68`,
  `acp-subagent-session.ts:107`, `acp-probe.ts:16`). On a multi-user Linux host another user can pre-create
  `/tmp/nax-agent-acp` and replace the pi wrapper script nax later executes.
- M23: `formatAdvisorySummary` (`packages/nax/src/log-format/summary.ts:160-171`) prints reviewer `issue` text and
  `storyId`/`file`/`category` raw; `formatWorkflowSummary` (`log-format/workflow-summary.ts`) prints story ids, gate
  names, verdict models, publish reasons and url, and the flagged hint raw; `formatRunStart`
  (`log-format/formatter.ts:131-148`) prints `feature`, `runId`, `workdir` raw; `buildDefaultMeta` (`:385-413`) prints
  `agentName`, `model`, `status` and `action` raw; the story-start lines (`storyStartFields`, `:160-200`) print
  `agent`, `model`, `complexity` and `modelTier` raw; `formatRunSummary` (`summary.ts:86-88`) prints the
  `authRelogins` hints raw. A prompt-injected reviewer message carrying ESC/OSC sequences reaches the operator's
  terminal. `formatter.ts` already applies `stripControlChars` to some fields (SEC-09); `summary.ts` and
  `workflow-summary.ts` apply it nowhere.

## Design

The repo is a Bun-workspace monorepo; each story has one `Workdir`. User rulings (2026-12-21): the lock pins
description and server instructions under a new lock version 2, and an existing version-1 lock withholds every tool
until `nax mcp lock` is re-run (fail closed). The ACP library default moves to a per-user temp directory with an owner
check. LOW findings are not in this feature.

### Integration

Symbols this feature only reads:

- `stripControlChars(input: string): string` (`packages/nax-agent/src/internal/strip-control-chars.ts:60`), exported
  through `@nathapp/nax-agent/internal`. It removes CSI/OSC/C1 sequences and every control character except tab,
  newline and carriage return.
- `redactSecrets` (`@/logger` in nax; `packages/nax-agent/src/internal/redact.ts:172`).
- `withPathFileLock<T>(targetPath: string, operation: () => Promise<T>, options?: PathFileLockOptions): Promise<T>`
  (`packages/nax-agent/src/internal/path-file-lock.ts:27`), exported through `@nathapp/nax-agent/internal`; it locks
  `<targetPath>.lock` and is already used by `src/metrics/tracker.ts` and `src/advisor/ledger.ts`.
- `globalConfigDir()` (`packages/nax/src/config/paths/index.ts:61`).
- `MCP_MAX_RECONNECTS = 3` (`packages/nax-agent/src/mcp/pool.ts:52`) and the pool's `evict(...)` (`:286`), which
  counts a disconnect against the key's budget, deletes or pins the entry and records a `disconnected` event.
- `McpPool.instructions?(serverId, workdir): Promise<string | undefined>` (`pool.ts:70`).
- `createMcpPool` options `connectServer?: typeof connectMcpServer` (`pool.ts:226`), the seam the pool tests use to
  hand the pool fake connections.
- `backendUnavailable(...)` in `packages/nax-agent-acp/src/client/` (the error every policy-file write failure throws).

Symbols this feature changes. Each **Baseline** only locates the code; the **Target** is the interface to implement.

- `htmlToText(html: string, baseUrl: string): HtmlText` (`html-text.ts:147`). Baseline: signature unchanged; internal
  walks are quadratic on unterminated tags. Target: same signature and same output for every input the existing tests
  cover; the tag-end search, the title/pre extraction and the `href` attribute lookup do total work linear in the
  input length (the attribute lookup, for example, as a hand-written name scan or a pattern that cannot restart
  inside a name run). (Nested-anchor
  output assembly in `closeAnchor`, `:470-475`, stays as it is; it is about 650 ms at the 200 KB cap and is out of
  scope.)
- `McpLockFile` (`packages/nax-agent/src/mcp/lock.ts:12`). Baseline: `{ version: 1; servers; readOnly? }`. Target:
  `{ readonly version: 2; readonly servers: Record<string, Record<string, string>>; readonly instructions?:
  Record<string, string>; readonly readOnly?: Record<string, string[]> }`, where `servers[id][tool]` is a
  `toolHash` and `instructions[id]` is an `instructionsHash`.
- New in `lock.ts`, exported from `./mcp` (`src/mcp/index.ts`): `toolHash(tool: { readonly inputSchema: unknown;
  readonly description: string }): string`, the full 64-hex sha256 of the key-sorted JSON of
  `{ description, inputSchema }`; `instructionsHash(text: string): string`, the full 64-hex sha256 of the text;
  `MCP_LOCK_VERSION = 2`.
- `readMcpLockAt(path: string): Promise<McpLockFile | undefined>` (`lock.ts`). Baseline: a parsed file whose
  `version` is not 1 reads as `undefined` silently. Target: a parsed object whose `version` is not 2 still reads as
  `undefined`, and logs one `warn` on stage `mcp` naming the path and the version found, so a person upgrading sees
  why every tool is withheld.
- `parseMcpLock(raw: unknown): McpLockFile | undefined`. Baseline: accepts only version 1. Target: accepts only
  version 2; a malformed `instructions` value (not wholly `Record<string, string>`) is dropped, which reads as "no
  server instructions pinned".
- `applyLock(locked, discovered)`. Baseline: compares `schemaHash(tool.inputSchema)`. Target: compares
  `toolHash(tool)`; `WithheldTool.schemaHash` carries the `toolHash` (the pin a lock would need), and its doc comment is updated to say so. The field and the
  reason literals `"absent-from-lock"` / `"schema-changed"` keep their names.
- The `ToolProvider.instructions(workdir)` closure built by the MCP provider (`provider.ts:94-98`). Baseline: server
  text plus configured text. Target: the server's text is included only when the lock pins
  `instructionsHash(serverText)` for that server; the operator-configured `server.instructions` text is always
  included. The closure reads the lock only when the pool returned non-empty server text, so a server with no
  instructions never consults the lock and `tools()`'s own lock read keeps its current order. A lock read that
  rejects inside the closure drops the server text (configured text kept), logs the same one warn per server, and
  is not remembered, so the next call reads again.
- The re-export list in `packages/nax/src/mcp/lock.ts:29-37`. Target: also re-exports `toolHash`,
  `instructionsHash` and `MCP_LOCK_VERSION`, so `src/cli/mcp.ts` imports them through `@/mcp`.
- `writeMcpLockAt(path, lock)` (`packages/nax/src/mcp/lock.ts`, near `:143-161`). Baseline: writes `version: 1`.
  Target: writes `version: 2`, `servers`, `instructions` (key-sorted, omitted when empty) and `readOnly`.
- `lockOneServer` and `LockContribution` (`packages/nax/src/cli/mcp.ts:104-131`). Baseline: pins
  `schemaHash(tool.inputSchema)`; `LockContribution` is `{ tools?, readOnly? }`. Target: pins `toolHash(tool)`, and
  `instructionsHash(text)` when `pool.instructions(serverId, workdir)` returns non-empty text; `LockContribution`
  gains `instructions?: string`; the sign-in refusal branch carries the previous lock's `servers[serverId]` and
  `instructions[serverId]`. `runMcpLockCommand` assembles the `instructions` map from the contributions.
  `carryReadOnlyGrants` is unchanged: a previous version-1 lock reads as `undefined`, so no grant is carried from it.
- `callTool` in `packages/nax-agent/src/mcp/connect.ts` (catch at `:398-400`). Baseline: rethrows
  `new McpCallError(\`MCP call ${name} failed: ...\`)` with no context, so an HTTP status is lost. Target: the
  `McpCallError` context carries `cause: error` and, when the caught error has a numeric `status` property (the
  SDK's `SdkHttpError` exposes it as a getter), `status` with that number.
- `trackLife(client, kind)` (`connect.ts:86`). Baseline: reports an unasked close only for `stdio`. Target: also
  reports an unasked close of a url (`http` or `sse`) connection, once, with the reason
  `"the server connection closed"`; a close after `close()` was called is still not reported.
- The pool (`pool.ts`): `Entry` (`:117-125`) carries the open token it was created with; `call` (`:514`) treats a
  first-attempt rejection on a url server (`opts.servers[serverId].url !== undefined`) whose `McpCallError` context
  `status` is `404` as a reported close: it calls `evict` with that entry's token and reason
  `"HTTP 404: session lost"`, then follows the existing reported-close path (re-send only a replay-safe call). The
  token check in `evict` makes a late 404 from an already-replaced connection a no-op. `pool.ts` is at the 600-line
  source cap (`check:file-sizes`, empty baseline), so the per-attempt helpers (`unavailableForHop`,
  `rejectionResult`, `attemptOf`) and the new 404 classifier move to a new
  `packages/nax-agent/src/mcp/pool-attempt.ts`, and `call()` stays under the cognitive-complexity limit.
- `writeMcpOAuthEntry`, `deleteMcpOAuthEntry` (`oauth-store.ts:91`, `:110`). Target: each runs its read-modify-write
  inside `withPathFileLock(join(realOrRaw(globalConfigDir()), MCP_CREDENTIALS_FILENAME))`, creating the directory
  first; inside the lock the store is read from that same real path. Only a missing file reads as an empty store;
  a read error, unparseable JSON, a non-object document or a `version` other than 1 throws
  `NaxError` code `MCP_OAUTH_STORE_UNREADABLE` with context `{ stage: "mcp", path }`, plus `cause` for an I/O error
  only (a JSON parse error's message can quote the file, which holds tokens, so its context carries only the error
  `name`); the message names the path, says to remove the file, and quotes no file content. A delete first checks
  whether the store file exists and returns `false` without creating the directory or the lock file when it does
  not. `readMcpOAuthEntry` (`:76`) keeps reading every
  failure as "no entry" (a connect must never fail on the store).
- `runMcpLogoutCommand` (`packages/nax/src/cli/mcp-login.ts:144`). Target: when `deleteMcpOAuthEntry` throws
  `MCP_OAUTH_STORE_UNREADABLE`, it prints that error's message with `console.error`, sets `process.exitCode = 1`, and does
  not throw.
- `findPrTemplate(workdir, forge, deps): Promise<string | null>` (`template.ts:34`). Baseline: returns the first
  candidate `deps.readText` finds. Target: a candidate is read only when `lstat` of the candidate path reports a
  regular file (not a symlink, directory, FIFO or device) and the realpath of the candidate lies inside the
  realpath of `workdir` (`realOrRaw` and `isInside` from `@nathapp/nax-agent/internal`, `realpath.ts:93-109`);
  otherwise the next candidate is tried. The returned content is passed through `redactSecrets`. The `lstat`
  goes through a new module-level seam `_templateDeps = { lstat }` in `template.ts`, so tests that fake
  `deps.readText` over in-memory paths inject it; containment uses `isInside(workdir, candidate)` unmodified (it
  resolves real paths itself, and is lexical for paths that do not exist).
- `DEFAULT_STATE_DIR` (`options.ts:26`). Target: `join(tmpdir(), \`nax-agent-acp-${uid}\`)` where `uid` is
  `process.getuid()`, or `join(tmpdir(), "nax-agent-acp")` on a platform without `process.getuid`.
- `PolicyFileDeps` / `_policyFilesDeps` (`policy-files.ts:21-28`). Baseline: `{ mkdir, writeFile, chmod, rename }`.
  Target: `mkdir(path, options: { readonly recursive: boolean; readonly mode: number })` (widened for the
  non-recursive leaf create), and also
  `lstat(path): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean; uid: number; mode: number }>`.
- New in `policy-files.ts`: `ensureOwnedStateDir(stateDir: string): Promise<void>`. It creates the parent
  recursively, then `stateDir` non-recursively at mode `0o700` (an `EEXIST` is not an error; any other `mkdir` failure throws the backend-unavailable error naming `stateDir`
  without calling `lstat`), then `lstat`s
  `stateDir` and throws the backend-unavailable error naming `stateDir` unless it is a directory, not a symbolic
  link, and (where `process.getuid` exists) its `uid` equals `process.getuid()` and `(mode & 0o022) === 0`. The
  message says the directory can be removed or another `stateDir` passed. Checking after creation closes the
  window where another user creates the directory between a check and a `mkdir`.
- `writeStateFile`, `writeCursorPolicy` (`policy-files.ts:76`, `:88`). Target: each calls
  `ensureOwnedStateDir(stateDir)` before writing; a later write failure still names the policy file path, as today.
  Nothing is checked on a path that writes no file.
- `withFloors` (`shell-sandbox.ts:69`, module-private, reached through `acpBackend` open with a shell sandbox via
  `backend.ts:224`, before any spawn). Target: calls `ensureOwnedStateDir(stateDir)` in place of its own `mkdir`, outside its
  existing try/catch so the owner-check message reaches the caller unchanged; the `realpath` stays inside that
  try/catch. The `mkdir` member of `_shellSandboxDeps` is removed.
- `acpStateDir()` (`packages/nax/src/agents/acp/open-context.ts:61`, module-private). Target: moved to
  `packages/nax/src/config/paths/index.ts` and exported as `acpStateDir(): string` returning
  `join(globalConfigDir(), "acp")`; `open-context.ts` and the three chat ACP call sites use it. The `RESERVED_PROJECT_NAMES` comment
  (`config/paths/index.ts:86`) that points at `open-context.ts (acpStateDir)` is updated.
- `storyStartFields`, `formatRunStart`, `buildDefaultMeta` (`log-format/formatter.ts`), `formatAdvisorySummary`
  and `formatRunSummary` (`summary.ts`) and `formatWorkflowSummary` (`workflow-summary.ts`). Target: every
  interpolated string field named in Motivation M23 passes through `stripControlChars` (imported from
  `@nathapp/nax-agent/internal`, as `formatter.ts` does); nax-authored literals (role names, outcome enums) are
  not stripped.

### Approach

- H1 (non-normative): a correct linear approach memoises the tag-end search by `(position, quote state)`. For one input
  string, `end(p, q)` (the index of the closing `>` when scanning from `p` in quote state `q`, or none) depends only on
  the suffix, so a table of the three quote states (`""`, `'`, `"`) filled lazily or right-to-left makes every
  `readTag` call on that string O(1) amortised. Each walk (`dropRawText`, `dropPaired`, `dropLoneTags`, `renderInto`)
  works on its own string, so the table is per string. A capped scan length is not acceptable: a legitimate tag with a
  100 KB `src="data:..."` attribute must still be read as a tag. The `TITLE_ELEMENT` and `PRE_ELEMENT` searches are
  replaced by a walk that finds each closing tag at most once.
- M8: version 2 makes every version-1 lock read as "no lock" (`parseMcpLock` returns `undefined`), which withholds
  every tool, logs the version warn and the existing refresh hint `nax mcp lock`. Old nax builds read a version-2 lock
  as no lock as well, which also fails closed. Read-only grants are re-vouched after the re-lock: none carries over
  from a version-1 lock.
- M9: the write path reads the store inside `withPathFileLock(<real store path>)`. Only "no file" reads as an empty
  store there; any other failure throws `MCP_OAUTH_STORE_UNREADABLE`, and nothing is written. The directory is
  created before the lock is taken, because the lock file lives beside the store. A lock that cannot be taken within
  `withPathFileLock`'s timeout rejects with that helper's own error, unchanged.
- M10: an HTTP 404 answer means the server no longer knows the session id (MCP streamable-HTTP transport). The SDK
  (`@modelcontextprotocol/client` 2.4.0) rejects such a call with an `SdkHttpError` whose `status` getter returns
  `404` (`dist/src-CeKsbNLO.mjs:406-421`); it does not fire `onclose` for it. `callTool` keeps that status in the
  `McpCallError` context, and the pool reads it from there.
- M16: the agent session is over before auto-pr runs, so the window between the regular-file check and the read is
  accepted (Out of Scope).
- M22: the owner check is on the state directory itself, after creating it (see `ensureOwnedStateDir`). Its parent may be a sticky shared directory such as `/tmp`;
  the sticky bit stops other users from renaming or replacing a directory they do not own, so the leaf check is
  enough.

### Failure Handling

| Situation | Behaviour | Story |
|:---|:---|:---|
| `htmlToText` input with tens of thousands of unterminated `<` | Each unterminated `<` is text; the call returns in linear time | US-001 |
| A version-1 or malformed lock file | No lock: every tool withheld, refresh hint logged (fail closed) | US-002 |
| Server instructions not pinned or changed since the lock | Server text dropped, configured text kept, one warn per server | US-002 |
| Lock read rejects inside `instructions()` | Server text dropped, configured text kept, read retried on the next call | US-002 |
| A lock file whose `version` is not 2 | One warn naming the path and version; read as no lock | US-002 |
| `nax mcp lock` over a version-1 lock | Writes version 2; carries no `readOnly` grant from the version-1 file | US-003 |
| OAuth store unreadable, unparseable or another version on write/delete | Throw `MCP_OAUTH_STORE_UNREADABLE`, write nothing | US-005 |
| `nax mcp logout` over such a store | Print the error message naming the path, exit code 1, no stack | US-005 |
| A connect-mode refresh whose store write throws | The refresh fails as `McpAuthRequiredError` (existing handling in `refreshStoredSession`) | US-005 |
| OAuth store unreadable on connect | Read as "no entry" (unchanged) | US-005 |
| url MCP call rejected with HTTP 404, or the url transport closed unasked | Evict (reason `HTTP 404: session lost` or `the server connection closed`) and reconnect within `MCP_MAX_RECONNECTS`; re-send only a replay-safe call | US-004 |
| PR template is a symlink, a directory, a FIFO, or resolves outside the repo | Candidate skipped; next candidate or no template | US-006 |
| ACP state directory owned by another user, writable by group/other, or a symlink | Open refused with the backend-unavailable error naming the directory; nothing written | US-007 |

## Out of Scope

- US-001 only: `htmlToText`'s output for well-formed pages is not changed; no new element handling is added.
- US-002 only: the `WithheldTool.schemaHash` field and the `"schema-changed"` reason are not renamed, because both are part of the published `./mcp` surface; `schemaHash` itself stays exported and unchanged.
- US-002 only: a lock pins server instructions per server id, not per workdir; a server whose instructions differ by workdir has them withheld in the workdirs that do not match.
- US-002 only: no automatic migration of version-1 locks at run time; a person re-runs `nax mcp lock`.
- US-002 only: a tool's `outputSchema` and `title` are not pinned; the model is not shown them.
- US-003 only: `nax mcp lock` does not print a diff of changed descriptions or instructions.
- US-003 only: read-only grants in a version-1 lock are not carried into the version-2 lock; a person re-vouches them.
- Manual follow-up after merge, not a story (a run cannot write under `.nax/`): re-run `nax mcp lock` for this repo's committed `.nax/mcp-lock.json`, which is version 1.
- Documentation that describes the lock as name plus input-schema hash (`docs/guides/mcp-and-interception.md`, `packages/nax/README.md`, `packages/nax-agent/README.md`) is refreshed in a later docs change, not in this feature.
- US-004 only: a stdio connection's close handling is unchanged.
- US-004 only: an HTTP error other than 404 (401 handled by the auth hook, 5xx, network errors on an open session) keeps today's answer with no eviction.
- US-005 only: a corrupt or newer-version store is not repaired or backed up; the error names the path and says to remove the file.
- US-005 only: `nax mcp login` does not check the store before opening the browser; over a corrupt store it fails at its final write with the same error.
- US-005 only: no new test for the connect-mode refresh path; `refreshStoredSession` already maps every refresh failure, including a store write that throws, to `McpAuthRequiredError`.
- US-005 only: two refreshes of the same server racing in different processes may each spend the refresh token; the lock prevents only the lost write, not the double spend.
- US-006 only: the multi-template directory `.github/PULL_REQUEST_TEMPLATE/` stays unsupported.
- US-006 only: the window between the regular-file check and the read is accepted, because the agent session is closed before auto-pr runs; no file-descriptor based read is added.
- US-006 only: a hard link to a file outside the repository and a very large template are not handled specially.
- US-007 only: Windows (no `process.getuid`) gets no owner check.
- US-007 only: ancestor directories of the state directory are not checked.
- US-007 only: a foreign pre-created `<tmpdir>/nax-agent-acp-<uid>` is refused permanently until removed; that is a denial of service for that user, not code execution.
- US-009 only: carriage return and newline are kept by `stripControlChars`; a reviewer message can still start a new line in the summary.
- US-009 only: JSON-mode output (`formatAdvisorySummary` with `mode: "json"`) is not stripped; it is a machine format and `JSON.stringify` escapes control characters.
- US-009 only: nax-authored values (role names, the publish outcome enum, TDD session role) are not stripped.
- The other review findings (F1 M1-M7, F3 M13-M18, F4 M11/M12/M19-M21) and all LOW findings are handled by other features.

## Stories

Nine stories, one `Workdir` each. The user bundled H1, M8, M9, M10, M16, M22 and M23 as one feature (a hardening
bundle, ruled 2026-12-21). M8 and M22 each span two packages, so each has a library story and a nax story.

### US-001: htmlToText converts a hostile page in linear time

Workdir: packages/nax-agent. No dependencies.

Fix review H1 in `packages/nax-agent/src/web/html-text.ts`: the tag-end search, the title/pre extraction and the
`href` attribute lookup do linear total work, with unchanged output for well-formed pages.

### US-002: The MCP lock pins tool descriptions and server instructions

Workdir: packages/nax-agent. No dependencies.

Fix review M8 in `packages/nax-agent/src/mcp/lock.ts` and `provider.ts`: lock version 2, `toolHash`,
`instructionsHash`, and server instructions admitted only when pinned.

### US-003: `nax mcp lock` writes a version-2 lock

Workdir: packages/nax. Depends on US-002.

Fix review M8 on the nax side: `writeMcpLockAt` and `lockOneServer` write version 2 with tool and instruction hashes,
and nax's tests move to version-2 fixtures.

### US-004: A url MCP connection whose session is lost is reconnected

Workdir: packages/nax-agent. No dependencies.

Fix review M10 in `connect.ts` and `pool.ts`: a 404 answer or an unasked transport close on a url connection evicts it
within the reconnect budget.

### US-005: The MCP OAuth store serialises writes and never replaces an unreadable file

Workdir: packages/nax. No dependencies.

Fix review M9 in `packages/nax/src/mcp/oauth-store.ts`.

### US-006: The PR template is read only from a regular file inside the repository, redacted

Workdir: packages/nax. No dependencies.

Fix review M16 in `packages/nax/src/forge/template.ts`.

### US-007: The ACP backend writes policy files only into a directory the user owns

Workdir: packages/nax-agent-acp. No dependencies.

Fix review M22 in the library: per-user default state directory and an owner check before every state write.

### US-008: nax chat ACP sessions use nax's own ACP state directory

Workdir: packages/nax. No dependencies.

Fix review M22 on the nax side: `acpStateDir()` moves to `@/config/paths`, and the three chat ACP call sites pass it.

### US-009: Run-end summaries strip control sequences from interpolated text

Workdir: packages/nax. No dependencies.

Fix review M23 in `packages/nax/src/log-format/`.

### Context Files

**US-001**

- `packages/nax-agent/src/web/html-text.ts`
- `packages/nax-agent/src/web/fetch-page.ts` — the only production caller (`:498`)
- `packages/nax-agent/test/unit/web/html-text.test.ts` — existing output cases that must stay green

**US-002**

- `packages/nax-agent/src/mcp/lock.ts`
- `packages/nax-agent/src/mcp/provider.ts` — `instructions` closure and the `applyLock` call
- `packages/nax-agent/src/mcp/index.ts` — the `./mcp` barrel
- `packages/nax-agent/test/unit/mcp/lock.test.ts`
- `packages/nax-agent/test/unit/mcp/provider.test.ts` — fake pool and lock fixtures

**US-003**

- `packages/nax/src/mcp/lock.ts`
- `packages/nax/src/cli/mcp.ts` — `lockOneServer`, `carryReadOnlyGrants` caller
- `packages/nax/test/unit/cli/mcp-lock.test.ts` — fake pool for `nax mcp lock`
- `packages/nax/test/unit/mcp/lock.test.ts`
- `packages/nax-agent/src/mcp/lock.ts` — `toolHash`, `instructionsHash`, created by US-002, integrated here

**US-004**

- `packages/nax-agent/src/mcp/connect.ts`
- `packages/nax-agent/src/mcp/pool.ts`
- `packages/nax-agent/test/unit/mcp/pool-retry.test.ts` — `connectServer` fakes for reconnect cases
- `packages/nax-agent/test/helpers/mcp-servers.ts` — `httpServer()` and the sse fixture

**US-005**

- `packages/nax/src/mcp/oauth-store.ts`
- `packages/nax/src/mcp/oauth-provider.ts` — the refresh write path
- `packages/nax/src/cli/mcp-login.ts` — login and logout writes
- `packages/nax/test/unit/mcp/oauth-store.test.ts` — temp global config dir setup to copy

**US-006**

- `packages/nax/src/forge/template.ts`
- `packages/nax/src/plugins/builtin/auto-pr/index.ts` — the only caller (`:345`)
- `packages/nax-agent/src/internal/realpath.ts` — `realOrRaw`, `isInside`

**US-007**

- `packages/nax-agent-acp/src/client/options.ts`
- `packages/nax-agent-acp/src/client/policy-files.ts`
- `packages/nax-agent-acp/src/client/shell-sandbox.ts` — `withFloors`
- `packages/nax-agent-acp/test/helpers/policy-deps.ts` — the recording stand-in for `_policyFilesDeps`

**US-008**

- `packages/nax/src/agents/acp/open-context.ts`
- `packages/nax/src/config/paths/index.ts`
- `packages/nax/src/chat/acp/acp-session-options.ts`
- `packages/nax/src/chat/acp/acp-subagent-session.ts`
- `packages/nax/src/chat/acp/acp-probe.ts`

**US-009**

- `packages/nax/src/log-format/summary.ts`
- `packages/nax/src/log-format/workflow-summary.ts`
- `packages/nax/src/log-format/formatter.ts`
- `packages/nax/test/unit/log-format/workflow-summary.test.ts`
- `packages/nax/test/unit/log-format/formatter.test.ts` — `formatAdvisorySummary` cases

### Creates

**US-001**

- `packages/nax-agent/test/unit/web/html-text-linear.test.ts` — the US-001 hostile-input and long-attribute cases.

**US-004**

- `packages/nax-agent/src/mcp/pool-attempt.ts` — the per-attempt helpers and the 404 classifier moved out of `pool.ts`.
- `packages/nax-agent/test/unit/mcp/pool-url-reconnect.test.ts` — the US-004 cases; `pool-retry.test.ts` covers stdio.

**US-005**

- `packages/nax/test/unit/mcp/oauth-store-write-safety.test.ts` — the US-005 concurrency and unreadable-store cases.
- `packages/nax/test/unit/cli/mcp-logout-unreadable.test.ts` — the US-005 logout case.

**US-006**

- `packages/nax/test/unit/forge/template-containment.test.ts` — the US-006 cases.

**US-007**

- `packages/nax-agent-acp/test/unit/client/state-dir-owner.test.ts` — the US-007 owner-check cases.

**US-008**

- `packages/nax/test/unit/chat/acp/acp-state-dir.test.ts` — the US-008 call-site cases.

**US-009**

- `packages/nax/test/unit/log-format/summary-control-chars.test.ts` — the US-009 cases.

### Modifies

**US-002**

- `packages/nax-agent/test/unit/mcp/lock.test.ts` — the "a version other than 1 is no lock" case (`:62`) and the version-1 fixtures assert the old format; they become "a version other than 2 is no lock" and version-2 fixtures pinned with `toolHash`.
- `packages/nax-agent/test/unit/mcp/provider.test.ts` — "a lock read that fails is retried on the next listing" (`:108-124`) must keep expecting two reads; its pool has no `instructions` method, so it holds once the closure reads the lock only for non-empty server text. Fixtures build version-1 locks pinned with `schemaHash(inputSchema)` and expect server instructions delivered unpinned; they become version-2 locks pinned with `toolHash`, with `instructions` pinned where a case expects the server text.
- `packages/nax-agent/test/unit/mcp/provider-resources.test.ts` — version-1 lock fixtures pinned with `schemaHash`; they become version-2 fixtures pinned with `toolHash`.
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the closed-world export list of the nax-agent mcp subpath gains `"MCP_LOCK_VERSION"`, `"instructionsHash"` and `"toolHash"`.
- `packages/nax-agent/api/nax-agent.api.txt` — the mcp entry gains `toolHash`, `instructionsHash` and `MCP_LOCK_VERSION`, and `McpLockFile` changes shape; regenerate with `bun run api:update`.

**US-003**

- `packages/nax/test/unit/mcp/lock.test.ts` — fixtures and the written-file assertions pin `version: 1` and `schemaHash`; they become `version: 2` with `toolHash` pins and the `instructions` map; the AC-3 case (`:227`) uses `version: 2` as its malformed lock and switches to `version: 3`.
- `packages/nax/test/unit/cli/mcp-lock.test.ts` — assertions on the written lock pin `version: 1` and `schemaHash`; they become version 2 with `toolHash` and `instructionsHash`.
- `packages/nax/test/unit/cli/mcp.test.ts` — version-1 lock fixtures; they become version-2 fixtures.
- `packages/nax/test/unit/mcp/provider.test.ts` — version-1 lock fixtures pinned with `schemaHash`; they become version-2 fixtures pinned with `toolHash`.
- `packages/nax/test/unit/mcp/provider-instructions.test.ts` — expects server instructions delivered under a version-1 lock, and its AC-11/12/13 cases assert exact `warn` call counts that the new "instructions withheld" warn would change; the shared `provider()` helper's lock becomes version 2 with `instructionsHash` of the pool text pinned, so the text is delivered and the counts hold.
- `packages/nax/test/unit/cli/chat-resources.test.ts` — the typed `readLock` stub (`:329`) returns a `version: 1` literal, which fails the test typecheck once `McpLockFile.version` is `2`; it becomes `version: 2`.
- `packages/nax/test/unit/resources/mcp-merge-resolve.test.ts` — `lockWith` (`:118-122`) returns `version: 1 as const`, which fails the test typecheck; it becomes `version: 2 as const`.
- `packages/nax/test/unit/mcp/failure.test.ts` — version-1 lock fixtures; they become version-2 fixtures.
- `packages/nax/test/unit/chat/chat-mcp.test.ts` — version-1 lock fixtures; they become version-2 fixtures.
- `packages/nax/test/unit/chat/chat-mcp-prompts.test.ts` — version-1 lock fixtures; they become version-2 fixtures.
- `packages/nax/test/unit/chat/chat-mcp-resources.test.ts` — version-1 lock fixtures; they become version-2 fixtures.
- `packages/nax/test/unit/execution/lifecycle/run-setup-mcp-in-run.test.ts` — version-1 lock fixtures; they become version-2 fixtures.
- `packages/nax/test/integration/mcp/stdio-server.test.ts` — version-1 lock fixtures; they become version-2 fixtures.
- `packages/nax/test/integration/mcp/global-lock.test.ts` — version-1 lock fixtures; they become version-2 fixtures.

**US-004**

- `packages/nax-agent/test/unit/mcp/connect-http.test.ts` — "an HTTP connection never reports onClose" (`:79-90`) pins the contract US-004 reverses; it becomes "an HTTP connection reports an unasked close once and nothing after `close()`".
- `packages/nax-agent/test/helpers/mcp-servers.ts` — `httpServer()` gains an option (for example `forgetSessions()` on the fixture) that makes the server answer HTTP 404 to every POST carrying a session id it issued before the call, so US-004 can drive a real 404 through `connectMcp`, and an option (for example `failCalls: true`) that makes its tool-call handler answer a JSON-RPC error.

**US-005**

- `packages/nax/test/unit/mcp/oauth-store.test.ts` — "AC-7: a write over an unparseable store succeeds and reads back" (`:96`) asserts the behaviour M9 removes; it becomes "a write over an unparseable store rejects with `MCP_OAUTH_STORE_UNREADABLE` and leaves the file unchanged".

**US-006**

- `packages/nax/test/unit/forge/template.test.ts` — its cases fake `deps.readText` over the nonexistent /repo directory; with the new `lstat`/`realpath` checks they return `null`, so each case injects `_templateDeps.lstat` reporting a regular file (or moves to a real temp directory).
- `packages/nax/test/unit/plugins/builtin/auto-pr-template.test.ts` — the same in-memory /workdir fakes; each case injects `_templateDeps.lstat` reporting a regular file.

**US-007**

- `packages/nax-agent-acp/test/helpers/policy-deps.ts` — the recording stand-in gains `lstat`, reporting a directory owned by `process.getuid()` at mode `0o700`, and records the `ensureOwnedStateDir` calls.
- `packages/nax-agent-acp/test/unit/client/policy-files.test.ts` — AC-11, AC-13, AC-14 and AC-15 assert exact recorded operation sequences under the /state directory; each sequence gains the prefix `mkdir(parent, recursive)`, `mkdir(stateDir, non-recursive)`, `lstat(stateDir)` before the existing writes; the "a failed write (AC-34, AC-35)" `mkdir` row now expects the message and `context.path` to name the state directory.
- `packages/nax-agent-acp/test/unit/client/shell-sandbox.test.ts` — "AC-24 %s failure names stateDir" and "skips without filesystem calls" drive `_shellSandboxDeps.mkdir`, which is removed; the `mkdir` row becomes a `_policyFilesDeps.mkdir` rejection that still must name the state directory, and the skip case stops assigning the removed member.
- `packages/nax-agent-acp/test/unit/client/backend-shell-sandbox.test.ts` — the `mkdir` row of "AC-24: %s failure starts neither host nor process" drives the removed `_shellSandboxDeps.mkdir`; it becomes a `_policyFilesDeps.mkdir` rejection that still starts neither host nor process.
- `packages/nax-agent-acp/test/unit/client/backend-policy.test.ts` — AC-25 to AC-28 and AC-34 to AC-36 fail `mkdir` or `rename` through the stub and assert the message names the policy file; a stubbed `mkdir` failure now first fails inside `ensureOwnedStateDir`, so the cases that fail `mkdir` assert the message names `stateDir`, while `rename` failures keep naming the policy file.
- `packages/nax-agent-acp/test/unit/client/options.test.ts` — the default-state-directory case (`:211`) asserts `join(tmpdir(), "nax-agent-acp")`; it becomes `join(tmpdir(), \`nax-agent-acp-${process.getuid()}\`)` on a platform with `process.getuid`.

**US-008**

- `packages/nax/test/unit/chat/acp/acp-session-options.test.ts` — the two exact `Object.keys` lists of the `acpBackend` options (`:87-94`, `:102`) gain `"stateDir"`.
- `packages/nax/test/unit/chat/acp/acp-subagent-session.test.ts` — the two exact `Object.keys` lists of the `acpBackend` options (`:133-140`, `:148`) gain `"stateDir"`.
- `packages/nax/test/unit/chat/acp/acp-probe.test.ts` — the exact key list of the `acpBackend` options (`:58-64`) gains `"stateDir"`, and the case asserts it equals `acpStateDir()`.

### Seams

- US-003 consumes US-002's new `./mcp` exports `toolHash` and `instructionsHash`. US-003's cases run `runMcpLockCommand` with
  `_mcpLockCommandDeps.createMcpPool` returning a fake pool and assert the written lock's pins equal `toolHash(tool)` and
  `instructionsHash(text)` for the listed tools and text.
- US-008 consumes the new `acpStateDir()` it creates in `@/config/paths`; its cases stub `acpBackend` at each chat call
  site's `_deps` and assert the options carry `stateDir: acpStateDir()`.

## Acceptance Criteria

### US-001

- [unit] `htmlToText("<a '".repeat(50000), "https://x.test/")` (200 KB) returns within 2000 ms, and its `text` contains `<a '` (unterminated `<` is kept as text).
- [unit] `htmlToText("<a ".repeat(66000), "https://x.test/")` (about 200 KB) returns within 2000 ms.
- [unit] `htmlToText('<a "'.repeat(50000), "https://x.test/")` (200 KB) returns within 2000 ms.
- [unit] `htmlToText("<title x".repeat(25000), "https://x.test/")` (200 KB) returns within 2000 ms.
- [unit] `htmlToText("<title>x".repeat(100000), "https://x.test/")` (800 KB) returns within 2000 ms.
- [unit] `htmlToText("<pre>x".repeat(130000), "https://x.test/")` (about 780 KB) returns within 2000 ms.
- [unit] `htmlToText` on a page `<p>a</p><img src="data:` + 100,000 `A` characters + `"><p>b</p>` returns `text` containing `a` and `b` and not containing the 100,000-character run, so a long quoted attribute is still read as part of a tag.
- [unit] `htmlToText("<a " + "a".repeat(200000) + ">x</a>", "https://x.test/")` returns within 2000 ms and its `text` contains `x`.
- [unit] `htmlToText('<a class="c" href="https://x.test/p">t</a>', "https://x.test/")` returns `links` containing `https://x.test/p`.
- [unit] `htmlToText` on `<p title="a>b">x</p>` returns `text` equal to `x` (a `>` inside a quoted attribute still does not end the tag).
- [unit] `htmlToText` on `<p>one</p><a '<p>two</p>` returns `text` containing `one`.
- [unit] `htmlToText` on `<script>var a = "<";</script><p>after</p>` returns `text` equal to `after`.
- [unit] `htmlToText` on `<title>T</title><pre>code</pre>` returns `title` equal to `T` and `text` containing a fenced block holding `code`.

### US-002

- [unit] `toolHash({ inputSchema: { type: "object" }, description: "a" })` returns a 64-character lowercase hexadecimal string.
- [unit] `toolHash` returns different values for two tools with equal `inputSchema` and different `description`.
- [unit] `toolHash` returns equal values for two `inputSchema` objects with the same keys in a different insertion order and the same `description`.
- [unit] `instructionsHash("x")` returns a 64-character lowercase hexadecimal string, and `instructionsHash("x") !== instructionsHash("y")`.
- [unit] `toolHash`, `instructionsHash` and `MCP_LOCK_VERSION` are importable from `@nathapp/nax-agent/mcp`, and `MCP_LOCK_VERSION` equals 2.
- [unit] `parseMcpLock({ version: 1, servers: {} })` returns `undefined`.
- [unit] `parseMcpLock({ version: 2, servers: { s: { t: "<hash>" } }, instructions: { s: "<hash>" } })` returns a lock whose `instructions.s` equals `"<hash>"`.
- [unit] `parseMcpLock({ version: 2, servers: {}, instructions: "all" })` returns a lock with no `instructions` property.
- [unit] `applyLock({ t: toolHash(tool) }, [tool])` returns `tool` in `admitted` and nothing in `withheld`.
- [unit] `applyLock({ t: toolHash(tool) }, [changed])`, where `changed` has the same `name` and `inputSchema` as `tool` and a different `description`, returns `changed` in `withheld` with `reason: "schema-changed"` and `schemaHash` equal to `toolHash(changed)`.
- [unit] `applyLock({ t: schemaHash(tool.inputSchema) }, [tool])` (a version-1 style 16-hex pin) returns `tool` in `withheld`.
- [unit] The MCP provider's `instructions(workdir)` for a server whose fake pool returns server text `S` and whose lock pins `instructions: { [serverId]: instructionsHash(S) }` returns text containing `S`.
- [unit] The MCP provider's `instructions(workdir)` for a server whose fake pool returns server text `S` and whose lock has no `instructions` entry for that server returns text not containing `S`.
- [unit] The MCP provider's `instructions(workdir)` for a server whose lock pins `instructionsHash("old")` while the fake pool returns `S` returns text not containing `S`.
- [unit] The MCP provider's `instructions(workdir)` for a server configured with `instructions: "C"` whose server text is unpinned returns text containing `C`.
- [unit] The MCP provider's `instructions(workdir)` with a fake pool returning server text `S` and a `readLock` that rejects on its first call and then returns a lock pinning `instructionsHash(S)` returns text not containing `S` on the first call and text containing `S` on the second.
- [unit] The MCP provider's `instructions(workdir)` for a server whose fake pool returns no server text does not call `readLock`.
- [unit] When the server text is withheld, the provider logs one `warn` on stage `mcp` naming the server id, and a second `instructions(workdir)` call on the same provider logs no second warn.
- [unit] The MCP provider's `tools(workdir)` with a version-1 lock file read through `readMcpLockAt` advertises no tool from that server.
- [unit] `readMcpLockAt(path)` on a file holding `{"version": 1, "servers": {}}` returns `undefined` and logs one `warn` on stage `mcp` whose data names the path and the version `1`.

### US-003

- [unit] `writeMcpLockAt(path, lock)` writes a file whose parsed `version` equals 2.
- [unit] `writeMcpLockAt` with `instructions: { b: "h2", a: "h1" }` writes an `instructions` object whose keys are in the order `a`, `b`.
- [unit] `writeMcpLockAt` with no `instructions` writes a file with no `instructions` key.
- [unit] `runMcpLockCommand` (the `nax mcp lock` entry), with `_mcpLockCommandDeps.createMcpPool` returning a fake pool listing tool `t` writes `servers[serverId].t` equal to `toolHash(t)`.
- [unit] `runMcpLockCommand` (the `nax mcp lock` entry), with `_mcpLockCommandDeps.createMcpPool` returning a fake pool whose `instructions(serverId, workdir)` returns `S` writes `instructions[serverId]` equal to `instructionsHash(S)`.
- [unit] `runMcpLockCommand` (the `nax mcp lock` entry), with `_mcpLockCommandDeps.createMcpPool` returning a fake pool whose `instructions` returns `undefined` writes no `instructions` entry for that server.
- [unit] `runMcpLockCommand` for a server that needs sign-in carries that server's previous `servers` pins and its previous `instructions` pin into the written lock.
- [unit] `runMcpLockCommand` over a previous version-1 lock whose `readOnly[s]` lists `t`, with a fake pool listing `t` without a read-only hint, writes a version-2 lock with no `readOnly` entry for `s`.
- [unit] `runMcpLockCommand` over a previous version-1 lock, with a fake pool listing `t` with `readOnly: true`, writes a version-2 lock whose `readOnly[s]` lists `t` (the server's hint, as today).
- [unit] `runMcpLockCommand` over a previous version-2 lock whose `servers[s].t` equals `toolHash(t)` and whose `readOnly[s]` lists `t` writes a lock whose `readOnly[s]` lists `t`.
- [unit] `resolveMcpLock(projectRoot)` with a version-1 project lock returns `undefined`.

### US-004

- [unit] `connectMcp` over an `httpServer()` fixture told to answer HTTP 404 for its issued sessions after initialize rejects a `call` with an `McpCallError` whose context `status` equals 404 and whose context `cause` is the SDK error.
- [unit] `connectMcp` over an `httpServer()` fixture whose tool call fails with a JSON-RPC error (no HTTP error) rejects with an `McpCallError` whose context has no `status`.
- [unit] With `createMcpPool` given a `connectServer` fake for a url server (config has `url`) whose first connection's `call` rejects with `new McpCallError("x", { status: 404 })`, `pool.call(serverId, workdir, tool, input, { replaySafety: "replay-safe", timeoutMs, maxBytes })` invokes `connectServer` a second time and returns the second connection's result.
- [unit] In the same setup with `replaySafety: "at-most-once"`, the first `pool.call` returns a result whose `isError` is true and whose content starts with `MCP server "<serverId>" is unavailable`, and `connectServer` has been invoked once; a second `pool.call` on the same key invokes `connectServer` a second time and returns the new connection's result.
- [unit] After the 404 eviction, `pool.events()` contains one `disconnected` event for that server and workdir whose `reason` is `HTTP 404: session lost`.
- [unit] Two concurrent replay-safe `pool.call`s on one url connection whose `call` rejects with context `status: 404` produce exactly one `disconnected` event and invoke `connectServer` exactly twice in total.
- [unit] For a url server whose every connection's `call` rejects with context `status: 404`, after `1 + MCP_MAX_RECONNECTS` connections a further `at-most-once` `pool.call` returns a result whose content starts with `MCP server "<serverId>" is unavailable` without invoking `connectServer` again.
- [unit] For a url server whose first connection's `call` rejects with context `status: 500`, `pool.call` returns an error result, `connectServer` is invoked once in total, and a second `pool.call` reuses the first connection.
- [unit] For a stdio server (config has `command`) whose first connection's `call` rejects with context `status: 404` and whose connection reported no close, `pool.call` returns an error result and `connectServer` is invoked once in total.
- [unit] An `http` connection created by `connectMcp` reports exactly one reason, `the server connection closed`, to its `onClose` listener when its SDK client's `onclose` fires without `close()` having been called.
- [unit] An `sse` connection created by `connectMcp` reports exactly one reason, `the server connection closed`, to its `onClose` listener when its SDK client's `onclose` fires without `close()` having been called.
- [unit] An `http` connection created by `connectMcp` whose `close()` was called reports nothing to its `onClose` listener when the SDK client's `onclose` then fires.

### US-005

- [unit] Two concurrent `writeMcpOAuthEntry` calls for servers `a` and `b` against an empty store in a temporary global config directory leave a store whose entries include both `a` and `b`.
- [unit] Concurrent `writeMcpOAuthEntry("a", ...)` and `deleteMcpOAuthEntry("b")` against a store holding `b` and `c` leave a store holding `a` and `c`.
- [unit] `writeMcpOAuthEntry` when `_oauthStoreDeps.readText` throws an `EACCES` error rejects with a `NaxError` whose `code` is `MCP_OAUTH_STORE_UNREADABLE`, and `_oauthStoreDeps.writeFileAtomic` is not called.
- [unit] `writeMcpOAuthEntry` when the store file holds `not json` rejects with code `MCP_OAUTH_STORE_UNREADABLE` and leaves the file content unchanged.
- [unit] `writeMcpOAuthEntry` when the store file holds `{"version": 99, "servers": {}}` rejects with code `MCP_OAUTH_STORE_UNREADABLE` and leaves the file content unchanged.
- [unit] `deleteMcpOAuthEntry` when the store file holds `not json` rejects with code `MCP_OAUTH_STORE_UNREADABLE` and leaves the file content unchanged.
- [unit] `writeMcpOAuthEntry` when no store file exists writes a store holding only the new entry.
- [unit] The `MCP_OAUTH_STORE_UNREADABLE` error message names the store path and contains no token value from the entry being written.
- [unit] `readMcpOAuthEntry` when the store file holds `not json` returns `undefined` without throwing.
- [unit] `writeMcpOAuthEntry` takes its lock on the store's real path and reads the store from it: with `_oauthStoreDeps.realOrRaw` mapping the global config directory to another temporary directory that holds a store with entry `b`, a write of entry `a` leaves that directory's store holding `a` and `b`.
- [unit] The `MCP_OAUTH_STORE_UNREADABLE` error over a store holding `{"secret": "abc123"` (truncated JSON) has a message that names the store path and does not include `abc123`, and its context `stage` equals `mcp`.
- [unit] `runMcpLogoutCommand("s")` over a store holding `not json` resolves without throwing, writes a `console.error` line containing the store path, and leaves `process.exitCode` equal to 1.
- [unit] `deleteMcpOAuthEntry("s")` with no store file and no global config directory resolves `false` and creates neither the directory nor a lock file.
- [unit] The `MCP_OAUTH_STORE_UNREADABLE` error over a store holding `not json` has no `cause` in its context.

### US-006

- [unit] `findPrTemplate(workdir, "github", deps)` with `.github/PULL_REQUEST_TEMPLATE.md` a regular file holding `## Summary` returns `## Summary`.
- [unit] `findPrTemplate` with `.github/PULL_REQUEST_TEMPLATE.md` a symlink to a regular file outside `workdir` holding `SECRET-CONTENT` returns `null` when no other candidate exists.
- [unit] `findPrTemplate` with `.github/PULL_REQUEST_TEMPLATE.md` a symlink to a regular file inside `workdir` returns `null` when no other candidate exists (only a regular file at the candidate path is read).
- [unit] `findPrTemplate` with `.github` a symlink to a directory outside `workdir` that holds `PULL_REQUEST_TEMPLATE.md` returns `null` when no other candidate exists.
- [unit] `findPrTemplate` with `.github/PULL_REQUEST_TEMPLATE.md` a symlink and `PULL_REQUEST_TEMPLATE.md` at the repo root a regular file returns the root file's content.
- [unit] `findPrTemplate` with `.github/PULL_REQUEST_TEMPLATE.md` a directory returns `null` when no other candidate exists, and `deps.readText` is not called for that path.
- [unit] `findPrTemplate` with a regular template file containing a GitHub token-shaped string `ghp_` followed by 36 alphanumeric characters returns content that omits that token string.
- [unit] `findPrTemplate(workdir, "gitlab", deps)` with `.gitlab/merge_request_templates/Default.md` a symlink returns `null`.
- [unit] `findPrTemplate` with `_templateDeps.lstat` reporting `.github/PULL_REQUEST_TEMPLATE.md` as a FIFO (not a regular file, not a directory) returns `null` when no other candidate exists, and `deps.readText` is not called for that path.

### US-007

- [unit] `DEFAULT_STATE_DIR` equals `join(tmpdir(), \`nax-agent-acp-${process.getuid()}\`)` on a platform where `process.getuid` is a function.
- [unit] `ensureOwnedStateDir(stateDir)` with `stateDir` not yet existing (parent a fresh temporary directory) creates it, and its mode is `0o700`.
- [unit] `ensureOwnedStateDir` with `stateDir` an existing directory owned by the current user at mode `0o755` resolves.
- [unit] `ensureOwnedStateDir` with `stateDir` an existing directory owned by the current user at mode `0o750` resolves.
- [unit] `ensureOwnedStateDir` with `stateDir` an existing directory at mode `0o777` rejects with an error whose `code` is `AGENT_SESSION_BACKEND_UNAVAILABLE` and whose message names `stateDir`.
- [unit] `ensureOwnedStateDir` with `stateDir` an existing directory at mode `0o720` (group-writable) rejects with code `AGENT_SESSION_BACKEND_UNAVAILABLE` naming `stateDir`.
- [unit] `ensureOwnedStateDir` with `stateDir` a symlink to a directory the current user owns at mode `0o700` rejects with code `AGENT_SESSION_BACKEND_UNAVAILABLE` naming `stateDir`.
- [unit] `ensureOwnedStateDir` with an injected `_policyFilesDeps.lstat` reporting a directory whose `uid` differs from `process.getuid()` rejects with code `AGENT_SESSION_BACKEND_UNAVAILABLE` naming `stateDir`.
- [unit] `ensureOwnedStateDir` with an injected `_policyFilesDeps.mkdir` that rejects with `EEXIST` for `stateDir` and an injected `lstat` that then reports a foreign `uid` rejects with code `AGENT_SESSION_BACKEND_UNAVAILABLE` (a directory created by someone else between checks is refused).
- [unit] The rejection message of `ensureOwnedStateDir` says the directory can be removed or another `stateDir` passed.
- [unit] `ensureOwnedStateDir` with an injected `_policyFilesDeps.mkdir` rejecting with `EACCES` for `stateDir` rejects with code `AGENT_SESSION_BACKEND_UNAVAILABLE` naming `stateDir`, and the injected `lstat` is not called.
- [unit] Opening a pi session with the `read` rule profile through `acpBackend` with `stateDir` at mode `0o777` fails with code `AGENT_SESSION_BACKEND_UNAVAILABLE` naming `stateDir`, no agent process is launched, and the injected `writeFile` is not called.
- [unit] `writeStateFile(stateDir, "pi/x.sh", "c", 0o700)` with `stateDir` at mode `0o777` rejects with code `AGENT_SESSION_BACKEND_UNAVAILABLE` naming `stateDir`, the injected `writeFile` is not called, and no file exists under `stateDir` afterwards.
- [unit] `writeStateFile` with `stateDir` a fresh temporary directory owned by the current user at mode `0o700` writes the file.
- [unit] `writeCursorPolicy(stateDir, content)` with `stateDir` at mode `0o777` rejects with code `AGENT_SESSION_BACKEND_UNAVAILABLE` naming `stateDir`.
- [unit] Opening an ACP session through `acpBackend` with `shellSandbox` enabled and `stateDir` at mode `0o777` fails with code `AGENT_SESSION_BACKEND_UNAVAILABLE` naming `stateDir` before any agent process is spawned.

### US-008

- [unit] `acpStateDir()` imported from `@/config/paths` returns `join(globalConfigDir(), "acp")`.
- [unit] `acpSessionOptions(...)` with `_acpSessionDeps.acpBackend` stubbed calls the stub once with options whose `stateDir` equals `acpStateDir()`.
- [unit] `acpSubagentSessionOptions(...)`, with `_acpSubagentDeps.acpBackend` stubbed, calls the stub once with options whose `stateDir` equals `acpStateDir()`.
- [unit] The ACP probe in `acp-probe.ts`, with `_acpProbeDeps.acpBackend` stubbed, calls the stub once with options whose `stateDir` equals `acpStateDir()`.
- [unit] `backendOptions(...)` in `open-context.ts` still returns `stateDir` equal to `acpStateDir()`.

### US-009

- [unit] `formatAdvisorySummary` in a non-JSON mode with a finding whose `issue` is `"bad\u001b]0;pwned\u0007 text"` returns output containing `bad text` and not containing the character `\u001b`.
- [unit] `formatAdvisorySummary` with a finding whose `storyId`, `file` and `category` each contain `\u001b[2J` returns output not containing `\u001b[2J`.
- [unit] `formatWorkflowSummary` with a story whose `id` contains `\u001b[2J` returns output not containing `\u001b[2J` in the `Rounds:` line.
- [unit] `formatWorkflowSummary` with a story whose `gateTimeouts` contains `"lint\u001b[31m"` returns output not containing `\u001b[31m`.
- [unit] `formatWorkflowSummary` with `verdictMismatches` whose `model` contains `\u001b[31m` returns output not containing `\u001b[31m`.
- [unit] `formatWorkflowSummary` with `publish.reasons` equal to `["r\u001b]52;c;Zm9v\u0007"]`, `publish.url` equal to `"https://x\u001b[31m"` and `useColor: false` returns a `Publish:` line containing `https://x - r` and no `\u001b` character.
- [unit] `formatWorkflowSummary` with `flagged.ids` and `flagged.hint` containing `\u001b[31m` returns output not containing `\u001b[31m`.
- [unit] `formatWorkflowSummary` with `useColor: false` and no control characters in any field returns output identical to today's for the existing `workflow-summary.test.ts` fixtures.
- [unit] Formatting a `run.start` log entry whose `data.feature`, `data.runId` and `data.workdir` each contain `\u001b[2J` returns output not containing `\u001b[2J`.
- [unit] Formatting a default log entry whose `data.agentName`, `data.model`, `data.status` and `data.action` each contain `\u001b[31m` returns output not containing `\u001b[31m`.
- [unit] Formatting a story-start log entry whose `data.agent`, `data.model`, `data.complexity` and `data.modelTier` each contain `\u001b[2J` returns output, in both the verbose and the compact layout, not containing `\u001b[2J`.
- [unit] `formatRunSummary` with `authRelogins` equal to `["run nax auth login x\u001b]0;t\u0007"]` returns output containing `run nax auth login x` and no `\u001b` character.
