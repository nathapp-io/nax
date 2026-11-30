# SPEC: Text-only choice answers

Closes: #3087

## Summary

Add a session option `choiceAnswers: "structured" | "text"` to `CreateAgentSessionOptions` (default `"structured"`, today's behaviour). With `"text"`, `createAgentSession` and `resumeAgentSession` hand the backend an ask port that has no `askChoices` method, so a host that answers questions with text only takes the `askQuestion` path the port contract already describes. On the ACP backend this means an all-select elicitation form with several fields is asked one field at a time, once, instead of a combined question whose text reply is discarded and then one question per field.

## Motivation

`SessionAskPort.askChoices` is documented as optional in `packages/nax-agent/src/session/session-backend.ts`: "a host with no choice surface keeps the `askQuestion` path". But `assemble` in `packages/nax-agent/src/session/agent-session.ts` always builds the port with `createSessionAskPort`, which always defines `askChoices`, so no host can take that path.

A host that answers with text only (koda's fleet runner: a thread reply is plain text, never structured `answers`) gets a double ask on the ACP backend. `askChoiceForm` in `packages/nax-agent-acp/src/client/elicitation.ts` sends a 2-4 field all-select form through `askChoices`; the text reply carries no `answers`, so the function returns `undefined` (`result.answers === undefined && fields.length > 1`) and `askFields` then asks every field again. The person answers the same form twice and the first answer is thrown away. koda currently carries a local patch that skips `askChoices` for forms with more than one field; this option lets it drop the patch.

The native backend already behaves for text-only hosts (`answerQuestion` in `session-interaction.ts` returns the reply text either way), and both backends already have a tested "port without `askChoices`" path: `elicitation-choices.test.ts` AC-16 (ACP) and `ask-human-choices.test.ts` AC-6 (native). The gap is only that the facade never produces such a port.

## Design

### Integration

Read-only symbols (verified on `origin/main` `d095d47b7`):

- `SessionAskPort` (`packages/nax-agent/src/session/session-backend.ts`): `askQuestion(text, opts?)`, optional `askChoices?(prompt, questions, opts?)`, `requestApproval`, `recordAutoDecision`, `noteQuestion`.
- `BackendOpenContext.asks: SessionAskPort` (same file): the port a backend receives in `open(ctx)`.
- `createSessionAskPort(deps: SessionAskPortDeps): SessionAskPort` (`packages/nax-agent/src/session/session-ask-port.ts`): builds the port; unchanged by this feature.
- ACP `askChoiceForm` / `askFields` (`packages/nax-agent-acp/src/client/elicitation.ts`): unchanged; `ctx.asks.askChoices === undefined` already selects the one-field-at-a-time path.
- Native `answerQuestion` (`packages/nax-agent/src/session/session-interaction.ts`): unchanged; no `askChoices` already means `askQuestion(request.text)`.

Changed symbols. The baseline exists only to locate the code; implement the target.

- `CreateAgentSessionOptions` (`packages/nax-agent/src/session/agent-session-types.ts`).
  Baseline: no `choiceAnswers` field.
  Target: gains `readonly choiceAnswers?: ChoiceAnswerMode;` with a doc comment saying `"text"` is for a host whose answers are text only, and `ChoiceAnswerMode = "structured" | "text"` exported from the same file (a mode, unrelated to the existing `ChoiceAnswer` answer object in `choice-questions.ts`) and from the package root barrel beside `CreateAgentSessionOptions`.
- `OptionsSchema` (`packages/nax-agent/src/session/agent-session-options.ts`, a `z.strictObject`).
  Baseline: no `choiceAnswers` key, so the key is rejected as unknown today.
  Target: `choiceAnswers: z.enum(["structured", "text"]).optional()`.
- `ResolvedAgentSessionOptions` / `resolveAgentSessionOptions` (same file).
  Baseline: resolves `approvalTimeoutMs`, `turnTimeoutSeconds`, `metadata`, `tools`.
  Target: also `readonly choiceAnswers: ChoiceAnswerMode`, resolved as `options.choiceAnswers ?? "structured"`.
- `assemble` (`packages/nax-agent/src/session/agent-session.ts`, around line 444).
  Baseline: `const asks = createSessionAskPort({ table, emit, turn });` passed to `raw.backend.open({ ..., asks, ... })`.
  Target: when `options.choiceAnswers === "text"`, the port passed to `backend.open` is the same port without its `askChoices` member (a new object holding the other four methods; the port from `createSessionAskPort` is not mutated). Otherwise the port is passed as today.

`resumeAgentSession` resolves options through the same `resolveAgentSessionOptions` and opens through the same `assemble`, so it honours the option with no extra code. The option is not stored in the transcript: like `instructions` and `tools`, the caller passes it again on resume, and a resume without it uses `"structured"`.

Documentation: the "Approvals and questions" bullet in `packages/nax-agent/README.md` gains one sentence: pass `choiceAnswers: "text"` when your host answers with text only, so choice forms are asked one field at a time.

### Failure Handling

| Input | Behaviour |
|:---|:---|
| `choiceAnswers` is a value other than `"structured"` or `"text"` | `createAgentSession` / `resumeAgentSession` reject with `AgentSessionError` code `AGENT_SESSION_INVALID_OPTIONS`, `context.path` `"choiceAnswers"`; no backend is opened. |
| `choiceAnswers` absent | Resolves to `"structured"`; the port keeps `askChoices` (no behaviour change). |

## Out of Scope

- Parsing a free-text reply into per-field answers for a multi-field choice form (for example "1, us"): a text-only host is asked one field at a time instead.
- Changing the default: `choiceAnswers` stays `"structured"`, so nax chat and every existing embedder keep the combined choice ask.
- Storing `choiceAnswers` in the transcript document: it is a per-open option, passed again on resume like `instructions` and `tools`.
- Any change to `askChoiceForm`, `askFields` or the native `answerQuestion`: both already handle a port without `askChoices`.
- koda's adoption (setting the option and deleting its patch) happens in the koda repository after a nax release.

## Stories

### US-001: `choiceAnswers` session option

No dependencies. Workdir: `packages/nax-agent`.

Add the `ChoiceAnswerMode` type and the optional `choiceAnswers` field to `CreateAgentSessionOptions`, validate it in `OptionsSchema`, resolve it (default `"structured"`) in `resolveAgentSessionOptions`, and in `assemble` pass the backend a port without `askChoices` when it is `"text"`. Export `ChoiceAnswerMode` from the package root (checked by the type-check gate, `bun run typecheck`). Add the README sentence described in Design. The option-resolution and validation tests belong in `test/unit/session/agent-session-options.test.ts`; the capturing-backend, resume and turn tests belong in `test/unit/session/agent-session-backend.test.ts`; the native `ask_human` session tests belong in `test/unit/session/agent-session-asks.test.ts` (its "agent session: questions" block drives `createTestSession` with `installScriptedProvider` and `toolRound`), taking the `questions` payload shape from `test/unit/native/session/ask-human-choices.test.ts` AC-4.

### US-002: ACP end-to-end proof for text-only hosts

Depends on US-001. Workdir: `packages/nax-agent-acp`.

Prove through a real ACP session (the in-memory fake agent in `test/unit/client/backend-events.test.ts`) that a session opened with `choiceAnswers: "text"` asks a two-select elicitation form one field at a time with no combined question, and that the default session still asks it once with structured questions. The tests extend that file's `open()` helper so `OpenOptions` accepts `choiceAnswers` and forwards it to `createAgentSession`; this is additive and changes no existing assertion. Every select field in the fixture form is written as `oneOf` entries whose `const` equals their `title`, like `AUTH_FORM` in the same file. No production code in this package is expected to change.

### Context Files

**US-001**
- `packages/nax-agent/src/session/agent-session.ts` — `assemble` builds the port at about line 444
- `packages/nax-agent/src/session/agent-session-options.ts` — `OptionsSchema` and `resolveAgentSessionOptions`
- `packages/nax-agent/src/session/agent-session-types.ts` — `CreateAgentSessionOptions`
- `packages/nax-agent/test/unit/session/agent-session-backend.test.ts` — capturing-backend pattern for `BackendOpenContext`
- `packages/nax-agent/test/unit/session/agent-session-asks.test.ts` — facade-level `ask_human` question tests with the scripted provider

**US-002**
- `packages/nax-agent-acp/test/unit/client/backend-events.test.ts` — `open()` helper and the "elicitation end to end" tests to extend
- `packages/nax-agent-acp/src/client/elicitation.ts` — `askChoiceForm` / `askFields`
- `packages/nax-agent-acp/test/fixtures/fake-agent/script.ts` — `ElicitStep`

### Modifies

**US-001**
- `packages/nax-agent/test/helpers/agent-session.ts` — `sessionOptions` lists the shared fields it forwards one by one and drops any other key, so it must also forward `choiceAnswers`; otherwise a scripted native session built with `createTestSession(sessionOptions({ choiceAnswers: "text" }))` runs with the option off. Every existing default is preserved.
- `packages/nax-agent/api/nax-agent.api.txt` — the public API snapshot lists `CreateAgentSessionOptions` and the root exports; regenerate it for the new `ChoiceAnswerMode` export and the new `choiceAnswers` field.
- `packages/nax-agent/README.md` — the "Approvals and questions" bullet gains the `choiceAnswers: "text"` sentence described in Design.

**US-002**
- `packages/nax-agent-acp/test/unit/client/backend-events.test.ts` — the `open()` helper's `OpenOptions` gains `choiceAnswers`, forwarded to `createAgentSession`; additive, no existing assertion changes.

### Seams

- US-001 → US-002: `CreateAgentSessionOptions.choiceAnswers`. US-002 opens a real ACP session with `createAgentSession({ ..., choiceAnswers: "text" })` and asserts the person-facing question sequence, which proves the option reaches the ACP backend's `ctx.asks`.

## Acceptance Criteria

### US-001

- [unit] `resolveAgentSessionOptions` called with valid options that omit `choiceAnswers` returns `choiceAnswers` equal to `"structured"`.
- [unit] `resolveAgentSessionOptions` called with `choiceAnswers: "text"` returns `choiceAnswers` equal to `"text"`.
- [unit] `createAgentSession` called with `choiceAnswers: "html"` rejects with an `AgentSessionError` whose code is `AGENT_SESSION_INVALID_OPTIONS` and whose `context.path` is `"choiceAnswers"`.
- [unit] `createAgentSession` called with `choiceAnswers: "html"` never calls the backend's `open`.
- [unit] `resumeAgentSession` called with `choiceAnswers: "html"` rejects with an `AgentSessionError` whose code is `AGENT_SESSION_INVALID_OPTIONS` and whose `context.path` is `"choiceAnswers"`.
- [integration] `createAgentSession` with a capturing backend and `choiceAnswers: "text"` opens the backend with a `BackendOpenContext` whose `asks.askChoices` is `undefined`.
- [integration] `createAgentSession` with a capturing backend and `choiceAnswers: "text"` opens the backend with `asks.askQuestion`, `asks.requestApproval`, `asks.recordAutoDecision` and `asks.noteQuestion` all functions.
- [integration] `createAgentSession` with a capturing backend and no `choiceAnswers` opens the backend with `asks.askChoices` a function.
- [integration] `createAgentSession` with a capturing backend and `choiceAnswers: "structured"` opens the backend with `asks.askChoices` a function.
- [integration] `resumeAgentSession` of a stored session, called with `choiceAnswers: "text"`, opens the backend with `asks.askChoices` `undefined`.
- [integration] `resumeAgentSession` of a session that was created with `choiceAnswers: "text"`, called without `choiceAnswers`, opens the backend with `asks.askChoices` a function (the option is not stored).
- [integration] In a session created with `choiceAnswers: "text"`, a backend turn that calls `ctx.asks.askQuestion("Pick one")` makes the session emit a `question` event with text `"Pick one"`, and answering it with `session.answer(requestId, { text: "2" })` resolves that `askQuestion` call to `"2"`.
- [integration] In a native session (`nativeBackend` with the scripted provider) created with `choiceAnswers: "text"`, a scripted `ask_human` tool call carrying `questions` (driven like the "agent session: questions" tests in `agent-session-asks.test.ts`) makes the session emit a `question` event that has no `questions` property and whose `text` is the rendered choice text that `renderChoiceQuestionsText` produces for those questions.
- [integration] In that native session, answering the `question` event with `{ text: "2" }` makes the `ask_human` tool result the text `"2"`.

### US-002

- [integration] An ACP session created through `createAgentSession` with `choiceAnswers: "text"`, whose fake agent elicits a form with two select fields (`env` with choices `staging`, `production`; `region` with choices `eu`, `us`), emits exactly two `question` events in that turn, one per field in field order.
- [integration] In that session, neither of the two `question` events has a `questions` property.
- [integration] In that session, answering the first `question` with `{ text: "1" }` and the second with `{ text: "us" }` makes the fake agent receive the elicitation answer `{ action: "accept", content: { env: "staging", region: "us" } }`.
- [integration] An ACP session created with `choiceAnswers: "text"`, whose fake agent elicits the two-select form, sends the fake agent the elicitation answer `{ action: "cancel" }` when the turn is cancelled with `session.cancel()` while the first field's `question` is pending.
- [integration] An ACP session created with `choiceAnswers: "text"`, whose fake agent elicits a form with one select field (`env` with choices `staging`, `production`), emits exactly one `question` event with no `questions` property, and answering it with `{ text: "2" }` makes the fake agent receive `{ action: "accept", content: { env: "production" } }`.
- [integration] An ACP session created without `choiceAnswers`, whose fake agent elicits the same two-select form, emits exactly one `question` event whose `questions` array has two entries.
- [integration] In that default session, answering the single `question` with `{ text: "", answers: [{ selected: [1] }, { selected: [0] }] }` makes the fake agent receive the elicitation answer `{ action: "accept", content: { env: "production", region: "eu" } }`.
