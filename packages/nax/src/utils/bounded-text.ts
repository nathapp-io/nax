/**
 * Bounded text capture for child-process output.
 *
 * A chatty or runaway child inside its 120-600 s window grows the orchestrator
 * heap without bound when its output is accumulated into one string. This leaf
 * keeps a window instead: the first `headChars` characters verbatim, a rolling
 * window of the last `tailChars`, and a marker line naming how many characters
 * were discarded between them.
 *
 * Limits are counted in characters of decoded text — UTF-16 code units, the
 * unit `string.length` reports — not encoded bytes. Every cut lands on a
 * code-point boundary: a cut that would separate a surrogate pair moves so the
 * pair stays whole on the kept side, which may keep one unit fewer than the
 * limit (never more). The marker reports every discarded unit, those
 * boundary-adjustment units included, and is additional to the head/tail budget.
 *
 * The window is the same however the text arrives — one append or many.
 */

/** Characters kept verbatim from the start of captured output. */
export const OUTPUT_HEAD_CHARS = 262_144;

/** Characters kept from the end of captured output — the rolling window. */
export const OUTPUT_TAIL_CHARS = 786_432;

const DROPPED_OUTPUT_LINE = /^\[nax\] \d+ characters of output dropped$/;

/** The line a capture puts where its middle was dropped. */
function droppedOutputLine(dropped: number): string {
  return `[nax] ${dropped} characters of output dropped`;
}

/**
 * Whether `line` is that marker. A parser that carries state from line to line must reset it here:
 * what the state was read from and what follows are not adjacent in the real output.
 */
export function isDroppedOutputLine(line: string): boolean {
  return DROPPED_OUTPUT_LINE.test(line);
}

/** The window a capture keeps: `headChars` from the start, `tailChars` from the end. */
export interface BoundedTextLimits {
  headChars: number;
  tailChars: number;
}

/** A capture window. One per output stream. */
export interface BoundedText {
  /** Append decoded text to the window. */
  append(text: string): void;
  /**
   * The captured text: head, marker line and tail once anything was dropped;
   * everything appended otherwise, with no marker.
   */
  text(): string;
  /** UTF-16 units discarded, boundary-adjustment units included. */
  droppedChars(): number;
}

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

/** The three pieces of a rendered window, plus whether anything was dropped. */
interface WindowParts {
  readonly headPart: string;
  readonly tailPart: string;
  readonly dropped: number;
  readonly truncated: boolean;
}

/**
 * Create a bounded capture window.
 *
 * Defaults to {@link OUTPUT_HEAD_CHARS} / {@link OUTPUT_TAIL_CHARS}; tests and
 * the small windows below pass their own.
 */
export function createBoundedText(
  limits: BoundedTextLimits = { headChars: OUTPUT_HEAD_CHARS, tailChars: OUTPUT_TAIL_CHARS },
): BoundedText {
  const { headChars, tailChars } = limits;
  let head = "";
  let tail = "";
  /**
   * The unit just past the head fill. The head cut is only decidable once it is
   * known: a head that ends on a high surrogate followed by this low surrogate
   * is split by the cut, so the head gives up its last unit.
   */
  let headNext = "";
  /** The unit shifted out of the front of the tail — same question, other cut. */
  let preTail = "";
  let total = 0;

  function append(text: string): void {
    if (text === "") return;
    total += text.length;

    let rest = text;
    if (head.length < headChars) {
      const room = headChars - head.length;
      if (rest.length <= room) {
        head += rest;
        return;
      }
      head += rest.slice(0, room);
      rest = rest.slice(room);
    }

    if (headNext === "") headNext = rest[0] ?? "";
    // `headNext` is a lookahead only: the unit stays part of the tail's stream.
    tail += rest;
    if (tail.length > tailChars) {
      const excess = tail.length - tailChars;
      preTail = tail[excess - 1] ?? "";
      tail = tail.slice(excess);
    }
  }

  /** True when the head cut falls between the halves of one surrogate pair. */
  function headCutSplitsPair(headPart: string): boolean {
    if (headPart === "" || headNext === "") return false;
    return isHighSurrogate(headPart.charCodeAt(headPart.length - 1)) && isLowSurrogate(headNext.charCodeAt(0));
  }

  /** True when the tail cut falls between the halves of one surrogate pair. */
  function tailCutSplitsPair(tailPart: string): boolean {
    if (tailPart === "" || preTail === "") return false;
    return isLowSurrogate(tailPart.charCodeAt(0)) && isHighSurrogate(preTail.charCodeAt(0));
  }

  function parts(): WindowParts {
    const truncated = total > headChars + tailChars;
    let headPart = head;
    let tailPart = tail;
    if (truncated) {
      // Each cut moves left, so a kept piece may lose one unit but never gains
      // one past its budget; the evicted unit joins the discarded region.
      if (headCutSplitsPair(headPart)) headPart = headPart.slice(0, -1);
      if (tailCutSplitsPair(tailPart)) tailPart = tailPart.slice(1);
    }
    return { headPart, tailPart, dropped: total - headPart.length - tailPart.length, truncated };
  }

  return {
    append,
    text(): string {
      const { headPart, tailPart, dropped, truncated } = parts();
      if (!truncated) return headPart + tailPart;
      return `${headPart}\n${droppedOutputLine(dropped)}\n${tailPart}`;
    },
    droppedChars(): number {
      return parts().dropped;
    },
  };
}
