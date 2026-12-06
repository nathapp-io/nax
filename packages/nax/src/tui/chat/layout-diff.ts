/**
 * Diff rows — one line of an Edit card's diff drawn behind the card's indent, banded across
 * its whole width by what that line did to the file.
 *
 * A diff line is a *code* line, not prose: its own leading spaces are content and a wrap must
 * not drop or move one. So nothing here is dropped or moved — each row of a line that does not
 * fit keeps the text it was given, and the break search below only decides *where* a row ends.
 * Every continuation row repeats the indent and a blank sign column, which puts its text in the
 * same column as the first row's. Drawing the sign and the text as one span behind the indent —
 * what `prefixedLine` did — left the continuation rows' text starting in the sign column, outside
 * the band, and lost the space a word wrap dropped at the break.
 *
 * A row ends after the last space it can hold, so a break never lands mid-word (the word a row
 * cannot fit whole moves to the next one, and the space stays at the end of the row it ended).
 * A row with no such space — one word wider than the row, or only leading spaces before the
 * budget — is cut at the budget, between clusters, by `chunkSpans`.
 *
 * It is a leaf module like `tool-card-diff.ts`: its imports are the layout's column primitives,
 * the wrap engine, the theme and the diff type, never `layout.ts` or `tool-card.ts`, so the
 * layout can call it without a cycle.
 */

import type { LayoutContext } from "./layout-lines";
import { cardIndent, line as lineOf, oneLine, SPACE, styled } from "./layout-lines";
import { displayWidth, plainText, type Span, type StyledLine, sanitizeText } from "./styled-line";
import type { ChatColorToken, ChatTheme } from "./theme";
import type { DiffLine } from "./tool-card-diff";
import { chunkSpans, MAX_CLUSTER_CODE_UNITS, type SpanStyle } from "./wrap";

/** The sign column's width: one column, between the card's indent and the line's text. */
const SIGN_COLUMNS = 1;

/**
 * A diff line's style: the theme's background band when it has one, and the tone's colour
 * when it does not — a 16-colour terminal has no background to spare for a diff, and a
 * diff drawn in no colour at all would be unreadable.
 */
function diffStyle(sign: DiffLine["sign"], theme: ChatTheme): SpanStyle {
  if (sign === " ") return {};
  const background: ChatColorToken = sign === "-" ? "diffRemove" : "diffAdd";
  if (theme.colors[background] !== undefined) return { background };
  const color: ChatColorToken = sign === "-" ? "danger" : "success";
  return { color };
}

/**
 * One diff row: the card's indent, the sign column, then the piece of text that lands on it.
 * Every span carries `style`, so a banded line's band covers the indent and the sign column as
 * well as its text.
 */
function diffRow(indent: string, sign: string, piece: readonly Span[], style: SpanStyle): StyledLine {
  return lineOf([styled(indent, style), styled(sign, style), ...piece]);
}

/**
 * The most code units the break search hands `chunkSpans` for one row: a row holds at most
 * `budget` clusters, and `MAX_CLUSTER_CODE_UNITS` is as many code units as a cluster may spend
 * per column before the wrap treats it as too wide to keep whole. The window therefore holds
 * more text than one row can take, so laying a row out costs the row's own work rather than the
 * rest of the line's — a minified file's single long line does not cost its square.
 */
function rowWindow(budget: number): number {
  return budget * MAX_CLUSTER_CODE_UNITS + 1;
}

/** The first half of a surrogate pair: `slice` can end on one where it counts code units. */
const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

/**
 * Where the window handed to `chunkSpans` ends: {@link rowWindow} code units past `start`,
 * brought back onto a whole code point. `slice` counts code units, so the window can end
 * between the two halves of a supplementary character, and a row taken from such a window emits
 * a lone surrogate — a string no terminal can draw and no later row can put back together.
 * `windowOf` in `wrap.ts` steps back for the same reason. A window holds a whole budget's worth
 * of clusters, so the step back never empties it.
 */
function windowEnd(text: string, start: number, budget: number): number {
  const end = Math.min(text.length, start + rowWindow(budget));
  if (end === text.length) return end;
  const last = text.charCodeAt(end - 1);
  return last >= HIGH_SURROGATE_MIN && last <= HIGH_SURROGATE_MAX ? end - 1 : end;
}

/** The text `chunkSpans` fits to `budget` from the window it is given: the row's own column cut. */
function fittedHead(window: readonly Span[], budget: number): string {
  return plainText(chunkSpans(window, [budget])[0] ?? []);
}

/**
 * Where a row ends within its own column cut: after the last space the row can hold, provided
 * some character that is not a space precedes it there. The space then stays at the end of the
 * row it ends, and the next row opens with the word it separated. A row whose spaces are all
 * leading — or that holds no space at all — keeps the whole cut, as the column cut gave it.
 */
function rowEnd(head: string): number {
  const lastSpace = head.lastIndexOf(SPACE);
  if (lastSpace < 1) return head.length;
  for (let index = 0; index < lastSpace; index += 1) {
    if (head[index] !== SPACE) return lastSpace + 1;
  }
  return head.length;
}

/**
 * The pieces an over-wide line's rows carry, in order. A piece is the next stretch of the line
 * and nothing else, so joining the pieces gives the line back exactly, and every piece fits the
 * column budget: the head `chunkSpans` fits is at most `budget` wide and a row ends inside it.
 * A row that holds everything the line has left takes it whole — the break search is for a row
 * that has to stop short, not for the line's last one. The window ends on a whole code point, so
 * no head is cut through a character either. The head of a window that is not empty always
 * holds at least one cluster, so each pass advances and the loop terminates.
 */
function breakPieces(text: string, style: SpanStyle, budget: number): readonly (readonly Span[])[] {
  const pieces: Span[][] = [];
  let start = 0;
  while (start < text.length) {
    const remaining = text.length - start;
    const window = text.slice(start, windowEnd(text, start, budget));
    const head = fittedHead([styled(window, style)], budget);
    const end = start + (head.length === remaining ? remaining : rowEnd(head));
    pieces.push([styled(text.slice(start, end), style)]);
    start = end;
  }
  return pieces;
}

/**
 * An Edit diff line's rows at the layout's width. A line that fits is one row, indent, sign and
 * text exactly as the tool drew it — leading and trailing spaces kept. A wider one is broken into
 * pieces that each repeat the indent and a blank sign column, so the text starts in the same
 * column on every row and the band covers the whole row.
 */
export function diffRows(line: DiffLine, context: LayoutContext): readonly StyledLine[] {
  const indent = cardIndent(context.theme);
  const style = diffStyle(line.sign, context.theme);
  const text = oneLine(sanitizeText(line.text));
  const indentWidth = displayWidth(indent);
  if (text === "" || indentWidth + SIGN_COLUMNS + displayWidth(text) <= context.width) {
    return [diffRow(indent, line.sign, [styled(text, style)], style)];
  }
  const budget = Math.max(1, context.width - indentWidth - SIGN_COLUMNS);
  return breakPieces(text, style, budget).map((piece, index) =>
    diffRow(indent, index === 0 ? line.sign : SPACE, piece, style),
  );
}
