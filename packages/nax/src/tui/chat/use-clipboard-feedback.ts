import { useInput } from "ink";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FooterHint } from "./chat-status";
import { type CopyOutcome, copyToClipboard } from "./clipboard";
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

/**
 * What the screen says about one copy request, from the transports' own evidence: a request
 * under way, the tmux buffer it loaded, the count a confirming pbcopy returned, or a copy no
 * helper could confirm. Absent when no copy is being reported.
 */
export type CopyFeedback =
  | { readonly kind: "requested" }
  | { readonly kind: "tmux" }
  | { readonly kind: "copied"; readonly chars: number }
  | { readonly kind: "unconfirmed" };

/** The footer hint that shows what the clipboard reported, or undefined when nothing is shown. */
export function copyFooterHint(copy: CopyFeedback | undefined): FooterHint | undefined {
  switch (copy?.kind) {
    case "requested":
      return "copyRequested";
    case "tmux":
      return "copySaved";
    case "copied":
      return "copied";
    case "unconfirmed":
      return "copyUnconfirmed";
    default:
      return undefined;
  }
}

/** The settled feedback one transport outcome justifies; the count is the text's own length. */
function settledCopy(outcome: CopyOutcome, chars: number): CopyFeedback {
  switch (outcome) {
    case "pbcopy":
      return { kind: "copied", chars };
    case "tmux":
      return { kind: "tmux" };
    case "requested":
      return { kind: "requested" };
    case "unconfirmed":
      return { kind: "unconfirmed" };
  }
}

/**
 * Copy feedback settled by the transports rather than assumed: the footer says "Copy requested"
 * while the write is in flight — and stays there when only OSC 52 could be written, since that
 * escape sequence is never acknowledged — then reports whichever helper's own result decided it.
 *
 * A generation guards each request: a later key, mouse press, newer copy or unmount makes the
 * older request stale, so its promise can neither resurrect dismissed feedback nor overwrite the
 * newest copy's.
 */
export function useClipboardFeedback(mouse?: MouseEvents): {
  copy: CopyFeedback | undefined;
  onCopy: (text: string) => void;
} {
  const [copy, setCopy] = useState<CopyFeedback>();
  /** The request the screen is answering; anything older than it is stale and ignored. */
  const generation = useRef(0);
  const dismiss = useCallback(() => {
    generation.current += 1;
    setCopy(undefined);
  }, []);
  useInput(dismiss);
  useEffect(
    () =>
      mouse?.subscribe((event) => {
        if (event.kind === "press") dismiss();
      }),
    [mouse, dismiss],
  );
  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );
  const onCopy = useCallback((text: string) => {
    generation.current += 1;
    const mine = generation.current;
    setCopy({ kind: "requested" });
    void copyToClipboard(text).then((outcome) => {
      if (generation.current !== mine) return;
      setCopy(settledCopy(outcome, text.length));
    });
  }, []);
  return { copy, onCopy };
}
