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
 * One part of a marker shape: fixed text, one of the two byte counts, or the spill path the
 * widest shape names. The shapes are written once, as these parts, and both the whole-line
 * match and the cut-fragment match are derived from them — so a fragment can only ever be the
 * beginning of a shape nax-agent actually writes.
 */
type ShapePart = { readonly literal: string } | { readonly count: true } | { readonly path: true };

/** `... [truncated: full output at <path> (open with Read or ScratchpadRead); showing <D> of <N> bytes]`. */
const FULL_OUTPUT_PARTS: readonly ShapePart[] = [
  { literal: "... [truncated: full output at " },
  { path: true },
  { literal: " (open with Read or ScratchpadRead); showing " },
  { count: true },
  { literal: " of " },
  { count: true },
  { literal: " bytes]" },
];

/** `... [truncated: showing <D> of <N> bytes]` — no spill file was written, so no path is named. */
const COUNTED_PARTS: readonly ShapePart[] = [
  { literal: "... [truncated: showing " },
  { count: true },
  { literal: " of " },
  { count: true },
  { literal: " bytes]" },
];

/** `... [truncated]` — the narrowest shape, and the fallback when a shape cannot fit. */
const BARE_PARTS: readonly ShapePart[] = [{ literal: "... [truncated]" }];

/** Every marker shape, widest first. */
const SHAPES: readonly (readonly ShapePart[])[] = [FULL_OUTPUT_PARTS, COUNTED_PARTS, BARE_PARTS];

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

const SPILL_DIRECTORY = ".nax/scratchpad/spill/";
const SPILL_EXTENSION = ".txt";

/** How much of the tail is a spill path, including a prefix if the cut falls inside it. */
function spillPathLength(tail: string): number | undefined {
  const path = tail.replaceAll("\\", "/");
  let nameStart = SPILL_DIRECTORY.length;
  if (!path.startsWith(SPILL_DIRECTORY)) {
    if (SPILL_DIRECTORY.startsWith(path)) return tail.length;
    // An absolute path may start with an arbitrary workspace directory, including spaces.
    if (!/^(?:\/|[A-Za-z]:(?:\/|$)|[A-Za-z]$)/.test(path)) return undefined;
    const directory = path.lastIndexOf(`/${SPILL_DIRECTORY}`);
    if (directory < 0) return tail.length;
    nameStart += directory + 1;
    // A later separator puts this occurrence inside the workspace root. The actual
    // spill directory may still be beyond the cut (or only partly visible).
    if (path.includes("/", nameStart)) return tail.length;
  }
  // The producer sanitizes the basename before appending .txt. Anything after that
  // extension must match the remaining marker parts; it cannot be more path text.
  const name = /^[\w-]+/.exec(path.slice(nameStart));
  if (!name) return nameStart === path.length ? tail.length : undefined;
  const extStart = nameStart + name[0].length;
  const extension = path.slice(extStart, extStart + SPILL_EXTENSION.length);
  return SPILL_EXTENSION.startsWith(extension) ? extStart + extension.length : undefined;
}

/** Width of the next part. A literal cut mid-part keeps its full width, so the caller
 * can distinguish a prefix of the final literal from a completed marker. */
function partLength(part: ShapePart, tail: string): number | undefined {
  if ("path" in part) return spillPathLength(tail);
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
  for (const parts of SHAPES) {
    const marker = matchShape(line, parts, allowCut);
    if (marker !== undefined) return marker;
  }
  return undefined;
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
