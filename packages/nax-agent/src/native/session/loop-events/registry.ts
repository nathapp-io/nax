/**
 * The native session's in-process loop event seam (nax#2151, US-002).
 *
 * Typed function registrations, not an extension of `src/hooks/`: those events
 * fire around a story, shell out with a 5s timeout, and cannot carry a
 * rewritten tool result. Two events exist because two have real consumers
 * today — invalid-call repair and the spin breaker on `before_tool`, and the
 * truncation policy on `after_tool`.
 *
 * The dispatcher enforces four rules rather than leaving them to handler
 * authors, because those rules are what let a future event be added without
 * redesigning the seam:
 *
 *  1. Results are partial patches, never mutations. A handler returns only what
 *     it wants changed and the dispatcher merges. Payloads carry the live
 *     message array, readonly-TYPED only — mutation is not prevented at
 *     runtime; what §3 enforces mechanically is history REWRITING across the
 *     cache boundary, not object immutability.
 *  2. Handlers chain, each seeing the previous handler's output, in
 *     registration order.
 *  3. A throwing handler is logged at warn and skipped — it never fails the
 *     turn for its own defect. A rejected promise counts as a throw (spec
 *     4.2): the await sits inside the try, so a handler whose promise rejects
 *     is logged-and-skipped identically to one that throws — a bare try/catch
 *     catches only the throw.
 *  4. No handler may rewrite history. Measured prompt-cache hit rate on the
 *     native path is 96.7%, and Anthropic-style caching is prefix-matched, so
 *     rewriting anything early in the array re-bills every downstream turn at
 *     input rather than cacheRead — roughly 5x more expensive, not cheaper.
 *     `after_tool` is safe by construction: it shapes a result before the
 *     result enters the array. Across the full event set that safety is no
 *     longer left to construction — the cache-boundary checker (spec 4.7, §3)
 *     enforces it mechanically.
 */

import { errorMessage } from "#src/infra/errors";
import { getSafeLogger } from "#src/infra/index";
import { isThenable } from "#src/internal/thenable";
import { restoreMutated, snapshotArrays } from "./payload-guard.ts";
import type { BeforeToolOutcome, BeforeToolPayload, HandlerOf, LoopEvent, PatchOf, PayloadOf } from "./types.ts";

export interface LoopEventRegistry {
  register<E extends LoopEvent>(event: E, handler: HandlerOf<E>): void;
  dispatch<E extends LoopEvent>(event: E, payload: PayloadOf<E>): Promise<PatchOf<E>>;
}

/**
 * The fields each event's patch type declares, keyed by event. Only these are
 * read off a handler's return, so a handler that bypasses the type cannot
 * surface a non-patchable field. Two compile-time pins keep this map aligned
 * with the patch types in `./types`, in both directions:
 *
 *  - the `satisfies` pins every event to an entry whose members are valid
 *    patch keys for that event;
 *  - `_patchableFieldsExhaustive` below pins the converse — every patch key
 *    appears under its own event.
 *
 * Together: a patch field must appear here, or typecheck fails — either
 * because the entry is invalid, or because the field was added to a patch
 * type without an entry. The second direction is the load-bearing one: an
 * unlisted field compiles fine on the type and would be silently stripped by
 * `pickPatchFields`, which is exactly the failure this map exists to make
 * impossible.
 */
const PATCHABLE_FIELDS = {
  // A decision, not a field patch — chained in dispatchBeforeTool below.
  before_tool: [],
  after_tool: ["content", "isError"],
  before_turn: ["seed", "history", "block", "promptContext"],
  transform_context: ["messages"],
  before_request: ["options"],
  after_response: ["text", "toolCalls", "thinking"],
  before_compaction: ["decline", "summary"],
  before_turn_end: ["followUp"],
} as const satisfies { [E in LoopEvent]: readonly (keyof PatchOf<E>)[] };

/**
 * `before_tool` is exempt from the exhaustiveness pin: its patch
 * (`BeforeToolOutcome`) is a decision union, not a field bag, so it has no
 * field list to mirror.
 */
type UnmappedPatchField = {
  [E in Exclude<LoopEvent, "before_tool">]: Exclude<keyof PatchOf<E>, (typeof PATCHABLE_FIELDS)[E][number]>;
}[Exclude<LoopEvent, "before_tool">];

/**
 * Type-only assertion (fully erased, no runtime code) — the same device as
 * `_AssertNoKeyDrift` in src/review/types.ts. `_T extends never` resolves
 * only when `UnmappedPatchField` has no members, i.e. no patch key lacks a
 * `PATCHABLE_FIELDS` entry. If one does, TypeScript's "does not satisfy the
 * constraint 'never'" error names it right there. Do not silence this by
 * widening either side to `unknown`/`any`.
 */
type _AssertNoPatchFieldDrift<_T extends never> = true;
type _patchableFieldsExhaustive = _AssertNoPatchFieldDrift<UnmappedPatchField>;

/**
 * The event names, at runtime (US-001).
 *
 * A plugin's registration is validated against this set before it is staged,
 * because an event name arriving from a plugin is `unknown` until then. The
 * list is read off `PATCHABLE_FIELDS` rather than written out again: that map
 * is pinned to `LoopEvent` in both directions — a missing event fails the
 * `satisfies` clause, an extra one fails the field map's exhaustiveness pin —
 * so its keys are the event set, and a second hand-written copy cannot drift
 * out of step with the type.
 */
export const LOOP_EVENTS: readonly LoopEvent[] = Object.freeze(Object.keys(PATCHABLE_FIELDS) as LoopEvent[]);

/**
 * Only the patchable fields are read, so a handler that returns a
 * denied-bearing object (bypassing the type) cannot surface one — the same
 * defence keeps `usage` off an `after_response` patch, and every other event's
 * surfaced-only fields out of its patch.
 */
function pickPatchFields(returned: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof returned !== "object" || returned === null) return {};
  const source = returned as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    const value = source[field];
    if (value !== undefined) picked[field] = value;
  }
  return picked;
}

/** The four kinds that make a `before_tool` answer an outcome, and nothing else. */
const BEFORE_TOOL_KINDS: readonly unknown[] = ["allow", "nudge", "block", "terminate"];

/**
 * US-002: is this a well-formed `before_tool` outcome?
 *
 * A plugin module is plain JavaScript and can answer anything at all — a
 * string, `null`, an array, or an object whose `kind` is not a decision. What
 * makes an answer an outcome is its SHAPE, not merely its object-ness, so the
 * dispatcher and `wrapExternalHandler` ask this one question rather than each
 * holding a half of it.
 *
 * This checks the `kind` only. The dispatcher also calls it on built-in
 * handlers, whose return type already guarantees the kind's payload, so
 * requiring the payload here would reject a built-in that a mutable test
 * fixture handed an out-of-type value. The untrusted boundary — a plugin's
 * answer — additionally needs the payload and is checked by
 * `isCompleteBeforeToolOutcome`.
 */
export function isBeforeToolOutcome(value: unknown): value is BeforeToolOutcome {
  if (typeof value !== "object" || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return typeof kind === "string" && BEFORE_TOOL_KINDS.includes(kind);
}

/**
 * Is this a plugin answer that carries everything its `kind` promises? A
 * `kind` alone is not enough: `block`/`terminate` must carry the `content` the
 * loop records as the call's result, and `nudge` must carry the `text` it
 * appends. A plugin answering `{ kind: "block" }` with nothing to say would
 * otherwise reach the transcript builder as `content: undefined`, and a
 * textless `nudge` would be silently downgraded to `allow` — so both are
 * malformed, exactly like a `kind` that is not a decision.
 */
export function isCompleteBeforeToolOutcome(value: unknown): value is BeforeToolOutcome {
  if (!isBeforeToolOutcome(value)) return false;
  const outcome = value as { content?: unknown; text?: unknown };
  if (value.kind === "block" || value.kind === "terminate") return typeof outcome.content === "string";
  if (value.kind === "nudge") return typeof outcome.text === "string";
  return true;
}

/**
 * A handler's answer arrives typed, but its `kind` may be missing or invented,
 * and reading `kind` off such an answer is a dereference the dispatcher must
 * not do: it would throw out of a seam whose whole contract is that it never
 * fails the turn, and it would do so OUTSIDE the handler's try (US-002).
 */
function asOutcome(returned: unknown, tool: string): BeforeToolOutcome {
  if (isBeforeToolOutcome(returned)) return returned;
  getSafeLogger()?.warn("native-loop-events", "before_tool handler answered no valid outcome; treating it as allow", {
    tool,
  });
  return { kind: "allow" };
}

/**
 * Registration order is the chain order. `block` and `terminate` are a single
 * decision, not a chained one: they short-circuit, because the outcome is the
 * dispatcher's verdict and a later handler must not be able to veto it.
 *
 * `before_tool` is the one event whose patch is a DECISION, not a field patch,
 * so it does not share the merge chain: an empty chain must still yield a
 * verdict (`allow`, exactly as the pre-map dispatcher returned), and the thing
 * a later handler sees is the accumulated input rewrite inside the call, not a
 * merged payload.
 */
async function dispatchBeforeTool(
  handlers: readonly HandlerOf<LoopEvent>[],
  payload: BeforeToolPayload,
): Promise<BeforeToolOutcome> {
  const { call, tools } = payload;
  let input: Record<string, unknown> | undefined;
  const nudgeTexts: string[] = [];
  for (const [index, handler] of handlers.entries()) {
    let returned: unknown;
    const snapshot = snapshotArrays({ tools });
    try {
      // Each handler sees the previous handler's output, so an `allow`
      // rewrite is what the next one judges — and what the loop runs.
      //
      // Invoke synchronously and await ONLY a real thenable. The two built-in
      // handlers ahead of the plugin entries answer synchronously; awaiting
      // them would yield a microtask before a plugin wrapper is invoked, and
      // its abort subscription is installed when it is called. An abort
      // landing in that gap would then be missed and a never-settling plugin
      // handler would run to its deadline instead of blocking promptly
      // (nax#2151 US-003). A thenable is still awaited inside the try, so a
      // rejection is caught exactly like a throw (spec 4.2).
      const candidate = (handler as HandlerOf<"before_tool">)({
        call: { ...call, input: input ?? call.input },
        tools,
      });
      returned = isThenable(candidate) ? await candidate : candidate;
    } catch (err) {
      getSafeLogger()?.warn("native-loop-events", "before_tool handler threw; skipping it", {
        tool: call.name,
        error: errorMessage(err),
      });
      continue;
    } finally {
      restoreMutated(snapshot, "before_tool", index);
    }
    const outcome = asOutcome(returned, call.name);
    if (outcome.kind === "block" || outcome.kind === "terminate") return outcome;
    if (outcome.kind === "nudge") nudgeTexts.push(outcome.text);
    if (outcome.input !== undefined) input = outcome.input;
  }
  // The nudge carries the accumulated rewrite: a nudged call still runs, so
  // dropping the rewrite would run the model's uncorrected input. The
  // built-in chain produces this pair — the invalid-call repair strips a
  // `null` optional, then the spin breaker nudges a repeat of it (nax#2200).
  // Every nudge is kept, in handler order, so a later handler's note never
  // erases an earlier one.
  if (nudgeTexts.length > 0) {
    const nudgeText = nudgeTexts.join("\n\n");
    return input === undefined ? { kind: "nudge", text: nudgeText } : { kind: "nudge", text: nudgeText, input };
  }
  return input === undefined ? { kind: "allow" } : { kind: "allow", input };
}

/**
 * The seven field-patch events. Serial `for`, each handler awaited INSIDE the
 * try (spec 4.2), patches accumulated in registration order, each handler
 * seeing the previous one's output as the payload it is handed.
 */
async function dispatchChain<E extends LoopEvent>(
  event: E,
  handlers: readonly HandlerOf<LoopEvent>[],
  payload: PayloadOf<E>,
): Promise<PatchOf<E>> {
  if (handlers.length === 0) {
    // The empty fast path returns BEFORE touching the payload — never clone:
    // transform_context fires before every request against a 200k+ token
    // array, and cloning for an empty chain would make every request
    // allocate a full copy for nothing (spec 4.4).
    return {} as PatchOf<E>;
  }
  const fields: readonly string[] = PATCHABLE_FIELDS[event];
  let current = payload;
  let accumulated: Record<string, unknown> = {};
  for (const [index, handler] of handlers.entries()) {
    const snapshot = snapshotArrays(current);
    let returned: unknown;
    try {
      // The await sits inside the try, so a rejected promise is caught
      // exactly like a throw (spec 4.2).
      returned = await handler(current);
    } catch (err) {
      // When the payload carries a tool name (after_tool does), the warn
      // names the tool the failing handler was shaping — the context the
      // first-argument dispatcher carried as `tool: call.name` before the
      // single-payload signature replaced it.
      const { toolName } = payload as { readonly toolName?: string };
      getSafeLogger()?.warn("native-loop-events", `${event} handler threw; skipping it`, {
        event,
        ...(toolName !== undefined ? { tool: toolName } : {}),
        error: errorMessage(err),
      });
      continue;
    } finally {
      restoreMutated(snapshot, event, index);
    }
    const picked = pickPatchFields(returned, fields);
    if (Object.keys(picked).length > 0) {
      // `before_request.options` is itself a partial patch. Preserve fields
      // supplied by earlier handlers so independently registered policy hooks
      // compose (for example, one can set temperature while another disables
      // thinking for a retry).
      const merged =
        event === "before_request" && typeof picked.options === "object" && picked.options !== null
          ? { ...picked, options: { ...(current as PayloadOf<"before_request">).options, ...picked.options } }
          : picked;
      accumulated = { ...accumulated, ...merged };
      // Only patch-declared fields ever overwrite anything, so the next
      // handler sees the previous handler's output and nothing else moved.
      current = { ...current, ...merged } as PayloadOf<E>;
    }
  }
  // Sound: `accumulated` holds only fields PATCHABLE_FIELDS declares for this
  // event, which is exactly what PatchOf<E> declares.
  return accumulated as PatchOf<E>;
}

/**
 * Registration order is the chain order within each event; events are
 * independent chains. The built-ins register on the same registry the loop
 * dispatches from (see ./loop-handlers for their per-turn lifetime).
 */
export function createLoopEventRegistry(): LoopEventRegistry {
  const byEvent = new Map<LoopEvent, HandlerOf<LoopEvent>[]>();

  return {
    register(event, handler) {
      // Erase E for storage: the map keys by event, and dispatch only ever
      // calls a handler back with the payload type it registered for, so the
      // widening loses nothing at the call sites.
      const erased = handler as unknown as HandlerOf<LoopEvent>;
      const handlers = byEvent.get(event);
      if (handlers === undefined) {
        byEvent.set(event, [erased]);
        return;
      }
      handlers.push(erased);
    },

    async dispatch(event, payload) {
      const handlers = byEvent.get(event) ?? [];
      if (event === "before_tool") {
        return dispatchBeforeTool(handlers, payload as BeforeToolPayload) as Promise<PatchOf<typeof event>>;
      }
      return dispatchChain(event, handlers, payload);
    },
  };
}
