# SPEC: ACP usage counts thought tokens once when the agent's output already includes them

Closes: #3234

## Summary

`tokenUsageOf` in `packages/nax-agent-acp/src/client/usage.ts` always reports a turn's output as `outputTokens + thoughtTokens`. Codex over ACP sends an `outputTokens` that already includes its thinking tokens, so those tokens are counted twice. This feature makes `tokenUsageOf` add `thoughtTokens` only when the turn's own `totalTokens` does not show that they are already inside `outputTokens`. A turn with no usable total keeps today's behaviour (add them).

## Motivation

- The Codex ACP adapter (`@agentclientprotocol/codex-acp` 2.14.1, `toPromptUsage`) sends Codex's `outputTokens` unchanged and its `reasoningOutputTokens` as `thoughtTokens`. It subtracts cached and cache-write tokens from `inputTokens` and reports them as `cachedReadTokens` and `cachedWriteTokens`. Codex's total is input plus output, so for a Codex turn `totalTokens` equals `inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens`, with the thinking tokens inside `outputTokens`.
- `tokenUsageOf` adds `thoughtTokens` on top regardless. Output tokens of a Codex ACP turn come out too high by its thinking tokens (about 9% over the 146 sessions checked in the issue, more on a turn that is mostly thinking).
- Codex reports no cost over ACP, so anything that estimates a cost from these tokens comes out too high. Input and cache counts are right today.

## Design

### Integration (US-001)

Symbols this feature only reads:

- `count(value)` in `packages/nax-agent-acp/src/client/usage.ts`: returns the value when it is a non-negative safe integer, else `undefined`.
- `sumUsage(first, second)` in the same file: sums each of `totalTokens`, `inputTokens`, `outputTokens`, `thoughtTokens`, `cachedReadTokens` and `cachedWriteTokens` over a turn's prompts; a count neither reports stays absent.
- `turnSpend(response, meter)` and `usageEvent(spend)` in the same file: both carry the result of `tokenUsageOf` unchanged.
- ACP `Usage` (`@agentclientprotocol/sdk` 1.7.0): `totalTokens`, `inputTokens`, `outputTokens`, optional `thoughtTokens`, `cachedReadTokens`, `cachedWriteTokens`.

Symbols this feature changes. The **Baseline** exists only to locate the code. Implement the **Target**, never the baseline.

- `tokenUsageOf(usage: unknown): TokenUsage` in `packages/nax-agent-acp/src/client/usage.ts`. The signature and the `inputTokens`, `cacheReadTokens` and `cacheWriteTokens` fields of the result do not change.
  - Baseline: the result's `outputTokens` is `outputTokens + thoughtTokens`, always.
  - Target: with every field read through `count` (a field that is not a non-negative safe integer is absent), let `total` be `totalTokens`, and let `base` be `inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens` with each absent field taken as 0. When `total` is present and equals `base`, the thinking tokens are already inside the output and the result's `outputTokens` is the reported `outputTokens`. In every other case (no usable `total`, or a `total` that differs from `base`) the result's `outputTokens` is `outputTokens + thoughtTokens`, as today.
- The file's header comment says "Output tokens include thought tokens". It is updated to state the target rule.

### Failure Handling (US-001)

| Case | Behaviour |
|:---|:---|
| `totalTokens` is missing, or is not a non-negative safe integer | Treated as no total: `thoughtTokens` are added to the output. |
| `totalTokens` is present but differs from `base` | `thoughtTokens` are added to the output. |

## Out of Scope

- How ACP agents other than Codex report `thoughtTokens` is not investigated, and no per-agent rule keyed on the agent name is added.
- An agent that reports `thoughtTokens` apart from `outputTokens` and also leaves them out of `totalTokens` is read as the already-included case; telling these two apart is not attempted.
- A turn whose prompts are summed by `sumUsage` where only some prompts report `totalTokens` gets no special handling; it falls to the add rule.
- `sumUsage`, `turnSpend`, `usageEvent` and `createCostMeter` are not changed.
- Token usage rows already written to cost ledgers, metrics or transcripts are not corrected.
- The dated design and plan documents under `docs/superpowers/` that describe the old mapping are not edited.
- No cost is estimated for Codex ACP turns; `costSource` stays `unpriced` when the agent reports no cost.

## Stories

**US-001: add thought tokens to the output only when the turn's total does not already cover them.** Workdir: `packages/nax-agent-acp`. No dependencies. `tokenUsageOf` compares `totalTokens` with the sum of the input, output and cache counts, and leaves `thoughtTokens` out of the output when they match.

### Context Files

**US-001**
- `packages/nax-agent-acp/src/client/usage.ts` — `tokenUsageOf`, `count`, `sumUsage`, `turnSpend`, `usageEvent`
- `packages/nax-agent-acp/test/unit/client/usage.test.ts` — the existing `tokenUsageOf` tests to extend
- `packages/nax-agent-acp/test/unit/client/backend-events.test.ts` — the `open(turns)`, `find(events, type)` helpers and the end-to-end usage test
- `packages/nax-agent-acp/test/helpers/session-events.ts` — `driveTurn`, `endOf`

### Creates

**US-001**

_None: the tests are added to the two existing test files._

### Modifies

**US-001**
- `packages/nax-agent-acp/src/client/usage.ts` — `tokenUsageOf` gets the target rule from Design, and the header comment sentence "Output tokens include thought tokens" is replaced by that rule.
- `packages/nax-agent-acp/test/unit/client/usage.test.ts` — the unit tests for ACs 1-11, 14 and 15 are added to the `tokenUsageOf` describe block; no existing assertion changes (the existing 175-total test is the separate case and keeps passing).
- `packages/nax-agent-acp/test/unit/client/backend-events.test.ts` — the session-level tests for ACs 12-13 are added using the file's `open` and `find` helpers; no existing assertion changes.

### Seams

- None: no new exported symbol. `tokenUsageOf` keeps its signature, and ACs 12-13 drive it through a real session turn.

## Acceptance Criteria

ACs marked **(control)** already pass on the baseline code and pin behaviour that must not regress; every other AC fails on the baseline.

### US-001

1. [unit] `tokenUsageOf` given `totalTokens` 170, `inputTokens` 100, `outputTokens` 20, `thoughtTokens` 5 and `cachedReadTokens` 50 returns exactly `{ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 }`.
2. [unit] `tokenUsageOf` given `totalTokens` 180, `inputTokens` 100, `outputTokens` 20, `thoughtTokens` 5, `cachedReadTokens` 50 and `cachedWriteTokens` 10 returns `outputTokens` 20.
3. [unit] `tokenUsageOf` given `totalTokens` 120, `inputTokens` 100, `outputTokens` 20 and `thoughtTokens` 5, with no cache fields, returns exactly `{ inputTokens: 100, outputTokens: 20 }`.
4. [unit] (control) `tokenUsageOf` given `totalTokens` 175, `inputTokens` 100, `outputTokens` 20, `thoughtTokens` 5 and `cachedReadTokens` 50 returns `outputTokens` 25.
5. [unit] (control) `tokenUsageOf` given `inputTokens` 100, `outputTokens` 20 and `thoughtTokens` 5, with no `totalTokens` field, returns `outputTokens` 25.
6. [unit] (control) `tokenUsageOf` given `totalTokens` 999, `inputTokens` 100, `outputTokens` 20 and `thoughtTokens` 5 returns `outputTokens` 25.
7. [unit] (control) `tokenUsageOf` given a `totalTokens` that is the string `"120"`, with `inputTokens` 100, `outputTokens` 20 and `thoughtTokens` 5, returns `outputTokens` 25.
8. [unit] (control) `tokenUsageOf` given `totalTokens` -1, `inputTokens` 100, `outputTokens` 20 and `thoughtTokens` 5 returns `outputTokens` 25.
9. [unit] (control) `tokenUsageOf` given `totalTokens` 170, `inputTokens` 100, `outputTokens` 20, `thoughtTokens` 0 and `cachedReadTokens` 50 returns `outputTokens` 20.
10. [unit] `tokenUsageOf` applied to the `sumUsage` of two usages, each with `totalTokens` 170, `inputTokens` 100, `outputTokens` 20, `thoughtTokens` 5 and `cachedReadTokens` 50, returns `inputTokens` 200 and `outputTokens` 40.
11. [unit] `tokenUsageOf` given `totalTokens` 20, `outputTokens` 20 and `thoughtTokens` 5, with no `inputTokens` field, returns exactly `{ inputTokens: 0, outputTokens: 20 }`.
12. [integration] A session opened with `createAgentSession` over `acpBackend` and the in-memory fake agent, whose one turn answers with usage `totalTokens` 170, `inputTokens` 100, `outputTokens` 20, `thoughtTokens` 5 and `cachedReadTokens` 50, emits a `usage` event with `inputTokens` 100, `outputTokens` 20 and `cacheRead` 50 when the turn is driven with `driveTurn`.
13. [integration] For that same session and turn, the `turn_end` event read with `endOf` carries `usage` equal to `{ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 }`.
14. [unit] (control) `tokenUsageOf` given `totalTokens` 120, `inputTokens` 100, `outputTokens` 20, `thoughtTokens` 5 and `cachedReadTokens` 50 returns `outputTokens` 25.
15. [unit] `tokenUsageOf` given `totalTokens` 100, `inputTokens` 100 and `thoughtTokens` 5, with no `outputTokens` field, returns exactly `{ inputTokens: 100, outputTokens: 0 }`.
