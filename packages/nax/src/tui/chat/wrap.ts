/**
 * Span fitting — the column engine the chat models lay their text out with: segment styled
 * spans into grapheme clusters, group them into words, and fit the result to a column count
 * by wrapping, cutting, chunking or bounding a prefix.
 *
 * Everything here is measured in terminal columns with `displayWidth`, never in code units,
 * and a wrap never splits a cluster that fits on a line. `spansWidth` measures a line's
 * spans as one string — the same text a terminal draws — so a cluster a style boundary
 * splits (`**👍**🏽` is a bold `👍` and a plain modifier) counts once, and the width a line
 * reports always agrees with the wrap that produced it. A cluster wider than the whole line
 * — a long Indic conjunct is one grapheme many columns wide — is the one case where keeping
 * the line inside the width wins over keeping the cluster whole, and it is cut between code
 * points.
 *
 * Styles ride along with the glyphs, so a bold word, a link's muted suffix or a highlighted
 * code span survives a wrap intact. `markdown.ts` builds its lines with this engine, and
 * `layout.ts` re-wraps a line a model left wide with `wrapSpans`.
 *
 * A word wider than the whole row is split after its break characters before it is placed, so
 * a minified JSON result or a long URL wraps where a reader can follow it instead of mid-word.
 * A word that fits the row is never split, and a word with no break character is still cut at
 * the row width.
 */
import { displayWidth, MIN_LAYOUT_WIDTH, type Span, type StyledLine } from "./styled-line";

/** One column of space. */
export const SPACE = " ";

/**
 * The narrowest column budget a prefix may leave for content. It exceeds the widest
 * cluster a terminal draws (two columns), so a bounded prefix always leaves room for a
 * whole grapheme and a wrap never has to split one.
 */
const MIN_CONTENT_WIDTH = 4;

/** A span's style without its text — carried per glyph while wrapping. */
export type SpanStyle = Omit<Span, "text">;

/**
 * The most code units one column may spend before its cluster is treated as too wide to keep
 * whole. A grapheme is one column or more and, in every script a terminal draws, a handful of
 * code units — a ZWJ emoji family is about eleven code units for two columns. A base character
 * followed by thousands of combining marks is one cluster that would otherwise make a bounded
 * scan unbounded, so past this ratio the cluster is cut instead of kept.
 */
export const MAX_CLUSTER_CODE_UNITS = 8;

/** Splits text into user-perceived characters, so an emoji with a skin tone or a ZWJ stays whole. */
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** One styled run of a grapheme — a modifier or a ZWJ join may cross a span boundary. */
interface GlyphPart {
  readonly text: string;
  readonly style: SpanStyle;
}

/** One grapheme cluster of a line as the styled fragments it is drawn from. Indivisible. */
interface Glyph {
  readonly glyph: string;
  readonly parts: readonly GlyphPart[];
}

/** One word with the separators that preceded it, kept styled so a wrap drops the right one. */
interface Word {
  readonly separator: readonly Glyph[];
  readonly glyphs: readonly Glyph[];
}

/** A width below the caller's floor (or not a number at all) is treated as that floor. */
export function resolveWidth(width: number, minimum: number): number {
  const floor = Number.isFinite(minimum) ? Math.max(1, Math.floor(minimum)) : MIN_LAYOUT_WIDTH;
  const requested = Number.isFinite(width) ? Math.floor(width) : floor;
  return Math.max(requested, floor);
}

export function styled(text: string, style: SpanStyle): Span {
  return { text, ...style };
}

function sameStyle(left: SpanStyle, right: SpanStyle): boolean {
  return (
    left.color === right.color &&
    left.background === right.background &&
    Boolean(left.bold) === Boolean(right.bold) &&
    Boolean(left.italic) === Boolean(right.italic) &&
    Boolean(left.inverse) === Boolean(right.inverse) &&
    Boolean(left.underline) === Boolean(right.underline)
  );
}

/** Drop empty spans and merge neighbours that share a style, so a line has one span per run. */
export function mergeSpans(spans: readonly Span[]): StyledLine {
  const merged: Span[] = [];
  for (const span of spans) {
    if (span.text === "") continue;
    const last = merged.at(-1);
    if (last !== undefined && sameStyle(last, span)) {
      merged[merged.length - 1] = { ...last, text: last.text + span.text };
      continue;
    }
    merged.push(span);
  }
  return merged;
}

/**
 * A line's width in terminal columns: the spans' text measured **as one string**, which is
 * what the terminal draws. Measuring each span on its own would count a grapheme a style
 * boundary splits — `**👍**🏽` arrives as a bold `👍` and a plain skin-tone modifier, one
 * cluster — twice, and a padded line would then disagree with the wrap that produced it.
 * This is the one measurement every caller (`wrap`, the table drawing, the layout) shares.
 */
export function spansWidth(spans: readonly Span[]): number {
  return displayWidth(spans.map((span) => span.text).join(""));
}

function styleOf(span: Span): SpanStyle {
  return {
    color: span.color,
    background: span.background,
    bold: span.bold,
    italic: span.italic,
    inverse: span.inverse,
    underline: span.underline,
  };
}

/** The styled fragments of `combined` between two UTF-16 offsets, in span order. */
function fragmentsBetween(
  parts: readonly GlyphPart[],
  offsets: readonly number[],
  start: number,
  end: number,
): GlyphPart[] {
  const fragments: GlyphPart[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const partStart = offsets[index];
    const partEnd = partStart + parts[index].text.length;
    if (partEnd <= start || partStart >= end) continue;
    const from = Math.max(start, partStart) - partStart;
    const to = Math.min(end, partEnd) - partStart;
    fragments.push({ text: parts[index].text.slice(from, to), style: parts[index].style });
  }
  return fragments;
}

/**
 * Segment the spans' text **as one string** and then attach the style fragments: a skin-tone
 * modifier or a ZWJ join can sit in a different span from the base character it belongs to,
 * so segmenting each span on its own would tear the cluster apart.
 */
function glyphsOf(spans: readonly Span[]): Glyph[] {
  const parts: GlyphPart[] = spans
    .filter((span) => span.text !== "")
    .map((span) => ({ text: span.text, style: styleOf(span) }));
  const offsets: number[] = [];
  let combined = "";
  for (const part of parts) {
    offsets.push(combined.length);
    combined += part.text;
  }
  if (combined === "") return [];
  return Array.from(GRAPHEME_SEGMENTER.segment(combined), (segment) => ({
    glyph: segment.segment,
    parts: fragmentsBetween(parts, offsets, segment.index, segment.index + segment.segment.length),
  }));
}

function glyphWidth(glyph: Glyph): number {
  return displayWidth(glyph.glyph);
}

function spansOf(glyphs: readonly Glyph[]): readonly Span[] {
  return mergeSpans(glyphs.flatMap((glyph) => glyph.parts.map((part) => styled(part.text, part.style))));
}

function isSeparator(glyph: Glyph): boolean {
  return glyph.glyph === SPACE;
}

/**
 * The line's glyphs grouped into words. Each word keeps the separators before it with
 * their own styles — a leading space inside a link's muted suffix must stay part of
 * that suffix, not move onto the span before it.
 */
function splitWords(glyphs: readonly Glyph[]): Word[] {
  const words: Word[] = [];
  let separator: Glyph[] = [];
  let word: Glyph[] = [];
  for (const glyph of glyphs) {
    if (!isSeparator(glyph)) {
      word.push(glyph);
      continue;
    }
    if (word.length > 0) {
      words.push({ separator: words.length === 0 ? [] : separator, glyphs: word });
      word = [];
      separator = [];
    }
    separator.push(glyph);
  }
  if (word.length > 0) words.push({ separator: words.length === 0 ? [] : separator, glyphs: word });
  return words;
}

function glyphsWidth(glyphs: readonly Glyph[]): number {
  return glyphs.reduce((total, glyph) => total + glyphWidth(glyph), 0);
}

/** The row `fill` is filling: its glyphs, and the columns they take. */
interface Row {
  glyphs: Glyph[];
  used: number;
}

/** End the row being filled — an empty row is no row — and open the next one empty. */
function endRow(lines: Glyph[][], row: Row): void {
  if (row.glyphs.length > 0) lines.push(row.glyphs);
  row.glyphs = [];
  row.used = 0;
}

/**
 * The characters an over-wide word may be split after. Each stays at the end of its piece, so
 * a wrap keeps a URL's `//` and a JSON member's `,` on the row before the break — which is
 * where a reader expects them. `:` `.` `-` `=` and `"` are deliberately absent: they sit
 * inside a token (`"conclusion":"SUCCESS"`) and breaking there reads as corruption.
 */
const BREAK_GLYPHS: ReadonlySet<string> = new Set([",", ";", "/", "&", "?", "|"]);

/**
 * An over-wide word as the pieces it may be placed in — split after each break character,
 * with only the first piece keeping the word's separator — or undefined when it holds no
 * break character, and is therefore cut at the row width as any over-wide word is.
 */
function breakPieces(word: Word): readonly Word[] | undefined {
  if (!word.glyphs.some((glyph) => BREAK_GLYPHS.has(glyph.glyph))) return undefined;
  const pieces: Word[] = [];
  let glyphs: Glyph[] = [];
  for (const glyph of word.glyphs) {
    glyphs.push(glyph);
    if (!BREAK_GLYPHS.has(glyph.glyph)) continue;
    pieces.push({ separator: pieces.length === 0 ? word.separator : [], glyphs });
    glyphs = [];
  }
  if (glyphs.length > 0) pieces.push({ separator: [], glyphs });
  return pieces;
}

/**
 * What the greedy rule places for one word: the word itself, or — only when it is wider than
 * the whole row — the pieces its break characters give. A word that fits the row is never
 * split, however many break characters it contains.
 */
function placedWords(word: Word, width: number): readonly Word[] {
  return glyphsWidth(word.glyphs) > width ? (breakPieces(word) ?? [word]) : [word];
}

/** Every run the fill places, in order: one per word, or the pieces an over-wide word breaks into. */
function runsOf(glyphs: readonly Glyph[], width: number): readonly Word[] {
  return splitWords(glyphs).flatMap((word) => placedWords(word, width));
}

/**
 * Cut one cluster into pieces no wider than `width`, splitting between code points. This is
 * the fallback for a cluster that cannot fit at all (a long Indic conjunct, for instance, is
 * one grapheme many columns wide): the cluster is no longer intact either way, so keeping the
 * line inside the width wins over keeping it whole.
 */
function splitGlyph(glyph: Glyph, width: number): Glyph[] {
  const pieces: Glyph[] = [];
  let fragments: GlyphPart[] = [];
  let text = "";
  let used = 0;
  const endPiece = () => {
    if (text === "") return;
    pieces.push({ glyph: text, parts: fragments });
    fragments = [];
    text = "";
    used = 0;
  };
  for (const part of glyph.parts) {
    let run = "";
    const keepRun = () => {
      if (run !== "") fragments.push({ text: run, style: part.style });
      run = "";
    };
    for (const point of part.text) {
      const pointWidth = displayWidth(point);
      if (text !== "" && used + pointWidth > width) {
        keepRun();
        endPiece();
      }
      run += point;
      text += point;
      used += pointWidth;
    }
    keepRun();
  }
  endPiece();
  return pieces;
}

/** One cluster, or the pieces it must occupy when it is wider than the whole line. */
function glyphPieces(glyph: Glyph, width: number): readonly Glyph[] {
  return glyphWidth(glyph) > width ? splitGlyph(glyph, width) : [glyph];
}

/**
 * End the row being filled and open a new one when `run` does not fit where the fill has got
 * to. A run that opens a row carries no separator: the spaces before it are the wrap point.
 */
function openRow(lines: Glyph[][], row: Row, run: Word, width: number): void {
  if (row.glyphs.length === 0) return;
  if (row.used + glyphsWidth(run.separator) + glyphsWidth(run.glyphs) <= width) return;
  endRow(lines, row);
}

/**
 * Place one run on the row: its separator first — a run that joins a row mid-line keeps the
 * spaces before it — then its glyphs, cutting a cluster the row cannot hold at all between
 * code points.
 */
function placeRun(lines: Glyph[][], row: Row, run: Word, width: number): void {
  if (row.glyphs.length > 0) {
    row.glyphs.push(...run.separator);
    row.used += glyphsWidth(run.separator);
  }
  for (const glyph of run.glyphs) {
    for (const part of glyphPieces(glyph, width)) {
      const partWidth = glyphWidth(part);
      if (row.glyphs.length > 0 && row.used + partWidth > width) endRow(lines, row);
      row.glyphs.push(part);
      row.used += partWidth;
    }
  }
}

/**
 * Greedy word wrap over grapheme clusters: a word that does not fit starts a new line,
 * and a single word wider than the line is cut at the line's width so no line overflows.
 * A cluster is never split when it fits — `MIN_CONTENT_WIDTH` guarantees room for the
 * widest one a terminal draws — and a cluster wider than the whole line falls back to
 * `splitGlyph`.
 *
 * A word wider than the whole line (a minified JSON result, a long URL) is first split after
 * its break characters, and the ordinary greedy rule places each piece — so a wrap lands where
 * a reader can follow it rather than mid-token.
 */
function fill(glyphs: readonly Glyph[], width: number): Glyph[][] {
  const lines: Glyph[][] = [];
  const row: Row = { glyphs: [], used: 0 };
  for (const run of runsOf(glyphs, width)) {
    openRow(lines, row, run, width);
    placeRun(lines, row, run, width);
  }
  endRow(lines, row);
  return lines;
}

/**
 * At most `columns` columns of `text`, cut between grapheme clusters, and whether any column
 * was left behind. Only the window of code units handed in is ever segmented.
 */
function scanColumns(text: string, columns: number): { readonly text: string; readonly overflow: boolean } {
  let kept = "";
  let used = 0;
  for (const segment of GRAPHEME_SEGMENTER.segment(text)) {
    const width = displayWidth(segment.segment);
    if (used + width > columns) return { text: kept, overflow: true };
    kept += segment.segment;
    used += width;
  }
  return { text: kept, overflow: false };
}

/**
 * The first `columns` columns of a cluster too wide to keep whole, cut between code points —
 * the same fallback `cutWord` and `splitGlyph` take for a cluster wider than its line. Keeping
 * the line inside the budget wins over keeping the cluster intact.
 */
function cutClusterHead(text: string, columns: number): string {
  let kept = "";
  let used = 0;
  for (const point of text) {
    const width = displayWidth(point);
    if (used + width > columns) break;
    kept += point;
    used += width;
  }
  return kept;
}

/** The first half of a surrogate pair: `slice` can end on one where it counts code units. */
const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

/**
 * The window's text, closed up when the cut landed between the two halves of a character.
 *
 * `slice(0, window)` counts code units, so it can end on the high half of a supplementary code
 * point. That is not text a terminal draws — it renders as a replacement glyph, or vanishes —
 * and it measures as nothing, so it slips straight through the column budget and into the head.
 * `cutClusterHead` below walks code points and would keep it as one, which is how a bounded
 * scan came back with a malformed string for a grapheme of supplementary combining marks.
 *
 * Only a cut *inside* the text is adjusted: a text the caller supplied with an unpaired
 * surrogate at its end already holds one, and shrinking it there would hide the caller's own
 * text rather than fix a boundary.
 */
function windowOf(text: string, window: number): string {
  const slice = text.slice(0, window);
  if (window >= text.length) return slice;
  const last = slice.charCodeAt(slice.length - 1);
  return last >= HIGH_SURROGATE_MIN && last <= HIGH_SURROGATE_MAX ? slice.slice(0, -1) : slice;
}

/**
 * At most `columns` display columns of `text`, cut between grapheme clusters, and whether any
 * text was left behind. Each grapheme is at least one code unit, so a window of `columns + 1`
 * code units either fills the budget or is the whole text; the window doubles only for text of
 * longer clusters, and it is capped at {@link MAX_CLUSTER_CODE_UNITS} code units per column, so
 * the scan costs the budget's work and not the text's — a 64 MiB line costs what a short one
 * does. A cluster past that cap is cut between code points rather than scanned to the line's
 * end: a base character followed by millions of combining marks is one column and would
 * otherwise take the whole line with it.
 */
export function headColumns(text: string, columns: number): { readonly text: string; readonly more: boolean } {
  const limit = Math.max(0, columns);
  const cap = Math.min(text.length, limit * MAX_CLUSTER_CODE_UNITS + 1);
  let window = Math.min(cap, limit + 1);
  for (;;) {
    const slice = windowOf(text, window);
    const scan = scanColumns(slice, limit);
    if (scan.overflow) return { text: scan.text, more: true };
    if (window >= text.length) return { text: scan.text, more: false };
    if (window >= cap) return { text: cutClusterHead(slice, limit), more: true };
    window = Math.min(cap, window * 2);
  }
}

/**
 * Keep at most `maxWidth` columns of `spans`, dropping from the left: a marker is the
 * meaningful end of a prefix, and the indent before it is what may go.
 */
function clipPrefix(spans: readonly Span[], maxWidth: number): readonly Span[] {
  const glyphs = glyphsOf(spans);
  let kept = 0;
  let start = glyphs.length;
  while (start > 0) {
    const width = glyphWidth(glyphs[start - 1]);
    if (kept + width > maxWidth) break;
    kept += width;
    start -= 1;
  }
  return spansOf(glyphs.slice(start));
}

/**
 * Bound a prefix to leave at least `MIN_CONTENT_WIDTH` columns of content, so a deep
 * indent or a long ordered marker can never squeeze — or overflow — the line.
 */
export function boundPrefix(prefix: readonly Span[], width: number): readonly Span[] {
  const budget = Math.max(0, width - MIN_CONTENT_WIDTH);
  return spansWidth(prefix) <= budget ? prefix : clipPrefix(prefix, budget);
}

/** Blank columns as wide as `prefix` — where a continuation line of an indented block starts. */
export function hangingSpans(prefix: readonly Span[]): readonly Span[] {
  return [{ text: SPACE.repeat(spansWidth(prefix)) }];
}

/**
 * Wrap `spans` to `width`, drawing `prefix` on the first line and blank columns of the
 * same width on every continuation line — the shape an indented item or a quote needs.
 */
export function wrap(spans: readonly Span[], width: number, prefix: readonly Span[] = []): StyledLine[] {
  const bounded = boundPrefix(prefix, width);
  const prefixWidth = spansWidth(bounded);
  const continuation: Span[] = [{ text: SPACE.repeat(prefixWidth) }];
  const lines = fill(glyphsOf(spans), width - prefixWidth);
  if (lines.length === 0) return bounded.length === 0 ? [] : [mergeSpans(bounded)];
  return lines.map((line, index) => mergeSpans([...(index === 0 ? bounded : continuation), ...spansOf(line)]));
}

/** The line without the blank columns it ends in, so a marker never follows one. */
function trimEndBlanks(line: StyledLine): StyledLine {
  const kept = [...line];
  for (let end = kept.length; end > 0; end -= 1) {
    const text = kept[end - 1].text.replace(/ +$/, "");
    if (text === "") continue;
    kept[end - 1] = { ...kept[end - 1], text };
    return kept.slice(0, end);
  }
  return [];
}

/**
 * The line cut to `columns` and ended with `marker`, unconditionally: the answer for a line
 * already known to carry on, where {@link elideSpansEnd}'s "it fits" return would drop the
 * marker. Whole clusters are dropped from the right, the blank columns a cut leaves behind go
 * with them, and the marker's own width is reserved before the cut so it always fits.
 */
export function markSpansEnd(spans: readonly Span[], columns: number, marker: Span): StyledLine {
  const markerWidth = spansWidth([marker]);
  if (markerWidth > columns) return cutSpans([marker], columns);
  return [...trimEndBlanks(cutSpans(spans, columns - markerWidth)), marker];
}

/**
 * The line elided at its end to `columns` display columns, marked with `marker`: whole
 * clusters are dropped from the right, the blank columns a cut leaves behind go with them,
 * and the marker's own width is reserved before the cut so it always fits. A marker wider
 * than the whole line — the ASCII one on a three-column terminal — is itself cut to it.
 */
export function elideSpansEnd(spans: readonly Span[], columns: number, marker: Span): StyledLine {
  if (spansWidth(spans) <= columns) return mergeSpans([...spans]);
  return markSpansEnd(spans, columns, marker);
}

/** Keep at most `columns` columns of `spans`, dropping whole clusters from the right. */
export function cutSpans(spans: readonly Span[], columns: number): StyledLine {
  if (spansWidth(spans) <= columns) return mergeSpans([...spans]);
  const kept: Glyph[] = [];
  let used = 0;
  for (const glyph of glyphsOf(spans)) {
    const width = glyphWidth(glyph);
    if (used + width > columns) break;
    kept.push(glyph);
    used += width;
  }
  return spansOf(kept);
}

/**
 * Break styled spans into rows fitted to the column `budgets` given: row *i* is fitted to
 * `budgets[min(i, budgets.length - 1)]`, so a block whose continuation rows carry a wider
 * prefix states one budget for its first row and one for the rest.
 *
 * Unlike `wrap` this is not a word wrap: nothing is dropped or moved, so a run of spaces —
 * a code line's own indentation — is content and lands on exactly one row. Joining the rows
 * restores the text, and every style rides along with its glyphs, so a highlighted span
 * keeps its colour on both sides of a break. Breaks fall between grapheme clusters, and a
 * cluster wider than a whole row falls back to `splitGlyph`, as a wrap does, so no row
 * overflows the budget it was given.
 */
export function chunkSpans(spans: readonly Span[], budgets: readonly number[]): readonly StyledLine[] {
  const requested = budgets.length === 0 ? [1] : budgets;
  const budgetAt = (row: number): number => Math.max(1, requested[Math.min(row, requested.length - 1)]);
  // A cluster is split against the narrowest budget so it can never overflow whichever row
  // it lands on; only a cluster wider than a whole row takes this path at all.
  const narrowest = Math.max(1, Math.min(...requested));
  const rows: StyledLine[] = [];
  let current: Glyph[] = [];
  let used = 0;
  for (const glyph of glyphsOf(spans)) {
    for (const piece of glyphPieces(glyph, narrowest)) {
      const pieceWidth = glyphWidth(piece);
      if (current.length > 0 && used + pieceWidth > budgetAt(rows.length)) {
        rows.push(spansOf(current));
        current = [];
        used = 0;
      }
      current.push(piece);
      used += pieceWidth;
    }
  }
  if (current.length > 0) rows.push(spansOf(current));
  return rows;
}

/**
 * Wrap spans that are **already styled** to `width` columns, drawing `prefix` on the first
 * line and blank columns of the same width on every continuation. Styles are carried
 * through by cluster, so a bold word, a link's muted suffix or a highlighted code span
 * survives the wrap intact.
 *
 * `layoutTranscript` uses this for a line a model leaves wide on purpose — raw HTML, a
 * quoted block — so that a narrow layout wraps it instead of cutting the text away.
 */
export function wrapSpans(
  spans: readonly Span[],
  options: { readonly width: number; readonly prefix?: readonly Span[] },
): readonly StyledLine[] {
  return wrap(spans, resolveWidth(options.width, MIN_LAYOUT_WIDTH), options.prefix);
}
