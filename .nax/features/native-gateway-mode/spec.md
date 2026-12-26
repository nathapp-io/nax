# SPEC: Gateway mode for the native agent

Closes: #3243

## Summary

One setting, `agent.native.gateway`, makes nax send native provider requests to a pass-through gateway at `<gateway url>/p/<provider>/<original path>`, carrying one gateway key in place of the provider's own credential. nax keeps its own model catalog, request bodies, session headers and user agent. The first gateway of this kind is torii (https://github.com/nathapp-io/torii).

## Motivation

A pass-through gateway holds the real provider credentials, with several accounts per provider, and hands callers its own keys. Today the only way to point nax at one is `agent.native.catalogOverrides[].baseUrl`, which:

- requires declaring at least one model per entry (`models` has a minimum of 1);
- takes one base URL per provider, while pi-ai 1.11.0 gives `opencode-go` four (`https://opencode.ai/inference/go/openai/v1`, `.../anthropic`, `.../google/v1beta`, `.../systemone/v1`);
- leaves the credential per provider, so pointing one install at a gateway means rewriting each stored provider credential;
- is set provider by provider.

## Design

### Approach

Applies to: all stories.

A provider is **routed** when `agent.native.gateway` is set, the provider is not `openai-codex`, its id is not `gateway` (reserved for the gateway credential, never routed), and `gateway.providers` is absent or lists it. A request is **routed** when its provider is routed and its model's protocol is not `openai-codex-responses`.

For a routed request:

1. The URL the request is sent to is `<gateway url without trailing slash>/p/<provider><path and query of the URL nax would have called>`.
2. The API key handed to the wire library is the gateway key. The provider's stored credential, exec-helper credential and environment variable are not read for the request.
3. There is no direct fallback. A gateway failure is classified by HTTP status, as a provider failure is today, and nax's existing agent fallback reacts.

The provider id `gateway` is reserved. With a gateway set, a model request or a classify call for provider id `gateway` (for example an introduced `catalogOverrides` provider of that name) fails before any credential read or network call, because today's credential lookup by provider id would send the stored gateway key to that provider's own URL. A request fails with an auth-kind error; a classify call returns `status: "error"`, its form of that failure. Both messages say the id `gateway` is reserved.

Any other provider that is not routed behaves exactly as today. With no gateway setting, every behaviour is unchanged and no new property appears on any options object, result or report, with one exception: `requestTag` is set whenever `featureName` and `storyId` are known, and it has no effect without `gateway.tagHeader`.

The layers are: `@nathapp/nax-ai` owns a generic gateway option (it knows nothing of nax config, the credential store layout, or features and stories); `@nathapp/nax-agent` turns its own gateway options into that option; `@nathapp/nax` owns the config key and passes it to every place native options are built; `@nathapp/nax-agent-acp` does the same for its own config subset.

### Facts about the wire library this design rests on (US-001, US-002, US-003)

Read in `@earendil-works/pi-ai` 1.11.0.

- When a request option `apiKey` is given and the provider has API-key auth, pi resolves auth from that key and does not read the credential store (`dist/auth/resolve.js`).
- pi derives request-body behaviour from `model.baseUrl`, for example `supportsMessageThreads` when the URL contains `api.anthropic.com`, and several `openai-completions` compatibility flags. So the model handed to pi keeps its real base URL, and the origin is replaced on the outgoing URL (a `fetch` option, which all four chat protocols and every classifier call honour). This also covers bundled models, `catalogOverrides` base URLs, introduced providers and any base URL pi derives from auth.
- pi's `openai-responses` code treats provider `openai` with base URL exactly `https://api.openai.com/v1` and a key not starting with `sk-` as a ChatGPT sign-in token and drops request fields (`isChatGPTSignIn` in `dist/api/openai-responses.js`). A routed request must not take that path. Handing pi a copy of the model whose base URL has a trailing slash is one way.
- Declared model headers are merged over the key header pi sets, so a declared credential header would replace the gateway key with a provider secret. Routed requests drop declared credential headers.

### Routing in nax-ai (US-001, US-002, US-003)

New module `packages/nax-ai/src/protocols/gateway.ts`, exported from `packages/nax-ai/src/index.ts`:

```ts
export interface GatewayOptions {
  readonly url: string;
  /** Absent means every provider except `openai-codex`. */
  readonly providers?: readonly string[];
  /** The gateway key; undefined or "" means none is available. */
  readonly key: () => Promise<string | undefined>;
}

export function isGatewayRouted(
  gateway: { readonly providers?: readonly string[] } | undefined,
  provider: string,
): boolean;

export function gatewayRequestUrl(requestUrl: string, gatewayUrl: string, provider: string): string;
```

Declared credential header names, compared without regard to case: `authorization`, `proxy-authorization`, `x-api-key`, `api-key`, `x-goog-api-key`, `cf-aig-authorization`, `cookie`. On a routed request, headers with these names that come from a model or provider declaration, or from the caller's request headers, are dropped before the request is built. Headers pi itself builds from the key are kept.

Both SDKs under pi add headers from the environment (`ANTHROPIC_CUSTOM_HEADERS`, `OPENAI_CUSTOM_HEADERS`) after nax-ai has filtered its own, and those lines override the SDK's auth headers. So the routed `fetch` wrapper applies the rule again to the outgoing request: it drops every listed credential header whose value does not contain the gateway key. It does not add a key header back. If an environment line replaced the key header, the request goes without a key and the gateway's refusal is classified as usual.

A routed request does not follow HTTP redirects, so the gateway key is never sent to another host.

A classify call never rejects: a missing key, an empty key or a throwing `gateway.key` gives a result with `status: "error"` and no network call.

`packages/nax-ai/src/protocols/pi-client.ts` is already far over the size guideline; keep the new logic in `gateway.ts`.

This design changes these symbols. A baseline only locates the code; it is never the interface to implement.

**`ProtocolOptions`** — `packages/nax-ai/src/protocols/pi-protocols.ts:45` (US-002)
- Baseline: `credentials?`, `transport?`, `clientApp?`, `providerOverrides?`
- Target: the same, plus `readonly gateway?: GatewayOptions`

**`ClassifierOptions`** — `packages/nax-ai/src/classify/types.ts:67` (US-001)
- Baseline: `{ credentials?, clientApp? }`
- Target: `{ credentials?, clientApp?, gateway?: GatewayOptions }`

Read, not changed: `createPiDeps(options, streamSimple?, authResolver?)` (`pi-client.ts:1333`), which calls `resolver.resolve` at `pi-client.ts:1372`; `AuthResolutionError(providerId, cause)` and `classifyThrown` (`protocols/errors.ts`), which make an auth-kind `ProtocolError` and keep `cause`; `observeErrorResponses(onResponse)` (`protocols/error-response-fetch.ts`); `createClassifier(options, piClassify?)` (`classify/pi-classifier.ts:60`).

### Gateway options and key in nax-agent (US-004, US-005)

A new `NativeGatewaySchema` (in `packages/nax-agent/src/config/`, exported from `@nathapp/nax-agent/internal`, following `SandboxConfigSchema`) is the single validation of the setting. It is a strict object:

```json
{
  "url": "https://gateway.example.net",
  "allowInsecureHttp": false,
  "providers": ["anthropic", "opencode-go"],
  "keyEnv": "NAX_GATEWAY_KEY",
  "tagHeader": "x-request-tag"
}
```

| Field | Rule |
|:---|:---|
| `url` | required; `http:` or `https:`; no userinfo, query or fragment; a trailing slash is ignored |
| `allowInsecureHttp` | optional boolean; plain `http:` to a host other than `localhost`, `127.0.0.1`, `::1` or `[::1]` is refused without it (the rule of `isRemotePlainHttp`, `packages/nax/src/config/schemas-model.ts:186`) |
| `providers` | optional non-empty array of provider ids |
| `keyEnv` | optional environment variable name, `^[A-Za-z_][A-Za-z0-9_]*$`; default `NAX_GATEWAY_KEY` |
| `tagHeader` | optional HTTP token; not one of the credential header names |

The public type is `NativeGatewayOptions`. The public constants `GATEWAY_CREDENTIAL_ID` (`"gateway"`) and `DEFAULT_GATEWAY_KEY_ENV` (`"NAX_GATEWAY_KEY"`) are exported too.

**Key order.** Read the credential store entry `gateway`. An `api-key` entry with a non-empty key is the gateway key. Any other entry under that id means no key. With no entry, the value of the variable named `keyEnv` is the key; unset or empty means no key. A store read that fails is an auth failure and the variable is not consulted. The store is the one the client is built with (`BuildNativeClientOptions.credentials`), else `naxCredentialStore()`. An exec helper is asked for `{"version":1,"providerId":"gateway"}` like any other id.

Storing the key needs no new command: `nax auth import --from <file>` with `{"gateway": {"type": "api_key", "key": "..."}}` stores it, an exec helper can serve it, and `nax auth rm gateway` removes it.

**Client memo.** The process keeps one client per distinct gateway setting (`url`, `providers`, `keyEnv`). A client built for one setting is never returned for another. The existing refusal of a second catalog-override set is unchanged. Catalog lookups that pass no gateway send no request and need no change.

**`BuildNativeClientOptions`** — `packages/nax-agent/src/native/client.ts:48`
- Baseline: `{ transportRetries?, credentials? }`
- Target: the same, plus `gateway?: NativeGatewayOptions`

**`getNativeClient`** — `client.ts:191`
- Baseline: `getNativeClient(catalogOverrides = [])`
- Target: `getNativeClient(catalogOverrides = [], gateway?: NativeGatewayOptions)`

**Options that gain an optional `gateway?: NativeGatewayOptions`**
- `NativeClassifyOptions` — `native/model-classify.ts:18`, baseline `{ model, timeoutMs }`
- `ModelClassifyOptions` — `native/command-classifier.ts:28`, baseline `{ model, timeoutMs }`
- `BuildCommandShadowOptions` — `command-safety/build.ts:27`, baseline `{ config, outputDir, runId, storyId?, env }`

The `shadow.url` backend of command safety (`createSystemOneClient`) is not a native provider and is not routed.

### Requests and the tag header in nax-agent (US-006)

**Options that gain an optional `gateway?: NativeGatewayOptions`**
- `NativeSessionAdapterOptions` — `native/session-adapter.ts:109`, baseline `{ credentials?, ownClient? }`
- `NativeCompleteContext` — `native/complete.ts:30`, baseline `{ catalogOverrides, sessionKey }`
- `NativeBackendOptions` — `session/native-backend-options.ts:20`; its strict `OptionsSchema` (`:95`) must accept `gateway` through `NativeGatewaySchema`

A session that has its own credential store reads the gateway key from that store, not from `naxCredentialStore()`. An adapter that owns its client passes both `credentials` and `gateway` to the client build.

When `gateway.tagHeader` is set, a request carries that header with the session's `requestTag` as its value only if the provider is routed and the tag is non-empty printable ASCII (`^[\x20-\x7E]+$`). Otherwise no tag header is sent; the tag is never altered. This applies to every model request of a session, compaction summaries included, and to one-shot completions.

**`OpenSessionOpts`** — `session/session-types.ts:92`
- Baseline: no tag field
- Target: plus `requestTag?: string` (native only; ACP ignores it)

**`NativeCompleteOptions`** — `native/complete.ts:17`
- Baseline: `{ model, maxTokens?, timeoutMs?, signal? }`
- Target: the same, plus `requestTag?: string`

The tag is kept per session name in `NativeSessionState` (`native/session/session.ts:47`), set at open and cleared by `clearNativeSessionState`. `session-adapter.ts` is close to the 600-line limit.

### Credential presence and failure text in nax-agent (US-007)

A routed provider has credentials exactly when a gateway key is available. New public exports: `hasGatewayKey(gateway: NativeGatewayOptions): Promise<boolean>` (reads `naxCredentialStore()` and the environment by the key order above, and rejects when the store read fails) and a re-export of `isGatewayRouted`.

**`NativeSessionAdapter.hasCredentials()`** — `native/session-adapter.ts:170`
- Baseline: true for an owned store, exec source, any stored entry, a set `authEnv` variable or any ambient credential
- Target, with a gateway: an owned store and an exec source answer true as today; true when the gateway key is available; otherwise the existing stored, `authEnv` and ambient checks count only providers that are not routed, and the stored `gateway` entry counts for nothing. An error still answers true.

**`providersWithoutCredentials`** — `native/auth.ts:316`
- Baseline: `providersWithoutCredentials(providerIds)`
- Target: `providersWithoutCredentials(providerIds, gateway?)`; a routed id is reported missing exactly when no gateway key is available, and neither its store entry nor its environment is read

**`anyAmbientCredential`** — `native/auth.ts:391`
- Baseline: `anyAmbientCredential()`
- Target: `anyAmbientCredential(include?: (providerId: string) => boolean)`; only included providers are probed

**`nativeTierProviders`** — `native/tier-providers.ts:23`
- Baseline: leaves out every `catalogOverrides` provider
- Target: `NativeTierConfig.agent.native` also carries `gateway?`; an override provider is left out only when it is not routed

**`toAdapterFailure`** — `native/errors.ts:116`
- Baseline: `toAdapterFailure(protocolError)`
- Target: `toAdapterFailure(protocolError, routed?: { readonly keyEnv: string })`; with `routed`, an auth failure keeps its `outcome` and `category` and its `message` names the `gateway` credential and `keyEnv`

For a routed provider the `auth` stamp of a result is the identity the credential store observed for `gateway` (`authFields`, `native/adapter-deps.ts:56`); a key from the environment leaves no stamp.

### Config in nax (US-008)

`AgentNativeConfigSchema` (`packages/nax/src/config/schemas-infra.ts:437`, strict) gains `gateway: NativeGatewaySchema.optional()`, with no default.

**`AgentNativeConfig`** — `config/runtime-types-agent.ts:154`
- Baseline: `{ instructionFileName?, transportRetry?, catalogOverrides? }`
- Target: the same, plus `gateway?: NativeGatewayOptions`

`agent.native.gateway` is global-only because it redirects where credentials are sent. `rejectGlobalOnlyKeys` (`config/global-only-keys.ts:93`), which already covers the project, project local, profile, CLI, package and package-profile layers, refuses it with `NaxError` code `GATEWAY_CONFIG_NOT_GLOBAL`.

Agent commands must not see the gateway key, as they do not see `ANTHROPIC_API_KEY`. `foldExtraStripEnvVars` (`config/strip-env-fold.ts`), which both config validation exits call, also appends `keyEnv` (default `NAX_GATEWAY_KEY`) to `quality.stripEnvVars` when a gateway is set.

`FIELD_DESCRIPTIONS` (`cli/config-descriptions.ts`) gains `agent.native.gateway` and one entry per field. The `agent.native.gateway` text says how to store the key (`nax auth import`, id `gateway`, or the `NAX_GATEWAY_KEY` variable). `nax config` shows the setting; it holds no secret.

`mergeNativeConfig` (`config/merge.ts:31`) already keeps root fields a package does not set; it is not changed.

### The run path in nax (US-009)

The request tag is `<featureName>/<storyId>`, set only when both are known and non-empty.

**`NativeAgentAdapter` constructor** — `packages/nax/src/agents/native-agent/index.ts:49`
- Baseline: `(supportedTiers, catalogOverrides = [], sessions?)`
- Target: `(supportedTiers, catalogOverrides = [], sessions?, gateway?)`

`createAgentRegistry` (`agents/registry.ts:131`) passes `config.agent?.native?.gateway`. `NativeAgentAdapter.complete` passes the gateway and the tag built from `options.featureName` and `options.storyId` to `nativeComplete`. `openSessionExtras` (`session/open-session-extras.ts:16`) sets `requestTag` from the open request's `featureName` and `storyId`; `session/manager.ts` needs no change because it already passes the whole request.

### Chat and classifiers in nax (US-010)

Each of these passes `config.agent?.native?.gateway`, and adds no property when it is absent:

- `sessionOptions` in `chat/open-chat-session.ts:187` and `subagentSessionOptions` in `chat/subagent-session.ts:90`, to `nativeBackend`;
- `deps.buildCommandShadow` calls in `chat/open-chat-session.ts:480` and `interaction/dispatch-ask.ts:174`;
- `createStoryClassify` (`routing/classifier/client.ts:148`, baseline `{ model?, timeoutMs }`, target `{ model?, timeoutMs, gateway? }`), called from `routing/classifier/run.ts:310`.

### Precheck in nax (US-011)

`checkModelResolution` (`precheck/checks-model-resolution.ts:93`), part of the light precheck `nax doctor` runs, adds warning-tier checks when a gateway is set: one when no gateway key is available, one when `providers` lists `openai-codex`. A key lookup that throws is reported as a warning check naming the error code; the precheck report still completes. For routed providers it no longer emits the `catalogOverrides` base-URL redirect warning or the `catalog-endpoints` warnings, because the provider's host is not contacted and its credential is not sent.

`findMissingNativeCredentials` (`precheck/checks-native-credentials.ts:42`) passes the gateway to `providersWithoutCredentials`. `describeMissingNativeCredentials` (`:51`) tells a routed provider's user to set the `gateway` credential or the `keyEnv` variable, not to run `nax auth login <provider>`; `MissingNativeCredential` gains an optional field to carry that.

### Auth list and re-login hints in nax (US-012)

`collectAuthList(providerIds)` (`cli/auth-list.ts:133`, signature unchanged) reads the gateway from the global layer, `config.json` with `config.local.json` deep-merged over it (as `loadGlobalConfigRaw` in `config/global-files.ts` does), by a new reader beside `readGlobalAuthConfig` (`config/auth.ts:36`).

**`AuthListReport`** — `cli/auth-list.ts:24`
- Baseline: `{ source, helper?, providers }`; each provider row `{ providerId, stored, exec?, ambient, available }`
- Target: the report gains `gateway?: { url: string; providers?: string[]; keyAvailable: boolean; error?: string }`; a routed row gains `routed: true` and its `available` equals `keyAvailable`

A key lookup that throws gives `keyAvailable: false` with the error code in `error`, and the providers are still listed. When a gateway is configured, the `gateway` credential entry is not listed as a provider row.

The text output adds one line naming the gateway URL and either the listed providers or all native providers, and marks each routed row `via gateway`. `renderAuthListText` returns early with `No credentials stored...` when there are no rows; the gateway line is printed before that return. An invalid gateway block is a `NaxError` with code `GATEWAY_CONFIG_INVALID`.

**`AuthCoordinator`** — `agents/auth-cooldown.ts:151`, constructed at `agents/manager.ts:108`
- Baseline: `(store, deps, logger)`
- Target: `(store, deps, logger, gateway?)`; for a routed provider the stamp, the credential re-read and the re-login hint use the `gateway` credential instead of the provider's

The re-login notice of a routed provider does not come from `authReloginHint(providerId, ...)` with the id swapped, which would suggest the unsupported `nax auth login gateway`. Its text is exactly, with `<provider>` the real provider and `<keyEnv>` the configured or default variable name:

```
Gateway key was rejected for <provider>. Replace the "gateway" credential with nax auth import, or update <keyEnv>.
```

`AgentManager.markUnavailable` does not go through the coordinator today: it calls `authStampFor(agent, reason, authModel ?? modelId, _agentManagerDeps)` at `agents/manager.ts:163`. That call becomes a coordinator method, so the gateway mapping applies there too. The stamp keeps `providerId` as the real provider, because the cooldown store scopes on it, and takes its `fingerprint` from the `gateway` credential. `report` and both loops of `refreshAuthCooldowns` (`auth-cooldown.ts:103`) use the same mapping. `agents/manager.ts` is at the 600-line limit: change lines 108 and 163 and the import on line 23 without adding lines.

### The ACP server (US-013)

`nax-agent-acp` reads only the global `config.json` today, while nax also merges the global `config.local.json` over it. Its reader must not drop a gateway silently, because the built-in defaults would call providers directly. So `agent.native.gateway` is read from `config.json` with `config.local.json` applied over it: the two gateway objects merge key by key, and an array value from the local file replaces the shared one. The other settings are still read from `config.json` only.

- A valid `agent.native.gateway` is carried through `NaxConfigSubset` (`server/nax-config.ts:39`), `ServerOptions` (`server/options.ts:23`) and `NativeOpenDeps` (`server/open-session.ts:65`) to `nativeBackend`. Validation is by building a `nativeBackend` with a probe model, as `compactionFrom` does.
- **`LoadedNaxConfig`** — `nax-config.ts:48`. Baseline: `{ config, warning? }`. Target: the same, plus `refusal?: string`, set when either file has `agent.native.gateway` and the merged block is invalid, `config.local.json` exists but cannot be parsed, or any other problem would make the reader fall back to defaults. The server then does not start (exit code 2).
- The gateway is read at start-up, like the catalog overrides; a config reload does not change it.
- On reload (`reloadOptions`, `server/main.ts:147`; today `problem = reloaded.warning ?? ...` at `:150`) a `refusal` counts as a problem: it is logged and returned, and no new options are returned, so the previous ones stay in force.
- `loadServerAuth` (`server/auth.ts:119`) checks a routed provider's credentials with `providersWithoutCredentials([provider], gateway)`, including a routed `catalogOverrides` provider, and advertises no terminal login method for a routed provider.

### Failure Handling

Applies to: background.

| Situation | Behaviour | Story |
|:---|:---|:---|
| No gateway key for a routed request | auth-kind error naming the gateway key, before any network call; no direct fallback | US-003 |
| No gateway key, or a throwing key lookup, on a routed classify call | `status: "error"` result; no network call | US-001 |
| Gateway key lookup throws on a request (store or exec helper fault) | auth-kind error keeping the cause; variable not consulted | US-003, US-005 |
| Gateway key lookup throws in precheck | warning check; the report completes | US-011 |
| Gateway key lookup throws in `nax auth list` | `keyAvailable: false` with an error code; providers still listed | US-012 |
| Model request or classify call for provider id `gateway` while a gateway is set | refused before any credential read or network call | US-001, US-003 |
| Gateway answers 401 or 403 | `fail-auth` whose message names the gateway credential | US-007 |
| Gateway answers a redirect | not followed; the request fails | US-001, US-002 |
| Other gateway status or connection fault | classified as today | US-003 |
| Invalid gateway block, nax | config load fails | US-008 |
| Invalid gateway block, ACP server | the server refuses to start; on reload the previous options are kept | US-013 |
| `providers` lists `openai-codex` | ignored for routing; precheck warns | US-011 |

## Out of Scope

- `openai-codex` (protocol `openai-codex-responses`) is not routed. A routed provider's local OAuth sign-in is not forwarded to the gateway; the gateway key replaces it.
- There is no fallback to a direct provider call when the gateway fails or the gateway key is missing.
- No request or response format translation, and no model catalog fetched from the gateway.
- Gateway error bodies and headers are not read to classify failures; classification stays by HTTP status.
- ACP agents (Claude Code, Codex, OpenCode and other non-native agents) are not changed.
- `agent.native.catalogOverrides` validation is not changed, including the `models` minimum and the fact that a project layer can set it.
- No change is made in the gateway itself (torii) or in koda.
- The tag value is not hashed, encoded or otherwise transformed.
- No documentation is written outside the in-code config description text.
- No new CLI subcommand or `nax auth` change is added for the gateway key; `nax auth login gateway` stays unsupported.
- US-002 only: a routed Cloudflare provider takes its account and gateway ids from the environment only; ids stored inside the provider's own credential are not read.
- US-002 only: a gateway key containing the text `sk-ant-oat` is read by the wire library as an Anthropic OAuth token; no handling is added.
- US-006 only: classifier and command-safety calls carry no tag header.
- The command-safety classifier backend configured by `shadow.url` is not a native provider and is not routed through the gateway.
- US-007 only: `buildConfigRequirements` (`nax config --json` requirements) is not changed to drop routed providers from its provider list.
- US-008 only: stripping the gateway key variable from commands run by `nax chat` sessions and ACP server sessions is not added; they treat it as they treat provider key variables today.
- US-012 only: environment references such as `$VAR` inside the gateway block are not expanded by `nax auth list`.
- US-012 only: the exec-helper status column of a routed provider row is still collected as today.
- US-013 only: with no gateway in the global `config.json`, a `config.local.json` that cannot be parsed contributes no gateway and is otherwise ignored, as today.

## Stories

### US-001: Gateway destination rule and routed classifier calls

Workdir: `packages/nax-ai`

No dependencies.

Add `gateway.ts` with `GatewayOptions`, `isGatewayRouted` and `gatewayRequestUrl`, export them, and add `ClassifierOptions.gateway` so a routed classify call goes to the gateway with the gateway key.

### US-002: Route protocol requests through the gateway

Workdir: `packages/nax-ai`

Depends on US-001

Add `ProtocolOptions.gateway` and send routed chat requests of all four protocols to the destination with the gateway key in place of the provider's credential, leaving body, session headers and user agent unchanged.

### US-003: Credential headers and failures on routed requests

Workdir: `packages/nax-ai`

Depends on US-002

Apply the credential-header rule to declared, caller and SDK environment headers, and give routed requests their missing-key, key-lookup and gateway-status failures.

### US-004: The gateway options schema in nax-agent

Workdir: `packages/nax-agent`

No dependencies.

Add `NativeGatewaySchema`, the `NativeGatewayOptions` type and the two public constants.

### US-005: Gateway key lookup and clients in nax-agent

Workdir: `packages/nax-agent`

Depends on US-003, US-004

Add the key lookup, one client per gateway setting, and the gateway on both classifier factories and the command shadow builder.

### US-006: Gateway on native sessions and completions, with the tag header

Workdir: `packages/nax-agent`

Depends on US-005

Pass the gateway from `nativeBackend`, `NativeSessionAdapter` and `nativeComplete` to the client, and add the opt-in tag header to routed requests.

### US-007: Credential presence and auth failures for routed providers

Workdir: `packages/nax-agent`

Depends on US-006

Apply the gateway to every credential-presence check, name the gateway in auth failures and stamp the gateway identity on results.

### US-008: The `agent.native.gateway` config key

Workdir: `packages/nax`

Depends on US-004

Add the schema field and type, the global-only refusal, the strip-list entry and the descriptions.

### US-009: Gateway on the run path

Workdir: `packages/nax`

Depends on US-006, US-008

Pass the gateway to the native adapter from the agent registry and set the request tag on completions and sessions.

### US-010: Gateway in chat and classifier calls

Workdir: `packages/nax`

Depends on US-006, US-008

Pass the gateway to chat sessions, chat subagents, the command shadow and the story classifier.

### US-011: Precheck for gateway mode

Workdir: `packages/nax`

Depends on US-007, US-008

Add the gateway warnings, drop the direct-destination warnings for routed providers, and make the native-credentials check gateway aware.

### US-012: Auth list and re-login hints for gateway mode

Workdir: `packages/nax`

Depends on US-007, US-008

Show the gateway and routed providers in `nax auth list`, and make auth cooldowns and hints use the gateway credential.

### US-013: Gateway in the ACP server

Workdir: `packages/nax-agent-acp`

Depends on US-006, US-007

Read, validate and pass the gateway in the ACP server, refusing to start instead of falling back.

### Context Files

**US-001**

- `packages/nax-ai/src/classify/pi-classifier.ts`
- `packages/nax-ai/src/classify/types.ts`
- `packages/nax-ai/src/index.ts`
- `packages/nax-ai/src/auth/pi-auth.ts`
- `packages/nax-ai/test/classify/classify.test.ts`

**US-002**

- `packages/nax-ai/src/protocols/pi-client.ts`
- `packages/nax-ai/src/protocols/pi-protocols.ts`
- `packages/nax-ai/src/protocols/error-response-fetch.ts`
- `packages/nax-ai/src/protocols/gateway.ts` — created by US-001, consumed here
- `packages/nax-ai/test/protocols/pi-client-custom-provider.test.ts`

**US-003**

- `packages/nax-ai/src/protocols/pi-client.ts`
- `packages/nax-ai/src/protocols/gateway.ts` — created by US-001, extended here
- `packages/nax-ai/src/protocols/request-headers.ts`
- `packages/nax-ai/src/protocols/errors.ts`
- `packages/nax-ai/test/protocols/pi-client-gateway.test.ts` — created by US-002

**US-004**

- `packages/nax-agent/src/config/schemas-sandbox.ts`
- `packages/nax-agent/src/index.ts`
- `packages/nax-agent/src/internal.ts`

**US-005**

- `packages/nax-agent/src/native/client.ts`
- `packages/nax-agent/src/native/model-classify.ts`
- `packages/nax-agent/src/native/command-classifier.ts`
- `packages/nax-agent/src/command-safety/build.ts`
- `packages/nax-agent/src/native/credentials/index.ts`

**US-006**

- `packages/nax-agent/src/native/session-adapter.ts`
- `packages/nax-agent/src/native/complete.ts`
- `packages/nax-agent/src/native/session/session.ts`
- `packages/nax-agent/src/native/session/session-summarizer.ts`
- `packages/nax-agent/src/session/native-backend.ts`

**US-007**

- `packages/nax-agent/src/native/auth.ts`
- `packages/nax-agent/src/native/session-adapter.ts`
- `packages/nax-agent/src/native/errors.ts`
- `packages/nax-agent/src/native/tier-providers.ts`
- `packages/nax-agent/test/unit/native/adapter-has-credentials.test.ts`

**US-008**

- `packages/nax/src/config/schemas-infra.ts`
- `packages/nax/src/config/global-only-keys.ts`
- `packages/nax/src/config/strip-env-fold.ts`
- `packages/nax/src/config/runtime-types-agent.ts`
- `packages/nax/src/cli/config-descriptions.ts`

**US-009**

- `packages/nax/src/agents/registry.ts`
- `packages/nax/src/agents/native-agent/index.ts`
- `packages/nax/src/session/open-session-extras.ts`
- `packages/nax/test/unit/session/open-session-extras.test.ts`

**US-010**

- `packages/nax/src/chat/open-chat-session.ts`
- `packages/nax/src/chat/subagent-session.ts`
- `packages/nax/src/interaction/dispatch-ask.ts`
- `packages/nax/src/routing/classifier/client.ts`
- `packages/nax/src/routing/classifier/run.ts`

**US-011**

- `packages/nax/src/precheck/checks-model-resolution.ts`
- `packages/nax/src/precheck/checks-catalog-endpoints.ts`
- `packages/nax/src/precheck/checks-native-credentials.ts`
- `packages/nax/test/unit/precheck/checks-native-credentials.test.ts`

**US-012**

- `packages/nax/src/cli/auth-list.ts`
- `packages/nax/src/config/auth.ts`
- `packages/nax/src/agents/auth-cooldown.ts`
- `packages/nax/src/agents/auth-relogin.ts`
- `packages/nax/src/agents/manager.ts`

**US-013**

- `packages/nax-agent-acp/src/server/nax-config.ts`
- `packages/nax-agent-acp/src/server/options.ts`
- `packages/nax-agent-acp/src/server/open-session.ts`
- `packages/nax-agent-acp/src/server/auth.ts`
- `packages/nax-agent-acp/src/server/main.ts`

### Creates

**US-001**

- `packages/nax-ai/src/protocols/gateway.ts`
- `packages/nax-ai/test/protocols/gateway.test.ts`

**US-002**

- `packages/nax-ai/test/protocols/pi-client-gateway.test.ts`

**US-003**

- `packages/nax-ai/test/protocols/pi-client-gateway-failures.test.ts`

**US-004**

- `packages/nax-agent/src/config/schemas-gateway.ts`
- `packages/nax-agent/test/unit/config/schemas-gateway.test.ts`

**US-005**

- `packages/nax-agent/src/native/gateway.ts`
- `packages/nax-agent/test/unit/native/gateway.test.ts`

**US-006**

- `packages/nax-agent/test/unit/native/gateway-requests.test.ts`

**US-007**

- `packages/nax-agent/test/unit/native/gateway-credentials.test.ts`

**US-008**

- `packages/nax/test/unit/config/loader-gateway.test.ts`

**US-009**

- `packages/nax/test/unit/agents/native/adapter-gateway.test.ts`

**US-010**

- `packages/nax/test/unit/chat/gateway-threading.test.ts`

**US-011**

- `packages/nax/src/precheck/checks-gateway.ts`
- `packages/nax/test/unit/precheck/checks-gateway.test.ts`

**US-012**

- `packages/nax/test/unit/cli/auth-list-gateway.test.ts`

**US-013**

- `packages/nax-agent-acp/test/unit/server/gateway.test.ts`

### Modifies

**US-004**

- `packages/nax-agent/api/nax-agent.api.txt` — the generated export list that the public-surface packaging test compares against; regenerate it with `bun run api:update` so it includes the new names `NativeGatewayOptions`, `NativeGatewaySchema`, `GATEWAY_CREDENTIAL_ID` and `DEFAULT_GATEWAY_KEY_ENV`.

**US-007**

- `packages/nax-agent/api/nax-agent.api.txt` — the same generated export list; regenerate it so it includes the new names `hasGatewayKey` and `isGatewayRouted`.

### Seams

- US-001 produces `gatewayRequestUrl`, `isGatewayRouted` and `GatewayOptions`; US-002 consumes them in the protocol request path, entered through `client.complete`.
- US-001 and US-002 produce `gateway` on `ClassifierOptions` and `ProtocolOptions`; US-005 passes it from `getNativeClient`, `createNativeClassify` and `buildCommandShadow`.
- US-003 produces the missing-key and key-lookup failures; US-005 reaches them through `getNativeClient`.
- US-004 produces `NativeGatewaySchema`; US-006 applies it in `parseNativeBackendOptions`, US-008 in the nax config schema.
- US-005 produces the client and options; US-006 consumes them from `createAgentSession`, `NativeSessionAdapter.sendTurn` and `nativeComplete`.
- US-006 produces `requestTag` and `gateway` on the nax-agent entry points; US-009 and US-010 consume them.
- US-007 produces `hasGatewayKey`, `isGatewayRouted` and the gateway parameter of `providersWithoutCredentials`; US-011, US-012 and US-013 consume them.

## Acceptance Criteria

In these criteria "the gateway" is `http://127.0.0.1:8060` unless stated, and "a fetch double" replaces `globalThis.fetch` and records each request.

### US-001

- [unit] `gatewayRequestUrl("https://opencode.ai/inference/go/openai/v1/chat/completions", "http://127.0.0.1:8060", "opencode-go")` returns `http://127.0.0.1:8060/p/opencode-go/inference/go/openai/v1/chat/completions`.
- [unit] `gatewayRequestUrl` with the gateway URL `http://127.0.0.1:8060/` returns no doubled slash before `p/`.
- [unit] `gatewayRequestUrl` keeps the query string of the request URL.
- [unit] `gatewayRequestUrl` with the gateway URL `https://gateway.example.net/llm` returns a URL that begins `https://gateway.example.net/llm/p/`.
- [unit] `isGatewayRouted({}, "anthropic")` returns true.
- [unit] `isGatewayRouted({ providers: ["opencode-go"] }, "anthropic")` returns false.
- [unit] `isGatewayRouted({ providers: ["anthropic"] }, "anthropic")` returns true.
- [unit] `isGatewayRouted({ providers: ["openai-codex"] }, "openai-codex")` returns false.
- [unit] `isGatewayRouted(undefined, "anthropic")` returns false.
- [unit] `isGatewayRouted({}, "gateway")` returns false.
- [integration] `classify` on a classifier created with `gateway`, for a routed provider's classifier model, sends its request to the URL `gatewayRequestUrl` gives for that model's direct URL, observed through a fetch double.
- [integration] That request's `authorization` header is `Bearer <gateway key>`.
- [unit] That call makes no `read` on the credential store for the model's provider.
- [unit] `classify` for a routed provider whose `gateway.key` resolves undefined returns a result with `status` `"error"`.
- [unit] That result's `message` contains `gateway key`.
- [unit] That call with no key makes no fetch call.
- [unit] `classify` for a routed provider whose `gateway.key` resolves `""` returns a result with `status` `"error"`.
- [unit] `classify` for a routed provider whose `gateway.key` rejects resolves to a result with `status` `"error"`.
- [integration] `classify` for a provider that is not in `gateway.providers` sends its request to the provider's own URL.
- [integration] With two real HTTP servers on loopback and no fetch double, where the gateway is the first and answers `302` with a `Location` on the second, a routed `classify` sends no request to the second server.
- [integration] With the same two servers, that `classify` returns a result with `status` `"error"`.
- [unit] `classify` on a classifier created with `gateway`, for a model whose `provider` is `gateway`, returns a result whose `message` contains `reserved`.
- [unit] Importing `isGatewayRouted` and `gatewayRequestUrl` from the package root and calling them succeeds.

**Out of scope:**
- Chat requests are routed by US-002 and US-003.

### US-002

All criteria call `complete` on a client from `createClient` whose protocols come from `defaultProtocols({ credentials, gateway })`.

- [integration] For a routed bundled `anthropic` model, the fetch double receives a URL beginning `http://127.0.0.1:8060/p/anthropic/`.
- [integration] For a model of an introduced `catalogOverrides`-style provider with `baseUrl` `https://llm.example.net/api/v1`, routed, the URL begins `http://127.0.0.1:8060/p/<provider id>/api/v1/`.
- [integration] For a bundled provider whose override sets `baseUrl` `https://mirror.example.net/alt`, routed, the URL begins `http://127.0.0.1:8060/p/<provider id>/alt`.
- [integration] For a routed `anthropic` model the request's `x-api-key` header equals the gateway key.
- [unit] A routed request makes no `read` on the credential store for the model's provider.
- [integration] With the provider's API key environment variable set to a sentinel, no header of a routed request contains the sentinel.
- [integration] A routed `anthropic` request has the same body as the direct request for the same input with a stored API key.
- [integration] A routed `openai` request with a gateway key that does not start with `sk-` has the same body as the direct request for the same input with an API key that does.
- [integration] A routed `opencode-go` request with a `sessionId` carries the same `x-opencode-session` header as the direct request.
- [integration] A routed request carries the same `User-Agent` header as the direct request.
- [integration] With two real HTTP servers on loopback and no fetch double, where the gateway is the first and answers `302` with a `Location` on the second, the second server receives no request from a routed call.
- [integration] With the same two servers, that routed call ends in an error.
- [integration] A request for a provider not in `gateway.providers` goes to the provider's own URL.
- [integration] That request carries the provider's stored key.
- [integration] A request for an `openai-codex` model, with a gateway whose `providers` is absent, goes to the provider's own URL.

**Out of scope:**
- Declared and environment credential headers and routed failure cases are US-003.

### US-003

All criteria call `complete` on a client from `createClient` whose protocols come from `defaultProtocols({ credentials, gateway })`.

- [integration] For each name `AUTHORIZATION`, `Proxy-Authorization`, `X-Api-Key`, `Api-Key`, `X-Goog-Api-Key`, `CF-AIG-Authorization` and `Cookie`, supplied as a declared provider header and as a caller request header with a sentinel value, no header of the routed request contains the sentinel.
- [integration] A routed request keeps a declared header `x-team: a`.
- [integration] With `ANTHROPIC_CUSTOM_HEADERS` set to `Authorization: Bearer env-secret`, no header of a routed `anthropic` request contains `env-secret`.
- [integration] With `OPENAI_CUSTOM_HEADERS` set to `api-key: env-secret`, no header of a routed `openai` request contains `env-secret`.
- [unit] With `gateway.key` resolving undefined, the stream of a routed request ends in an error event of kind `auth`.
- [unit] That error's message contains `gateway key`.
- [unit] That request makes no fetch call.
- [unit] With `gateway.key` resolving `""`, the stream of a routed request ends in an error event of kind `auth`.
- [unit] With `gateway.key` rejecting with an error object, the routed stream ends in an error of kind `auth`.
- [unit] That error object is reachable through the stream error's `cause` chain.
- [integration] A routed request whose gateway answers `429` ends in an error of kind `rate-limit`.
- [unit] With a gateway set, a stored `gateway` entry and an introduced provider named `gateway` with its own `baseUrl`, a request for its model ends in an error of kind `auth`.
- [unit] That request makes no fetch call.

**Out of scope:**
- A gateway response body that echoes the key is not redacted; error text is handled as provider error text is today.

### US-004

- [unit] `NativeGatewaySchema` accepts the full example object of Design § Gateway options and key in nax-agent.
- [unit] `NativeGatewaySchema` rejects a `url` with scheme `ftp:`.
- [unit] `NativeGatewaySchema` rejects a `url` that embeds a user name.
- [unit] `NativeGatewaySchema` rejects a `url` with a query string.
- [unit] `NativeGatewaySchema` rejects a `url` with a fragment.
- [unit] `NativeGatewaySchema` rejects `http://gateway.example.net` without `allowInsecureHttp`.
- [unit] `NativeGatewaySchema` accepts `http://gateway.example.net` with `allowInsecureHttp: true`.
- [unit] `NativeGatewaySchema` accepts `http://localhost:8060` without `allowInsecureHttp`.
- [unit] `NativeGatewaySchema` accepts `http://127.0.0.1:8060` without `allowInsecureHttp`.
- [unit] `NativeGatewaySchema` accepts `http://[::1]:8060` without `allowInsecureHttp`.
- [unit] `NativeGatewaySchema` rejects `providers: []`.
- [unit] `NativeGatewaySchema` rejects `keyEnv` `"1BAD"`.
- [unit] `NativeGatewaySchema` rejects `tagHeader` `"bad header"`.
- [unit] `NativeGatewaySchema` rejects `tagHeader` `"Authorization"`.
- [unit] `NativeGatewaySchema` rejects an unknown property.

**Out of scope:**
- Nothing reads the schema until US-006 and US-008.

### US-005

- [integration] A client from `getNativeClient([], gateway)` with an `api-key` store entry `gateway` sends that key on a routed request, even when `NAX_GATEWAY_KEY` is also set.
- [integration] With no `gateway` store entry, a routed request carries the value of `NAX_GATEWAY_KEY`.
- [integration] With `keyEnv: "EXAMPLE_GATEWAY_KEY"` and no store entry, a routed request carries the value of `EXAMPLE_GATEWAY_KEY`.
- [unit] With an `oauth` store entry `gateway` and `NAX_GATEWAY_KEY` set, a routed request fails with kind `auth`.
- [unit] That request with the `oauth` entry makes no fetch call.
- [unit] With a credential helper that fails for `gateway` and `NAX_GATEWAY_KEY` set, a routed request fails with kind `auth`.
- [unit] That request with the failing helper makes no fetch call.
- [unit] `getNativeClient([], a)` and `getNativeClient([], b)` with different gateway URLs build two clients.
- [unit] Two `getNativeClient` calls with equal gateway settings share one build.
- [integration] The function returned by `createNativeClassify({ model, timeoutMs, gateway })` sends a routed model's request to the gateway.
- [integration] `buildCommandShadow` with a `shadow.model` and `gateway`, after one observed command, sends the classifier request to the gateway.

**Out of scope:**
- The `onChange` guard applies to the `gateway` entry as to any entry; no new rule is added.

### US-006

- [integration] `nativeComplete` with `context.gateway` sends a routed model's request to the gateway.
- [integration] A turn of a session opened through `createAgentSession` with `nativeBackend({ model, gateway })` sends its request to the gateway.
- [integration] A turn of a `NativeSessionAdapter` built with `options.gateway` and no owned credentials sends its request to the gateway.
- [unit] `parseNativeBackendOptions` with a `gateway` whose `url` is `ftp://x` throws `AGENT_SESSION_INVALID_OPTIONS` with a message naming `backend.gateway`.
- [integration] A turn of a `NativeSessionAdapter` built with its own credential source holding `gateway`, and `options.gateway`, sends that key on a routed request.
- [unit] That turn makes no `read` on the process credential store.
- [integration] With `tagHeader: "x-request-tag"`, a session opened with `requestTag` `"demo/US-001"` sends `x-request-tag: demo/US-001` on its turn request.
- [integration] The compaction summary request of that session carries the same header.
- [integration] `nativeComplete` with `requestTag` `"demo/US-001"` sends that header on a routed request.
- [integration] With `tagHeader` set and no `requestTag`, a routed request has no `x-request-tag` header.
- [integration] With `tagHeader` and `requestTag` set, a request for a provider that is not routed has no `x-request-tag` header.
- [integration] With a `requestTag` containing a non-ASCII character, a routed request has no `x-request-tag` header.
- [unit] With a logger double installed, a routed `nativeComplete` makes no logger call whose JSON form includes the gateway key.

**Out of scope:**
- Credential-presence checks and failure text are US-007.

### US-007

- [unit] `hasCredentials()` with a gateway whose `providers` is absent and a `gateway` store entry returns true.
- [unit] `hasCredentials()` with a gateway whose `providers` is absent, no gateway key, a stored `anthropic` key and an ambient `anthropic` variable returns false.
- [unit] `hasCredentials()` with `providers: ["anthropic"]`, no gateway key and a stored `openai` key returns true.
- [unit] `providersWithoutCredentials(["anthropic"], gateway)` with a gateway key available returns `[]`.
- [unit] `providersWithoutCredentials(["anthropic"], gateway)` with no gateway key and a stored `anthropic` key returns `["anthropic"]`.
- [unit] That call makes no store `read` for `anthropic`.
- [unit] With `providers: ["anthropic"]`, `providersWithoutCredentials(["openai"], gateway)` with a stored `openai` key returns `[]`.
- [unit] `providersWithoutCredentials` for a routed provider rejects with the helper's `NaxError` when the credential helper fails for `gateway`.
- [unit] `hasGatewayKey(gateway)` returns true with only the `keyEnv` variable set.
- [unit] `hasGatewayKey(gateway)` returns false with no `gateway` entry and the variable empty.
- [unit] `nativeTierProviders` includes a `catalogOverrides` provider used by a `models.native` tier when the config's gateway routes it.
- [unit] `nativeTierProviders` still leaves out a `catalogOverrides` provider that the gateway does not route.
- [integration] `nativeComplete` on a routed model whose gateway answers `401` returns an `adapterFailure` with `outcome` `fail-auth`.
- [integration] That `adapterFailure.message` contains `gateway`.
- [integration] `sendTurn` on a routed model whose gateway answers `401` rejects with an error whose `adapterFailure.message` contains the `keyEnv` name.
- [integration] `nativeComplete` on a model that is not routed and answers `401` returns the message `nax-ai authentication failed`.
- [integration] A successful routed `nativeComplete` with a stored gateway key returns an `auth` stamp equal to `servedAuth("gateway")`.
- [integration] A successful routed `sendTurn` with a stored gateway key returns an `auth` stamp equal to `servedAuth("gateway")`.
- [integration] A successful routed `nativeComplete` whose key came from the environment returns no `auth` property.

**Out of scope:**
- A session-owned credential store still answers `hasCredentials()` true without a read.

### US-008

- [unit] The default config has no `gateway` property under `agent.native`.
- [unit] `loadConfig` with a global config that sets `agent.native.gateway` returns that object under `config.agent.native.gateway`.
- [unit] `loadConfig` with a global gateway whose `url` is remote plain http and no `allowInsecureHttp` rejects with a config error naming `agent.native.gateway.url`.
- [unit] `loadConfig` with `agent.native.gateway` in the project `config.json` throws `NaxError` code `GATEWAY_CONFIG_NOT_GLOBAL`.
- [unit] `loadConfig` with it in the project `config.local.json` throws the same code.
- [unit] `loadConfig` with it in a selected profile throws the same code.
- [unit] `loadConfig` with it in the CLI overrides throws the same code.
- [unit] `loadConfigForWorkdir` with it in a package `config.json` throws the same code.
- [unit] The refusal message names `agent.native.gateway` and omits the configured URL.
- [unit] A package config that sets `agent.native.transportRetry` resolves with the root `agent.native.gateway` still present.
- [unit] With a global gateway and no `keyEnv`, the loaded `quality.stripEnvVars` includes `NAX_GATEWAY_KEY`.
- [unit] With `keyEnv: "EXAMPLE_GATEWAY_KEY"`, the loaded `quality.stripEnvVars` includes `EXAMPLE_GATEWAY_KEY`.
- [unit] With no gateway, the loaded `quality.stripEnvVars` does not include `NAX_GATEWAY_KEY`.
- [unit] `FIELD_DESCRIPTIONS["agent.native.gateway"]` is a string that names `nax auth import` and `NAX_GATEWAY_KEY`.

**Out of scope:**
- The field rules of the schema are pinned by US-004.

### US-009

- [integration] An adapter from `createAgentRegistry(config).getAgent("native")`, with `agent.native.gateway` set, sends a routed `complete` request to the gateway.
- [integration] A turn of a session opened by that adapter sends its request to the gateway.
- [integration] With `tagHeader` set, `complete` with `featureName` `demo` and `storyId` `US-001` sends the tag `demo/US-001`.
- [unit] `openSessionExtras` for a request with `featureName` `demo` and `storyId` `US-001` returns `requestTag` `"demo/US-001"`.
- [unit] `openSessionExtras` for a request with a `featureName` and no `storyId` returns no `requestTag` property.
- [unit] `openSessionExtras` for a request with a `storyId` and no `featureName` returns no `requestTag` property.
- [integration] With `tagHeader` set, a prompt sent in a session opened through `SessionManager.openSession` with `featureName` `demo` and `storyId` `US-001` carries the tag `demo/US-001`.

**Out of scope:**
- Chat and classifier call sites are US-010.

### US-010

- [integration] Opening a chat session with `agent.native.gateway` set calls `nativeBackend` with `gateway` equal to that object.
- [integration] Running a chat subagent with the gateway set calls `nativeBackend` with that `gateway`.
- [integration] Opening a guarded chat session with the gateway set calls `buildCommandShadow` with that `gateway`.
- [integration] `buildDispatchAskWiring` with the gateway set calls `buildCommandShadow` with that `gateway`.
- [integration] `classifyPendingStories` with `routing.classifier` enabled and the gateway set creates its classifier with that `gateway`.
- [unit] Opening a chat session with no gateway calls `nativeBackend` with options that have no `gateway` property.

**Out of scope:**
- The request tag is not set for chat sessions, which have no feature or story.

### US-011

- [unit] `checkModelResolution` with a gateway and no gateway key returns a check of tier `warning` whose message contains `gateway key`.
- [unit] `checkModelResolution` with a gateway and a key available returns no such warning.
- [unit] With a gateway whose key lookup throws, `checkModelResolution` returns a check of tier `warning` naming the error code.
- [integration] With a gateway whose key lookup throws, `runEnvironmentPrecheck` resolves with a complete report.
- [unit] `checkModelResolution` with `providers: ["openai-codex"]` returns a warning whose message contains `openai-codex`.
- [unit] With a routed `catalogOverrides` provider that sets `baseUrl`, `checkModelResolution` returns no redirect warning for it.
- [unit] With a routed override provider that declares `authEnv` and `baseUrl`, `checkModelResolution` returns no `catalog-endpoints` warning for it.
- [unit] With an override provider that is not routed and sets `baseUrl`, the redirect warning is still returned.
- [unit] `findMissingNativeCredentials` with a routed tier provider, a stored key for that provider and no gateway key reports that provider missing.
- [unit] `findMissingNativeCredentials` with a routed tier provider and a gateway key returns `[]`.
- [unit] `describeMissingNativeCredentials` for a routed provider contains `NAX_GATEWAY_KEY`.
- [unit] With `keyEnv: "EXAMPLE_GATEWAY_KEY"`, `describeMissingNativeCredentials` for a routed provider contains `EXAMPLE_GATEWAY_KEY`.
- [unit] That text does not suggest `nax auth login` for the routed provider.
- [unit] With one routed and one direct provider missing, the text still suggests `nax auth login` for the direct one.

**Out of scope:**
- No warning is added for a plain-http gateway; the schema already requires `allowInsecureHttp` for a remote one.

### US-012

- [unit] `collectAuthList([])` with a global gateway returns `gateway.url` equal to the configured URL.
- [unit] With `providers` configured, `gateway.providers` equals that list.
- [unit] With a gateway key available, `gateway.keyAvailable` is true.
- [unit] With a gateway whose key lookup throws, `collectAuthList` returns `gateway.keyAvailable` false.
- [unit] That report's `gateway.error` is the failure's error code.
- [unit] That report still lists the stored providers.
- [unit] With a gateway and a stored `gateway` entry, the report has no provider row with `providerId` `gateway`.
- [unit] A routed provider row has `routed` true.
- [unit] A routed row with a stored key and no gateway key has `available` false.
- [unit] A routed row with no credential and a gateway key has `available` true.
- [unit] A row for a provider that is not routed has no `routed` property.
- [unit] With no gateway, the report has no `gateway` property.
- [cli] `authListCommand` with a gateway prints a line containing the gateway URL.
- [cli] That output marks a routed provider row `via gateway`.
- [cli] `authListCommand` with `json: true` and `NAX_GATEWAY_KEY` set to a sentinel prints no output containing the sentinel.
- [cli] `authListCommand` with `json: true` and an invalid global gateway block prints an error document with code `GATEWAY_CONFIG_INVALID`.
- [cli] `authListCommand` with a gateway, a key from the environment only and no provider rows prints a line containing the gateway URL.
- [cli] With the gateway set only in the global `config.local.json`, `authListCommand` prints a line containing the gateway URL.
- [integration] An `AgentManager` built with a gateway and no `keyEnv`, after a native `fail-auth` on a routed `anthropic` model, reports a re-login notice whose message equals `Gateway key was rejected for anthropic. Replace the "gateway" credential with nax auth import, or update NAX_GATEWAY_KEY.`
- [integration] That notice omits the text `nax auth login`.
- [integration] After a routed request has read the stored `gateway` key and its native `fail-auth` is marked with `markUnavailable`, `refreshAuthCooldowns` with that key unchanged leaves the endpoint unavailable.
- [integration] After that failure, changing the stored `gateway` key and calling `refreshAuthCooldowns` makes the native endpoint available again.
- [integration] That refresh makes no store `read` for the routed provider.
- [integration] With a routed re-login notice reported after a routed request read the stored `gateway` key, and no parked cooldown, changing that key and calling `refreshAuthCooldowns` removes the notice.

**Out of scope:**
- A gateway key taken from the environment has no fingerprint, so its cooldown is not released during a run.

### US-013

- [unit] `loadNaxConfig` with a valid `agent.native.gateway` returns it as `config.gateway`.
- [unit] `loadNaxConfig` with a gateway present only in `config.local.json` returns it as `config.gateway`.
- [unit] `loadNaxConfig` with a gateway only in `config.local.json` and an invalid `agentServer.defaultMode` in `config.json` returns a `refusal`.
- [unit] `loadNaxConfig` with a gateway in `config.json` and a `config.local.json` that is not valid JSON returns a `refusal`.
- [unit] `loadNaxConfig` with an invalid gateway `url` returns a `refusal` naming `agent.native.gateway`.
- [unit] `loadNaxConfig` with a valid gateway and an invalid `agentServer.defaultMode` returns a `refusal`.
- [unit] `loadNaxConfig` with no gateway and an invalid `agentServer.defaultMode` returns a `warning` and no `refusal`.
- [cli] Starting the server with a config that yields a `refusal` returns exit code 2.
- [cli] That start writes the refusal to stderr.
- [unit] `resolveServerOptions` carries `file.gateway` into `options.gateway`.
- [unit] `nativeOpenSession` with `gateway` in its deps calls the backend factory with that `gateway`.
- [integration] A `session/new` followed by a prompt on a served ACP connection with a gateway configured sends the model request to the gateway.
- [unit] `ensureCredentials(model)` on the auth returned by `loadServerAuth` with a gateway calls `providersWithoutCredentials` with the routed model's provider and the gateway.
- [unit] `loadServerAuth` advertises no terminal login method for a routed provider.
- [unit] `ensureCredentials(model)` on that auth calls `providersWithoutCredentials` for a routed provider that also has a `catalogOverrides` entry.
- [integration] When a reload of a served connection's config yields a `refusal`, the previous options stay in force.

**Out of scope:**
- A `config.json` that is not valid JSON keeps today's fallback to defaults, because the reader cannot tell whether it named a gateway.
- A gateway changed while the server runs takes effect only after a restart.
