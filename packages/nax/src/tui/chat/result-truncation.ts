/**
 * The model-facing truncation marker, read back off a tool result, the one row a card shows
 * in its place (chat-transcript-readability US-002), and the fields a result cut short by the
 * preview cap still holds (US-003).
 *
 * nax-agent caps a large tool result before the model sees it and appends a marker line
 * naming the spill file and both byte counts (`packages/nax-agent/src/tools/spill.ts`,
 * `markerShapes`). The marker is model-facing: drawn in a card it reads as output, and the
 * JSON it interrupted no longer parses. So a card takes that line off the result before it
 * builds its lines, and says the same thing once, at the end, in `truncationRow`'s words.
 *
 * A result larger than `TOOL_RESULT_PREVIEW_BYTES` carries no whole marker at all: the preview
 * is a plain slice of the result, so a provider's JSON reaches the card cut mid-value and
 * parses as nothing, and a marker the slice landed inside reaches it as a fragment naming the
 * spill path. `closeTruncatedJson` reads the fields such a text still holds, cutting only at
 * points where the text is already complete, and `splitTruncationMarker` takes a cut marker off
 * the text so no card ever draws the path. `filledPreviewCap` is the one rule for "the preview
 * cap cut this result", shared by every card type and by the card that counts its own lines.
 * A fragment is only ever read back out of a preview that filled the cap, and only where it is
 * the beginning of a shape `packages/nax-agent/src/tools/spill.ts` really writes: output that
 * merely starts like a marker is output, and keeps its lines.
 *
 * This is a leaf module: it imports nothing from `tool-card.ts`, so the card model can use it
 * without joining an import cycle. The only import is nax-agent's cap, which is the producer
 * this module reads the marker and the cap back from.
 */
import { TOOL_RESULT_PREVIEW_BYTES } from "@nathapp/nax-agent";

/** What a marker line reported: both byte counts, or neither for the bare shape. */
export interface TruncationMarker {
  readonly shownBytes?: number;
  readonly totalBytes?: number;
}

/** A JSON value recovered from a text; the wrapper keeps "not JSON" apart from the JSON value `null`. */
export interface ClosedJson {
  readonly value: unknown;
}

/** A place outside a string where the text can be cut, and the brackets still open there. */
interface CutPoint {
  /** Where the candidate's own text stops: the cut point's index in the text. */
  readonly end: number;
  /** The closer every bracket still open at that point needs, innermost first. */
  readonly closers: string;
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

/** A byte count at the current position in the marker. */
const BYTE_COUNT = /^\d+/;

/**
 * The most bytes nax-agent's `cutToByteCap` gives back when the cap lands inside a codepoint:
 * the partial bytes of a four-byte codepoint, which the cut drops whole rather than emitting a
 * replacement character. A preview that was cut therefore measures between
 * `TOOL_RESULT_PREVIEW_BYTES - 3` and the cap, never the cap exactly.
 */
const UTF8_BOUNDARY_BACKOFF_BYTES = 3;

/**
 * One part of a marker shape: fixed text or one of the two byte counts. The counted and bare
 * shapes are written as these parts, and both the whole-line match and the cut-fragment match
 * are derived from them — so a fragment can only ever be the beginning of a shape nax-agent
 * actually writes. The spill-path shape names a path with no fixed end, so it is read by
 * `fullOutputMarker` instead, from the fixed text on either side of that path.
 */
type ShapePart = { readonly literal: string } | { readonly count: true };

/** What both counted shapes end with: `<D> of <N> bytes]`. */
const COUNTS_PARTS: readonly ShapePart[] = [
  { count: true },
  { literal: " of " },
  { count: true },
  { literal: " bytes]" },
];

/** `... [truncated: showing <D> of <N> bytes]` — no spill file was written, so no path is named. */
const COUNTED_PARTS: readonly ShapePart[] = [{ literal: "... [truncated: showing " }, ...COUNTS_PARTS];

/** `... [truncated]` — the narrowest shape, and the fallback when a shape cannot fit. */
const BARE_PARTS: readonly ShapePart[] = [{ literal: "... [truncated]" }];

/** The shapes read part by part, widest first; the spill-path shape is read before them. */
const SHAPES: readonly (readonly ShapePart[])[] = [COUNTED_PARTS, BARE_PARTS];

/** The spill-path shape: `... [truncated: full output at <path> (open with Read or ScratchpadRead); showing <D> of <N> bytes]`. */
const FULL_OUTPUT_OPENER = "... [truncated: full output at ";
/** The fixed text between the path and the counts. */
const FULL_OUTPUT_DELIMITER = " (open with Read or ScratchpadRead); showing ";
/** The whole spill-path shape after its opener; the path is checked by `SPILL_PATH` separately. */
const FULL_OUTPUT_TAIL = /^(.+) \(open with Read or ScratchpadRead\); showing (\d+) of (\d+) bytes\]$/s;

/**
 * A complete spill path as `packages/nax-agent/src/tools/spill.ts` writes it: the scratchpad's
 * `spill/` directory, relative or under an absolute root of any spelling, then a basename
 * `fileSafe` reduced to `[A-Za-z0-9_-]` and `.txt`.
 */
const SPILL_PATH = /^(?:(?:[A-Za-z]:)?[\\/](?:.*[\\/])?)?\.nax[\\/]scratchpad[\\/]spill[\\/][\w-]+\.txt$/s;
/** The relative spelling of the spill directory, which a cut relative path must still be a prefix of. */
const SPILL_DIRECTORY = ".nax/scratchpad/spill/";
/** What may follow the spill directory in a relative path cut before its `.txt` was complete. */
const CUT_SPILL_NAME = /^(?:[\w-]+(?:\.(?:t(?:xt?)?)?)?)?$/;
/**
 * Characters a Windows directory name cannot hold, and no workspace root plausibly does: text
 * after a complete spill path that contains one is not more of the root.
 */
const NOT_IN_ROOT = /[<>"|?*]/;
/** How an absolute path begins, down to a lone drive letter the cut left. */
const ABSOLUTE_START = /^(?:[\\/]|[A-Za-z](?::(?:[\\/]|$)|$))/;
const SPILL_EXTENSION = ".txt";

/** The bracket that closes each opener: the only two characters a repairable text can open with. */
const CLOSERS: ReadonlyMap<string, string> = new Map([
  ["{", "}"],
  ["[", "]"],
]);
/** The character that opens and closes a JSON string. */
const QUOTE = '"';
/** Inside a string, the character that makes the next one literal — a quote or a backslash. */
const ESCAPE = "\\";
/** Outside a string, the character whose cut point is the text before it. */
const COMMA = ",";

/** Width of the next part. A literal cut mid-part keeps its full width, so the caller
 * can distinguish a prefix of the final literal from a completed marker. */
function partLength(part: ShapePart, tail: string): number | undefined {
  if ("count" in part) return BYTE_COUNT.exec(tail)?.[0].length;
  return tail.startsWith(part.literal) || part.literal.startsWith(tail) ? part.literal.length : undefined;
}

/** Read one shape, returning counts only when every part is present. */
function matchShape(line: string, parts: readonly ShapePart[], allowCut: boolean): TruncationMarker | undefined {
  let offset = 0;
  const counts: number[] = [];
  for (const part of parts) {
    if (offset >= line.length) return allowCut ? {} : undefined;
    const length = partLength(part, line.slice(offset));
    if (length === undefined) return undefined;
    if ("count" in part) counts.push(Number(line.slice(offset, offset + length)));
    offset += length;
  }
  if (offset !== line.length) return allowCut && offset > line.length ? {} : undefined;
  return counts.length ? { shownBytes: counts[0], totalBytes: counts[1] } : {};
}

function markerOfLine(line: string, allowCut: boolean): TruncationMarker | undefined {
  const full = fullOutputMarker(line, allowCut);
  if (full !== undefined) return full;
  for (const parts of SHAPES) {
    const marker = matchShape(line, parts, allowCut);
    if (marker !== undefined) return marker;
  }
  return undefined;
}

/**
 * The spill-path marker a line is, whole or (with `allowCut`) cut by the preview cap. A whole
 * line is anchored on the fixed text after the path, so a root containing `spill/` or spaces
 * reads the same as any other. A cut line is the marker only when it can still be the start
 * of one: some complete spill path in it is followed by the start of the fixed text and the
 * counts, or no complete path is visible yet and the text can still begin one. A complete
 * path followed by anything else — `] see docs`, or the fixed text and then words — is output.
 */
function fullOutputMarker(line: string, allowCut: boolean): TruncationMarker | undefined {
  if (!line.startsWith(FULL_OUTPUT_OPENER)) {
    return allowCut && line.length > 0 && FULL_OUTPUT_OPENER.startsWith(line) ? {} : undefined;
  }
  const rest = line.slice(FULL_OUTPUT_OPENER.length);
  const whole = FULL_OUTPUT_TAIL.exec(rest);
  // A line that carries the fixed text and both counts is complete: only its path decides.
  if (whole !== null) {
    return SPILL_PATH.test(whole[1] ?? "") ? { shownBytes: Number(whole[2]), totalBytes: Number(whole[3]) } : undefined;
  }
  return allowCut && isCutFullOutput(rest) ? {} : undefined;
}

/** Whether the text after the opener can be a spill-path marker the cap cut short. */
function isCutFullOutput(rest: string): boolean {
  // Once the fixed text is visible, the path before it is fixed: it must be a spill path and
  // only the counts may follow, so nothing falls back to reading the text as a cut path.
  const delimiter = rest.lastIndexOf(FULL_OUTPUT_DELIMITER);
  if (delimiter >= 0) {
    return SPILL_PATH.test(rest.slice(0, delimiter)) && followsSpillPath(rest.slice(delimiter));
  }
  let closedByOtherText = false;
  for (let end = rest.indexOf(SPILL_EXTENSION); end >= 0; end = rest.indexOf(SPILL_EXTENSION, end + 1)) {
    const pathEnd = end + SPILL_EXTENSION.length;
    if (!SPILL_PATH.test(rest.slice(0, pathEnd))) continue;
    const after = rest.slice(pathEnd);
    if (followsSpillPath(after)) return true;
    if (closesMarker(rest, after)) closedByOtherText = true;
  }
  return !closedByOtherText && couldStartSpillPath(rest);
}

/**
 * Whether a complete spill path followed by `after` (which is not the marker's own fixed text
 * and counts) ends the marker, so the line is output. A relative path ends at its `.txt`. An
 * absolute root may name any directory, `x.txt.backup/` included, so there the path is only
 * known to be closed once the full fixed text after it is visible, or once the text after it
 * holds a character no root does.
 */
function closesMarker(rest: string, after: string): boolean {
  if (!ABSOLUTE_START.test(rest)) return true;
  return after.startsWith(FULL_OUTPUT_DELIMITER) || NOT_IN_ROOT.test(after);
}

/** Whether `after` is what follows a marker's path, cut anywhere: the fixed text, then the counts. */
function followsSpillPath(after: string): boolean {
  if (FULL_OUTPUT_DELIMITER.startsWith(after)) return true;
  if (!after.startsWith(FULL_OUTPUT_DELIMITER)) return false;
  return matchShape(after.slice(FULL_OUTPUT_DELIMITER.length), COUNTS_PARTS, true) !== undefined;
}

/** Whether a text with no complete spill path can still be the beginning of one. */
function couldStartSpillPath(rest: string): boolean {
  if (ABSOLUTE_START.test(rest)) return true;
  const path = rest.replaceAll("\\", "/");
  if (SPILL_DIRECTORY.startsWith(path)) return true;
  return path.startsWith(SPILL_DIRECTORY) && CUT_SPILL_NAME.test(path.slice(SPILL_DIRECTORY.length));
}

/**
 * A result text split at its first marker line: the text without that line, and the marker
 * it carried. The marker follows the head a head-direction result kept or precedes the tail
 * a tail-direction result kept, so it can be any line — the first one included. Text with no
 * marker comes back unchanged, and `marker` is absent rather than an empty object.
 *
 * A marker the `TOOL_RESULT_PREVIEW_BYTES` cap cut in half is the marker still: the fragment is
 * dropped as the whole line would be, without counts (a cut shape reports none), so a card
 * never draws the spill path the fragment names. Only a preview that filled the cap can hold
 * one — that is what cuts a result — so a short result whose last line merely begins like a
 * marker keeps every line it has.
 */
export function splitTruncationMarker(text: string): TruncationSplit {
  const lines = text.split(LINE_BREAK);
  for (let index = 0; index < lines.length; index += 1) {
    const allowCut = index === lines.length - 1 && filledPreviewCap(text);
    const marker = markerOfLine(lines[index] ?? "", allowCut);
    if (marker === undefined) continue;
    return { body: [...lines.slice(0, index), ...lines.slice(index + 1)].join(LINE_BREAK), marker };
  }
  return { body: text };
}

/**
 * Whether a preview filled the byte cap nax-agent applies, so more of the result was cut: the
 * cap is measured back over the codepoint backoff `cutToByteCap` gives when it lands inside a
 * multibyte character, which leaves a cut preview a few bytes SHORT of the cap. The one rule
 * for every card type — the truncation row and a counted card's `+` both read it — so a
 * multibyte result is labelled cut for the same reason an ASCII one is.
 */
export function filledPreviewCap(preview: string): boolean {
  return Buffer.byteLength(preview, "utf8") >= TOOL_RESULT_PREVIEW_BYTES - UTF8_BOUNDARY_BACKOFF_BYTES;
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

/** The value a text parses to; undefined when it is not JSON (the JSON value `null` is one). */
function parseValue(text: string): ClosedJson | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    // Not JSON: the caller falls back to the result's own lines.
    return undefined;
  }
}

/** The closer every bracket still open at a point needs, innermost first. */
function openClosers(open: readonly string[]): string {
  return [...open].reverse().join("");
}

/**
 * Every place the text can be cut outside a string: right after an opening bracket, right
 * before a comma, and right after a closing bracket. A backslash escapes the character after
 * it, so a quote inside a string does not end one and a comma inside a string is text.
 */
function cutPoints(text: string): readonly CutPoint[] {
  const open: string[] = [];
  const points: CutPoint[] = [];
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      if (char === ESCAPE) index += 1;
      else if (char === QUOTE) inString = false;
      continue;
    }
    if (char === QUOTE) {
      inString = true;
      continue;
    }
    const closer = CLOSERS.get(char);
    if (closer !== undefined) {
      open.push(closer);
      points.push({ end: index + 1, closers: openClosers(open) });
      continue;
    }
    if (char === COMMA) {
      points.push({ end: index, closers: openClosers(open) });
      continue;
    }
    if (char === "}" || char === "]") {
      open.pop();
      points.push({ end: index + 1, closers: openClosers(open) });
    }
  }
  return points;
}

/**
 * The value of JSON text that was cut short — the preview cap cutting a result mid-value —
 * or undefined for text that is not JSON at all.
 *
 * Text that parses whole is returned as it is. Otherwise the text is closed at the last cut
 * point it holds and tried again, walking back towards the start until a candidate parses:
 * the cut point's own text, its trailing whitespace dropped, plus the closers of every bracket
 * still open there. Everything after the last cut point is dropped whole, an unclosed string
 * and a half-written number included, so no value is ever guessed at.
 */
export function closeTruncatedJson(text: string): ClosedJson | undefined {
  const whole = parseValue(text);
  if (whole !== undefined) return whole;
  if (!CLOSERS.has(text.trimStart().charAt(0))) return undefined;
  const points = cutPoints(text);
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const point = points[index];
    if (point === undefined) continue;
    const parsed = parseValue(`${text.slice(0, point.end).trimEnd()}${point.closers}`);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}
