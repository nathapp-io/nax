/**
 * Diff rows — one line of an Edit card's diff drawn behind the card's indent, banded across
 * its whole width by what that line did to the file.
 *
 * A diff line is a *code* line, not prose: its own leading spaces are content and a wrap must
 * not drop or move one. So a line that does not fit is cut by display width (`chunkSpans`) and
 * every continuation row repeats the indent and a blank sign column, which puts its text in the
 * same column as the first row's. Drawing the sign and the text as one span behind the indent —
 * what `prefixedLine` did — left the continuation rows' text starting in the sign column, outside
 * the band, and lost the space a word wrap dropped at the break.
 *
 * It is a leaf module like `tool-card-diff.ts`: its imports are the layout's column primitives,
 * the wrap engine, the theme and the diff type, never `layout.ts` or `tool-card.ts`, so the
 * layout can call it without a cycle.
 */

import type { LayoutContext } from "./layout-lines";
import { cardIndent, line as lineOf, oneLine, SPACE, styled } from "./layout-lines";
import { displayWidth, type Span, type StyledLine, sanitizeText } from "./styled-line";
import type { ChatColorToken, ChatTheme } from "./theme";
import type { DiffLine } from "./tool-card-diff";
import { chunkSpans, type SpanStyle } from "./wrap";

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
 * An Edit diff line's rows at the layout's width. A line that fits is one row, indent, sign and
 * text exactly as the tool drew it — leading and trailing spaces kept. A wider one is cut into
 * pieces of the columns left behind the indent and the sign column, and each row repeats both,
 * so the text starts in the same column on every row and the band covers the whole row.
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
  return chunkSpans([styled(text, style)], [budget]).map((piece, index) =>
    diffRow(indent, index === 0 ? line.sign : SPACE, piece, style),
  );
}
