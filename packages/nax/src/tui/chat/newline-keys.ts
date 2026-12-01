/**
 * The chat prompt's newline keys, translated into the forms Ink can read.
 *
 * A terminal answers a key-mode request two different ways. The kitty keyboard protocol
 * (flag 1, disambiguate) reports shift+enter as `ESC[13;2u`, which Ink decodes as a shifted
 * return — the prompt's newline. xterm's modifyOtherKeys reports the same key as
 * `ESC[27;2;13~`, which Ink's parser does not recognise at all, so the sequence reaches the
 * editor as opaque text. `translateNewlineKeys` closes that gap: it rewrites xterm's Enter
 * form into the equivalent kitty form, and leaves every other byte — a bare CR, a legacy line
 * feed, another modifyOtherKeys key — exactly as it was.
 *
 * The translation is pure and runs on the key text `createMouseInput` forwards to Ink, after
 * the SGR mouse reports have been removed and the trailing `ESC` prefix has been held, so the
 * adapter's filtering and timing are untouched.
 */

/** Ask for the kitty keyboard protocol (flag 1, disambiguate) and xterm modifyOtherKeys mode 1. */
export const ENABLE_KEY_MODES = "\u001b[>1u\u001b[>4;1m";
/** Pop the kitty flags pushed above and reset modifyOtherKeys to the terminal's default. */
export const DISABLE_KEY_MODES = "\u001b[<u\u001b[>4m";
/** xterm's modifyOtherKeys Enter form `ESC[27;<m>;13~`, global. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the modifyOtherKeys form begins with the terminal ESC control byte.
const XTERM_ENTER = /\u001b\[27;(\d+);13~/g;

/**
 * The key text with every xterm modifyOtherKeys Enter replaced by the kitty form that keeps
 * its modifier number. Shift (2) and alt (3) then decode as a newline; ctrl (5) decodes as
 * ctrl+return, which submits like a bare Enter.
 */
export function translateNewlineKeys(keys: string): string {
  return keys.replace(XTERM_ENTER, "\u001b[13;$1u");
}
