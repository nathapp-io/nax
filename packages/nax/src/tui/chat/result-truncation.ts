/**
 * The model-facing truncation marker, read back off a tool result, and the one row a card
 * shows in its place (chat-transcript-readability US-002).
 *
 * nax-agent caps a large tool result before the model sees it and appends a marker line
 * naming the spill file and both byte counts (`packages/nax-agent/src/tools/spill.ts`,
 * `markerShapes`). The marker is model-facing: drawn in a card it reads as output, and the
 * JSON it interrupted no longer parses. So a card takes that line off the result before it
 * builds its lines, and says the same thing once, at the end, in `truncationRow`'s words.
 *
 * This is a leaf module. It imports nothing — in particular nothing from `tool-card.ts` —
 * so the card model can use it without joining an import cycle.
 */

/** What a marker line reported: both byte counts, or neither for the bare shape. */
export interface TruncationMarker {
  readonly shownBytes?: number;
  readonly totalBytes?: number;
}

/** A result text with any marker line taken off it, and the marker that was there. */
export interface TruncationSplit {
  /** The result's text without its marker line; the input itself when it carried none. */
  readonly body: string;
  /** The marker the text carried; absent when it carried none. */
  readonly marker?: TruncationMarker;
}

/** The only line break nax-agent composes a marker with, and so the only one that splits one off. */
const LINE_BREAK = "\n";

/** What the row opens with, and all it says when the marker reported no counts. */
const TRUNCATED = "… truncated";
/** Opens the counts of a marker that reported both. */
const SHOWING = " · showing ";
const BYTES = " bytes";

/** `... [truncated: full output at <path> (open with Read or ScratchpadRead); showing <D> of <N> bytes]`. */
const FULL_OUTPUT_SHAPE =
  /^\.\.\. \[truncated: full output at .+ \(open with Read or ScratchpadRead\); showing (\d+) of (\d+) bytes\]$/;
/** `... [truncated: showing <D> of <N> bytes]` — no spill file was written, so no path is named. */
const COUNTED_SHAPE = /^\.\.\. \[truncated: showing (\d+) of (\d+) bytes\]$/;
/** `... [truncated]` — the narrowest shape, and the fallback when a shape cannot fit. */
const BARE_SHAPE = /^\.\.\. \[truncated\]$/;

/** The two counts a matched shape captured, in the order every shape writes them. */
function countsFrom(match: RegExpExecArray): TruncationMarker {
  return { shownBytes: Number(match[1]), totalBytes: Number(match[2]) };
}

/**
 * The marker a whole line is, or undefined when the line is anything else. A line merely
 * containing `[truncated]` among other text is text, not a marker.
 */
function markerOfLine(line: string): TruncationMarker | undefined {
  const full = FULL_OUTPUT_SHAPE.exec(line);
  if (full !== null) return countsFrom(full);
  const counted = COUNTED_SHAPE.exec(line);
  if (counted !== null) return countsFrom(counted);
  return BARE_SHAPE.test(line) ? {} : undefined;
}

/**
 * A result text split at its first marker line: the text without that line, and the marker
 * it carried. The marker follows the head a head-direction result kept or precedes the tail
 * a tail-direction result kept, so it can be any line — the first one included. Text with no
 * marker comes back unchanged, and `marker` is absent rather than an empty object.
 */
export function splitTruncationMarker(text: string): TruncationSplit {
  const lines = text.split(LINE_BREAK);
  for (let index = 0; index < lines.length; index += 1) {
    const marker = markerOfLine(lines[index] ?? "");
    if (marker === undefined) continue;
    return { body: [...lines.slice(0, index), ...lines.slice(index + 1)].join(LINE_BREAK), marker };
  }
  return { body: text };
}

/**
 * The row a truncated result ends with: `… truncated · showing 2178 of 2879 bytes` when the
 * marker reported both counts, and `… truncated` otherwise. No count is guessed — a shape
 * that carried none gets the bare row.
 */
export function truncationRow(marker: TruncationMarker | undefined): string {
  const shownBytes = marker?.shownBytes;
  const totalBytes = marker?.totalBytes;
  if (shownBytes === undefined || totalBytes === undefined) return TRUNCATED;
  return `${TRUNCATED}${SHOWING}${shownBytes} of ${totalBytes}${BYTES}`;
}
