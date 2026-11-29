/**
 * The choice card's rows — how the rows a structured question draws are fitted to a budget.
 *
 * The card is framed like every other ask: the theme's rule across the top, the title, then
 * the question set. A set of two or more questions gets a tab strip; the tab being shown gets
 * its prompt, its question and its options; and the card closes on the keys it answers to, the
 * countdown and the bottom rule, with a blank row between the last option and the hint when the
 * budget leaves room for one. `choiceQuestionLayout` never draws more rows than the budget
 * it is given, so the screen can reserve exactly what the card will draw.
 *
 * The rows themselves are built by `choice-question-rows.ts` and windowed by
 * `choice-question-window.ts`; this module owns the frame, the arithmetic that shares a budget
 * between them, and the measurement. It imports from those two and never the reverse, so the
 * three are a chain rather than a cycle.
 *
 * The measurement is built from the same drawing code, which is what keeps a state-free
 * measurement honest — `measureFrameSurfaces` has no card state — by reporting the largest
 * draw the card can produce over every tab and the review step.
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
  textRows,
} from "./choice-question-rows";
import { groupRows, reviewWindow, windowRows } from "./choice-question-window";
import { _askCardDeps, countdownRows } from "./countdown";
import { type LayoutContext, resolveWidth, styled } from "./layout-lines";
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
/** The blank row the card draws between its last option row and its hint. */
const BLANK_ROW = 1;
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
  /** The frame's top rule, the title, the tab strip, the prompt and the question line. */
  readonly head: readonly StyledLine[];
  /**
   * The rows between the question and the card's tail: the option window and its `Other...`
   * row, or — on the review step — the questions it lists. These are the rows a short card
   * withholds first.
   */
  readonly middle: readonly StyledLine[];
  /**
   * The blank row above the hint when the budget leaves room for it, then the hint row, the
   * countdown and the frame's bottom rule. None of them is ever withheld, and the blank is
   * drawn only when nothing else needed its row (see `blankRowFits`).
   */
  readonly tail: readonly StyledLine[];
  /** How many list items the window withheld — the count its `(n more ...)` rows stand for. */
  readonly elided: number;
  /** Every row the card occupies, `head` + `middle` + `tail`. */
  readonly rows: number;
}

/** What the choice card measures: the rows it cannot be drawn in fewer of, and the rows it wants. */
export interface ChoiceQuestionMeasurement {
  readonly minimum: number;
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
}

/**
 * Whether the card can afford the blank row it draws between its last option row and the hint.
 * The blank is the first row a short budget withholds: it is drawn only when the option window
 * withheld nothing and left a row spare, so reserving it never costs the person an option, a
 * question row or a prompt row they would otherwise have seen.
 */
function blankRowFits(drawn: BodyRows, room: number): boolean {
  const used = drawn.promptRows.length + drawn.questionRows.length + drawn.middle.length;
  return drawn.elided === 0 && used + BLANK_ROW <= room;
}

/** A section's rows: none of them, all of them, or — collapsed — the one marked row. */
function fittedText(all: readonly StyledLine[], text: string, take: number, context: LayoutContext): StyledLine[] {
  if (take >= all.length) return [...all];
  return take >= ONE_TEXT_ROW ? [elidedRow(text, {}, context)] : [];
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

/** The body at the room it has left: the review list, or the prompt, the question and its options. */
function bodyRows(
  model: AskCardChoiceQuestion,
  state: ChoiceState,
  question: ChoiceQuestion | undefined,
  promptAll: readonly StyledLine[],
  room: number,
  context: LayoutContext,
): BodyRows {
  if (state.review) {
    const groups = reviewGroups(model, state, context);
    const plan = textPlan(promptAll.length, 0, groupRows(groups), room);
    const promptRows = fittedText(promptAll, model.prompt, plan.prompt, context);
    const window = reviewWindow(groups, state.cursor, Math.max(room - promptRows.length, 0), context);
    return { promptRows, questionRows: [], middle: window.rows, elided: window.elided };
  }
  if (question === undefined) {
    return { promptRows: fittedText(promptAll, model.prompt, room, context), questionRows: [], middle: [], elided: 0 };
  }
  const questionAll = textRows(question.question, {}, context);
  const list = optionListItems(question, state, context);
  const plan = textPlan(promptAll.length, questionAll.length, groupRows(list), room);
  const promptRows = fittedText(promptAll, model.prompt, plan.prompt, context);
  const questionRows = fittedText(questionAll, question.question, plan.question, context);
  const window = windowRows(list, Math.max(room - promptRows.length - questionRows.length, 0), state.cursor, context);
  return { promptRows, questionRows, middle: window.rows, elided: window.elided };
}

/**
 * Every row the card draws at a width and a budget. The rows between the tab strip and the tail
 * are shared out in one order — the list's rows, then the question's own extra rows, then the
 * prompt's — so the prompt and the question are each cut to one marked row before an option row
 * is withheld; the frame, the title, the tab strip, the question line, the hint and the
 * countdown are never withheld.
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
  const head: StyledLine[] = [
    frameRule(context, model.border),
    ...textRows(model.title, { bold: true }, context),
    ...tabStripRows(model, state, context),
  ];
  const tail: StyledLine[] = [
    ...(question === undefined ? [] : hintRows(question, state, model.questions.length >= 2, context)),
    ...countdownRows(options.expiresAt, options.nowMs ?? _askCardDeps.now(), context),
    frameRule(context, model.border),
  ];
  // What the prompt and the body may have: whatever the frame, the title, the strip and the tail left.
  const room = Math.max(budget - head.length - tail.length, 0);
  const promptAll = model.prompt === "" ? [] : textRows(model.prompt, {}, context);
  const body = bodyRows(model, state, question, promptAll, room, context);
  head.push(...body.promptRows, ...body.questionRows);
  // The blank row between the last option row and the hint, drawn only when the body left the
  // row spare. It opens the tail so the option window's own rows stay the window's: nothing the
  // window reports is a row it did not draw.
  const blank = question !== undefined && !state.review && blankRowFits(body, room);
  const fittedTail = blank ? [blankRow(), ...tail] : tail;
  return clipToBudget(head, body.middle, fittedTail, body.elided, budget);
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

/** Every state the card can be measured in: each tab, and the review step it ends on. */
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

/** The rows the card wants: the largest draw any of its states produces with no budget at all. */
function desiredRows(model: AskCardChoiceQuestion, options: ChoiceQuestionContentOptions): number {
  const drawn = measuredStates(model).map(
    (state) => choiceQuestionLayout(model, state, { ...options, budget: CHOICE_UNLIMITED_BUDGET }).rows,
  );
  return Math.max(0, ...drawn);
}

/**
 * The rows the card cannot be drawn in fewer of: both frame rules, the title, the tab strip
 * when shown, one row for a non-empty prompt, one question row, one option item, both markers,
 * the hint and the countdown. At that floor the option window may be truncated, but neither
 * the question nor its countdown is missing.
 *
 * A card whose whole drawing is already that small — a two-option question with no prompt —
 * measures its floor as its `desired`: a minimum above what the card ever draws would make the
 * screen reserve a row nothing fills.
 */
export function choiceQuestionMeasurement(
  model: AskCardChoiceQuestion,
  options: ChoiceQuestionContentOptions,
): ChoiceQuestionMeasurement {
  const context = contextFor(options);
  const states = measuredStates(model);
  const state = states[0] ?? initialChoiceState([]);
  const tabRows = tabStripRows(model, state, context).length;
  const hint = Math.max(
    0,
    ...states.map((each) => {
      const question = currentQuestion(model, each);
      return question === undefined ? 0 : hintRows(question, each, model.questions.length >= 2, context).length;
    }),
  );
  const countdown = countdownRows(options.expiresAt, options.nowMs ?? _askCardDeps.now(), context).length;
  const floor =
    FRAME_RULE_ROWS * 2 +
    textRows(model.title, { bold: true }, context).length +
    tabRows +
    (model.prompt === "" ? 0 : ONE_TEXT_ROW) +
    ONE_QUESTION_ROW +
    tallestOptionItemRows(model) +
    ONE_MARKER_ROW * 2 +
    hint +
    countdown;
  const desired = desiredRows(model, options);
  return { minimum: Math.min(floor, desired), desired };
}
