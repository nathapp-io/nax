import { useInput } from "ink";
import { useCallback, useEffect, useState } from "react";
import type { FooterHint } from "./chat-status";
import { copyToClipboard } from "./clipboard";
import type { MouseEvents } from "./mouse-input";

/**
 * The gesture the footer offers, in precedence order: an armed quit, then an armed discard of
 * the idle draft, then an armed clear, then the esc layer's own hint (what esc would close,
 * deny or cancel right now), then a running turn whose queue can be sent now (chat-polish
 * `US-005`), then a running turn (with a background key when available), then expanded detail,
 * then idle. Only one is ever shown, so the warning-coloured quit and discard hints are never
 * hidden behind something the screen is merely doing, and the layer hint is never hidden
 * behind the busy one.
 */
export function footerHint(input: {
  quitArmed: boolean;
  /**
   * Whether an idle ctrl-c is waiting for its second press to discard the unsent draft.
   * Absent means false, so a caller that never guards a draft keeps the hint it had before.
   */
  discardArmed?: boolean;
  /**
   * Whether a shift+tab has armed a widened permission mode and is waiting for the press that
   * confirms it (US-003). Absent means false, so a caller that never previews keeps the hint
   * it had before.
   */
  widening?: boolean;
  clearArmed: boolean;
  busy: boolean;
  expanded: boolean;
  backgroundable: boolean;
  tmux: boolean;
  /** Whether something drawn over the turn owns esc — `escHintText(topEscLayer(...)) !== undefined`. */
  layer: boolean;
  /**
   * Whether ctrl+s would send a queued line now: the queue is non-empty, the draft trims to
   * `""`, and no interrupt send is waiting. Absent means `false`, so a caller that never has a
   * queue keeps the hint it had before the input existed.
   */
  queued?: boolean;
}): FooterHint {
  if (input.quitArmed) return "quit";
  if (input.discardArmed === true) return "discard";
  if (input.widening === true) return "widening";
  if (input.clearArmed) return "clear";
  if (input.layer) return "layer";
  if (input.busy && input.queued === true) return "queued";
  if (input.busy && input.backgroundable) return input.tmux ? "backgroundTmux" : "background";
  if (input.busy) return "busy";
  if (input.expanded) return "expanded";
  return "idle";
}

/** Copy feedback is immediate and cannot be resurrected by a late pbcopy result. */
export function useClipboardFeedback(mouse?: MouseEvents): {
  copiedChars: number | undefined;
  onCopy: (text: string) => void;
} {
  const [copiedChars, setCopiedChars] = useState<number>();
  useInput(() => setCopiedChars(undefined));
  useEffect(
    () =>
      mouse?.subscribe((event) => {
        if (event.kind === "press") setCopiedChars(undefined);
      }),
    [mouse],
  );
  const onCopy = useCallback((text: string) => {
    void copyToClipboard(text);
    setCopiedChars(text.length);
  }, []);
  return { copiedChars, onCopy };
}
