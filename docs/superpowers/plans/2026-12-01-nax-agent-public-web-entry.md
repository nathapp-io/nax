# nax-agent public web entry - Implementation Plan (plan 1 of 2)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give an embedder a public, semver-covered way to put web search and fetch into a native session, with the same safety rules `nax chat` uses, without changing how `nax chat` behaves.

**Architecture:** The host-neutral part of `packages/nax/src/chat/web/wiring.ts` (sandbox widening, exposed allowlist plus remote hosts, searxng origin exemption, remote-URL host parsing, default exposed domain list) moves down into `packages/nax-agent/src/web/`, behind one helper `createSessionWeb`. A new subpath `@nathapp/nax-agent/web` exports it plus the building blocks. Search keys may be a function so a host can fetch a key per search. nax chat's wiring keeps reading config, env and git, then calls the helper.

**Tech Stack:** TypeScript, Bun test, Biome; packages `@nathapp/nax-agent` and `@nathapp/nax`.

**Spec:** `/Users/williamkhoo/workspace/subrina-coder/projects/koda/thread-web-tools-design-2026-12-01.md` (sections 5.1 and 6). Plan 2 (koda: API settings, protocol `ThreadAssign.web`, runner wiring) is written after this ships, because it pins the released nax-agent.

## Global Constraints

- `nax chat` behaviour unchanged: every existing test in `packages/nax/test/unit/chat/web/` passes without its assertions being edited (imports may move).
- The new entry is public and under semver; `@nathapp/nax-agent/internal` keeps re-exporting every name it exports today.
- `fenceWebContent` and every `_`-prefixed test seam stay OUT of `@nathapp/nax-agent/web`.
- nax-agent reads no config, environment or git in the new code (no `process.env`, no git spawn).
- `nax run`, story, bot and subagent paths still never import the web factories: `packages/nax/scripts/check-web-chat-only.ts` keeps `src/chat/web/wiring.ts` as the only allowed file, now for both entries.
- nax is a PUBLIC repo: commits, PR text and docs say "an embedder", never name koda.
- Test commands: targeted `bun test <path>` from the package dir; before push `bun run check:all` in `packages/nax-agent`, `packages/nax` AND repo root, plus `bun run typecheck` at the root, plus `bun run test` in both packages.
- No `as T` / `as unknown as T` casts in tests (ratcheted at baseline): use typed annotations and `assertDefined`.
- Files stay under the repo's size cap (`check-file-sizes`); new files are small and single-purpose.

## Review Focus

1. A function-form key that throws or resolves `undefined` must fail that one search as a tool error (`isError: true`), never the session, and must never put the key in the error text.
2. A function-form key is called once per search, not cached by nax-agent: a host's revocation must reach the next search.
3. A host that passes no `sandbox` (koda) gets `allowedDomains: ["*"]`, and the guard's configured list stays `undefined`, so post-exposure narrowing is not intersected with the widened `["*"]`.
4. `remoteUrlHost` on hostile input (`file://`, bare `host:`, local paths, `user@host:path`, mixed case, ports) returns the same answer `gitRemoteHostsOf` gives today.
5. A restored snapshot passed to `createSessionWeb` keeps the session exposed from the first call (guard asks immediately).

---

## File Structure

nax-agent (`packages/nax-agent/`)
- Modify `src/web/search-backend.ts` - `SearchKey` type; `SearchBackendOptions.apiKey: SearchKey`.
- Modify `src/web/search-request.ts` - add `resolveSearchKey`.
- Modify `src/web/backends/tavily.ts`, `brave.ts`, `exa.ts` - resolve the key inside `search`.
- Create `src/web/remote-hosts.ts` - `remoteUrlHost`, `gitRemoteHostsOf` (moved from nax wiring).
- Create `src/web/session-web.ts` - `DEFAULT_WEB_EXPOSED_DOMAINS`, `createSessionWeb` and its types.
- Create `src/web/public.ts` - the public barrel for `./web`.
- Modify `src/web/index.ts` - re-export the new names for `/internal`.
- Modify `package.json` - `"./web": "./src/web/public.ts"` (and the publish staging if it lists entries).
- Modify `README.md`, `CHANGELOG.md`.
- Tests: `test/unit/web/search-key.test.ts`, `test/unit/web/remote-hosts.test.ts`, `test/unit/web/session-web.test.ts`, `test/unit/web/public-entry.test.ts`.

nax (`packages/nax/`)
- Modify `src/chat/web/wiring.ts` - call `createSessionWeb`; drop the moved helpers.
- Modify `src/chat/web/settings.ts` - import `DEFAULT_WEB_EXPOSED_DOMAINS` from nax-agent and re-export it.
- Modify `scripts/check-web-chat-only.ts` + `test/unit/scripts/check-web-chat-only.test.ts` - cover `@nathapp/nax-agent/web` and `createSessionWeb`.
- Modify `test/unit/chat/web/wiring.test.ts` - only imports, if `gitRemoteHostsOf`/`searchAllowOrigins` tests move.

---

### Task 1: Function-form search key

**Files:**
- Modify: `packages/nax-agent/src/web/search-backend.ts`, `src/web/search-request.ts`, `src/web/backends/{tavily,brave,exa}.ts`
- Test: `packages/nax-agent/test/unit/web/search-key.test.ts`

**Interfaces:**
- Produces: `export type SearchKey = string | (() => Promise<string | undefined>);` in `search-backend.ts`; `SearchBackendOptions.apiKey?: SearchKey`.
- Produces: `export async function resolveSearchKey(backend: WebSearchBackendId, key: SearchKey | undefined): Promise<string | undefined>` in `search-request.ts`. A string returns as is; `undefined` returns `undefined` (searxng); a function is awaited each call. A function that throws or resolves `undefined`/`""` throws `NaxError` code `WEB_SEARCH_FAILED` with message `"${backend} search key is unavailable"` and context `{ backend }` only (never the key, never the cause's message).

- [ ] **Step 1: Write the failing tests** in `search-key.test.ts` (use the existing transport seam `_webSearchDeps` as `search-backend.test.ts` does):
  - `"a string key is sent as before"`: tavily with `apiKey: "k-1234567890abcdef"` -> request header `authorization: Bearer k-1234567890abcdef`.
  - `"a function key is called once per search"`: counter function; two `search()` calls -> counter `2`; the second request carries the second value returned.
  - `"a function key resolving undefined fails the search with WEB_SEARCH_FAILED"`: `expect(...).rejects` with `code === "WEB_SEARCH_FAILED"` and message `"tavily search key is unavailable"`; no request was made.
  - `"a throwing function key does not leak its message"`: function throws `new Error("secret-ish detail")` -> rejection message does not contain `"secret-ish"`.
  - Same "called once per search" case for `brave` (`x-subscription-token`) and `exa` (`x-api-key`).
  - Provider-level: `createWebToolProvider` with a tavily backend whose key resolves `undefined` -> the `search` tool result is `{ isError: true }` and its content contains `"search key is unavailable"`.
- [ ] **Step 2: Run** `cd packages/nax-agent && bun test test/unit/web/search-key.test.ts` - expect FAIL (type error / function key sent as `[object Function]`).
- [ ] **Step 3: Implement** `SearchKey`, `resolveSearchKey`, and in each keyed backend's `search` do `const apiKey = await resolveSearchKey(BACKEND, opts.apiKey);` before building the request; the request helpers keep taking `apiKey: string | undefined`.
- [ ] **Step 4: Run** the new file plus `test/unit/web/search-backend.test.ts test/unit/web/search-backend-exa-searxng.test.ts test/unit/web/provider-search.test.ts` - expect PASS.
- [ ] **Step 5: Commit** `feat(nax-agent): accept a per-search key function for web search backends`

### Task 2: Remote-host parsing moves into nax-agent

**Files:**
- Create: `packages/nax-agent/src/web/remote-hosts.ts`
- Test: `packages/nax-agent/test/unit/web/remote-hosts.test.ts`
- Modify: `packages/nax/src/chat/web/wiring.ts` (delete `REMOTE_SCHEME`, `SCP_REMOTE`, `hostOfRemoteUrl`, `hostOrNull`, `remoteUrlOf`, `gitRemoteHostsOf`; import from `@nathapp/nax-agent/internal`; keep `export { gitRemoteHostsOf }` re-export so existing nax imports/tests compile), `packages/nax-agent/src/web/index.ts`

**Interfaces:**
- Produces: `export function remoteUrlHost(url: string): string | null` (today's `hostOfRemoteUrl`, renamed and exported: one clone/remote URL -> lowercased host, or null).
- Produces: `export function gitRemoteHostsOf(remoteVerboseOutput: string): readonly string[]` (unchanged behaviour: deduped, lowercased, order of first appearance).

- [ ] **Step 1: Write the failing tests**: move the existing `gitRemoteHostsOf` cases from `packages/nax/test/unit/chat/web/wiring.test.ts` into `remote-hosts.test.ts` unchanged, and add `remoteUrlHost` cases: `"https://GitHub.com/a/b.git"` -> `"github.com"`; `"git@gitlab.example.com:g/r.git"` -> `"gitlab.example.com"`; `"ssh://git@host.io:2222/r"` -> `"host.io"`; `"file:///tmp/r"` -> `null`; `"/local/path"` -> `null`; `"host:"` -> `null`; `"not a url ::"` -> `null`.
- [ ] **Step 2: Run** `cd packages/nax-agent && bun test test/unit/web/remote-hosts.test.ts` - FAIL (module missing).
- [ ] **Step 3: Implement** `remote-hosts.ts` by moving the code verbatim (rename `hostOfRemoteUrl` -> `remoteUrlHost`); add both names to `src/web/index.ts`; switch `wiring.ts` to the import.
- [ ] **Step 4: Run** the new test and `cd packages/nax && bun test test/unit/chat/web/` - PASS.
- [ ] **Step 5: Commit** `refactor(nax-agent): move git remote host parsing into the web module`

### Task 3: `createSessionWeb`

**Files:**
- Create: `packages/nax-agent/src/web/session-web.ts`
- Test: `packages/nax-agent/test/unit/web/session-web.test.ts`
- Modify: `packages/nax-agent/src/web/index.ts`; `packages/nax/src/chat/web/settings.ts` (delete the local list; `export { DEFAULT_WEB_EXPOSED_DOMAINS } from "@nathapp/nax-agent/internal"` so nax importers are unchanged)

**Interfaces:**
- Consumes: existing `createWebExposure`, `createWebToolProvider`, `createWebExposureGuard`, `createSearchBackend`, `DEFAULT_SANDBOX_CONFIG`, `SandboxConfig`.
- Produces:

```ts
export const DEFAULT_WEB_EXPOSED_DOMAINS: readonly string[]; // moved verbatim from nax settings.ts, same order

export interface SessionWebOptions {
  /** A backend the host built with createSearchBackend; absent = fetch only. */
  readonly search?: SearchBackend;
  /** The configured search base URL (searxng); its origin is exempt from the fetch address check. */
  readonly searchBaseUrl?: string;
  readonly maxResults: number;
  readonly fetch: { readonly maxBytes: number; readonly timeoutMs: number };
  /** Absent = DEFAULT_WEB_EXPOSED_DOMAINS. An empty list is kept as empty. */
  readonly exposedAllowedDomains?: readonly string[];
  /** Hosts already read by the host (git remotes, clone URLs); appended after the exposed list. */
  readonly remoteHosts: readonly string[];
  /** The host's configured sandbox; absent = DEFAULT_SANDBOX_CONFIG. */
  readonly sandbox?: SandboxConfig;
  /** A restored exposure snapshot. */
  readonly snapshot?: WebExposureSnapshot;
}

export interface SessionWeb {
  readonly provider: ToolProvider;
  readonly guard: WebExposureGuard;
  readonly exposure: WebExposure;
  /** The sandbox the session must open with (pass to nativeBackend's `sandbox`). */
  readonly sandbox: SandboxConfig;
}

export function createSessionWeb(opts: SessionWebOptions): SessionWeb;
```

  Rules (exactly today's `createChatWeb` after settings/env/git): `exposure = createWebExposure(snapshot)`; provider gets `search` only when given (the host builds it, so nax chat keeps its `_chatWebDeps.createSearchBackend` seam); provider `allowOrigins` = origin of `searchBaseUrl` when set and parseable, else `[]`; guard `exposedAllowedDomains = [...(exposedAllowedDomains ?? DEFAULT_WEB_EXPOSED_DOMAINS), ...remoteHosts]`, `configuredAllowedDomains = sandbox?.network.allowedDomains` (the ORIGINAL list); returned `sandbox` = the given/default sandbox with `network.allowedDomains: ["*"]` only when its own `allowedDomains` is `undefined`, else unchanged.

- [ ] **Step 1: Write the failing tests** in `session-web.test.ts`:
  - `"no search: provider advertises fetch only"` (tool names of `provider` contain `fetch`, not `search`).
  - `"search given: provider advertises search and fetch"`.
  - `"no sandbox: opens every host and leaves the guard's configured list unset"`: `sandbox.network.allowedDomains` toEqual `["*"]`; mark exposed via `exposure.markExposed(new Date())`; `guard.exposedNetwork()` toEqual `[...DEFAULT_WEB_EXPOSED_DOMAINS, "github.com"]` with `remoteHosts: ["github.com"]`.
  - `"a configured sandbox list is kept and intersects the exposed list"`: sandbox `allowedDomains: ["registry.npmjs.org", "example.com"]` -> returned sandbox list unchanged; after exposure `guard.exposedNetwork()` toEqual `["registry.npmjs.org"]`.
  - `"an empty exposed list stays empty plus remotes"`: `exposedAllowedDomains: []`, `remoteHosts: ["git.example.com"]` -> exposed network `["git.example.com"]`.
  - `"searxng base URL origin is exempt"`: `searchBaseUrl: "http://10.0.0.5:8080/x"` -> fetching `http://10.0.0.5:8080/page` through the provider is not refused by the address check (use `_webProviderDeps` seam as `provider-fetch.test.ts` does), while `http://10.0.0.6/` is.
  - `"a restored exposed snapshot asks from the first call"`: snapshot with `exposedAt` set -> `guard.assess({ tool: "Bash", input: { command: "git push" }, root: "/r", resolvedPaths: [], sandboxed: true })` returns `rule: "web-exposure"`.
  - `"DEFAULT_WEB_EXPOSED_DOMAINS is unchanged"`: toEqual the 14-entry list from `packages/nax/src/chat/web/settings.ts:37` in the same order.
- [ ] **Step 2: Run** `cd packages/nax-agent && bun test test/unit/web/session-web.test.ts` - FAIL.
- [ ] **Step 3: Implement** `session-web.ts` with the signature and rules above; export from `src/web/index.ts`; move the list out of nax `settings.ts` as described.
- [ ] **Step 4: Run** the new test, then `cd packages/nax && bun test test/unit/chat/web/` - PASS.
- [ ] **Step 5: Commit** `feat(nax-agent): add createSessionWeb, the host-neutral web session wiring`

### Task 4: nax chat calls `createSessionWeb`; fence covers the new entry

**Files:**
- Modify: `packages/nax/src/chat/web/wiring.ts` (`createChatWeb` body: settings -> `createSessionWeb({ search: searchBackendOf(settings), searchBaseUrl: settings.search?.baseUrl, maxResults, fetch, exposedAllowedDomains: settings.exposedAllowedDomains, remoteHosts, sandbox: config.execution.sandbox, snapshot: meta?.web })`; delete `chatSandbox`, `exposedAllowedDomainsOf`'s list-joining (keep the git read + F10 degrade), `searchAllowOrigins` (keep an exported shim only if tests import it; otherwise move its tests to Task 3's file), `backendOptions`/`searchBackendOf` stay and feed `search`)
- Modify: `packages/nax/scripts/check-web-chat-only.ts`, `packages/nax/test/unit/scripts/check-web-chat-only.test.ts`

**Interfaces:**
- Consumes: Task 3 `createSessionWeb`, `SessionWeb`; Task 2 `gitRemoteHostsOf`.
- Produces: `ChatWeb` stays `{ provider, guard, exposure, sandbox }` (now `= SessionWeb`), `createChatWeb` signature unchanged.
- Fence: `WEB_FACTORY_NAMES` adds `"createSessionWeb"`; the entry regex matches `@nathapp/nax-agent/internal` and `@nathapp/nax-agent/web` (and deeper paths of each).

- [ ] **Step 1: Write the failing fence tests**: a fixture file outside `src/chat/web/wiring.ts` importing `{ createSessionWeb } from "@nathapp/nax-agent/web"` -> exit 1 naming the file; same import inside `src/chat/web/wiring.ts` -> exit 0; `import type { SessionWeb } from "@nathapp/nax-agent/web"` elsewhere -> exit 0 (types are not factories).
- [ ] **Step 2: Run** `cd packages/nax && bun test test/unit/scripts/check-web-chat-only.test.ts` - FAIL.
- [ ] **Step 3: Implement** the fence change and the `wiring.ts` refactor (wiring imports `createSessionWeb` from `@nathapp/nax-agent/internal`, keeping nax on the internal entry).
- [ ] **Step 4: Run** `cd packages/nax && bun test test/unit/chat/web/ test/unit/scripts/check-web-chat-only.test.ts test/unit/chat/` and `bun scripts/check-web-chat-only.ts` - PASS with no assertion edits in `wiring.test.ts` (import-path edits only).
- [ ] **Step 5: Commit** `refactor(chat): build the chat web session through createSessionWeb`

### Task 5: Public `@nathapp/nax-agent/web` entry

**Files:**
- Create: `packages/nax-agent/src/web/public.ts`
- Modify: `packages/nax-agent/package.json` (`exports["./web"] = "./src/web/public.ts"`; mirror in `scripts/stage-publish.ts` / `tsconfig.build.json` if they enumerate entries - check how `./mcp` is staged and do the same), `README.md` (entry list line + a "Web tools (`@nathapp/nax-agent/web`)" section: what it gives, a 15-line `createSessionWeb` + `nativeBackend({ toolProviders: [web.provider], sandbox: web.sandbox, hostPorts: { webExposure: web.guard } })` example, persisting `exposure.onChange`, recording typed URLs with `extractWebUrls`), `CHANGELOG.md`
- Test: `packages/nax-agent/test/unit/web/public-entry.test.ts`

**Interfaces:**
- Produces, exactly these runtime names: `createSessionWeb`, `DEFAULT_WEB_EXPOSED_DOMAINS`, `createWebToolProvider`, `createSearchBackend`, `createWebExposure`, `createWebExposureGuard`, `extractWebUrls`, `normalizeWebUrl`, `remoteUrlHost`, `gitRemoteHostsOf`, `WEB_SEARCH_KEY_ENV`, `WEB_SEEN_URL_CAP`; and types `SessionWeb`, `SessionWebOptions`, `SearchKey`, `SearchBackend`, `WebSearchBackendId`, `WebSearchResult`, `WebExposure`, `WebExposureSnapshot`, `WebExposureGuard`, `WebGuardDecision`, `WebCallAssessment`, `WebToolProviderOptions`.

- [ ] **Step 1: Write the failing test** `public-entry.test.ts`: `import * as web from "@nathapp/nax-agent/web"`; `Object.keys(web).sort()` toEqual the 12 runtime names sorted; no key starts with `_`; `"fenceWebContent" in web` is false.
- [ ] **Step 2: Run** `cd packages/nax-agent && bun test test/unit/web/public-entry.test.ts` - FAIL (entry missing).
- [ ] **Step 3: Implement** `public.ts` (explicit named re-exports, no `export *`), the package export, staging, README, CHANGELOG (`### Added - @nathapp/nax-agent/web public entry; createSessionWeb; function-form search keys`).
- [ ] **Step 4: Verify** `cd packages/nax-agent && bun test test/unit/web/ && bun run check:api && bun run build` - PASS; the built `dist` (or staged output) contains the `web` entry the same way it contains `mcp`.
- [ ] **Step 5: Commit** `feat(nax-agent): publish the web tools as @nathapp/nax-agent/web`

### Task 6: Full gate and PR

- [ ] **Step 1:** `cd packages/nax-agent && bun run test && bun run check:all`
- [ ] **Step 2:** `cd packages/nax && bun run test && bun run check:all && bun test test/ui/chat/`
- [ ] **Step 3:** repo root: `bun run check:all && bun run typecheck`
- [ ] **Step 4:** live check, $0: in a throwaway repo with `chat.web.enabled: true` and no search key, `bun run dev chat` from `packages/nax` shows the same "web search is off: set ..." notice as global 0.94.9.
- [ ] **Step 5:** code review (fresh reviewer) BEFORE push; fold findings (max 2 rounds).
- [ ] **Step 6:** push + open PR = ASK the user first. PR body says "an embedder", one closing keyword per issue if an issue is filed. Release = user's call.
