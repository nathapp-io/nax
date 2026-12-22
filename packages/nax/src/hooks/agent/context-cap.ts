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
 * A failure message also echoes the hook's configured command, which has no
 * length limit of its own, so {@link boundHookCommand} shortens that echo to a
 * label — the reason has to survive inside the same budget (B3).
 *
 * This is a leaf module on purpose: `common.ts` already value-imports
 * `run-hook.ts`, so a cap living there would close a runtime import cycle that
 * `check:import-cycles` rejects. Both read it from here instead.
 */

/** Characters of hook text a model-bound field keeps before it is truncated. */
export const HOOK_CONTEXT_MAX_CHARS = 65_536;

/** Characters of a configured command a failure message echoes: enough to identify the hook. */
export const HOOK_COMMAND_MAX_CHARS = 256;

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
  const kept = cutAtCodePointBoundary(text, HOOK_CONTEXT_MAX_CHARS);
  const dropped = text.length - kept.length;
  return `${kept}\n[nax] hook output truncated: ${dropped} characters dropped`;
}

/**
 * `command` as a short label for a failure message (US-003 B3).
 *
 * A configured command has no length limit, and a per-hook deadline is not the
 * only budget it eats: the runner names the command in every failure reason and
 * the loop handlers name it again in the feedback the model reads. Capping the
 * whole message would leave a wall of command and cut the reason off its end, so
 * the command itself is shortened here — cutting on a code-point boundary like
 * the context cap — and the reason keeps the room.
 */
export function boundHookCommand(command: string): string {
  if (command.length <= HOOK_COMMAND_MAX_CHARS) return command;
  const kept = cutAtCodePointBoundary(command, HOOK_COMMAND_MAX_CHARS);
  return `${kept}... (${command.length - kept.length} more characters)`;
}

/** The first `limit` units of `text`, giving up one when the cut splits a surrogate pair. */
function cutAtCodePointBoundary(text: string, limit: number): string {
  const splitsPair = isHighSurrogate(text.charCodeAt(limit - 1)) && isLowSurrogate(text.charCodeAt(limit));
  return text.slice(0, splitsPair ? limit - 1 : limit);
}
