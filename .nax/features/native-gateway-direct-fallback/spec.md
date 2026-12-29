# SPEC: Direct fallback when the native gateway cannot be reached

## Summary

A new opt-in setting, `agent.native.gateway.fallback: "direct"`, keeps nax working while its gateway is down. When no connection to the gateway can be made, nax sends the same request to the provider itself, with its own stored credential, and skips the gateway for the next 60 seconds. Without the setting nothing changes.

## Motivation

With `agent.native.gateway` set, every routed request depends on one address. If the gateway process is down, each routed model fails as "service down" and nax's agent fallback moves the story to another model, using up the story's agent swaps. A fallback rung that is routed through the same gateway fails too. Often nax still holds a working credential for the provider, so the same model could have answered. The first gateway spec ruled direct fallback out for every failure; this one allows it for the single case in which the gateway never received the request.

## Design

### Approach

Applies to: all stories.

Terms used below:

- A **routed request** is a request that goes to the gateway today: `isGatewayRouted` is true for its provider and protocol.
- A **connect failure** is a failed `fetch` for which no connection was made, so nothing was sent. It is recognised by an error code of `ECONNREFUSED`, `ConnectionRefused`, `ENOTFOUND` or `EAI_AGAIN` on the thrown error or on an error in its `cause` chain. No other error is a connect failure, a reset connection (`ECONNRESET`, `UND_ERR_SOCKET`), a TLS error and a timeout included.
- An **outage window** is the 60 seconds after a connect failure. It belongs to one gateway address in one process.
- A **direct request** is a routed request sent to the provider the way nax sends it when no gateway is set: the provider's own URL, nax's own credential for that provider (stored entry or environment variable), and the declared and caller headers an unrouted request carries.

With `fallback: "direct"`, a routed request is handled in this order:

1. The gateway key is read. A missing or unreadable key fails as today; no direct request is made, in or out of an outage window.
2. In an outage window, the request goes direct and the gateway is not called.
3. Otherwise the request goes to the gateway. If that ends in a connect failure, an outage window starts and the request goes direct.
4. After the window, the next routed request tries the gateway again.

Every answer from the gateway, whatever its status, is final for that request, as today. So a rejected gateway key or a reached gateway limit never leads to a direct request.

nax-ai already retries a request that failed with kind `transport` before any output. Each retry is a new request under these rules. So when a connection drops, or the gateway answers 500, 502 or 504, and the gateway is then gone, the retry goes direct. This keeps today's retry behaviour: the retry could already be billed a second time through the gateway.

In all criteria a "refusing gateway" is a stubbed global `fetch` that throws an error with `code: "ECONNREFUSED"` for the gateway URL and answers successfully for provider URLs, unless a criterion says otherwise. In US-004 and US-005 a gateway key is available. In the US-002 criteria the gateway is refusing and `directFallback` is set.

`@nathapp/nax-ai` and `@nathapp/nax-agent` are consumed by other packages from their built `dist`. Run `bun run --cwd ../nax-ai build` (and the same for `../nax-agent` from `packages/nax`) before a scoped test run in a consuming package.

### Facts this design rests on (US-001, US-002, US-003)

Checked on 2026-12-29.

- Bun 1.4.5 `fetch` throws a `TypeError` with `code` `ECONNREFUSED` for a refused connection and `ENOTFOUND` for an unknown host. Node 26 throws `TypeError: fetch failed` with the same code on `cause`. Older Bun versions use the code `ConnectionRefused`.
- A connection closed after it was accepted gives `ECONNRESET` in Bun, and `UND_ERR_SOCKET` or `ECONNRESET` in Node, so it is distinguishable from a connect failure.
- pi turns a thrown `fetch` error into an `error` stream event that holds only a message. The code is lost there, so a connect failure must be noticed in the `fetch` function nax-ai hands to pi.
- pi 1.11.0 retries no failed chat request unless `maxRetries` is set, and nax-ai does not set it. pi can still call `fetch` twice for one request: its `anthropic-messages` protocol resends without strict tools after a 400 `invalid_request_error` that rejects the strict tools, for example with the message `The compiled grammar is too large`.
- nax-ai's own retry (`packages/nax-ai/src/protocols/retry.ts`) repeats kind `transport` only. nax-agent maps the kinds `transport` and `overloaded` to the same outcome, `fail-service-down`.
- A credential store whose `read` throws gives an error of kind `transport` whose `cause` is the store's error, and nax-agent turns some such causes into `fail-auth`.

### Outage state and the fallback option in nax-ai (US-001, US-003, US-004)

A new module `packages/nax-ai/src/protocols/direct-fallback.ts` holds everything that needs no pi import. `pi-client.ts` is far over the size guideline and gains only the wiring. The new names are exported from `packages/nax-ai/src/index.ts`. US-001 creates all of this; US-003 and US-004 use it.

```ts
export const DEFAULT_OUTAGE_MS = 60_000;

export interface GatewayOutage {
  /** True during an outage window. */
  active(): boolean;
  /** Records a connect failure: starts a window, or restarts the running one. */
  unreachable(provider: string): void;
}

export function createGatewayOutage(options?: {
  /** Default: `DEFAULT_OUTAGE_MS`. */
  readonly durationMs?: number;
  /** Default: `Date.now`, looked up at each call. */
  readonly now?: () => number;
  /** Called when a window starts, not when a running one is restarted. */
  readonly onStart?: (provider: string) => void;
}): GatewayOutage;

export interface DirectFallback {
  readonly outage: GatewayOutage;
  /** Names of request headers meant for the gateway only, compared without case. */
  readonly gatewayHeaders?: readonly string[];
  /** Called each time a routed request is about to be sent direct. */
  readonly onDirect?: (provider: string) => void;
}

export function isConnectFailure(error: unknown): boolean;
```

`isConnectFailure` follows a `cause` chain for at most 8 links and never throws.

**`GatewayOptions`** — `packages/nax-ai/src/protocols/gateway.ts`
- Baseline: `url`, `providers?`, `key`
- Target: the same, plus `readonly directFallback?: DirectFallback`. Absent means no direct request is ever made.

### Chat requests in nax-ai (US-001)

`createPiDeps(...).stream` in `packages/nax-ai/src/protocols/pi-client.ts` applies the order in § Approach.

- One routed request can call `fetch` more than once, because pi may resend inside it. Such a request goes direct only when every one of its gateway calls was a connect failure. A connect failure always starts or restarts the outage window, also when the request itself may not go direct.
- After a connect failure the direct request starts at once. The gateway is not called again for that request, and nax-ai's transport retry and its delay are not used for the change to direct.
- The consumer sees only the direct request's events. The gateway attempt's error event is not passed on.
- When the caller has aborted, no direct request is made.
- Headers named in `gatewayHeaders` are removed from a direct request, so a feature or story tag meant for the gateway does not reach a provider.
- A direct Codex request uses the stored ChatGPT sign-in and the configured transport, not the placeholder token of a routed Codex request.

### When the direct request fails (US-002)

A direct request that fails because of nax's own credential is reported as the gateway outage it stands in for: a `ProtocolError` of kind `overloaded`, without `status`, `retryAfter` or `cause`. Its message contains `gateway could not be reached` and the direct request's own error message. nax-agent maps this kind to `fail-service-down`, the outcome a gateway outage has without the setting. So nax's agent fallback behaves as today, and a short outage does not retire the provider for the whole run. nax-ai does not retry the kind, so a rejected credential is sent to the provider once per `client.complete`. nax-agent's own turn retry does repeat `overloaded`, as it does for any gateway outage; that is accepted. So is that `nativeComplete` reports its fixed text for the kind, as it does for every kind.

The rule covers:

- a failure of kind `auth` or `quota` (a ChatGPT plan limit has kind `rate-limit` today and keeps it);
- any error thrown while the provider's credential is resolved, whatever kind it would otherwise have;
- a provider without a credential;
- a provider credential equal to the gateway key, for example when `keyEnv` names the provider's own variable. Then no provider call is made, so the gateway key never reaches a provider.

Every other failure of a direct request keeps the kind it has for an unrouted request.

### Classify calls in nax-ai (US-003)

`createClassifier(...).classify` in `packages/nax-ai/src/classify/pi-classifier.ts` follows the order in § Approach with the same `DirectFallback`. Its result types do not change. A direct classify call that fails returns `status: "error"` with a message that contains `gateway could not be reached` and the direct call's own message; a caller abort stays `status: "aborted"`. A provider credential equal to the gateway key gives that error without a provider call. A call never rejects, as today.

### Setting and wiring in nax-agent (US-004)

**`NativeGatewaySchema`** — `packages/nax-agent/src/config/schemas-gateway.ts`
- Baseline: strict object with `url`, `allowInsecureHttp?`, `providers?`, `keyEnv?`, `tagHeader?`
- Target: the same, plus `fallback?`, whose only valid value is `"direct"`

**`toGatewayOptions`** — `packages/nax-agent/src/native/gateway.ts`
- Baseline: returns `url`, `providers?` and `key`
- Target: the same; with `fallback: "direct"` it also returns `directFallback`, whose `gatewayHeaders` holds the `tagHeader` when one is set

All clients and classifiers of one process share one `GatewayOutage` per gateway `url`, so one request that finds the gateway down spares the others the attempt. It uses the default clock, so a test can end a window with a fake system time. `_resetGatewayOutages()`, exported from `packages/nax-agent/src/native/gateway.ts` for tests and not from `internal.ts`, forgets them; a memoised client keeps the one it was built with until `_resetNativeClient()` is called too.

When a window starts, nax-agent logs one warning through `getSafeLogger()` with stage `native-gateway`. It names the gateway URL, the provider and the 60 seconds, and says that these requests are not counted by the gateway. It contains no key.

**`gatewayMemoKey`** — `packages/nax-agent/src/native/client.ts`
- Baseline: built from `url`, `providers` and `keyEnv`
- Target: also from `fallback` and `tagHeader`, because the built client now depends on both

**`authFields`** — `packages/nax-agent/src/native/adapter-deps.ts`
- Baseline: for a routed request, the identity of the gateway key read
- Target: the same, except that when the last request of the completion or turn went direct, it is the provider credential's identity, read as for an unrouted request: from the adapter's own store when it has one

`onDirect` runs inside the request context of `packages/nax-agent/src/native/request-auth.ts`, as `readGatewayKey` does, and marks the request there. Each later key read clears the mark. The callers of `authFields` are `complete.ts` and `session-adapter.ts`; the latter is close to its 600-line limit, so the new logic belongs in `request-auth.ts` and `adapter-deps.ts`.

### Description and guide in nax (US-005)

`packages/nax/src/cli/config-descriptions.ts` gains an entry for `agent.native.gateway.fallback`. The gateway section of `docs/guides/configuration.md` gains a short paragraph that says when nax goes direct, that a rejected key or a reached limit never does, that nax needs its own credential for each provider, and that the gateway does not count direct requests.

The config schema, the global-only guard and `packages/nax-agent-acp` take the new key from `NativeGatewaySchema` without a source change.

### Failure Handling

Applies to: background.

| Situation | Behaviour | Story |
|:---|:---|:---|
| Gateway refuses the connection or its host is unknown | outage window starts; request goes direct | US-001, US-003 |
| Gateway answers with any HTTP status | that answer is final; no direct request | US-001, US-003 |
| Connection drops after it was made | transport error, as today; no direct request | US-001 |
| No gateway key, or its read throws | auth-kind error (`status: "error"` for classify); no direct request | US-001, US-003 |
| nax's own credential is missing or unreadable, or fails with kind `auth` or `quota` | kind `overloaded`, naming both failures | US-002 |
| nax's own credential equals the gateway key | the same, and no provider call | US-002, US-003 |
| The direct classify call fails | `status: "error"`, naming both failures | US-003 |

## Out of Scope

- A gateway that accepts connections but hangs, resets them or times out does not lead to a direct request.
- A TLS failure towards the gateway does not lead to a direct request.
- No health check or background probe of the gateway is added.
- The 60 second outage window is not configurable.
- The outage state is not shared between processes and not written to disk.
- Direct requests are not marked in nax's cost ledger, audit files or telemetry; the log warning is the only record.
- `nax doctor` and the precheck do not check whether nax holds its own credential for a routed provider.
- nax does not check whether a provider accepts reasoning content that was produced under another account; a refusal is classified as for any unrouted request.
- No change is made in torii, in koda, in the pi-ai package or in `packages/nax-agent-acp` source.
- The agent fallback map, the cooldown rules and `maxHopsPerStory` are not changed.
- Requests in flight at the same moment may each try the gateway once when a window ends; no lock is added.
- Nothing is logged when the gateway is reachable again.

## Stories

### US-001: Direct fallback for chat requests in nax-ai

Workdir: `packages/nax-ai`

No dependencies.

Add the outage state and the fallback option, and make the chat protocols send a routed request direct when the gateway cannot be reached.

### US-002: Report a failed direct request as the outage

Workdir: `packages/nax-ai`

Depends on US-001

When nax's own credential cannot serve a direct request, report the gateway outage instead of a credential fault.

### US-003: Direct fallback for classify calls in nax-ai

Workdir: `packages/nax-ai`

Depends on US-001

Give classify calls the same fallback, using the outage state and the connect-failure rule of US-001.

### US-004: The fallback setting in nax-agent

Workdir: `packages/nax-agent`

Depends on US-001, US-002, US-003

Accept `fallback: "direct"`, hand nax-ai a shared outage state, log the warning, and stamp a direct request with the provider's credential identity.

### US-005: Setting through nax, description and guide

Workdir: `packages/nax`

Depends on US-004

Prove the setting works from the global config through the native adapter, and describe it.

### Context Files

**US-001**

- `packages/nax-ai/src/protocols/gateway.ts`
- `packages/nax-ai/src/protocols/pi-client.ts`
- `packages/nax-ai/test/protocols/pi-client-gateway-failures.test.ts`
- `packages/nax-ai/test/protocols/pi-client-gateway-codex.test.ts`

**US-002**

- `packages/nax-ai/src/protocols/pi-client.ts`
- `packages/nax-ai/src/protocols/errors.ts`
- `packages/nax-ai/src/protocols/retry.ts`
- `packages/nax-ai/src/protocols/direct-fallback.ts` — created by US-001, used here
- `packages/nax-ai/test/protocols/pi-client-direct-fallback.test.ts` — created by US-001, its test set-up is the pattern

**US-003**

- `packages/nax-ai/src/classify/pi-classifier.ts`
- `packages/nax-ai/src/protocols/gateway.ts`
- `packages/nax-ai/src/protocols/direct-fallback.ts` — created by US-001, used here
- `packages/nax-ai/test/classify/classify.test.ts`

**US-004**

- `packages/nax-agent/src/native/gateway.ts`
- `packages/nax-agent/src/native/client.ts`
- `packages/nax-agent/src/native/request-auth.ts`
- `packages/nax-agent/src/native/adapter-deps.ts`
- `packages/nax-agent/src/config/schemas-gateway.ts`

**US-005**

- `packages/nax/src/cli/config-descriptions.ts`
- `packages/nax/test/unit/agents/native/adapter-gateway.test.ts`
- `packages/nax/test/unit/config/loader-gateway.test.ts`
- `docs/guides/configuration.md`

### Creates

**US-001**

- `packages/nax-ai/src/protocols/direct-fallback.ts`
- `packages/nax-ai/test/protocols/direct-fallback.test.ts`
- `packages/nax-ai/test/protocols/pi-client-direct-fallback.test.ts`

**US-002**

- `packages/nax-ai/test/protocols/pi-client-direct-fallback-failures.test.ts`

**US-003**

- `packages/nax-ai/test/classify/classify-direct-fallback.test.ts`

**US-004**

- `packages/nax-agent/test/unit/native/gateway-direct-fallback.test.ts`

**US-005**

- `packages/nax/test/unit/agents/native/adapter-direct-fallback.test.ts`

### Modifies

None. Every new field is optional and absent unless `fallback` is set, and no existing test asserts the set of keys of a gateway setting, the memo key text or the exports of `@nathapp/nax-ai`.

### Seams

- US-001 to US-002: the failure rule applies to the direct request US-001 sends; US-002 pins it through `client.complete`.
- US-001 to US-003: `classify` uses `GatewayOutage` and `isConnectFailure`; US-003 pins that a chat request and a classify call sharing one outage state see the same window.
- US-001, US-002 and US-003 to US-004: `nativeComplete`, `NativeSessionAdapter` and the classifiers reach the fallback through `toGatewayOptions`; US-004 pins `nativeComplete` and a session turn with a stubbed global `fetch`.
- US-004 to US-005: the native adapter nax builds from its config reaches the fallback; US-005 pins it from the config object.

## Acceptance Criteria

### US-001

- [unit] `isConnectFailure` returns true for an error whose `code` is `ECONNREFUSED`, `ConnectionRefused`, `ENOTFOUND` or `EAI_AGAIN`.
- [unit] `isConnectFailure` returns true for a `TypeError` whose `cause` has the code `ECONNREFUSED`.
- [unit] `isConnectFailure` returns false for the codes `ECONNRESET`, `UND_ERR_SOCKET`, `ETIMEDOUT` and `EPROTO`, and for an error without a code.
- [unit] `createGatewayOutage` with an injected `now`: `active()` is true 59,999 ms after `unreachable()` and false 60,000 ms after it.
- [unit] `createGatewayOutage` calls `onStart` once for two `unreachable()` calls within one window, and again for a call after the window has ended.
- [integration] With `directFallback` and a refusing gateway, `client.complete` on a routed provider with a stored API key makes one gateway call, then one call to the provider's own URL, and returns that reply's text.
- [integration] With `directFallback`, a refusing gateway and `transportRetries: 0`, `client.complete` returns the provider reply's text.
- [integration] The provider call of that request carries the provider's stored key, and no header value in it contains the gateway key.
- [integration] The provider call has the same body as the same request made without a gateway.
- [integration] With `gatewayHeaders: ["X-Request-Tag"]` and a caller header `x-request-tag`, the gateway call carries the header and the provider call does not.
- [integration] While the outage window is active, a second `client.complete` calls the provider and not the gateway.
- [integration] After the window has ended, the next `client.complete` calls the gateway first.
- [integration] For each of the gateway answers 401, 402, 429 and 503, no provider URL is called and `active()` stays false.
- [integration] When the gateway call throws an error with the code `ECONNRESET`, no provider URL is called and the error kind is `transport`.
- [integration] With a gateway whose `key` resolves to undefined, `client.complete` in an active outage window fails with an auth-kind error and `fetch` is not called.
- [integration] With a refusing gateway and a stored `openai-codex` sign-in, `client.complete` on a Codex model makes exactly one gateway call and then one call to `https://chatgpt.com/backend-api/codex/responses` whose `authorization` header carries the stored access token.
- [integration] For an `anthropic-messages` request with a tool whose `constrainedSampling` is `{ type: "json_schema", strict: "prefer" }`, when the first gateway call is answered 400 `invalid_request_error` with the message `The compiled grammar is too large` and pi's resend gets a connect failure, no provider URL is called and `active()` is true afterwards.
- [integration] When the gateway call aborts the caller's signal and then throws an error with the code `ECONNREFUSED`, no provider URL is called.
- [integration] With a refusing gateway and no `directFallback`, no provider URL is called and the error kind is `transport`.
- [integration] With a refusing gateway, `onDirect` is called once with the provider id for each request sent direct.

**Out of scope:**
- US-001 only: the outage state is best effort under concurrent requests; two requests may each find the gateway down.

### US-002

- [integration] With no credential for the provider, `client.complete` fails with kind `overloaded` and a message that contains `gateway could not be reached`.
- [integration] With a credential store whose `read` throws for the provider, `client.complete` fails with kind `overloaded` and an error without a `cause`.
- [integration] With a provider that answers 401 with the body message `bad key`, `client.complete` fails with kind `overloaded`, an error without a `status`, and a message that contains both `gateway could not be reached` and `bad key`.
- [integration] With a provider that answers 401 and the default `transportRetries`, one `client.complete` calls the provider exactly once.
- [integration] With a provider that answers 402 with a `retry-after` header, `client.complete` fails with kind `overloaded` and an error without a `retryAfter`.
- [integration] With a stored provider key equal to the gateway key, `client.complete` fails with kind `overloaded` and no provider URL is called.
- [integration] With a provider that answers 429 without a quota message, `client.complete` fails with kind `rate-limit`.
- [integration] With a provider that answers 400, `client.complete` fails with kind `bad-request`.

### US-003

- [integration] With `directFallback` and a refusing gateway, `classify` on a routed classifier model calls the gateway once, then the provider's own URL with the provider's stored key, and returns `status: "answered"`.
- [integration] After `unreachable()` was called on the shared `GatewayOutage`, `classify` calls the provider and not the gateway.
- [integration] After `classify` got a connect failure, a following `client.complete` that shares its `GatewayOutage` calls the provider and not the gateway.
- [integration] With a stored provider key equal to the gateway key and a refusing gateway, `classify` returns `status: "error"` with a message that contains `gateway could not be reached`, and no provider URL is called.
- [integration] When the gateway answers `classify` with 429, no provider URL is called and the result has `status: "error"`.
- [integration] With a refusing gateway and a provider that answers 401 with the body message `bad key`, `classify` returns `status: "error"` with a message that contains both `gateway could not be reached` and `bad key`.
- [integration] With a gateway whose `key` resolves to undefined, `classify` in an active outage window returns `status: "error"` and `fetch` is not called.
- [integration] When the gateway call aborts the caller's signal and then throws an error with the code `ECONNREFUSED`, `classify` returns `status: "aborted"` and no provider URL is called.
- [integration] With a refusing gateway and no `directFallback`, `classify` returns `status: "error"` and no provider URL is called.

### US-004

- [unit] `NativeGatewaySchema` accepts `fallback: "direct"` and returns it in the parsed value.
- [unit] `NativeGatewaySchema` rejects `fallback: "always"`.
- [unit] `toGatewayOptions` for a gateway without `fallback` returns an object without a `directFallback` property.
- [unit] `toGatewayOptions` for two settings with the same `url` and `fallback: "direct"` returns `directFallback` objects that share one `outage`.
- [unit] `toGatewayOptions` for two settings with different `url` values returns different `outage` objects.
- [integration] With `fallback: "direct"`, a refusing gateway, a stored gateway key and a stored provider key, `nativeComplete` returns the provider's reply and no `adapterFailure`.
- [integration] The `auth` stamp of that result equals `servedAuth(<provider>)`, not `servedAuth("gateway")`.
- [integration] A turn of a `NativeSessionAdapter` with its own `credentials` and a refusing gateway returns an `auth` stamp equal to that store's identity for the provider.
- [integration] In one `NativeSessionAdapter` turn of two round trips, where the first goes direct, the window ends before the second and the gateway answers it, the turn's `auth` stamp equals `servedAuth("gateway")`.
- [integration] After the outage window has ended and the gateway answers again, the `auth` stamp of the next `nativeComplete` equals `servedAuth("gateway")`.
- [integration] With `fallback: "direct"`, a `tagHeader` and a session `requestTag`, a `NativeSessionAdapter` turn with a refusing gateway makes a gateway call that carries the tag header and a provider call that does not.
- [integration] Two `nativeComplete` calls in one outage window log one warning with stage `native-gateway`, and the warning contains the gateway URL, the provider id and `60`.
- [integration] No argument of that warning contains the gateway key.
- [integration] With `fallback: "direct"`, a refusing gateway and no provider credential, `nativeComplete` returns an `adapterFailure` with outcome `fail-service-down`.
- [unit] `getNativeClient` called with two gateway settings that differ only in `fallback` builds two clients.
- [unit] `getNativeClient` called with two gateway settings that differ only in `tagHeader` builds two clients.

### US-005

- [unit] A global `config.json` with `agent.native.gateway.fallback` set to `"direct"` loads, and the merged config holds that value.
- [unit] A project config that sets `agent.native.gateway.fallback` is refused with the code `GATEWAY_CONFIG_NOT_GLOBAL`.
- [integration] The native adapter built by the agent registry from a config with `fallback: "direct"` answers `complete` with the provider's reply when the gateway refuses the connection.
- [unit] The `FIELD_DESCRIPTIONS` entry for `agent.native.gateway.fallback` contains the text `cannot be reached`.

The first three criteria prove the wiring of US-004 from the nax config, so their tests may pass as soon as they are written.

Verification note: the new paragraph in `docs/guides/configuration.md` has no runtime test; the story review reads it against Design § Description and guide in nax.
