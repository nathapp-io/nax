/**
 * Markdown — `renderMarkdown` turns a reply's markdown into styled lines.
 *
 * Parsing goes through the `marked` lexer, so the block and inline grammar is one
 * maintained implementation rather than a set of regexes here. Rendering turns each
 * token into `StyledLine`s: headings are bold, `**strong**` bold, `*em*` italic,
 * inline code `accent`, lists get a marker (ordered numbers `accent`), blockquotes
 * a muted `codeSide` prefix, a rule one line of `rule` glyphs, and a link its text
 * followed by a muted ` (<href>)`. A fence is framed by a muted `codeTop` line naming
 * its language and a muted `codeBottom` line, with a muted `codeSide` glyph and a space
 * before each code line — highlighted by scope when the language is one `syntax.ts`
 * registered, plain when it is not, and plain again if the highlighter fails. A code line
 * wider than the block it sits in wraps onto further rows behind the same glyph when the
 * caller asks for it, keeping every column and every colour; otherwise it stays whole.
 * A table is a grid of muted borders around its bold header and its body rows, or — when
 * its columns cannot fit the width the block has here — a stacked `Header: value` block per
 * row; `markdown-table.ts` owns both layouts and draws only, since each cell arrives as the
 * spans this module's inline renderer produced for it. Raw HTML and anything else the lexer
 * produced but this model does not style fall back to their source text.
 *
 * Every width is measured in terminal columns and every wrap breaks between grapheme
 * clusters (`wrap.ts` owns that engine: cluster segmentation, word grouping, wrapping,
 * cutting, chunking and prefix bounding), so an emoji with a skin tone or a zero-width
 * joiner is never split. A `width` below the caller's floor — `MIN_LAYOUT_WIDTH` unless the
 * caller states its own with `minWidth`, which is how `layout.ts` hands over the content
 * budget behind a reply's gutter — is treated as that floor. Every text becomes span text
 * only after `sanitizeText`, so a reply carrying `\u001b[?1049l` cannot leave the alternate
 * screen. Malformed input never throws: the lexer decides what it tokenises and an
 * unlexable document falls back to its own source lines.
 */
import { marked, type Token, type Tokens } from "marked";
import { renderTable, type TableModel } from "./markdown-table";
import { MIN_LAYOUT_WIDTH, type Span, type StyledLine, sanitizeText } from "./styled-line";
import { codeLines, fenceLanguage, highlightToHtml } from "./syntax";
import type { ChatTheme } from "./theme";
import {
  boundPrefix,
  chunkSpans,
  cutSpans,
  hangingSpans,
  mergeSpans,
  resolveWidth,
  SPACE,
  type SpanStyle,
  spansWidth,
  styled,
  wrap,
} from "./wrap";

export interface RenderMarkdownOptions {
  readonly width: number;
  readonly theme: ChatTheme;
  /**
   * The narrowest width this caller means. It defaults to `MIN_LAYOUT_WIDTH`, the floor a
   * whole layout applies. A caller that hands over a *content budget* — `layout.ts` asks
   * for the width left behind a reply's gutter, which is legitimately narrower than a
   * layout — states its own floor here, so the content is wrapped to the budget it was
   * given instead of overflowing it.
   */
  readonly minWidth?: number;
  /**
   * Wrap a code line wider than `width` onto further rows of `width` instead of leaving it
   * over-wide, so a caller whose frame is exactly `width` — `layout.ts` — never cuts a
   * reply's code. The break falls between display columns, keeping every space and every
   * highlight colour, and the continuation rows start behind the `codeSide` glyph. The
   * default leaves code whole, which is what a caller measuring the document itself wants.
   */
  readonly wrapCode?: boolean;
}

/**
 * Injected seams. The highlighter is one so a test can make it fail and prove a fenced
 * block still renders — a live reply must never be lost to a grammar bug. The table
 * renderer is one so a test can see the model and the options a `table` token is drawn
 * with without drawing it.
 */
export const _markdownDeps = {
  highlight: highlightToHtml,
  renderTable,
};

/** Every list level indents this many columns. */
const LIST_INDENT = "  ";
/** The columns a wrapped code line's continuation rows start behind, in a block wide enough. */
const CODE_CONTINUATION_INDENT = "   ";
/** The narrowest block whose code continuations draw that deeper indent. */
const MIN_CODE_CONTINUATION_WIDTH = 12;
const UNORDERED_MARKER = "- ";
const NUMBER_SEPARATOR = ". ";
const NEWLINE_RUN = /\n+/g;
const SOURCE_LINE_BREAK = /\r\n|[\r\n]/;
const TRAILING_NEWLINE = "\n";

/** One block token's rendering context: the width left to it and how deeply it nests. */
interface BlockContext {
  readonly width: number;
  readonly theme: ChatTheme;
  /** List nesting level; each level indents `LIST_INDENT`. */
  readonly level: number;
  /** Set inside a blockquote, where every span is italic. */
  readonly italic?: boolean;
  /** Set when the caller asked for a code line wider than `width` to be wrapped at it. */
  readonly wrapCode?: boolean;
}

/** Text that becomes span text: escapes stripped, then a line break folded to a space. */
function singleLine(text: string): string {
  return sanitizeText(text).replace(NEWLINE_RUN, SPACE);
}

/** Source text kept verbatim — one plain line per line, drawn exactly as it arrived. */
function sourceLines(text: string): StyledLine[] {
  const body = text.endsWith(TRAILING_NEWLINE) ? text.slice(0, -TRAILING_NEWLINE.length) : text;
  if (body === "") return [];
  return body.split(SOURCE_LINE_BREAK).map((line) => [{ text: sanitizeText(line) }]);
}

/** Draw `prefix` on the first of `lines` and a blank indent of the same width on the rest. */
function indentLines(lines: readonly StyledLine[], prefix: readonly Span[], width: number): StyledLine[] {
  const bounded = boundPrefix(prefix, width);
  const hanging = hangingSpans(bounded);
  return lines.map((line, index) => mergeSpans([...(index === 0 ? bounded : hanging), ...line]));
}

function indentSpans(level: number): readonly Span[] {
  return level <= 0 ? [] : [{ text: LIST_INDENT.repeat(level) }];
}

function baseStyle(context: BlockContext): SpanStyle {
  return context.italic === true ? { italic: true } : {};
}

function textTokenSpans(token: Tokens.Text, style: SpanStyle): readonly Span[] {
  const nested = token.tokens;
  if (nested !== undefined && nested.length > 0) return inlineSpans(nested, style);
  return [styled(singleLine(token.text), style)];
}

function inlineToken(token: Token, style: SpanStyle): readonly Span[] {
  switch (token.type) {
    case "strong":
      return inlineSpans((token as Tokens.Strong).tokens, { ...style, bold: true });
    case "em":
      return inlineSpans((token as Tokens.Em).tokens, { ...style, italic: true });
    case "del":
      return inlineSpans((token as Tokens.Del).tokens, { ...style, italic: true });
    case "codespan":
      return [styled(singleLine((token as Tokens.Codespan).text), { ...style, color: "accent" })];
    case "link": {
      const link = token as Tokens.Link;
      const suffix = styled(singleLine(` (${link.href})`), { ...style, color: "muted" });
      return [...inlineSpans(link.tokens, style), suffix];
    }
    case "image":
      return [styled(singleLine((token as Tokens.Image).text), style)];
    case "br":
      return [styled(SPACE, style)];
    case "escape":
      return [styled(singleLine((token as Tokens.Escape).text), style)];
    case "html":
      return [styled(singleLine((token as Tokens.Tag).text), style)];
    case "text":
      return textTokenSpans(token as Tokens.Text, style);
    default:
      return [styled(singleLine(token.raw), style)];
  }
}

function inlineSpans(tokens: readonly Token[], style: SpanStyle = {}): readonly Span[] {
  return tokens.flatMap((token) => inlineToken(token, style));
}

function orderedMarker(number: number): readonly Span[] {
  return [{ text: `${number}${NUMBER_SEPARATOR}`, color: "accent" }];
}

/** Inline content of a list item's own line, or undefined when the child is a block. */
function itemContent(child: Token, context: BlockContext): readonly Span[] | undefined {
  const style = baseStyle(context);
  if (child.type === "paragraph") return inlineSpans((child as Tokens.Paragraph).tokens, style);
  if (child.type === "text") return textTokenSpans(child as Tokens.Text, style);
  return undefined;
}

/** A block child of a list item (a quote, a heading, a table) drawn under its marker. */
function itemBlockLines(child: Token, prefix: readonly Span[], context: BlockContext): StyledLine[] {
  const bounded = boundPrefix(prefix, context.width);
  const narrow: BlockContext = { ...context, width: context.width - spansWidth(bounded) };
  // The marker belongs to the item's first line only; the child's own lines never repeat it.
  return indentLines(blockLines(child, narrow), bounded, context.width);
}

function itemLines(item: Tokens.ListItem, prefix: readonly Span[], context: BlockContext): StyledLine[] {
  const hanging = hangingSpans(prefix);
  const lines: StyledLine[] = [];
  for (const child of item.tokens) {
    if (child.type === "list") {
      lines.push(...listLines(child as Tokens.List, { ...context, level: context.level + 1 }));
      continue;
    }
    const childPrefix = lines.length === 0 ? prefix : hanging;
    const content = itemContent(child, context);
    lines.push(
      ...(content === undefined
        ? itemBlockLines(child, childPrefix, context)
        : wrap(content, context.width, childPrefix)),
    );
  }
  return lines;
}

function listLines(list: Tokens.List, context: BlockContext): StyledLine[] {
  const start = typeof list.start === "number" ? list.start : 1;
  const indent = indentSpans(context.level);
  return list.items.flatMap((item, index) => {
    const marker: readonly Span[] = list.ordered ? orderedMarker(start + index) : [{ text: UNORDERED_MARKER }];
    return itemLines(item, [...indent, ...marker], context);
  });
}

function blockquoteLines(blockquote: Tokens.Blockquote, context: BlockContext): StyledLine[] {
  const prefix = boundPrefix([{ text: `${context.theme.glyphs.codeSide} `, color: "muted" }], context.width);
  const quoted: BlockContext = {
    ...context,
    width: context.width - spansWidth(prefix),
    italic: true,
  };
  const lines = blockquote.tokens.flatMap((child) => blockLines(child, quoted));
  return lines.map((line) => mergeSpans([...prefix, ...line]));
}

function ruleLine(context: BlockContext): StyledLine[] {
  return [[{ text: context.theme.glyphs.rule.repeat(context.width), color: "muted" }]];
}

/**
 * A fenced block: a muted `codeTop` line naming the language, one line per code line behind
 * a muted `codeSide` glyph and a space, then a muted `codeBottom` line.
 *
 * With `wrapCode`, a code line wider than the width this block has here — the width left
 * after the enclosing list indent or quote glyph — is broken into rows that fit it, measured
 * in display columns so a wide character is never split. The first row keeps the glyph and a
 * space; each continuation row starts with the glyph and three spaces once the block is at
 * least `MIN_CODE_CONTINUATION_WIDTH` columns wide, and with the first row's prefix when it
 * is narrower. Every column and every highlight colour survives a break, and the two frame
 * lines are cut at the width instead — a cut frame loses a decoration, a cut code line loses
 * the reply's own text.
 *
 * Without `wrapCode` the lines stay whole and the caller decides what to do with an
 * over-wide one.
 */
function codeBlockLines(code: Tokens.Code, context: BlockContext): StyledLine[] {
  const { glyphs } = context.theme;
  const language = fenceLanguage(code.lang);
  const body = codeLines(code.text, language, _markdownDeps.highlight);
  const top: Span = styled(language === "" ? glyphs.codeTop : `${glyphs.codeTop} ${language}`, { color: "muted" });
  const bottom: Span = styled(glyphs.codeBottom, { color: "muted" });
  if (context.wrapCode !== true) {
    const side: Span = { text: `${glyphs.codeSide} `, color: "muted" };
    return [[top], ...body.map((spans) => mergeSpans([side, ...spans])), [bottom]];
  }
  return [cutSpans([top], context.width), ...codeWrapRows(body, context), cutSpans([bottom], context.width)];
}

/**
 * A fenced block's code lines wrapped to the columns the block has here: each line broken
 * at a display column, every column and every colour kept, behind the `codeSide` prefix. A
 * line that fits stays a single row, unchanged.
 */
function codeWrapRows(body: readonly (readonly Span[])[], context: BlockContext): StyledLine[] {
  const { glyphs } = context.theme;
  const head = boundPrefix([{ text: `${glyphs.codeSide} `, color: "muted" }], context.width);
  const deeper: readonly Span[] = [{ text: `${glyphs.codeSide}${CODE_CONTINUATION_INDENT}`, color: "muted" }];
  const rest = context.width < MIN_CODE_CONTINUATION_WIDTH ? head : boundPrefix(deeper, context.width);
  const budgets = [context.width - spansWidth(head), context.width - spansWidth(rest)];
  return body.flatMap((spans) => {
    const rows = chunkSpans(spans, budgets);
    // A blank code line is one empty row, not no row: the block keeps every line it holds.
    return (rows.length === 0 ? [[]] : rows).map((row, index) => mergeSpans([...(index === 0 ? head : rest), ...row]));
  });
}

/**
 * A table's cells as the spans their columns draw: each cell's inline tokens go through
 * the same renderer a paragraph's do, which is what styles — and sanitises — a cell.
 */
function tableCells(cells: readonly Tokens.TableCell[], style: SpanStyle): readonly (readonly Span[])[] {
  return cells.map((cell) => inlineSpans(cell.tokens, style));
}

/** A `table` token as the model `markdown-table.ts` draws. Cells arrive already styled. */
function tableModel(table: Tokens.Table, context: BlockContext): TableModel {
  const style = baseStyle(context);
  return {
    header: tableCells(table.header, style),
    rows: table.rows.map((row) => tableCells(row, style)),
    align: [...table.align],
  };
}

/**
 * A table, drawn by `markdown-table.ts`: a grid of muted borders around the bold header and
 * the body rows, or the stacked `Header: value` layout when the columns cannot fit the width
 * this block has here. The renderer only sizes and draws — the inline styling, the quote's
 * italics and the sanitisation are all in the spans it is handed.
 */
function tableLines(table: Tokens.Table, context: BlockContext): StyledLine[] {
  return _markdownDeps.renderTable(tableModel(table, context), {
    width: context.width,
    glyphs: context.theme.glyphs.table,
    rule: context.theme.glyphs.rule,
  });
}

function blockLines(token: Token, context: BlockContext): StyledLine[] {
  switch (token.type) {
    case "heading":
      return wrap(inlineSpans((token as Tokens.Heading).tokens, { ...baseStyle(context), bold: true }), context.width);
    case "paragraph":
      return wrap(inlineSpans((token as Tokens.Paragraph).tokens, baseStyle(context)), context.width);
    case "list":
      return listLines(token as Tokens.List, context);
    case "blockquote":
      return blockquoteLines(token as Tokens.Blockquote, context);
    case "hr":
      return ruleLine(context);
    case "space":
      return [];
    case "def":
      // A link reference definition is markup that the link already resolved; drawing it
      // would repeat the URL as content.
      return [];
    case "code":
      return codeBlockLines(token as Tokens.Code, context);
    case "table":
      return tableLines(token as Tokens.Table, context);
    default:
      // Raw HTML and any token this model does not style keep their source text.
      return sourceLines(token.raw);
  }
}

/**
 * Render markdown as styled lines. Malformed input never throws: it renders as the
 * lexer tokenises it, and an unlexable document falls back to its own source lines.
 */
export function renderMarkdown(text: string, options: RenderMarkdownOptions): readonly StyledLine[] {
  const context: BlockContext = {
    width: resolveWidth(options.width, options.minWidth ?? MIN_LAYOUT_WIDTH),
    theme: options.theme,
    level: 0,
    wrapCode: options.wrapCode,
  };
  let tokens: readonly Token[];
  try {
    tokens = marked.lexer(text);
  } catch {
    // The lexer has no throw path for well-formed UTF-8, but this text is a live,
    // possibly half-streamed reply: show its source rather than losing the turn.
    return sourceLines(text);
  }
  const lines: StyledLine[] = [];
  for (const token of tokens) {
    const block = blockLines(token, context);
    if (block.length === 0) continue;
    if (lines.length > 0) lines.push([]);
    lines.push(...block);
  }
  return lines;
}
