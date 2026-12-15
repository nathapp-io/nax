/**
 * The footer's hint wording: which gesture the row offers, and how its text splits into the
 * gesture and the extra keybinding that follows it. Split from `chat-status.ts`, which was at
 * the source line cap, and kept separate because the wording is what a fitter and the footer's
 * segment pipeline read — the split lives here, with the words, rather than being recovered
 * from the drawn text (the copy outcomes are US-009).
 */
import type { Span } from "./styled-line";
import type { ChatColorToken } from "./theme";

/** The separator between two parts of one footer side. */
export const SEPARATOR = " · ";

/** The hints with text of their own; `copied` and `layer` compose theirs from a caller's value. */
type FixedHint =
  | "quit"
  | "discard"
  | "widening"
  | "clear"
  | "busy"
  | "queued"
  | "background"
  | "backgroundTmux"
  | "expanded"
  | "idle"
  | "copyRequested"
  | "copySaved"
  | "copyUnconfirmed";

/** The gesture the footer offers, in precedence order; only one is ever shown. */
export type FooterHint = FixedHint | "copied" | "layer";

/**
 * How each hint's text splits: the gesture it offers, and the extra keybinding that follows it
 * when it names a second one. A fitter drops the extra before the gesture, so the split lives
 * here, with the wording, rather than being recovered from the drawn text.
 */
export const HINT_PARTS: Readonly<Record<FixedHint, { readonly gesture: string; readonly extra?: string }>> = {
  quit: { gesture: "press ctrl-c again to quit" },
  discard: { gesture: "Ctrl+C again to discard" }, // the idle screen's warning, over a draft.
  widening: { gesture: "Shift+Tab again for full" }, // what the confirming press would widen to (US-003).
  clear: { gesture: "esc again to clear" },
  busy: { gesture: "esc to interrupt" },
  queued: { gesture: "esc to interrupt", extra: "up to edit queued · ctrl+s to send now" },
  background: { gesture: "esc to interrupt", extra: "ctrl+b to background" },
  backgroundTmux: { gesture: "esc to interrupt", extra: "ctrl+b ctrl+b to background" },
  expanded: { gesture: "ctrl+o to collapse" },
  idle: { gesture: "/ commands", extra: "shift+tab to cycle" },
  // What the clipboard transports reported (US-009): a request is not a delivery, so an OSC-only
  // write and a pending helper say only that the copy was asked for, and a helper that could not
  // be observed says where the reader finds the text instead.
  copyRequested: { gesture: "Copy requested" },
  copySaved: { gesture: "Saved to tmux" },
  copyUnconfirmed: { gesture: "Copy unconfirmed · select text" },
};

/** The hint's own spans; `copied` and `layer` read their text from the caller. */
export function hintSpans(
  hint: FooterHint,
  copiedChars = 0,
  layerHint = "",
): { readonly gesture: Span; readonly extra?: Span } {
  const fixed = hint === "copied" || hint === "layer" ? undefined : HINT_PARTS[hint];
  const gestureText = fixed?.gesture ?? (hint === "copied" ? `copied ${copiedChars} chars` : layerHint);
  const color: ChatColorToken = hint === "quit" || hint === "discard" ? "warning" : "muted";
  const gesture: Span = { text: gestureText, color };
  return fixed?.extra === undefined ? { gesture } : { gesture, extra: { text: fixed.extra, color } };
}

/**
 * The hint's text as one span: the gesture, then its extra. The unfitted footer draws the idle
 * hint's extra alone, since the `/ commands` gesture exists only in the fitted footer.
 */
export function hintSpan(hint: FooterHint, copiedChars = 0, layerHint = ""): Span {
  const { gesture, extra } = hintSpans(hint, copiedChars, layerHint);
  if (hint === "idle") return extra ?? gesture;
  return {
    text: extra === undefined ? gesture.text : `${gesture.text}${SEPARATOR}${extra.text}`,
    color: gesture.color,
  };
}
