# Public `@nathapp/nax-agent/mcp` server layer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish nax's MCP server layer (config schema, lock check, connection pool, tool providers) from
`@nathapp/nax-agent/mcp`, so an embedder (koda's runner) can give a native session MCP tools without copying nax
code. nax's own behaviour does not change.

**Architecture:** Move the host-neutral code from `packages/nax/src/mcp/` and `packages/nax/src/config/schemas-mcp.ts`
into `packages/nax-agent/src/mcp/`. Everything nax-specific becomes an option the embedder passes: the folder-trust
check (`beforeConnect`), the lock source (`readLock`, required), the refresh hint text, the MCP client name, the
connector seam, and a `fetch` for HTTP servers. nax keeps thin wrappers at the same paths and names that pass its
values, so every nax import site and every existing nax MCP test stays unchanged and keeps proving nax's
behaviour.

**Tech Stack:** TypeScript (Bun), zod 4.6.6 (one hoisted copy shared by both packages),
`@modelcontextprotocol/sdk` (its `StreamableHTTPClientTransport` takes `fetch?: FetchLike`).

**Spec:** koda `docs/superpowers/specs/2026-12-03-thread-mcp-design.md` section 5.1 (koda repo, commit 963842858).
The precedent is the public `./web` entry (#3102, nax 0.95.0).

## Global Constraints

- nax behaviour unchanged: no existing test under `packages/nax/test/` is edited to make it pass. A nax test that
  must change is a sign the wrapper is wrong; fix the wrapper.
- `./internal` and the root entry never reach `src/mcp/` or the MCP SDK (`test/unit/mcp/entry-isolation.test.ts`).
  Do not route anything MCP through `./internal`.
- nax-agent code under `src/mcp/` imports only `#src/...`, `node:*`, `zod` and the MCP SDK. No `@/...` (nax) import.
- Logging in moved code uses nax-agent's `getSafeLogger()` (`#src/infra/agent-logger`), same `(stage, message, data)`
  call shape; nax already installs its logger there.
- Errors from moved connect code are `McpConnectError` (code `MCP_CONNECT_FAILED`, already in nax-agent), with the
  same message text nax produces today: `MCP server "<id>" failed to connect at <workdir>: <error>`.
- nax keeps: config-file loading and global merge, catalog/plugin merge (`src/resources/mcp-merge.ts`), lock file
  paths (`mcpLockPath`, `globalMcpLockPath`, `resolveMcpLock`), lock writers and `carryReadOnlyGrants`, the
  `nax mcp lock` CLI, `adoption.ts`, `rollup.ts`.
- Before pushing: `bun run check:all` in `packages/nax` and at the repo root, `bun run typecheck` at the root,
  `bun run test` in `packages/nax-agent` and `packages/nax`, and `bun test test/unit/mcp/ test/unit/chat/ --timeout=60000`
  in `packages/nax`. Never bare `bun test` at the root.
- No `{...} as T` or `as unknown as T` fixtures in new tests (`check:test-as-unknown-as` baseline 0); use typed
  annotations or the existing helpers.

## Review Focus

1. **A koda lock (data, not a file) passed through `readLock`** must decide exactly like a project lock file does:
   absent tool withheld, changed schema withheld, and `lockSource` reported `"project"` for a bare lock. Test in
   Task 4.
2. **A withheld tool must carry what an embedder needs to ask a person to approve it** (schema hash, description), or
   koda cannot show "pending tools" without reconnecting. Test in Task 4.
3. **An HTTP server with an injected `fetch`** must send every request (initialize, tools/list, call, session DELETE)
   through that `fetch`, never global `fetch`, or koda's address guard is bypassed. Test in Task 3.
4. **`beforeConnect` rejecting** must surface as a rejection from `listTools`/`call` (nax's trust backstop
   semantics, "outside its try"), not as connect-failed error-as-data. Test in Task 3.
5. **The config schema shared across packages** must still reject unknown keys (`.strict()`) and a `__` in an id when
   composed into nax's root config schema. Test in Task 1.

---

### Task 1: Move the MCP config schema into nax-agent

**Files:**
- Create: `packages/nax-agent/src/mcp/config-schema.ts` (the content of `packages/nax/src/config/schemas-mcp.ts`, moved)
- Modify: `packages/nax/src/config/schemas-mcp.ts` (becomes re-exports from `@nathapp/nax-agent/mcp`)
- Test: `packages/nax-agent/test/unit/mcp/config-schema.test.ts`

**Interfaces:**
- Produces (from `#src/mcp/config-schema`): `MCP_SERVER_ID_RE`, `MCP_DEFAULT_TIMEOUT_MS` (60_000),
  `McpStageSchema`, `McpServerSchema`, `McpConfigSchema`, types `McpServerConfig = z.infer<typeof McpServerSchema>`,
  `McpConfig = z.infer<typeof McpConfigSchema>`, and
  `parseMcpConfig(raw: unknown): { ok: true; config: McpConfig } | { ok: false; error: string }` (error = the zod
  issues joined, for a job-log line).
- nax's `src/config/schemas-mcp.ts`, `src/config/index.ts` and `src/config/types.ts` keep exporting the same names
  (re-exported), so `@/config` consumers do not change.

- [ ] **Step 1: Write the failing tests** in `config-schema.test.ts`:
  - `parseMcpConfig({ servers: { docs: { url: "https://x.test/mcp" } } })` is ok, server `timeoutMs` 60000,
    `enabled` true, `headers` {}.
  - `parseMcpConfig({ servers: { a__b: { command: "x" } } })` is not ok.
  - `parseMcpConfig({ servers: { s: { command: "x", url: "https://x.test" } } })` is not ok ("set exactly one of command or url").
  - `parseMcpConfig({ servers: { s: { command: "x", stage: ["run"] } } })` is not ok (strict: unknown key).
  - `MCP_SERVER_ID_RE.test("Docs")` is false.
- [ ] **Step 2: Run** `cd packages/nax-agent && bun test test/unit/mcp/config-schema.test.ts --timeout=60000`. Expected: FAIL (module not found).
- [ ] **Step 3: Move the schema** into `config-schema.ts` unchanged and add `parseMcpConfig`; export the Interfaces
  names from `packages/nax-agent/src/mcp/index.ts`. Replace nax's `schemas-mcp.ts` body with re-exports from
  `@nathapp/nax-agent/mcp`. Keep the doc comments with the schema.
  Check the cost: `@/config` is imported on light paths (`nax config`, CLI startup), and the `./mcp` entry loads the MCP
  SDK. Run `cd packages/nax && bun run check:bundle-externals && bun run check:import-cycles && bun run check:package-boundaries`.
  If any objects, or `bun -e 'await import("./src/config")'` now loads `@modelcontextprotocol/sdk` where it did not
  before, add a light entry `./mcp-config` (`src/mcp/config-public.ts`, exporting only the config-schema names, plus
  its `stage-manifest.ts` and `package.json` lines as `./web` did) and re-export from it instead. Record which in the commit body.
- [ ] **Step 4: Run** the new test (PASS), then `cd packages/nax && bun test test/unit/config/ --timeout=60000` (PASS,
  unchanged) and `bun run typecheck` at the root (PASS).
- [ ] **Step 5: Commit** `refactor(nax-agent): move the MCP config schema into nax-agent`.

### Task 2: Move the lock check (data side) into nax-agent

**Files:**
- Create: `packages/nax-agent/src/mcp/lock.ts`
- Modify: `packages/nax/src/mcp/lock.ts` (keeps paths, `resolveMcpLock`, writers, `carryReadOnlyGrants`,
  `MCP_LOCK_FILENAME`, `MCP_LOCK_REFRESH_COMMAND`; re-exports the moved names)
- Test: `packages/nax-agent/test/unit/mcp/lock.test.ts`

**Interfaces:**
- Produces (from `#src/mcp/lock`): `McpLockFile` (unchanged shape: `version: 1`, `servers`, optional
  `readOnly?: Record<string, string[]>`), `schemaHash(schema: unknown): string` (16 hex, unchanged algorithm),
  `lockedReadOnlyTools(lock, serverId): ReadonlySet<string>`, `parseMcpLock(raw: unknown): McpLockFile | undefined`
  (the validation `readMcpLockAt` does today, without IO), `readMcpLockAt(path: string): Promise<McpLockFile | undefined>`
  (unchanged semantics, including fail-closed on a malformed file), and
  `applyLock(locked, discovered): { admitted; withheld: readonly WithheldTool[] }` where
  `WithheldTool = { name: string; reason: "absent-from-lock" | "schema-changed"; schemaHash: string; description: string }`
  (the two new fields are the discovered tool's hash and description; additive for nax).
- nax keeps `readMcpLock(projectRoot)`, `resolveMcpLock`, `writeMcpLock*`, path helpers, importing the moved functions.

- [ ] **Step 1: Write the failing tests** in `lock.test.ts`:
  - `applyLock({ t: schemaHash(s) }, [tool t with schema s])` admits t.
  - `applyLock(undefined, [tool u])` withholds u with `reason: "absent-from-lock"`, `schemaHash: schemaHash(u.inputSchema)`, `description: u.description`.
  - a changed schema gives `reason: "schema-changed"` with the new hash.
  - `parseMcpLock({ version: 2, servers: {} })` is `undefined`; `parseMcpLock({ version: 1, servers: { s: { t: "0123456789abcdef" } } })` round-trips.
  - `readMcpLockAt` on a missing path resolves `undefined`; on a malformed file it behaves as nax's `lock.test.ts`
    pins today (read that test and mirror the expected result).
- [ ] **Step 2: Run** `cd packages/nax-agent && bun test test/unit/mcp/lock.test.ts --timeout=60000`. Expected: FAIL.
- [ ] **Step 3: Move** the listed functions and types and export them from `src/mcp/index.ts`; nax's `lock.ts`
  imports them and re-exports the same names.
- [ ] **Step 4: Run** the new test (PASS) and `cd packages/nax && bun test test/unit/mcp/lock.test.ts --timeout=60000` (PASS, unchanged).
- [ ] **Step 5: Commit** `refactor(nax-agent): move the MCP lock check into nax-agent`.

### Task 3: Move the server connector and the pool into nax-agent

**Files:**
- Create: `packages/nax-agent/src/mcp/server-connect.ts` (from `packages/nax/src/mcp/client.ts`)
- Create: `packages/nax-agent/src/mcp/pool.ts` (from `packages/nax/src/mcp/pool.ts`)
- Create: `packages/nax-agent/src/mcp/delay.ts` (`cancellableDelay`, copied from `packages/nax/src/utils/bun-deps.ts:72`)
- Modify: `packages/nax-agent/src/mcp/types.ts` (http transport config gains `fetch`), `packages/nax-agent/src/mcp/transport.ts`
- Modify: `packages/nax/src/mcp/client.ts`, `packages/nax/src/mcp/pool.ts` (wrappers)
- Test: `packages/nax-agent/test/unit/mcp/pool.test.ts`, `packages/nax-agent/test/unit/mcp/transport-fetch.test.ts`

**Interfaces:**
- `McpTransportConfig` http variant: `{ kind: "http"; url; headers; fetch?: typeof fetch }`; `httpHandle` passes it
  as the SDK option `fetch`.
- `connectMcpServer(args, deps?: { connect: typeof connectMcp }): Promise<McpConnection>`, args as nax's today plus
  `clientName?: string` (default `"nax-agent"`) and `fetch?: typeof fetch` (http only); throws `McpConnectError` with
  nax's message text.
- `createMcpPool(opts)`: nax's options (`servers`, `pidRegistry?`, `retry?`, `storyId?`) plus
  `beforeConnect?: (workdir: string) => Promise<void>` (called where nax calls `assertTrusted`, same position: before
  the retry loop and outside its try), `connectServer?: typeof connectMcpServer`, `clientName?: string`,
  `fetch?: typeof fetch` (passed to every http server). Exports unchanged: `McpPool`, `McpServerEvent`,
  `McpPoolCallOptions`, `McpReplaySafety`, `MCP_CONNECT_TIMEOUT_MS`, `MCP_DEFAULT_RETRY`, `MCP_MAX_RECONNECTS`,
  `MCP_DEFAULT_REPLAY_SAFETY`, `redactMcpUrl`, `redactMcpReason`. The `McpToolDescriptor`, `McpCallResult`,
  `McpConnection` types move with it (`#src/mcp/types` or a `server-types.ts`; keep the names).
- nax wrappers: `client.ts` keeps `export const _mcpClientDeps = { connect: connectSharedMcp }` and
  `connectMcpServer(args) => agentConnectMcpServer({ ...args, clientName: "nax" }, { connect: (c, o) => _mcpClientDeps.connect(c, o) })`
  (read at call time, so tests that swap `_mcpClientDeps.connect` keep working). `pool.ts` exports
  `createMcpPool(opts) => agentCreateMcpPool({ ...opts, beforeConnect: (w) => assertTrusted(w, "mcp"), connectServer: connectMcpServer, clientName: "nax" })`
  and re-exports every other name.

- [ ] **Step 1: Write the failing tests:**
  - `pool.test.ts`: with a `connectServer` stub, `beforeConnect` is called once per `(serverId, workdir)` open with
    the workdir; when it rejects, `pool.listTools(id, workdir)` rejects with that error and `connectServer` is never
    called (Review Focus 4).
  - `pool.test.ts`: a pool created with `fetch: f` passes `fetch: f` to `connectServer` for an http server and not for a stdio server.
  - `transport-fetch.test.ts`: `_mcpTransportDeps.create({ kind: "http", url, headers: {}, fetch: spy })` builds a
    transport whose `start()`/`send()` call `spy`, not global `fetch` (stub global `fetch` to throw) (Review Focus 3).
- [ ] **Step 2: Run** `cd packages/nax-agent && bun test test/unit/mcp/pool.test.ts test/unit/mcp/transport-fetch.test.ts --timeout=60000`. Expected: FAIL.
- [ ] **Step 3: Move** client.ts and pool.ts as above; replace `@/logger` with `#src/infra/agent-logger`,
  `@/trust` with the `beforeConnect` option, `@/utils/bun-deps` with `./delay`, `NaxError` with `McpConnectError`.
  Export the Interfaces names from `src/mcp/index.ts`. Write the nax wrappers.
- [ ] **Step 4: Run** the new tests (PASS), then `cd packages/nax && bun test test/unit/mcp/ --timeout=60000` (PASS,
  no test file edited) and `cd packages/nax-agent && bun test test/unit/mcp/entry-isolation.test.ts` (PASS).
- [ ] **Step 5: Commit** `refactor(nax-agent): move the MCP pool and server connector into nax-agent`.

### Task 4: Move the tool providers into nax-agent

**Files:**
- Create: `packages/nax-agent/src/mcp/provider.ts` (from `packages/nax/src/mcp/provider.ts`)
- Modify: `packages/nax/src/mcp/provider.ts` (wrapper)
- Test: `packages/nax-agent/test/unit/mcp/provider.test.ts`

**Interfaces:**
- `createMcpProviders(args)`: nax's args, except `readLock: (projectRoot: string) => Promise<McpLockFile | undefined>`
  is required, plus `lockRefreshHint: string` (the text nax puts in the withheld warning; nax passes
  `MCP_LOCK_REFRESH_COMMAND`). Returns `readonly ToolProvider[]`.
- `McpWithheldEntry` = nax's (`serverId`, `name`, `reason`, `lockSource: "project" | "global" | "none"`) plus
  `schemaHash: string` and `description: string` from `WithheldTool` (Task 2).
- nax wrapper: `createMcpProviders(args) => agentCreateMcpProviders({ ...args, readLock: args.readLock ?? resolveMcpLock, lockRefreshHint: MCP_LOCK_REFRESH_COMMAND })`;
  re-exports `McpWithheldEntry`.

- [ ] **Step 1: Write the failing tests** in `provider.test.ts` (pool stubbed with a typed fake `McpPool`):
  - a `readLock` returning a bare lock that pins tool `a` but not `b`: the provider advertises `<id>__a` only;
    `onWithheld` gets `{ serverId, name: "b", reason: "absent-from-lock", lockSource: "project", schemaHash: schemaHash(b.inputSchema), description: b.description }` (Review Focus 1, 2).
  - `readLock` resolving `undefined`: every tool withheld with `lockSource: "none"`.
  - the withheld warning logged through the installed agent logger contains the `lockRefreshHint` text passed in.
  - `allowedTools: ["a"]` still drops a locked `c`.
- [ ] **Step 2: Run** `cd packages/nax-agent && bun test test/unit/mcp/provider.test.ts --timeout=60000`. Expected: FAIL.
- [ ] **Step 3: Move** provider.ts and export it from `src/mcp/index.ts`; write the nax wrapper.
- [ ] **Step 4: Run** the new test (PASS), then `cd packages/nax && bun test test/unit/mcp/ test/unit/chat/ --timeout=60000` (PASS, no test file edited).
- [ ] **Step 5: Commit** `refactor(nax-agent): move the MCP tool providers into nax-agent`.

### Task 5: Publish the entry

**Files:**
- Modify: `packages/nax-agent/src/mcp/index.ts`, `packages/nax-agent/api/nax-agent.api.txt` (via `bun run api:update`),
  `packages/nax-agent/README.md` (an "MCP servers" section next to the web section), `packages/nax-agent/CHANGELOG.md` ([Unreleased])
- Test: `packages/nax-agent/test/unit/mcp/public.test.ts`

**Interfaces:**
- Tasks 1-4 already added their names to `src/mcp/index.ts`; this task checks the full list and publishes it.
  `@nathapp/nax-agent/mcp` additionally exports: `parseMcpConfig`, `McpConfigSchema`, `McpServerSchema`,
  `McpStageSchema`, `MCP_SERVER_ID_RE`, `MCP_DEFAULT_TIMEOUT_MS`, `schemaHash`, `applyLock`, `parseMcpLock`,
  `readMcpLockAt`, `lockedReadOnlyTools`, `createMcpPool`, `connectMcpServer`, `createMcpProviders`, the pool
  constants and `redactMcpUrl`/`redactMcpReason`; types `McpConfig`, `McpServerConfig`, `McpLockFile`, `WithheldTool`,
  `McpPool`, `McpServerEvent`, `McpWithheldEntry`, `McpToolDescriptor`.

- [ ] **Step 1: Write the failing test** `public.test.ts`: importing `@nathapp/nax-agent/mcp` exposes each runtime name
  above as a function, object or number (one `expect(typeof ...)` per name).
- [ ] **Step 2: Run** it. Expected: FAIL.
- [ ] **Step 3: Add any export Tasks 1-4 missed**, run `cd packages/nax-agent && bun run api:update`, write the README section (a
  10-line embedder example: parse a config, `createMcpPool({ servers, fetch })`, `createMcpProviders({ config, pool, projectRoot, readLock, lockRefreshHint, onWithheld })`,
  pass the providers to `nativeBackend({ toolProviders })`, close the pool), and the CHANGELOG entry.
- [ ] **Step 4: Run** `cd packages/nax-agent && bun run test && bun run check:api && bun run check:all` (PASS), then
  the Global Constraints gate list.
- [ ] **Step 5: Commit** `feat(nax-agent): publish the MCP server layer as @nathapp/nax-agent/mcp`.
