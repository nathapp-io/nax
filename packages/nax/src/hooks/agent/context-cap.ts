/**
 * The cap on hook text handed to the model (US-003).
 *
 * A hook is user-supplied code, and its answer reaches the model twice over: the
 * `stdout` and `reason` fields the runner returns, and the strings `common.ts`
 * reads out of a JSON answer (`additionalContext`, a block's `reason`). A hook
 * that answered with a megabyte of prose would inflate every turn, so each of
 * those texts is cut to {@link HOOK_CONTEXT_MAX_CHARS} with a line naming how
 * many characters were dropped.
 *
 * This is a leaf module on purpose: `common.ts` already value-imports
 * `run-hook.ts`, so a cap living there would close a runtime import cycle that
 * `check:import-cycles` rejects. Both read it from here instead.
 */

/** Characters of hook text a model-bound field keeps before it is truncated. */
export const HOOK_CONTEXT_MAX_CHARS = 65_536;

const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;
const LOW_SURROGATE_MIN = 0xdc00;
const LOW_SURROGATE_MAX = 0xdfff;

function isHighSurrogate(code: number): boolean {
  return code >= HIGH_SURROGATE_MIN && code <= HIGH_SURROGATE_MAX;
}

function isLowSurrogate(code: number): boolean {
  return code >= LOW_SURROGATE_MIN && code <= LOW_SURROGATE_MAX;
}

/**
 * Cap `text` at {@link HOOK_CONTEXT_MAX_CHARS} characters.
 *
 * Over the cap the result is the first {@link HOOK_CONTEXT_MAX_CHARS}
 * characters followed by a line naming how many were dropped. A cut that would
 * separate a surrogate pair moves one unit left, so the pair stays whole on the
 * kept side: the result may keep one unit fewer than the cap, never more, and
 * never carries a lone surrogate. Anything at or under the cap is returned
 * unchanged, with no marker.
 */
export function capHookContext(text: string): string {
  if (text.length <= HOOK_CONTEXT_MAX_CHARS) return text;
  const kept = cutAtCodePointBoundary(text);
  const dropped = text.length - kept.length;
  return `${kept}\n[nax] hook output truncated: ${dropped} characters dropped`;
}

/** The first {@link HOOK_CONTEXT_MAX_CHARS} units, giving up one when the cut splits a pair. */
function cutAtCodePointBoundary(text: string): string {
  const splitsPair =
    isHighSurrogate(text.charCodeAt(HOOK_CONTEXT_MAX_CHARS - 1)) &&
    isLowSurrogate(text.charCodeAt(HOOK_CONTEXT_MAX_CHARS));
  return text.slice(0, splitsPair ? HOOK_CONTEXT_MAX_CHARS - 1 : HOOK_CONTEXT_MAX_CHARS);
}
