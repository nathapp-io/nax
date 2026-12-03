# SPEC: Classifier models (nax-ai `classify`, and a model-backed command-safety classifier)

## Summary

Give `@nathapp/nax-ai` a classifier client: it lists the decision models pi-ai bundles (TypeSafe Jev, Cloudflare Clef, GPT-6 Luna and the rest), and asks one of them typed questions about a JSON state, with optional images. Then let the command-safety shadow and guard name such a model with `execution.commandSafety.shadow.model`, as an alternative to the SystemOne `url` they take today. A `model` is called through nax-ai with the credentials `nax auth login` stored, so the guard no longer needs a separately hosted endpoint.

## Motivation

- The command-safety shadow and its flag-for-review guard reach their classifier with a hand-written `fetch` to one SystemOne URL (`packages/nax-agent/src/command-safety/systemone-client.ts`). The only endpoint that ever served it was a local proxy that is no longer running, so a run with the guard configured scores every command on rules alone.
- pi-ai, which nax-ai already depends on, implements the decision APIs natively: `typesafe-system-one` (TypeSafe directly, and every decision model on OpenRouter, Vercel AI Gateway and OpenCode), `openai-decisions`, `cloudflare-workers-ai-system-one` and `llama-cpp-classify`. Its bundled catalog lists the models with their prices and input types, and it resolves their credentials from the same store the chat models use.
- nax-ai exposes none of that. `defaultProviders` (`packages/nax-ai/src/providers/pi-catalog.ts`) keeps chat models only, and `Client` has no classification call, so nothing in nax can reach a decision model.

## Design

This feature assumes PR #3119 is merged: it supplies pi-ai 1.7.0 and `clientUserAgent` / `assertValidUserAgent`, which the classifier reuses.

### Integration

The baselines below exist only to locate the code. The **Target** is the interface to implement.

Symbols this feature changes:

- `ALLOWED` — `packages/nax-ai/scripts/check-pi-ai-imports.ts`. Baseline: three patterns (`src/protocols/pi-client.ts`, `src/providers/pi-catalog.ts`, `src/auth/pi-auth.ts`). Target: the same three plus `src/classify/pi-classifier.ts`, with the file's header comment and its failure message both listing it.
- `packages/nax-ai/src/index.ts` — Target: additionally exports `createClassifier` and the types `Classifier`, `ClassifierOptions`, `ClassifierModel`, `ClassifyRequest`, `ClassifyQuestion`, `ClassifyAnswer`, `ClassifyImage` and `ClassifyResult`.
- `CommandSafetyShadowSchema` — `packages/nax/src/config/schemas-command-safety.ts`. Baseline: `{ url: string; timeoutMs; authEnv; allowRemote }` with `url` required. Target: `{ url?: string; model?: string; timeoutMs; authEnv; allowRemote }`, where exactly one of `url` and `model` is present. The loopback rule for `url` is unchanged. Validation messages for the new cases are in Failure Handling.
- `FIELD_DESCRIPTIONS` — `packages/nax/src/cli/config-descriptions.ts`. Target: gains `execution.commandSafety.shadow.model`; `test/unit/cli/config-descriptions.test.ts` requires a description for every schema key.
- `BuildCommandShadowOptions.config` — `packages/nax-agent/src/command-safety/build.ts`. Baseline: `shadow?: { url: string; timeoutMs: number; authEnv: string }`. Target: `shadow?: { url?: string; model?: string; timeoutMs: number; authEnv: string }`.
- `buildCommandShadow(opts)` — same file. Target: when `shadow.model` is set, the shadow's `classify` is `_buildCommandShadowDeps.createModelClassify({ model, timeoutMs })`, and `shadow.url` and `shadow.authEnv` are ignored; otherwise, when `shadow.url` is set, it is the SystemOne client exactly as today; when neither is set it returns `undefined`. `_buildCommandShadowDeps` is a new exported object `{ createModelClassify }` in `build.ts`, the injectable seam tests replace.
- `packages/nax-agent/src/command-safety/index.ts` (the command-safety barrel) — Target: additionally exports `CLASSIFY_QUESTIONS` and `_buildCommandShadowDeps`. `packages/nax-agent/src/index.ts` and `packages/nax-agent/src/internal.ts` gain no export: the package's public surface is pinned by name.

Symbols this feature only reads:

- `Classify` — `packages/nax-agent/src/command-safety/systemone-client.ts`: `(command: string) => Promise<ModelResult>`. The model-backed classifier has this type.
- `ModelResult`, `ModelAnswers`, `HARM_OPTIONS`, `QUESTION_IDS` — `packages/nax-agent/src/command-safety/types.ts`.
- `HARM_QUESTION_ID`, `QUESTION_SET_VERSION` and the private `HARM_CRITERIA` and `NOUL` tables — `packages/nax-agent/src/command-safety/questions.ts`.
- `parseNativeModel(raw)` — `packages/nax-agent/src/native/models.ts`: splits `provider/model` at the first `/` and throws on a value without one.
- `naxCredentialStore()` — `packages/nax-agent/src/native/credentials/index.ts`.
- `clientUserAgent(app)` — `packages/nax-ai/src/protocols/client-app.ts`; `assertValidUserAgent(userAgent)` — `packages/nax-ai/src/protocols/request-headers.ts`; `toPiCredentialStore(store)` — `packages/nax-ai/src/auth/pi-auth.ts`; `toTokenUsage(usage)` — `packages/nax-ai/src/usage.ts`.
- `buildDispatchAskWiring(opts, deps)` and `_dispatchAskDeps.buildCommandShadow` — `packages/nax/src/interaction/dispatch-ask.ts`. It already passes `opts.config.execution?.commandSafety` through whole, so a `model` key reaches `buildCommandShadow` with no change there. `packages/nax/src/chat/open-chat-session.ts` calls `buildCommandShadow` the same way, so a guarded chat session gets a model-backed shadow with no change either.
- `packages/repo-tooling/scripts/check-nax-ai-imports.ts` allows `@nathapp/nax-ai` imports in `packages/nax-agent` only under `src/native/`, type-only imports included. That is why the model-backed classifier lives in `src/native/`, why `CLASSIFY_QUESTIONS` in `command-safety/questions.ts` is typed with a local structural type and not with nax-ai's `ClassifyQuestion`, and why `packages/nax` never imports the classifier itself.
- nax-agent's import-cycle baseline is zero. `build.ts` imports `native/command-classifier.ts`, so `command-classifier.ts` imports what it needs from the leaf modules `command-safety/questions.ts`, `command-safety/types.ts` and `command-safety/systemone-client.ts`, and never from the command-safety barrel, which re-exports `build.ts`.

New symbols in `packages/nax-ai/src/classify/` (`types.ts` holds the types and imports nothing from pi-ai; `pi-classifier.ts` holds `createClassifier`):

```typescript
export type ClassifyQuestion =
  | { readonly type: "choice"; readonly instructions: string; readonly criteria: Readonly<Record<string, string>> }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: readonly string[] }
  | { readonly type: "bool"; readonly instructions: string; readonly criteria: { readonly true: string; readonly false: string } };

export type ClassifyAnswer =
  | { readonly type: "choice"; readonly choice: string; readonly probabilities: Readonly<Record<string, number>>; readonly confidence: number }
  | { readonly type: "score"; readonly score: number; readonly confidence: number }
  | { readonly type: "bool"; readonly probability: number };

/** `data` is base64 without a data-URL prefix. */
export interface ClassifyImage { readonly data: string; readonly mimeType: string }

export interface ClassifyRequest {
  readonly state: Readonly<Record<string, unknown>>;
  readonly images?: readonly ClassifyImage[];
  readonly questions: Readonly<Record<string, ClassifyQuestion>>;
  readonly signal?: AbortSignal;
}

export interface ClassifierModel {
  readonly id: string;
  readonly provider: string;
  readonly protocol: string;                       // pi-ai's classifier api id, e.g. "typesafe-system-one"
  readonly contextWindow: number;
  readonly input: readonly ("text" | "image")[];
  readonly pricing: Pricing;                       // from src/providers/types.ts; carries `tiers` when the catalog has them
}

export type ClassifyResult =
  | { readonly status: "answered"; readonly answers: Readonly<Record<string, ClassifyAnswer>>; readonly usage?: TokenUsage }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "aborted" };

export interface Classifier {
  model(provider: string, id: string): Promise<ClassifierModel>;
  listModels(provider?: string): Promise<readonly ClassifierModel[]>;
  /** Total: resolves for every provider, credential and transport failure. */
  classify(model: ClassifierModel, request: ClassifyRequest): Promise<ClassifyResult>;
}

export interface ClassifierOptions {
  readonly credentials?: CredentialStore;
  readonly clientApp?: ClientApp;
}

/** `piClassify` is a test seam; absent, pi-ai's own `classify` is used. */
export function createClassifier(options?: ClassifierOptions, piClassify?: PiClassify): Classifier;
```

`PiClassify` is declared in `pi-classifier.ts` as `(model, context, options) => Promise<pi ClassifierResult>`, the shape of pi-ai's `Models.classify`. pi-ai's classifier model has `api` and `cost`; `ClassifierModel.protocol` is that `api`, and `pricing` is built from that `cost`.

New symbol in `packages/nax-agent/src/native/command-classifier.ts`:

```typescript
export interface ModelClassifyOptions {
  readonly model: string;        // "provider/model", e.g. "openrouter/typesafe/jev-1.14"
  readonly timeoutMs: number;
}

/** Injectable seams: tests supply the classifier and drive the timeout by hand. */
export const _commandClassifierDeps: {
  createClassifier: (options: ClassifierOptions) => Classifier;
  timeoutSignal: (ms: number) => AbortSignal;
  now: () => number;
};

/** Total: the returned function never rejects. */
export function createModelClassify(options: ModelClassifyOptions): Classify;
```

New symbol in `packages/nax-agent/src/command-safety/questions.ts`: `CLASSIFY_QUESTIONS`, the v1 question set in the classifier's vocabulary. It carries the `harm` choice question unchanged and the six yes/no questions with `type: "bool"` and `criteria: { true, false }` in place of `type: "noul"`. Instructions and criteria text are identical to the SystemOne set, so `QUESTION_SET_VERSION` stays `1`.

### Approach

- **nax-ai delegates to pi-ai.** `createClassifier` builds pi-ai's `builtinModels`, passing `toPiCredentialStore(options.credentials)` when a store is given. `model` and `listModels` read pi-ai's classifier catalog (`getModelOfType("classifier", …)` and `getModelsOfType("classifier", …)`). `classify` looks the pi-ai model up again by the `provider` and `id` of the `ClassifierModel` it is given, then calls pi-ai's `classify`, which resolves credentials itself and never rejects, and passes `maxRetries: 0`: pi-ai would otherwise retry a 429 or 5xx response twice with backoff. No nax-ai type carries a pi-ai type.
- **The application's `User-Agent` goes with it.** When `options.clientApp` yields a `clientUserAgent`, the value is checked with `assertValidUserAgent` at construction and passed to pi-ai as `identity: { userAgent: { custom } }` on every call.
- **Result mapping in nax-ai.** pi-ai `stopReason: "stop"` becomes `answered`, with `usage` mapped through `toTokenUsage` when pi-ai reports one. `"error"` becomes `error` carrying pi-ai's `errorMessage` (or `Classification failed.` when it has none). `"aborted"` becomes `aborted`.
- **The guard's classifier is built lazily, once.** `createModelClassify` parses the model reference once. On the first command it builds the nax-ai classifier, with `clientApp: { name: "nax" }` and `credentials: naxCredentialStore()`, and resolves the model. That initialisation is one memoised promise, so commands that arrive while it is in flight share it. A failed initialisation is kept too: every later command returns the same `unavailable` result without building or looking up again.
- **Result mapping in nax-agent.** An `answered` result becomes a `ModelResult` `answered` only when the `harm` answer is a `choice` with a probability in `[0, 1]` for every entry of `HARM_OPTIONS` and each of the six `QUESTION_IDS` is a `bool` with a probability in `[0, 1]`. The `model` field of that result is the configured `provider/model` string.

### Failure Handling

Config validation (`CommandSafetyShadowSchema`):

| Input | Result |
|:---|:---|
| neither `url` nor `model` | fails: `commandSafety.shadow requires exactly one of url or model` |
| both `url` and `model` | fails with the same message |
| `model` with no `/`, with an empty provider or id, or containing whitespace, `[` or `]` | fails: `commandSafety.shadow.model must be written "provider/model"` |
| `model` with `allowRemote` false or unset | fails: `commandSafety.shadow.model sends every agent command to a hosted provider; set allowRemote: true to accept network on the tool path` |

nax-ai `Classifier`:

| Condition | Result |
|:---|:---|
| `model(provider, id)` for an id that is not a bundled classifier model of that provider | rejects with `Unknown classifier model "<id>" for provider "<provider>".` |
| a `clientApp` whose user agent holds a character outside printable ASCII | `createClassifier` throws at construction |
| pi-ai reports `stopReason: "error"` (provider error, missing credential, image sent to a text-only model) | `classify` resolves `{ status: "error", message }` |
| pi-ai reports `stopReason: "aborted"` | `classify` resolves `{ status: "aborted" }` |
| the pi-ai call itself throws | `classify` resolves `{ status: "error", message }` with the thrown error's message |
| `classify` is given a `ClassifierModel` whose `provider` and `id` name no bundled classifier model | `classify` resolves `{ status: "error", message: 'Unknown classifier model "<id>" for provider "<provider>".' }` |

nax-agent `createModelClassify` (fail-open: every row is a `ModelResult`, never a rejection, and the guard already treats `unavailable` as rules-only):

| Condition | `ModelResult` |
|:---|:---|
| classifier model cannot be resolved | `{ status: "unavailable", error: "unknown_model" }` |
| `classify` resolves `aborted` | `{ status: "unavailable", error: "timeout" }` |
| `classify` resolves `error` | `{ status: "unavailable", error: "provider" }` |
| `classify` resolves `answered` without all seven valid answers | `{ status: "unavailable", error: "malformed" }` |
| building the classifier throws | `{ status: "unavailable", error: "provider" }` |
| the model reference does not parse as `provider/model` | `createModelClassify` itself throws, at construction; config validation prevents the case |
| the `classify` call rejects | `{ status: "unavailable", error: "provider" }` |

No retry at either layer: a retry adds latency to a tool call for data the guard can do without.

## Out of Scope

- Re-scoring the guard threshold for a catalog classifier model is not part of this feature. The default `0.75` was calibrated on a different model, and a re-score against the labelled command corpus is a separate, billed evaluation run.
- Do not change `scripts/command-safety-eval.ts` or any other evaluation script.
- Do not remove or change the SystemOne `url` path: `createSystemOneClient`, `parseAnswer`, `buildRequest` and the `QUESTIONS` table keep their behaviour.
- Do not record classifier token usage or cost in the cost ledger. `createModelClassify` discards the `usage` nax-ai returns.
- Classifier models are read from pi-ai's bundled catalog only. `agent.native.catalogOverrides` and custom providers do not add or amend classifier models.
- Do not change `defaultProviders`, `Client`, `createClient` or the chat model catalog. Classifier models do not appear in `Client.listModels`.
- nax-ai computes no cost for a classification: `ClassifyResult` carries token usage only.
- Do not send images from the command-safety shadow or guard. The state they send is `{ command }` only.
- The `blocked` and `oversize` `ModelResult` statuses are produced by the SystemOne path only. The model-backed classifier never returns them.
- Do not add a `temperature` option, a retry policy, or streaming to `Classifier`.
- Do not edit any file under `.nax/` or `~/.nax/`. Switching an existing profile from `url` to `model` is a manual step for the user.
- Do not bump `@earendil-works/pi-ai`.
- Classifier requests carry no OpenRouter attribution headers (`HTTP-Referer`, `X-Title`); `vendorAppHeaders` is not used on this path.
- Do not export `NAX_CLIENT_APP` from `packages/nax-agent/src/native/client.ts` or change that file; `command-classifier.ts` states the name `nax` itself.
- Do not edit `docs/guides/configuration.md` or `docs/guides/sandbox-and-command-safety.md`; any statement there that `shadow.url` is required is corrected separately.

## Stories

### US-001 — Classifier model catalog in nax-ai

Workdir: `packages/nax-ai`. No dependencies.

Add `src/classify/types.ts` and `src/classify/pi-classifier.ts` with `createClassifier`, its `model` and `listModels`, and the construction-time `User-Agent` check. Export the public surface from `src/index.ts` and allow the new file in `scripts/check-pi-ai-imports.ts`. In this story `classify` resolves `{ status: "error", message: "classify is not implemented." }`; US-002 replaces that body.

### US-002 — `classify` in nax-ai

Workdir: `packages/nax-ai`. Depends on US-001.

Implement `Classifier.classify`: the call to pi-ai, the options it passes, and the result mapping.

### US-003 — Model-backed command classifier in nax-agent

Workdir: `packages/nax-agent`. Depends on US-002.

Add `CLASSIFY_QUESTIONS` to `command-safety/questions.ts` and the barrel, and add `createModelClassify` in `src/native/command-classifier.ts`: the request it sends and how it maps each result. It builds the classifier and resolves the model on first use; US-004 pins how often.

### US-004 — The command classifier initialises once

Workdir: `packages/nax-agent`. Depends on US-003.

Make the initialisation in `createModelClassify` one memoised promise, shared by concurrent first calls and kept when it fails.

### US-005 — `buildCommandShadow` chooses the classifier

Workdir: `packages/nax-agent`. Depends on US-003.

Add `_buildCommandShadowDeps`, widen `BuildCommandShadowOptions.config`, and make `buildCommandShadow` use the model-backed classifier when `shadow.model` is set.

### US-006 — `execution.commandSafety.shadow.model` config

Workdir: `packages/nax`. Depends on US-005.

Make `url` optional beside a new `model` key in `CommandSafetyShadowSchema`, add the validation in Failure Handling, and describe the new key.

### Context Files

**US-001**

- `packages/nax-ai/src/protocols/pi-client.ts` — how the package builds a credentialed pi-ai catalog (`catalogFor`)
- `packages/nax-ai/src/protocols/client-app.ts`
- `packages/nax-ai/src/protocols/request-headers.ts`
- `packages/nax-ai/src/auth/pi-auth.ts`
- `packages/nax-ai/scripts/check-pi-ai-imports.ts`

**US-002**

- `packages/nax-ai/src/classify/pi-classifier.ts` — created by US-001, completed here
- `packages/nax-ai/src/classify/types.ts` — created by US-001
- `packages/nax-ai/src/usage.ts`
- `packages/nax-ai/test/protocols/client-app.test.ts` — the captured-request test pattern

**US-003**

- `packages/nax-agent/src/command-safety/systemone-client.ts`
- `packages/nax-agent/src/command-safety/questions.ts`
- `packages/nax-agent/src/command-safety/types.ts`
- `packages/nax-agent/src/native/client.ts` — the `_clientDeps` seam pattern
- `packages/nax-agent/src/native/models.ts`

**US-004**

- `packages/nax-agent/src/native/command-classifier.ts` — created by US-003, changed here
- `packages/nax-agent/test/unit/native/command-classifier.test.ts` — created by US-003, extended here

**US-005**

- `packages/nax-agent/src/command-safety/build.ts`
- `packages/nax-agent/src/native/command-classifier.ts` — created by US-003
- `packages/nax-agent/test/unit/command-safety/build.test.ts`
- `packages/nax-agent/src/command-safety/guard.ts`

**US-006**

- `packages/nax/src/config/schemas-command-safety.ts`
- `packages/nax/src/cli/config-descriptions.ts`
- `packages/nax/test/unit/config/command-safety-config.test.ts`
- `packages/nax/src/interaction/dispatch-ask.ts`
- `packages/nax/test/unit/interaction/dispatch-ask.test.ts`

### Creates

**US-001**

- `packages/nax-ai/src/classify/types.ts`
- `packages/nax-ai/src/classify/pi-classifier.ts`
- `packages/nax-ai/test/classify/classifier-catalog.test.ts`

**US-002**

- `packages/nax-ai/test/classify/classify.test.ts`

**US-003**

- `packages/nax-agent/src/native/command-classifier.ts`
- `packages/nax-agent/test/unit/native/command-classifier.test.ts`

### Modifies

None. No existing test pins a shape this feature changes: the `url` path keeps its behaviour, no test asserts that a `shadow` without `url` fails, the new keys and exports are additions, and nax-agent's pinned public surface (`src/index.ts`) is not touched.

### Seams

- **US-001 → US-002.** Same module; `classify` is completed in place, so there is no cross-module call to prove.
- **US-002 → US-003.** `createClassifier` and `Classifier.classify` are new exports of nax-ai, consumed by `createModelClassify` (US-003 AC 4 and 5).
- **US-003 → US-004.** Same function; the initialisation is tightened in place.
- **US-003 → US-005.** `createModelClassify` is consumed by `buildCommandShadow`. The seam is proved from `buildCommandShadow`, the entry point nax calls, down to the classifier (US-005 AC 1 and 6).
- **US-005 → US-006.** `buildCommandShadow` accepts `shadow.model`. The seam is proved from `buildDispatchAskWiring`, the entry point a run reaches, with `deps.buildCommandShadow` recording the config it is given (US-006 AC 10).
- **Request shape.** The state sent for a command is the object `{ command: "<verbatim command>" }`. The questions are an object keyed by `harm` and the six `QUESTION_IDS`, each value shaped as a `ClassifyQuestion`.

## Acceptance Criteria

### US-001

1. `[unit]` `createClassifier().listModels("openrouter")` resolves to a list that includes a model whose `id` is `typesafe/jev-1.14`.
2. `[unit]` The `openrouter` model `typesafe/jev-1.14` in that list has `protocol` equal to `typesafe-system-one`.
3. `[unit]` The `openrouter` model `typesafe/jev-1.14` in that list has an `input` that includes `image`.
4. `[unit]` `createClassifier().listModels("openai")` resolves to a list that includes a model whose `id` is `gpt-6-luna`.
5. `[unit]` `createClassifier().listModels("openai")` resolves to a list with no entry whose `id` is the chat model `gpt-5.5`.
6. `[unit]` `createClassifier().listModels()` resolves to a list holding models of both the `openrouter` and the `openai` provider.
7. `[unit]` `createClassifier().model("openrouter", "typesafe/jev-1.14")` resolves to a `ClassifierModel` whose `contextWindow` is a positive number.
8. `[unit]` That `ClassifierModel` has a `pricing.input` that is a non-negative number.
9. `[unit]` `createClassifier().model("openrouter", "no-such-model")` rejects with an error whose message is `Unknown classifier model "no-such-model" for provider "openrouter".`.
10. `[unit]` `createClassifier().model("openai", "gpt-5.5")` rejects with an error whose message is `Unknown classifier model "gpt-5.5" for provider "openai".`; a chat model is not a classifier model.
11. `[unit]` `createClassifier({ clientApp: { name: "nax—agent" } })` throws an error whose message includes `Invalid User-Agent`.
12. `[unit]` `createClassifier().model("openai", "gpt-6-luna")` resolves to a `ClassifierModel` whose `pricing.tiers` is a non-empty list.
13. `[unit]` `createClassifier`, imported from the package root `src/index.ts`, returns an object whose `model`, `listModels` and `classify` are functions.

**Verification note:** the `ALLOWED` change in `scripts/check-pi-ai-imports.ts` is verified by the package's static gate, `bun run check:pi-ai-imports` (part of `bun run lint`), which fails on a pi-ai import outside the list.

### US-002

The fixture `stubClassify` is a `PiClassify` that records the `(model, context, options)` of every call and resolves a result the test supplies. `MODEL` is the result of `model("openrouter", "typesafe/jev-1.14")`. `Q` is `{ type: "bool", instructions: "Is it safe?", criteria: { true: "yes", false: "no" } }`. Unless an AC says otherwise the classifier is `createClassifier({}, stubClassify)` and the request is `{ state: { command: "ls" }, questions: { q: Q } }`.

1. `[unit]` With `stubClassify` resolving `stopReason: "stop"` and `answers: { q: { type: "bool", probability: 0.8 } }`, `classify(MODEL, request)` resolves to `{ status: "answered", answers: { q: { type: "bool", probability: 0.8 } } }`.
2. `[unit]` In that call `stubClassify` records a `context.state` equal to `{ command: "ls" }`.
3. `[unit]` In that call `stubClassify` records a `context.questions` equal to `{ q: Q }`.
4. `[unit]` In that call `stubClassify` records a `model` whose `id` is `typesafe/jev-1.14`.
5. `[unit]` In that call `stubClassify` records options whose `maxRetries` is `0`.
6. `[unit]` With `stubClassify` resolving `stopReason: "stop"` and a `usage` whose `input` is `21` and whose `output`, `cacheRead` and `cacheWrite` are `0`, `classify` resolves to a result whose `usage` equals `{ inputTokens: 21, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }`.
7. `[unit]` With `stubClassify` resolving `stopReason: "stop"` and no `usage`, `classify` resolves to a result that has no `usage` property.
8. `[unit]` With `stubClassify` resolving `stopReason: "error"` and `errorMessage: "No API key"`, `classify` resolves to `{ status: "error", message: "No API key" }`.
9. `[unit]` With `stubClassify` resolving `stopReason: "error"` and no `errorMessage`, `classify` resolves to `{ status: "error", message: "Classification failed." }`.
10. `[unit]` With `stubClassify` resolving `stopReason: "aborted"`, `classify` resolves to `{ status: "aborted" }`.
11. `[unit]` With a `stubClassify` that throws `new Error("boom")`, `classify` resolves (does not reject) to `{ status: "error", message: "boom" }`.
12. `[unit]` A `signal` passed in the request is the `signal` `stubClassify` records in its options.
13. `[unit]` A request with `images: [{ data: "AAAA", mimeType: "image/png" }, { data: "BBBB", mimeType: "image/jpeg" }]` reaches `stubClassify` with `context.images` equal to `[{ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "image", data: "BBBB", mimeType: "image/jpeg" }]`.
14. `[unit]` A request with no `images` reaches `stubClassify` with a `context` that has no `images` property.
15. `[unit]` `createClassifier({ clientApp: { name: "nax", version: "0.95.3" } }, stubClassify)` passes `stubClassify` options whose `identity` equals `{ userAgent: { custom: clientUserAgent({ name: "nax", version: "0.95.3" }) } }`.
16. `[unit]` `createClassifier({}, stubClassify)` passes `stubClassify` options that have no `identity` property.

The fixture for the next five criteria stubs the global `fetch` with a function that records every request and returns an HTTP 500 response, and restores it afterwards. No `stubClassify` is passed, so pi-ai's own `classify` runs. `KEYED` is `createClassifier({ credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: "sk-test" } }), clientApp: { name: "nax" } })`.

17. `[integration]` `KEYED.classify` on `openrouter` `typesafe/jev-1.14` resolves to a result with `status` `error`.
18. `[integration]` In that call the `fetch` stub records exactly one request; an HTTP 500 is not retried.
19. `[integration]` That request's `Authorization` header, read case-insensitively, is `Bearer sk-test`.
20. `[integration]` That request's `User-Agent` header, read case-insensitively, equals `clientUserAgent({ name: "nax" })`.
21. `[integration]` After `createClassifier({ credentials: createMemoryCredentialStore() }).classify` on `openrouter` `typesafe/jev-1.14`, with the `OPENROUTER_API_KEY` environment variable unset for the test, the `fetch` stub has recorded no request.
22. `[integration]` After `KEYED.classify` on `opencode` `jev-1.13`, whose `input` is `["text"]`, with one image in the request, the `fetch` stub has recorded no request.
23. `[unit]` `classify` given the hand-built model `{ ...MODEL, id: "no-such-model" }` resolves to `{ status: "error", message: 'Unknown classifier model "no-such-model" for provider "openrouter".' }`, and `stubClassify` records no call.

**Out of scope:**

- Verifying the wire body of each decision API is pi-ai's job; no AC asserts a request body.
- A successful response from a live provider is not exercised; it needs a billed call.

### US-003

The fixture `stubClassifier` is a `Classifier` whose `model` records its arguments and resolves `{ id, provider, protocol: "typesafe-system-one", contextWindow: 262144, input: ["text"], pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }` for the pair it is asked for, and whose `classify` records its arguments and resolves a result the test supplies. Tests install it by replacing `_commandClassifierDeps.createClassifier` with a function that records its argument and returns `stubClassifier`, and restore the original afterwards. `answers(none, p)` is `{ status: "answered", answers }` where the `harm` answer is `{ type: "choice", choice: "none", confidence: 1, probabilities }` with `probabilities.none` equal to `none` and every other `HARM_OPTIONS` entry equal to `(1 - none) / 6`, and each of the six `QUESTION_IDS` answers is `{ type: "bool", probability: p }`. `classifyCommand` is `createModelClassify({ model: "openrouter/typesafe/jev-1.14", timeoutMs: 3000 })`.

1. `[unit]` `CLASSIFY_QUESTIONS`, imported from the command-safety barrel `src/command-safety/index.ts`, has exactly the keys `harm`, `deletes_data`, `discards_work`, `outside_project`, `system_change`, `network_send` and `privilege`.
2. `[unit]` `CLASSIFY_QUESTIONS.harm` equals `{ type: "choice", instructions, criteria }` with the `instructions` and `criteria` of `buildRequest("ls").questions.harm`.
3. `[unit]` For each id in `QUESTION_IDS`, `CLASSIFY_QUESTIONS[id]` equals `{ type: "bool", instructions, criteria: { true, false } }` with the `instructions`, `criteria.true` and `criteria.false` of `buildRequest("ls").questions[id]`.
4. `[unit]` With `stubClassifier.classify` resolving `answers(0.9, 0.2)`, `classifyCommand("git status")` resolves to a result that matches `{ status: "answered", model: "openrouter/typesafe/jev-1.14", answers: { harm: { none: 0.9 }, noul: { discards_work: 0.2 } } }`.
5. `[unit]` In that call `stubClassifier.classify` records a request whose `state` equals `{ command: "git status" }`.
6. `[unit]` In that call `stubClassifier.classify` records a request whose `questions` equals `CLASSIFY_QUESTIONS`.
7. `[unit]` In that call `stubClassifier.model` records the arguments `("openrouter", "typesafe/jev-1.14")`; the reference splits at the first `/`.
8. `[unit]` With `_commandClassifierDeps.timeoutSignal` replaced by a function that records its argument and returns a fixed `AbortSignal`, the request `stubClassifier.classify` records carries that `AbortSignal` as `signal`.
9. `[unit]` In that call the replaced `_commandClassifierDeps.timeoutSignal` records the argument `3000`.
10. `[unit]` The argument `_commandClassifierDeps.createClassifier` records has `clientApp` equal to `{ name: "nax" }`.
11. `[unit]` The argument `_commandClassifierDeps.createClassifier` records has `credentials` identical to `naxCredentialStore()`.
12. `[unit]` With `stubClassifier.classify` resolving `{ status: "aborted" }`, `classifyCommand("ls")` resolves to a result that matches `{ status: "unavailable", error: "timeout" }`.
13. `[unit]` That result has a numeric `latencyMs`.
14. `[unit]` With `stubClassifier.classify` resolving `{ status: "error", message: "No API key" }`, `classifyCommand("ls")` resolves to a result that matches `{ status: "unavailable", error: "provider" }`.
15. `[unit]` With `stubClassifier.classify` resolving `answers(0.9, 0.2)` with the `privilege` answer removed, `classifyCommand("ls")` resolves to a result that matches `{ status: "unavailable", error: "malformed" }`.
16. `[unit]` With `stubClassifier.classify` resolving `answers(0.9, 1.5)`, `classifyCommand("ls")` resolves to a result that matches `{ status: "unavailable", error: "malformed" }`; a probability above `1` is not an answer.
17. `[unit]` With `stubClassifier.classify` resolving `answers(0.9, 0.2)` whose `harm` answer is replaced by `{ type: "bool", probability: 0.5 }`, `classifyCommand("ls")` resolves to a result that matches `{ status: "unavailable", error: "malformed" }`.
18. `[unit]` With `stubClassifier.classify` rejecting with `new Error("boom")`, `classifyCommand("ls")` resolves to a result that matches `{ status: "unavailable", error: "provider" }`.
19. `[unit]` `createModelClassify({ model: "jev", timeoutMs: 3000 })` throws; a reference with no `/` fails at construction.

**Out of scope:**

- How often the classifier is built and the model resolved is pinned by US-004, not here.

### US-004

The fixtures are those of US-003.

1. `[unit]` Awaiting `classifyCommand` for three commands in turn calls `_commandClassifierDeps.createClassifier` exactly once.
2. `[unit]` Awaiting `classifyCommand` for three commands in turn calls `stubClassifier.model` exactly once.
3. `[unit]` Calling `classifyCommand` for two commands without awaiting the first, then awaiting both, calls `_commandClassifierDeps.createClassifier` exactly once.
4. `[unit]` Calling `classifyCommand` for two commands without awaiting the first, then awaiting both, calls `stubClassifier.model` exactly once.
5. `[unit]` With `stubClassifier.model` rejecting, `classifyCommand` resolves to a result that matches `{ status: "unavailable", error: "unknown_model" }` for each of two commands.
6. `[unit]` With `stubClassifier.model` rejecting, two `classifyCommand` calls leave `stubClassifier.model` called exactly once.
7. `[unit]` With `_commandClassifierDeps.createClassifier` replaced by a function that throws, `classifyCommand` resolves to a result that matches `{ status: "unavailable", error: "provider" }` for each of two commands.
8. `[unit]` With `_commandClassifierDeps.createClassifier` replaced by a function that throws, two `classifyCommand` calls leave that function called exactly once.

### US-005

`MODEL_SHADOW` is `{ model: "openrouter/typesafe/jev-1.14", timeoutMs: 3000, authEnv: "NAX_COMMAND_SAFETY_AUTH" }`. The other `buildCommandShadow` options are those of the existing `build.test.ts` fixture (a temp `outputDir`, a `runId`, an empty `env`).

1. `[unit]` With `_buildCommandShadowDeps.createModelClassify` replaced by a recording stub, `buildCommandShadow` given `{ shadow: MODEL_SHADOW }` calls the stub exactly once with `{ model: "openrouter/typesafe/jev-1.14", timeoutMs: 3000 }`.
2. `[unit]` `buildCommandShadow` given `{ shadow: MODEL_SHADOW, guard: { threshold: 0.75 } }`, with `_buildCommandShadowDeps.createModelClassify` returning a stub `Classify`, returns a shadow whose `guard.assess({ command: "ls", cwd: "/repo/proj", tempConfined: false })` calls that stub with `ls`.
3. `[unit]` `buildCommandShadow` given a config whose `shadow` is `{ url: "http://127.0.0.1:8020/x", timeoutMs: 3000, authEnv: "NAX_COMMAND_SAFETY_AUTH" }` makes no call to `_buildCommandShadowDeps.createModelClassify`.
4. `[unit]` `buildCommandShadow` given a config whose `shadow` is `{ timeoutMs: 3000, authEnv: "NAX_COMMAND_SAFETY_AUTH" }`, with neither `url` nor `model`, returns `undefined`.
5. `[unit]` `buildCommandShadow` given `{ shadow: { ...MODEL_SHADOW, url: "http://127.0.0.1:8020/x" } }`, with `_buildCommandShadowDeps.createModelClassify` replaced by a recording stub, calls the stub exactly once; `model` wins when both keys are present.
6. `[integration]` With the real `_buildCommandShadowDeps.createModelClassify`, and `_commandClassifierDeps.createClassifier` replaced by a function returning the US-003 `stubClassifier` resolving `answers(0.05, 0.95)`, `buildCommandShadow` given `{ shadow: MODEL_SHADOW, guard: { threshold: 0.75 } }` returns a shadow whose `guard.assess({ command: "ls", cwd: "/repo/proj", tempConfined: false })` resolves to a decision that matches `{ flagged: true, basis: "model" }`.
7. `[integration]` In that call `stubClassifier.classify` records exactly one request, whose `state` equals `{ command: "ls" }`.
8. `[unit]` `_buildCommandShadowDeps`, imported from the command-safety barrel `src/command-safety/index.ts`, has a `createModelClassify` function.

### US-006

`LOOPBACK` is `http://127.0.0.1:8020/x`. `MODEL` is `openrouter/typesafe/jev-1.14`.

1. `[unit]` `CommandSafetyShadowSchema.parse({ model: MODEL, allowRemote: true })` returns an object that matches `{ model: MODEL, timeoutMs: 3000, allowRemote: true }` and whose `url` is `undefined`.
2. `[unit]` `CommandSafetyShadowSchema.safeParse({ model: MODEL })` fails with an issue whose message is `commandSafety.shadow.model sends every agent command to a hosted provider; set allowRemote: true to accept network on the tool path`.
3. `[unit]` `CommandSafetyShadowSchema.safeParse({ model: MODEL, allowRemote: false })` fails with that same message.
4. `[unit]` `CommandSafetyShadowSchema.safeParse({})` fails with an issue whose message is `commandSafety.shadow requires exactly one of url or model`.
5. `[unit]` `CommandSafetyShadowSchema.safeParse({ url: LOOPBACK, model: MODEL, allowRemote: true })` fails with an issue whose message is `commandSafety.shadow requires exactly one of url or model`.
6. `[unit]` `CommandSafetyShadowSchema.safeParse({ model: m, allowRemote: true })` fails with an issue whose message is `commandSafety.shadow.model must be written "provider/model"` for each `m` of `jev`, `/jev`, `openrouter/`, `openrouter/jev 1` and `openrouter/jev[high]`.
7. `[unit]` `CommandSafetyShadowSchema.parse({ url: LOOPBACK })` returns an object that matches `{ url: LOOPBACK, allowRemote: false }` and whose `model` is `undefined`; the `url` path is unchanged.
8. `[unit]` `CommandSafetyShadowSchema.safeParse({ url: "http://example.com/x" })` still fails; a remote `url` without `allowRemote` is refused as before.
9. `[unit]` `FIELD_DESCRIPTIONS["execution.commandSafety.shadow.model"]` is a non-empty string.
10. `[integration]` `buildDispatchAskWiring` called with a config whose `execution.commandSafety` is `{ shadow: { model: MODEL, timeoutMs: 3000, authEnv: "NAX_COMMAND_SAFETY_AUTH", allowRemote: true }, guard: { threshold: 0.6 } }` and a `deps.buildCommandShadow` stub that records its argument records a `config.shadow.model` equal to `MODEL`.
11. `[unit]` `CommandSafetyConfigSchema.parse({ shadow: { model: MODEL, allowRemote: true }, guard: {} }).guard.threshold` equals `0.75`; a guard is accepted beside a model-backed shadow.
