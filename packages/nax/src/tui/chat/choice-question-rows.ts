/**
 * The choice card's row builders — every row a question draws, and the small helpers they
 * share.
 *
 * The tab strip, an option's rows, the `Other...` row, the review step's groups and the hint
 * are decided here, which leaves `choice-question-layout.ts` the frame, the budget arithmetic
 * and the measurement. Nothing here imports the layout: the rows are built here, windowed by
 * `choice-question-window.ts`, and fitted to the card above them — one direction only, so
 * `check:import-cycles` has nothing to find.
 *
 * Every option label, option description, question header, `Other...` text and review line is
 * flattened to one row before it is cut to the width: each of those is one row by definition,
 * and a line break inside one would draw a row the frame never reserved.
 */
import { type ChoiceAnswer, type ChoiceOption, type ChoiceQuestion, formatChoiceAnswers } from "@nathapp/nax-agent";
import type { AskCardChoiceQuestion } from "./ask-card";
import type { ChoiceState } from "./choice-question";
import { type LayoutContext, oneLine, SPACE, type SpanStyle, styled, textLines } from "./layout-lines";
import { displayWidth, type Span, type StyledLine } from "./styled-line";
import { elideSpansEnd, wrapSpans } from "./wrap";

/** The multi-select option's chosen and unchosen marks. */
const MULTI_ON = "[x] ";
const MULTI_OFF = "[ ] ";
/** The row that takes a free-text answer. */
const OTHER_LABEL = "Other...";
/** What the window's two markers say, after the number of options they stand for. */
export const MORE_ABOVE = "more above";
export const MORE_BELOW = "more below";
/** A `(n more ...)` row is cut to the width, so a marker is always exactly one row. */
export const ONE_MARKER_ROW = 1;
/** What separates the parts of a hint row. */
const HINT_SEPARATOR = " · ";
/** The hint's own words, one phrase per key. */
const HINT_SINGLE = "enter chooses";
const HINT_MULTI = "space toggles · enter continues";
const HINT_OTHER = "down for Other";
const HINT_TABS = "left/right for tabs";
const HINT_EDITING = "type · enter keeps · esc cancels";
const HINT_REVIEW = "enter submits · up/down scrolls · left goes back";
const HINT_DECLINE = "esc declines";

/**
 * The text an option's description row draws, flattened, or `undefined` when the option draws
 * no such row: a description that is absent, empty or only spaces is not a row of its own.
 */
export function descriptionText(option: ChoiceOption | undefined): string | undefined {
  const description = option?.description;
  if (description === undefined || description.trim() === "") return undefined;
  return oneLine(description);
}

/** Whether an option draws a second row under its label: a description with words in it does. */
export function hasDescriptionRow(option: ChoiceOption | undefined): boolean {
  return descriptionText(option) !== undefined;
}

/** The theme's ellipsis, in the muted tone: what a row cut to the width ends in. */
export function ellipsis(context: LayoutContext): Span {
  return styled(context.theme.glyphs.ellipsis, { color: "muted" });
}

/**
 * One text's wrapped rows. Each source line is wrapped on its own, so a question holding a
 * line break draws the rows it was measured as rather than handing ink a raw newline.
 */
export function textRows(text: string, style: SpanStyle, context: LayoutContext): StyledLine[] {
  return textLines(text).flatMap((physical) => wrapSpans([styled(physical, style)], { width: context.width }));
}

/** One row cut to the card's width, whatever its text. */
export function cutRow(spans: readonly Span[], context: LayoutContext): StyledLine {
  return elideSpansEnd(spans, context.width, ellipsis(context));
}

/** The same text flattened to one row, cut to the width and marked when it had to be. */
export function elidedRow(text: string, style: SpanStyle, context: LayoutContext): StyledLine {
  return cutRow([styled(oneLine(text), style)], context);
}

/** The answer a question's state reads as — what `formatChoiceAnswers` reports back. */
export function answerOf(state: ChoiceState, tab: number): ChoiceAnswer {
  const selected = state.selected[tab] ?? [];
  const other = state.other[tab];
  return other === undefined ? { selected } : { selected, other };
}

/** The pointer on the cursor's row, and the blank columns that keep the rows in column. */
export function pointer(context: LayoutContext, cursor: boolean): Span {
  const glyph = context.theme.glyphs.pointer;
  if (!cursor) return styled(SPACE.repeat(displayWidth(glyph) + SPACE.length));
  return styled(`${glyph}${SPACE}`, { color: "accent" });
}

/** One `(n more ...)` row: cut to the width like every other row, so a marker is one row. */
export function markerRow(count: number, text: string, context: LayoutContext): StyledLine {
  return cutRow([styled(`(${count} ${text})`, { color: "muted" })], context);
}

/** The tab strip `[Header] [Header] [Submit]`: the active tab bold, an answered one in success. */
export function tabStripRows(model: AskCardChoiceQuestion, state: ChoiceState, context: LayoutContext): StyledLine[] {
  if (model.questions.length < 2 || state.review) return [];
  const spans: Span[] = [];
  for (const [index, question] of model.questions.entries()) {
    if (index > 0) spans.push(styled(SPACE));
    const answered = (state.selected[index]?.length ?? 0) > 0 || state.other[index] !== undefined;
    const style: SpanStyle =
      index === state.tab ? { bold: true } : answered ? { color: "success" } : { color: "muted" };
    spans.push(styled(`[${oneLine(question.header)}]`, style));
  }
  spans.push(styled(SPACE), styled("[Submit]", { color: "muted" }));
  return [...wrapSpans(spans, { width: context.width })];
}

/**
 * One option's label row: the pointer, the box a multi-select draws, its number and its label —
 * and, on a single-select question, the check glyph that marks the option already chosen. The
 * label is flattened first: an option is one row by definition, so a line break inside it must
 * not become a row the frame never reserved.
 *
 * A chosen single-select row is cut for its check rather than with it: the check is what says
 * the question is answered, so the label gives up the columns it needs. Cutting the whole row
 * in one go would let a long label take the mark away with the text past the width.
 */
function optionRow(question: ChoiceQuestion, index: number, state: ChoiceState, context: LayoutContext): StyledLine {
  const cursor = state.cursor === index;
  const chosen = state.selected[state.tab]?.includes(index) === true;
  const option = question.options[index];
  const mark = question.multiSelect ? (chosen ? MULTI_ON : MULTI_OFF) : "";
  const label = [
    pointer(context, cursor),
    styled(mark),
    styled(`${index + 1}. ${oneLine(option?.label ?? "")}`, cursor ? { bold: true } : {}),
  ];
  if (question.multiSelect || !chosen) return cutRow(label, context);
  const check = styled(`${SPACE}${context.theme.glyphs.check}`, { color: "success" });
  const checkColumns = SPACE.length + displayWidth(context.theme.glyphs.check);
  return [...elideSpansEnd(label, Math.max(context.width - checkColumns, 0), ellipsis(context)), check];
}

/** The blank columns an option's description row starts at: up to where its number starts. */
function descriptionIndent(question: ChoiceQuestion, context: LayoutContext): Span {
  const markWidth = question.multiSelect ? displayWidth(MULTI_OFF) : 0;
  return styled(SPACE.repeat(displayWidth(context.theme.glyphs.pointer) + SPACE.length + markWidth));
}

/**
 * The row an option's description draws under its label: blank columns up to the column its
 * number starts at, then the muted description. An option with no description — absent, empty
 * or only spaces — draws no row at all.
 */
function descriptionRow(question: ChoiceQuestion, index: number, context: LayoutContext): StyledLine | undefined {
  const description = descriptionText(question.options[index]);
  if (description === undefined) return undefined;
  return cutRow([descriptionIndent(question, context), styled(description, { color: "muted" })], context);
}

/** The `Other...` row: the free-text answer as it stands, whether stored or being typed. */
function otherRow(question: ChoiceQuestion, state: ChoiceState, context: LayoutContext): StyledLine {
  const cursor = state.cursor === question.options.length;
  const stored = state.editing ? state.draft : state.other[state.tab];
  const text = stored === undefined || stored === "" ? "" : `${SPACE}${oneLine(stored)}`;
  return cutRow(
    [
      pointer(context, cursor),
      styled(OTHER_LABEL, cursor ? { bold: true } : {}),
      ...(text === "" ? [] : [styled(text, { color: "muted" })]),
    ],
    context,
  );
}

/**
 * Every item the current question offers, in the order the pointer moves through them: an
 * option's label row and — when its description draws one — the description row under it are
 * **one item**, so the window that cuts the list can never separate them.
 */
export function optionListItems(question: ChoiceQuestion, state: ChoiceState, context: LayoutContext): StyledLine[][] {
  const options = question.options.map((_option, index) => {
    const label = optionRow(question, index, state, context);
    const description = descriptionRow(question, index, context);
    return description === undefined ? [label] : [label, description];
  });
  return question.allowOther ? [...options, [otherRow(question, state, context)]] : options;
}

/**
 * The review step's rows in groups, one per question: its header and then the line its answer
 * reads as. The window keeps a group whole, so the review never shows a question's header with
 * its answer scrolled out of the card — and both rows are flattened, because each is one row by
 * definition while `formatChoiceAnswers` passes a question's own line breaks through.
 */
export function reviewGroups(model: AskCardChoiceQuestion, state: ChoiceState, context: LayoutContext): StyledLine[][] {
  return model.questions.map((question, tab) => [
    cutRow([styled(oneLine(question.header), { bold: true })], context),
    cutRow([styled(oneLine(formatChoiceAnswers([question], [answerOf(state, tab)])))], context),
  ]);
}

/** The hint row's words: what the keys do in the state the card is in. */
function hintText(question: ChoiceQuestion, state: ChoiceState, multiTab: boolean): string {
  if (state.editing) return `${HINT_EDITING}${HINT_SEPARATOR}${HINT_DECLINE}`;
  if (state.review) return `${HINT_REVIEW}${HINT_SEPARATOR}${HINT_DECLINE}`;
  const parts = [question.multiSelect ? HINT_MULTI : HINT_SINGLE];
  if (question.allowOther) parts.push(HINT_OTHER);
  if (multiTab) parts.push(HINT_TABS);
  parts.push(HINT_DECLINE);
  return parts.join(HINT_SEPARATOR);
}

/** The hint row the card draws under its body, wrapped as every other card text is. */
export function hintRows(
  question: ChoiceQuestion,
  state: ChoiceState,
  multiTab: boolean,
  context: LayoutContext,
): StyledLine[] {
  return textRows(hintText(question, state, multiTab), { color: "muted" }, context);
}
