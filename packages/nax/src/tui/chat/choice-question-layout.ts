/**
 * The choice card's rows — how the rows a structured question draws are fitted to a budget.
 *
 * The card is framed like every other ask: the theme's rule across the top, the title, then
 * the question set. A set of two or more questions gets a tab strip; the tab being shown gets
 * its prompt, its question — the card's one bold line of body text — and its options; and the
 * card closes on the keys it answers to, the countdown and the bottom rule.
 * `choiceQuestionLayout` never draws more rows than the budget it is given, so the screen can
 * reserve exactly what the card will draw.
 *
 * Three blank rows separate the card's blocks: one after the title row (or after the tab strip
 * when there is one), one between the prompt and the question, and one between the last option
 * row and the hint. A blank row is a row holding one space span — a line of no spans draws no
 * row in ink at all — and each is optional: a short budget withholds them in the order
 * `BLANK_WITHHOLD_ORDER` names before it cuts a text, option, hint or countdown row, which is
 * what lets the card's measurement promise `desired` rows less its blanks.
 *
 * The rows themselves are built by `choice-question-rows.ts` and windowed by
 * `choice-question-window.ts`; this module owns the frame, the arithmetic that shares a budget
 * between them, and the measurement. It imports from those two and never the reverse, so the
 * three are a chain rather than a cycle.
 *
 * The measurement is built from the same drawing code, which is what keeps a state-free
 * measurement honest — `measureFrameSurfaces` has no card state — by reporting the largest
 * draw the card can produce over every tab and the review step. The tab strip's own height is
 * the one part answering changes, and it is not monotone: an answered tab carries the check
 * glyph, and where those two columns land decides where the strip's wrap breaks — so a partly
 * answered strip can be a row taller than the all-answered one. `tallestStripDrawing` weighs
 * every answered combination for that reason (see `choice-question-rows.ts`).
 *
 * Long option lists are windowed rather than truncated: the rows that fit keep the cursor
 * visible and `(n more above)` / `(n more below)` name the options the window refused, and
 * those markers count against the budget like any other row. The question line, the hint row
 * and the countdown are never withheld, and the rows between the tab strip and the tail are
 * given out in one order: every list row first, then the question's own extra rows, then the
 * prompt's — so the prompt and the question are each cut to one row before a single option row
 * is given up, and a row that cannot complete a text section completes the list instead. The
 * review step is windowed the same way, a whole question at a time, around the question its
 * cursor names — so every answer is reachable before submitting.
 */
import type { ChoiceQuestion } from "@nathapp/nax-agent";
import type { AskBorder, AskCardChoiceQuestion } from "./ask-card";
import { type AskCardTitle, askCardTitle } from "./ask-card-title";
import { type ChoiceState, initialChoiceState } from "./choice-question";
import {
  blankRow,
  elidedRow,
  hasDescriptionRow,
  hintRows,
  ONE_MARKER_ROW,
  optionListItems,
  reviewGroups,
  tabStripRows,
  tallestStripDrawing,
  tallestTabStripRows,
  textRows,
} from "./choice-question-rows";
import { groupRows, reviewWindow, windowRows } from "./choice-question-window";
import { _askCardDeps } from "./countdown";
import { type LayoutContext, resolveWidth, type SpanStyle, styled } from "./layout-lines";
import type { StyledLine } from "./styled-line";
import type { ChatTheme } from "./theme";

/** The frame's rules, and the one-row floor of each body part the minimum counts. */
const FRAME_RULE_ROWS = 1;
const ONE_QUESTION_ROW = 1;
/** The rows an option's item takes: its label row, and its description row when it has one. */
const OPTION_ITEM_ROWS = 1;
const OPTION_ITEM_WITH_DESCRIPTION_ROWS = 2;
/** What a text section keeps when it is collapsed: one row, cut to the width and marked. */
const ONE_TEXT_ROW = 1;
/** One optional blank row. */
const BLANK_ROW = 1;
/** The style the question line is drawn in: the card's one bold line of body text. */
const QUESTION_STYLE: SpanStyle = { bold: true };
/** "Unlimited": a budget no card can reach, so a measurement sees the whole drawing. */
export const CHOICE_UNLIMITED_BUDGET = Number.POSITIVE_INFINITY;

/** Everything the card draws but the budget it is fitted into. */
export interface ChoiceQuestionContentOptions {
  /** The columns the card is drawn into. */
  readonly width: number;
  readonly theme: ChatTheme;
  /** The ask's expiry, as the session reported it — the countdown row's text. */
  readonly expiresAt: string;
  /** The clock the countdown is read at; absent means `_askCardDeps.now()`. */
  readonly nowMs?: number;
}

export interface ChoiceQuestionLayoutOptions extends ChoiceQuestionContentOptions {
  /** The rows the screen can give the whole card. */
  readonly budget: number;
}

/** The rows the choice card draws, already fitted to the rows the screen can spare. */
export interface ChoiceQuestionLayout {
  /**
   * The frame's top rule, the title, the tab strip, the blank row under them, the prompt, the
   * blank row between the prompt and the question, and the question line.
   */
  readonly head: readonly StyledLine[];
  /**
   * The rows between the question and the card's tail: the option window and its `Other...`
   * row, or — on the review step — the questions it lists. These are the rows a short card
   * withholds first.
   */
  readonly middle: readonly StyledLine[];
  /**
   * The blank row above the hint when the budget can still afford it, then the hint row, the
   * countdown and the frame's bottom rule. The blank is the first row a short budget gives up
   * (see `BLANK_WITHHOLD_ORDER`); the rest is never withheld by the fitting.
   */
  readonly tail: readonly StyledLine[];
  /** How many list items the window withheld — the count its `(n more ...)` rows stand for. */
  readonly elided: number;
  /** Every row the card occupies, `head` + `middle` + `tail`. */
  readonly rows: number;
}

/** What the choice card measures: the rows it cannot be drawn in fewer of, and the rows it wants. */
export interface ChoiceQuestionMeasurement {
  /**
   * `min(floor, desired - blankRows)`: the floor counts no blank row, and `desired` counts
   * them, so the spacing is what a card drawn at the minimum gives up.
   */
  readonly minimum: number;
  /** Every row the largest of the card's states draws, its blank rows included. */
  readonly desired: number;
}

/**
 * A whole number of rows; an unlimited budget stays unlimited, and a budget of nought stays
 * nought — a card given no row at all draws none, rather than drawing one nobody reserved.
 */
function rowBudget(budget: number): number {
  if (!Number.isFinite(budget)) return CHOICE_UNLIMITED_BUDGET;
  return Math.max(0, Math.floor(budget));
}

/** The card's drawing context: the resolved width, the theme, and no expanded detail. */
function contextFor(options: ChoiceQuestionContentOptions): LayoutContext {
  return { width: resolveWidth(options.width), theme: options.theme, expanded: false };
}

/** The frame's rule: the theme's rule glyph across the card, in the ask's border tone. */
function frameRule(context: LayoutContext, border: AskBorder): StyledLine {
  return [styled(context.theme.glyphs.rule.repeat(context.width), { color: border })];
}

/**
 * The card's title row, with the countdown on its right end when it fits there — `nax asks` is
 * short enough to carry it at every width a card is drawn at, so what comes back is the title
 * row and, only at a width that cannot hold both, the countdown's own rows.
 */
function titleRows(
  model: AskCardChoiceQuestion,
  options: ChoiceQuestionContentOptions,
  context: LayoutContext,
): AskCardTitle {
  return askCardTitle([styled(model.title, { bold: true })], {
    expiresAt: options.expiresAt,
    nowMs: options.nowMs ?? _askCardDeps.now(),
    context,
  });
}

/** The question whose tab is shown. */
function currentQuestion(model: AskCardChoiceQuestion, state: ChoiceState): ChoiceQuestion | undefined {
  return model.questions[state.tab] ?? model.questions[0];
}

/** What the body drew: the prompt's rows, the question's own rows, and the window under them. */
interface BodyRows {
  readonly promptRows: readonly StyledLine[];
  readonly questionRows: readonly StyledLine[];
  readonly middle: readonly StyledLine[];
  readonly elided: number;
  /** Whether every prompt row, every question row and every list item is drawn. */
  readonly complete: boolean;
}

/** One of the card's optional blank rows. */
type BlankKey = "beforeHint" | "beforeQuestion" | "afterTitle";

/**
 * The card's optional blank rows, one flag each. They are the first rows a short budget
 * withholds — before any text, option, hint or countdown row — and they are given up in the
 * order `BLANK_WITHHOLD_ORDER` names.
 */
type BlankRows = Readonly<Record<BlankKey, boolean>>;

/**
 * The order a short budget withholds the blanks in: the one before the hint first (the hint
 * reads as its own block anyway), then the one between the prompt and the question, then the
 * one under the title row.
 */
const BLANK_WITHHOLD_ORDER: readonly BlankKey[] = ["beforeHint", "beforeQuestion", "afterTitle"];

/** The blanks a card's state can draw. The review step draws none between its question groups. */
function applicableBlanks(
  state: ChoiceState,
  question: ChoiceQuestion | undefined,
  promptAll: readonly StyledLine[],
): BlankRows {
  return {
    beforeHint: question !== undefined,
    beforeQuestion: !state.review && question !== undefined && promptAll.length > 0,
    afterTitle: true,
  };
}

/** The blanks still drawn once `withheld` of the applicable ones are gone, in withholding order. */
function blanksAfter(applicable: BlankRows, withheld: number): BlankRows {
  const order = BLANK_WITHHOLD_ORDER.filter((key) => applicable[key]);
  const gone = order.slice(0, Math.max(withheld, 0));
  return {
    beforeHint: applicable.beforeHint && !gone.includes("beforeHint"),
    beforeQuestion: applicable.beforeQuestion && !gone.includes("beforeQuestion"),
    afterTitle: applicable.afterTitle && !gone.includes("afterTitle"),
  };
}

/** How many of a state's optional blank rows it draws. */
function blankCount(blanks: BlankRows): number {
  return BLANK_WITHHOLD_ORDER.filter((key) => blanks[key]).length;
}

/** How many rows those blanks are drawn in. */
function blankRowCount(blanks: BlankRows): number {
  return blankCount(blanks) * BLANK_ROW;
}

/**
 * A section's rows: none of them, all of them, or — collapsed — the one marked row. The style
 * is the section's own, so the question's collapsed form is bold exactly as its whole rows are.
 */
interface TextFit {
  /** Every row the section's text draws when nothing is withheld. */
  readonly all: readonly StyledLine[];
  /** The source text the collapsed row is cut from. */
  readonly text: string;
  /** How many rows the section may keep. */
  readonly take: number;
  /** The style the section is drawn in: the question's bold, the prompt's plain. */
  readonly style: SpanStyle;
}

function fittedText(fit: TextFit, context: LayoutContext): StyledLine[] {
  if (fit.take >= fit.all.length) return [...fit.all];
  return fit.take >= ONE_TEXT_ROW ? [elidedRow(fit.text, fit.style, context)] : [];
}

/** How many rows the prompt and the question keep once the list has had what it needs. */
interface TextPlan {
  readonly prompt: number;
  readonly question: number;
}

/**
 * The rows the prompt and the question keep when the list under them needs `listRows` of
 * `room`. The list is served first — every list row before the question's extra rows, and the
 * question's before the prompt's — so both texts are collapsed to one row before a single list
 * row is withheld. That is the order the minimum's reserved rows describe, and the reason a row
 * the prompt cannot use whole goes to the list instead of widening the prompt.
 */
function textPlan(promptRows: number, questionRows: number, listRows: number, room: number): TextPlan {
  const prompt = promptRows > 0 ? ONE_TEXT_ROW : 0;
  const question = questionRows > 0 ? ONE_TEXT_ROW : 0;
  if (promptRows + questionRows + listRows <= room) return { prompt: promptRows, question: questionRows };
  if (prompt + questionRows + listRows <= room) return { prompt, question: questionRows };
  return { prompt, question };
}

/** The review step's body: the prompt above it, then whole questions around the cursor. */
function reviewBody(
  model: AskCardChoiceQuestion,
  state: ChoiceState,
  promptAll: readonly StyledLine[],
  room: number,
  context: LayoutContext,
): BodyRows {
  const groups = reviewGroups(model, state, context);
  const plan = textPlan(promptAll.length, 0, groupRows(groups), room);
  const promptRows = fittedText({ all: promptAll, text: model.prompt, take: plan.prompt, style: {} }, context);
  const window = reviewWindow(groups, state.cursor, Math.max(room - promptRows.length, 0), context);
  return {
    promptRows,
    questionRows: [],
    middle: window.rows,
    elided: window.elided,
    complete: window.elided === 0 && promptRows.length === promptAll.length,
  };
}

/** One question's body: its prompt, its question line and the option window under them. */
function questionBody(
  model: AskCardChoiceQuestion,
  state: ChoiceState,
  question: ChoiceQuestion,
  promptAll: readonly StyledLine[],
  room: number,
  context: LayoutContext,
): BodyRows {
  const questionAll = textRows(question.question, QUESTION_STYLE, context);
  const list = optionListItems(question, state, context);
  const plan = textPlan(promptAll.length, questionAll.length, groupRows(list), room);
  const promptRows = fittedText({ all: promptAll, text: model.prompt, take: plan.prompt, style: {} }, context);
  const questionRows = fittedText(
    { all: questionAll, text: question.question, take: plan.question, style: QUESTION_STYLE },
    context,
  );
  const window = windowRows(list, Math.max(room - promptRows.length - questionRows.length, 0), state.cursor, context);
  return {
    promptRows,
    questionRows,
    middle: window.rows,
    elided: window.elided,
    complete:
      window.elided === 0 && promptRows.length === promptAll.length && questionRows.length === questionAll.length,
  };
}

/** The body at the room it has left: the review list, or the prompt, the question and its options. */
function bodyRows(
  model: AskCardChoiceQuestion,
  state: ChoiceState,
  question: ChoiceQuestion | undefined,
  promptAll: readonly StyledLine[],
  room: number,
  context: LayoutContext,
): BodyRows {
  if (state.review) return reviewBody(model, state, promptAll, room, context);
  if (question === undefined) {
    const promptRows = fittedText({ all: promptAll, text: model.prompt, take: room, style: {} }, context);
    return { promptRows, questionRows: [], middle: [], elided: 0, complete: promptRows.length === promptAll.length };
  }
  return questionBody(model, state, question, promptAll, room, context);
}

/** A body fitted to the room the card has: the rows it draws, and the blanks it kept. */
interface FittedBody {
  readonly body: BodyRows;
  readonly blanks: BlankRows;
}

/**
 * The body fitted to the room the card has left, with the optional blank rows withheld in
 * `BLANK_WITHHOLD_ORDER` before anything else. Every blank that still fits is kept: a body that
 * draws all its rows with one blank more wins, so the card gives up its spacing only when that
 * is what makes the row available — and once no blank is left it is the window's and the text
 * plan's existing elision rules that decide (see `textPlan` / `windowRows`).
 */
function fittedBody(
  model: AskCardChoiceQuestion,
  state: ChoiceState,
  question: ChoiceQuestion | undefined,
  promptAll: readonly StyledLine[],
  room: number,
  context: LayoutContext,
): FittedBody {
  const applicable = applicableBlanks(state, question, promptAll);
  const optional = blankCount(applicable);
  let fitted: FittedBody = {
    body: bodyRows(model, state, question, promptAll, Math.max(room - blankRowCount(applicable), 0), context),
    blanks: applicable,
  };
  for (let withheld = 1; withheld <= optional && !fitted.body.complete; withheld += 1) {
    const blanks = blanksAfter(applicable, withheld);
    fitted = {
      body: bodyRows(model, state, question, promptAll, Math.max(room - blankRowCount(blanks), 0), context),
      blanks,
    };
  }
  return fitted;
}

/**
 * The head's rows with the card's two upper blanks in place: the frame, the blank row under
 * the title row or tab strip, the prompt, the blank row between it and the question, and the
 * question line itself.
 */
function headWithBlanks(frame: readonly StyledLine[], body: BodyRows, blanks: BlankRows): StyledLine[] {
  return [
    ...frame,
    ...(blanks.afterTitle ? [blankRow()] : []),
    ...body.promptRows,
    ...(blanks.beforeQuestion ? [blankRow()] : []),
    ...body.questionRows,
  ];
}

/**
 * Every row the card draws at a width and a budget. The rows between the tab strip and the tail
 * are shared out in one order — the list's rows, then the question's own extra rows, then the
 * prompt's — so the prompt and the question are each cut to one marked row before an option row
 * is withheld; the frame, the title, the tab strip, the question line, the hint and the
 * countdown are never withheld.
 *
 * The card's three blank rows are placed here: one under the title row or tab strip, one
 * between the prompt and the question, and one between the last option row and the hint. They
 * are the rows a short budget gives up first (see `fittedBody`), so a card drawn below `desired`
 * keeps every word and every option it can and loses its spacing instead.
 *
 * A prompt that ate the whole gap would measure the card honestly and then draw no question and
 * no options at all, which is exactly what the minimum reserves rows for.
 *
 * The rows returned never outnumber the rows reserved, whatever budget it is handed: a budget
 * below the card's own minimum — which the frame allocator never gives, but a constrained
 * caller can — keeps the top of the card and nothing more, and a budget of none draws nothing
 * at all (see `clipToBudget`).
 */
export function choiceQuestionLayout(
  model: AskCardChoiceQuestion,
  state: ChoiceState,
  options: ChoiceQuestionLayoutOptions,
): ChoiceQuestionLayout {
  const context = contextFor(options);
  const budget = rowBudget(options.budget);
  const question = currentQuestion(model, state);
  const titled = titleRows(model, options, context);
  const frame: StyledLine[] = [
    frameRule(context, model.border),
    ...titled.title,
    ...tabStripRows(model, state, context),
  ];
  const tail: StyledLine[] = [
    ...(question === undefined ? [] : hintRows(question, state, model.questions.length >= 2, context)),
    ...titled.countdown,
    frameRule(context, model.border),
  ];
  // What the body may have: whatever the frame and the tail left, its blank rows included.
  const room = Math.max(budget - frame.length - tail.length, 0);
  const promptAll = model.prompt === "" ? [] : textRows(model.prompt, {}, context);
  const fitted = fittedBody(model, state, question, promptAll, room, context);
  const head = headWithBlanks(frame, fitted.body, fitted.blanks);
  // The blank row between the last option row and the hint. It opens the tail so the option
  // window's own rows stay the window's: nothing the window reports is a row it did not draw.
  const fittedTail = [...(fitted.blanks.beforeHint ? [blankRow()] : []), ...tail];
  return clipToBudget(head, fitted.body.middle, fittedTail, fitted.body.elided, budget);
}

/**
 * The card's rows fitted to the rows reserved. A budget at or above the card's minimum never
 * reaches the trimming below — the prompt and the body already gave rows up — so the drawing is
 * returned as it stands. A budget smaller than the frame, the title, the hint and the countdown
 * *together* cannot honour "the hint and the countdown are never withheld" and "never more rows
 * than the budget" at once, and the budget is the caller's reservation: the card keeps the top
 * of itself — the frame rule, the title, the strip, then whatever else fits — and withholds the
 * rest, so nothing is ever drawn into a row nobody reserved.
 */
function clipToBudget(
  head: readonly StyledLine[],
  middle: readonly StyledLine[],
  tail: readonly StyledLine[],
  elided: number,
  budget: number,
): ChoiceQuestionLayout {
  const total = head.length + middle.length + tail.length;
  if (!Number.isFinite(budget) || total <= budget) return { head, middle, tail, elided, rows: total };
  const keptHead = head.slice(0, Math.min(head.length, budget));
  const roomForMiddle = Math.max(budget - keptHead.length, 0);
  const keptMiddle = middle.slice(0, Math.min(middle.length, roomForMiddle));
  const roomForTail = Math.max(roomForMiddle - keptMiddle.length, 0);
  const keptTail = tail.slice(0, Math.min(tail.length, roomForTail));
  return {
    head: keptHead,
    middle: keptMiddle,
    tail: keptTail,
    elided,
    rows: keptHead.length + keptMiddle.length + keptTail.length,
  };
}

/**
 * Every state the card's body can be drawn in: each tab, and the review step it ends on.
 * Answering a question changes the tab strip and nothing else — the question shown, its prompt,
 * its options and its hint are the same — so the body is measured once per tab and the strip's
 * height is measured over every answered combination by `tallestStripDrawing`.
 */
function measuredStates(model: AskCardChoiceQuestion): readonly ChoiceState[] {
  const base = initialChoiceState(model.questions);
  const tabs = model.questions.map((_question, tab) => ({ ...base, tab }));
  return [...tabs, { ...base, review: true }];
}

/**
 * The tallest option item the question set can draw. An option with a description is two rows,
 * so a card whose options carry descriptions must reserve both — reserving one would draw the
 * cursor's option without the description the floor is meant to keep.
 */
function tallestOptionItemRows(model: AskCardChoiceQuestion): number {
  const described = model.questions.some((question) => question.options.some(hasDescriptionRow));
  return described ? OPTION_ITEM_WITH_DESCRIPTION_ROWS : OPTION_ITEM_ROWS;
}

/** A drawing measured with no budget at all: its rows, and the blank rows it drew among them. */
interface MeasuredDraw {
  readonly rows: number;
  readonly blanks: number;
}

/** How many optional blank rows one state draws when nothing is withheld. */
function stateBlankRows(model: AskCardChoiceQuestion, state: ChoiceState, context: LayoutContext): number {
  const promptAll = model.prompt === "" ? [] : textRows(model.prompt, {}, context);
  return blankCount(applicableBlanks(state, currentQuestion(model, state), promptAll));
}

/**
 * The card's largest draw — `desired` — and the blank rows that draw holds. The blanks are the
 * ones the drawing that sets `desired` contains, because that is the drawing the minimum is
 * measured against: no row is asked for twice.
 *
 * The drawing is the tab strip plus the body drawn under it, and answering a question redraws
 * the strip and nothing else — so each tab's body is drawn once, and the strip is measured over
 * every answered combination by `tallestStripDrawing`, which weighs the body of the tab it shows
 * with it. A settled `measuredStates` list cannot do that: the strip's height is not monotone in
 * how many questions are answered, so the tallest strip need not be the all-answered one.
 */
function largestDraw(model: AskCardChoiceQuestion, options: ChoiceQuestionContentOptions): MeasuredDraw {
  const context = contextFor(options);
  const base = initialChoiceState(model.questions);
  const bodies = model.questions.map((_question, tab) => {
    const state: ChoiceState = { ...base, tab };
    const rows = choiceQuestionLayout(model, state, { ...options, budget: CHOICE_UNLIMITED_BUDGET }).rows;
    // The body is everything but the strip, which is the part the answered combination decides.
    return rows - tabStripRows(model, state, context).length;
  });
  const strip = tallestStripDrawing(model, context, (tab) => bodies[tab] ?? 0);
  const drawn: MeasuredDraw = {
    rows: strip.rows,
    blanks: stateBlankRows(model, { ...base, tab: strip.tab }, context),
  };
  const review: ChoiceState = { ...base, review: true };
  const reviewRows = choiceQuestionLayout(model, review, { ...options, budget: CHOICE_UNLIMITED_BUDGET }).rows;
  if (reviewRows <= drawn.rows) return drawn;
  return { rows: reviewRows, blanks: stateBlankRows(model, review, context) };
}

/**
 * The rows the card cannot be drawn in fewer of: both frame rules, the title, the tab strip
 * when shown, one row for a non-empty prompt, one question row, one option item, both markers,
 * the hint and the countdown. The floor counts no blank row — the spacing is optional where the
 * question and its options are not.
 *
 * The minimum is `min(floor, desired - blankRows)`: a card whose spacing is the last thing
 * between its whole drawing and its floor gives that spacing up rather than a word or an option.
 * A card whose whole drawing is already that small — a two-option question with no prompt —
 * measures its floor as its `desired` blanks withheld: a minimum above what the card ever draws
 * would make the screen reserve a row nothing fills.
 */
export function choiceQuestionMeasurement(
  model: AskCardChoiceQuestion,
  options: ChoiceQuestionContentOptions,
): ChoiceQuestionMeasurement {
  const context = contextFor(options);
  const states = measuredStates(model);
  const tabRows = tallestTabStripRows(model, context);
  const hint = Math.max(
    0,
    ...states.map((each) => {
      const question = currentQuestion(model, each);
      return question === undefined ? 0 : hintRows(question, each, model.questions.length >= 2, context).length;
    }),
  );
  // The countdown costs the floor nothing while it rides the title row: only the rows it could
  // not join are rows the card has to reserve.
  const titled = titleRows(model, options, context);
  const floor =
    FRAME_RULE_ROWS * 2 +
    titled.title.length +
    tabRows +
    (model.prompt === "" ? 0 : ONE_TEXT_ROW) +
    ONE_QUESTION_ROW +
    tallestOptionItemRows(model) +
    ONE_MARKER_ROW * 2 +
    hint +
    titled.countdown.length;
  const desired = largestDraw(model, options);
  return { minimum: Math.min(floor, desired.rows - desired.blanks), desired: desired.rows };
}
