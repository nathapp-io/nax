# SPEC: ChatGPT Codex requests through the gateway

Closes: #3244

## Summary

When `agent.native.gateway.providers` lists `openai-codex`, nax sends its ChatGPT Codex requests to the gateway with the gateway key, and the gateway supplies the ChatGPT sign-in. No ChatGPT sign-in is needed or read on the machine nax runs on. Without that listing, Codex requests go directly to the provider, as today.

## Motivation

Gateway mode (#3243) routes providers that authenticate with an API key and leaves `openai-codex` direct. So each nax install needs its own ChatGPT sign-in, and two installs that refresh the same sign-in invalidate each other's tokens. A gateway that owns the sign-in, such as torii (https://github.com/nathapp-io/torii), removes both problems, but nax has no way to send it a Codex request.

## Design

### Approach

Applies to: all stories.

`openai-codex` is opt-in. It is routed only when `gateway.providers` lists it. A gateway setting without `providers` keeps meaning "every provider except `openai-codex`", so a gateway that holds no ChatGPT sign-in does not start receiving Codex requests after an upgrade.

The protocol `openai-codex-responses` is routed only for the provider `openai-codex`. Another provider that declares this protocol stays direct, as today. A **Codex model** is a model with this provider and this protocol, and a **routed Codex request** is a request for one while `openai-codex` is listed. A `catalogOverrides` model that declares another protocol under `openai-codex` stays direct, as today.

A routed Codex request follows the rules every routed request follows today: destination `<gateway url>/p/openai-codex<path of the URL nax would have called>`, the gateway key as the only credential, no redirect followed, no direct fallback, failures classified by HTTP status.

In the acceptance criteria, a Codex model is a bundled one and a "listed gateway" is a gateway whose `providers` is `["openai-codex"]`. Requests are observed with a stubbed global `fetch`, as in `packages/nax-ai/test/protocols/pi-client-gateway.test.ts`. The criteria on a gateway without `providers`, on another provider or protocol, and on code that already calls `isGatewayRouted` pin existing behaviour or the seam to an earlier story, so their tests may pass as soon as they are written.

`@nathapp/nax-ai` is consumed by the other packages from its built `dist`. In `packages/nax-agent` and `packages/nax`, run `bun run --cwd ../nax-ai build` before a scoped test run, or the tests see the old routing rule.

### Facts about the wire library this design rests on (US-001)

Checked against `@earendil-works/pi-ai` 1.11.0 with a stubbed `fetch`.

- pi's `openai-codex` provider has OAuth auth and no API-key auth. For such a provider `Models.streamSimple` ignores a caller's `apiKey` when it resolves auth: it reads the credential store, refreshes a stored sign-in that is about to expire, and fails with `Provider is not configured: openai-codex` when nothing is stored.
- `openAICodexResponsesApi().streamSimple(model, context, options)`, exported from `@earendil-works/pi-ai/api/openai-codex-responses.lazy`, sends the request without resolving auth and without a store. Unlike `Models.streamSimple`, it does not normalise its context: given a raw `{ systemPrompt, messages, tools }` it sends only the messages, with no error. Given `normalizeContext(context)` (exported from `@earendil-works/pi-ai`) its body is byte-equal to the one `Models.streamSimple` sends.
- That function reads the ChatGPT account id out of `options.apiKey`, which must have three dot-separated parts whose second part is base64 JSON with the string `chatgpt_account_id` under the key `https://api.openai.com/auth`. Otherwise it fails with `Failed to extract accountId from token` before any request. It sends the token as `authorization` and the account id as `chatgpt-account-id`.
- It honours `options.fetch` on the SSE transport only. On its WebSocket transports it opens a connection to the provider itself.
- The bundled Codex models have the base URL `https://chatgpt.com/backend-api`, so the request path is `/backend-api/codex/responses`.

### Sending a routed Codex request in nax-ai (US-001)

The change stays inside `packages/nax-ai/src/protocols/`. `pi-client.ts` is one of the few files allowed to import pi-ai (`packages/nax-ai/scripts/check-pi-ai-imports.ts`) and is far over the size guideline, so logic that needs no pi import belongs in `gateway.ts`.

For a routed Codex request, `createPiDeps(...).stream`:

1. uses pi's Codex protocol function instead of `models.streamSimple`; the injected `streamSimple` test seam still wins when a test passes one;
2. passes that function `normalizeContext(context)`, never the raw context, without which the system prompt and tools are lost;
3. hands it a fixed placeholder token of the shape above, holding a placeholder account id and no secret;
4. uses the `sse` transport, whatever `ProtocolOptions.transport` says.

The credential filter of `gatewayFetch` deletes the placeholder `authorization`, because it does not carry the gateway key. For provider `openai-codex`, `gatewayFetch` then sets the header itself: `authorization` is `Bearer <gateway key>`, and `chatgpt-account-id` is absent, because the gateway owns the account. The placeholder is never sent. Any `chatgpt-account-id` a caller or a model declaration supplies is dropped too.

The request body, session headers (`session-id`, `x-client-request-id`), `originator`, `openai-beta` and user agent equal those of a direct request.

**`isGatewayRouted`** — `packages/nax-ai/src/protocols/gateway.ts:28`
- Baseline: `(gateway, provider, protocol?)`; false for provider `openai-codex` and for protocol `openai-codex-responses`, always
- Target: the same signature; provider `openai-codex` is routed when `gateway.providers` lists it and `protocol` is absent or `openai-codex-responses`; protocol `openai-codex-responses` with any other provider is false; everything else is unchanged

**`gatewayFetch`** — `packages/nax-ai/src/protocols/gateway.ts:70`
- Baseline: rewrites the destination and drops credential headers that do not carry the gateway key
- Target: the same; for provider `openai-codex` it also sets `authorization: Bearer <gateway key>` after the filter and deletes `chatgpt-account-id`

The comment on `GatewayOptions.providers` ("Absent means every provider except `openai-codex`") stays true.

### Routing decisions in nax-agent (US-002)

**`gatewayRouting`** — `packages/nax-agent/src/native/gateway.ts:55`
- Baseline: undefined for any model whose protocol is `openai-codex-responses`
- Target: defined exactly when `isGatewayRouted(gateway, model.provider, model.protocol)` is true

`gatewayRouting` decides the tag header, the auth stamp and the failure text. Credential presence (`providersWithoutCredentials`, `NativeSessionAdapter.hasCredentials`) and the callers in `@nathapp/nax` and `@nathapp/nax-agent-acp` call `isGatewayRouted` already, so they follow the new rule without a code change.

### Precheck, descriptions and guide in nax (US-003)

**`checkGateway`** — `packages/nax/src/precheck/checks-gateway.ts:33`
- Baseline: warns when `providers` lists `openai-codex`
- Target: no such warning; the gateway key warnings are unchanged

The `agent.native.gateway.providers` text in `packages/nax/src/cli/config-descriptions.ts` says that `openai-codex` is routed only when it is listed, and that the gateway must hold a ChatGPT sign-in for it. `docs/guides/configuration.md` has no text on `agent.native.gateway` today; it gains a short section with one example that lists `openai-codex`, says that listing one provider means listing every provider to route, and names the credential id `gateway` and the variable `NAX_GATEWAY_KEY`.

`packages/nax/test/preload.ts` replaces `_nativeCredentialDeps.providersWithoutCredentials` with a stub that reports nothing missing, so tests of `findMissingNativeCredentials` must set the real function, with an isolated global config directory, as `checks-gateway.test.ts` does.

### Failure Handling

Applies to: background.

| Situation | Behaviour | Story |
|:---|:---|:---|
| No gateway key for a routed Codex request | auth-kind error before any network call; no direct fallback | US-001 |
| Gateway answers 401 | auth-kind error, no direct call | US-001 |
| Same, as an adapter failure | `fail-auth` whose message names the `gateway` credential | US-002 |

## Out of Scope

- `openai-codex` is not routed when `agent.native.gateway.providers` is absent.
- WebSocket transports are not used for routed Codex requests, and no WebSocket is opened to the gateway.
- No change is made in torii, in koda or in the pi-ai package.
- The Codex ACP agent (`acp:codex`) is not changed; it keeps its own sign-in.
- `nax auth login openai-codex` and a stored local ChatGPT sign-in are not removed, migrated or refused.
- There is no fallback to a direct Codex call when the gateway fails.
- No new config key is added, and the meaning of an absent `providers` list is not changed.
- Gateway error bodies are not read to tell a rejected gateway key from an ended ChatGPT sign-in; classification stays by HTTP status.
- For a `catalogOverrides` model that declares another protocol under a listed `openai-codex`, the credential reports, which look at the provider only, are not made to differ from those of a routed provider.
- When the gateway's own ChatGPT sign-in is rejected with a 401, nax's text still points at the `gateway` credential; no separate text or recovery is added.
- No minimum gateway version is checked.
- `packages/nax-agent-acp` source is not changed.

## Stories

### US-001: Send routed Codex requests from nax-ai

Workdir: `packages/nax-ai`

No dependencies.

Route provider `openai-codex` when the gateway lists it: send the request through pi's Codex protocol function with a placeholder token over SSE, and put the gateway key on the outgoing request.

### US-002: Codex routing in nax-agent

Workdir: `packages/nax-agent`

Depends on US-001

Make `gatewayRouting` follow `isGatewayRouted` for Codex models, so the tag header, auth stamp, failure text and credential presence of a listed `openai-codex` are those of a routed provider.

### US-003: Codex gateway precheck, descriptions and guide

Workdir: `packages/nax`

Depends on US-002

Drop the "never routed" warning, let the credential reports follow the new rule, and describe the setting.

### Context Files

**US-001**

- `packages/nax-ai/src/protocols/gateway.ts`
- `packages/nax-ai/src/protocols/pi-client.ts`
- `packages/nax-ai/test/protocols/pi-client-gateway.test.ts`
- `packages/nax-ai/test/protocols/pi-client-gateway-failures.test.ts`

**US-002**

- `packages/nax-agent/src/native/gateway.ts`
- `packages/nax-agent/src/native/auth.ts`
- `packages/nax-agent/test/unit/native/gateway-requests.test.ts`
- `packages/nax-agent/test/unit/native/gateway-credentials.test.ts`

**US-003**

- `packages/nax/src/precheck/checks-gateway.ts`
- `packages/nax/src/cli/config-descriptions.ts`
- `packages/nax/src/precheck/checks-native-credentials.ts`
- `packages/nax/test/unit/cli/auth-list-gateway.test.ts`
- `docs/guides/configuration.md`

### Creates

**US-001**

- `packages/nax-ai/test/protocols/pi-client-gateway-codex.test.ts`

**US-002**

- `packages/nax-agent/test/unit/native/gateway-codex.test.ts`

### Modifies

**US-001**

- `packages/nax-ai/test/protocols/gateway.test.ts` — line 59 asserts that `isGatewayRouted({ providers: ["openai-codex"] }, "openai-codex")` is false. It becomes true, and a new assertion pins that `isGatewayRouted({}, "openai-codex")` is false. All other assertions stay.

**US-003**

- `packages/nax/test/unit/precheck/checks-gateway.test.ts` — the test "AC-5: providers listing openai-codex yields a warning naming openai-codex" pins a warning this story removes. It becomes: the same config yields no check whose message contains `openai-codex`. The file's header comment is corrected to match. All other tests stay.

### Seams

- US-001 to US-002: `NativeSessionAdapter` and `nativeComplete` reach the new nax-ai path through the client built by `getNativeClient`; US-002 pins both with a stubbed global `fetch`.
- US-002 to US-003: `collectAuthList` and `findMissingNativeCredentials` reach the new rule through `isGatewayRouted` and `providersWithoutCredentials`; US-003 pins both.

## Acceptance Criteria

### US-001

- [unit] `isGatewayRouted({ providers: ["openai-codex"] }, "openai-codex", "openai-codex-responses")` returns true.
- [integration] `client.complete` on a Codex model with a listed gateway sends its request to `<gateway url>/p/openai-codex/backend-api/codex/responses`.
- [integration] That request's `authorization` header equals `Bearer <gateway key>`.
- [integration] That request has no `chatgpt-account-id` header.
- [integration] With a listed gateway and an empty credential store, `client.complete` on a Codex model sends one request to the gateway.
- [integration] With a listed gateway and a stored `openai-codex` OAuth credential that has expired, `client.complete` on a Codex model sends one request to the gateway and calls neither `read` nor `modify` on the credential store.
- [integration] For an input with a system prompt, a user message and one tool, the decompressed body of the request sent to the gateway equals that of the direct request made with a stored `openai-codex` sign-in and no gateway.
- [integration] For the same input with a `sessionId`, the headers of the request sent to the gateway and of that direct request are equal once `authorization` and `chatgpt-account-id` are left out.
- [integration] With a listed gateway and `transport: "auto"` in the protocol options, `client.complete` on a Codex model opens no `WebSocket` and sends its request through `fetch` to the gateway.
- [integration] A successful Codex SSE reply from the gateway makes `client.complete` return the reply's text.
- [integration] With a stored, unexpired `openai-codex` sign-in and a listed gateway whose `key` resolves to undefined, `client.complete` on a Codex model fails with an auth-kind error and `fetch` is not called.
- [integration] With a stored, unexpired `openai-codex` sign-in, a 401 reply to a routed Codex request makes `client.complete` fail with an auth-kind error after exactly one request, sent to the gateway.
- [unit] `isGatewayRouted({}, "openai-codex", "openai-codex-responses")` returns false.
- [unit] `isGatewayRouted({ providers: ["openai-codex"] }, "openai-codex", "openai-completions")` returns false.
- [unit] `isGatewayRouted({ providers: ["other"] }, "other", "openai-codex-responses")` returns false.
- [integration] With a gateway that has no `providers`, `client.complete` on a Codex model with a stored sign-in sends its request to `https://chatgpt.com/backend-api/codex/responses`.

**Out of scope:**
- US-001 only: retry counts and delays of pi's Codex protocol function are not changed.

### US-002

- [unit] `gatewayRouting` with a listed gateway and a Codex model returns a routing whose `credentialId` is `gateway`.
- [unit] `gatewayTagHeaders` with a listed gateway that has a `tagHeader`, a Codex model and a printable tag returns that header with the tag.
- [integration] With a listed gateway and both a `gateway` key and an `openai-codex` sign-in stored, the `auth` stamp of a successful `nativeComplete` on a Codex model is defined and equals `servedAuth("gateway")`.
- [integration] When the gateway answers a `nativeComplete` call on a Codex model with 401, the message of the resulting `fail-auth` failure names the `gateway` credential.
- [integration] A `NativeSessionAdapter` turn on a Codex model with a listed gateway, a `tagHeader` and a session `requestTag` sends its request to `<gateway url>/p/openai-codex/backend-api/codex/responses` with that tag header.
- [unit] `gatewayRouting` with a gateway that has no `providers` and a Codex model returns undefined.
- [integration] `nativeComplete` with a listed gateway, a stored gateway key and a Codex model sends its request to `<gateway url>/p/openai-codex/backend-api/codex/responses`.
- [integration] `providersWithoutCredentials(["openai-codex"], gateway)` with a listed gateway, a stored gateway key and no `openai-codex` entry returns an empty list.
- [integration] `providersWithoutCredentials(["openai-codex"], gateway)` with a listed gateway, a stored `openai-codex` sign-in and no gateway key returns `["openai-codex"]`.

### US-003

- [unit] `checkModelResolution` with a listed gateway and an available gateway key returns no check whose message contains `openai-codex`.
- [unit] The `FIELD_DESCRIPTIONS` entry for `agent.native.gateway.providers` contains the text `openai-codex is routed only when listed`.
- [unit] `checkModelResolution` with a listed gateway and no gateway key returns a warning whose message contains `gateway key`.
- [unit] `collectAuthList(["openai-codex"])` with a listed gateway in the global config and an available gateway key returns an `openai-codex` row with `routed: true` and `available: true`.
- [unit] `collectAuthList(["openai-codex"])` with a global gateway that has no `providers` returns an `openai-codex` row without a `routed` property.
- [integration] With `_nativeCredentialDeps.providersWithoutCredentials` set to the real function, `findMissingNativeCredentials` for a config with a listed gateway, a Codex model on a native tier and an available gateway key returns no entry for `openai-codex`.
- [integration] With the same real function, a stored `openai-codex` sign-in and no gateway key, `findMissingNativeCredentials` for that config returns an `openai-codex` entry whose `gatewayKeyEnv` is `NAX_GATEWAY_KEY`.

Verification note: the new section in `docs/guides/configuration.md` has no runtime test; the story review reads it against Design § Precheck, descriptions and guide in nax.
