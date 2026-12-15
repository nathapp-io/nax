/**
 * The ask card — the framed approval or question that replaces the chat input while the
 * session waits for an answer.
 *
 * The card draws what the pure model (`ask-card.ts`) decided: the border, the title and its
 * attribution tag, the command and summary behind the card's three-column indent, the
 * reason, an Edit's diff drawn the way the tool card draws one, the numbered options with the
 * selection pointer on one of them, and the countdown — on the title row when it fits there
 * (`ask-card-title.ts`), in a row of its own when it does not. `askCardLayout` is the one
 * place the card's rows are decided, so the screen reserves exactly the rows it draws and a
 * long reason or a wide diff never pushes the footer off the screen. A card taller than the
 * rows the screen can spare loses the middle of its head behind an elision label; the options
 * and the countdown are what the user acts on, so they are kept. `measureAskCard` is the same
 * building blocks without a budget: a screen that cannot give the minimum has to say so rather
 * than draw a card with its question or one of its options missing.
 *
 * Keys have one owner here. An approval card owns escape (No), return (the selection), the
 * bare arrows (move the selection), the option's own number, and the `a` / `s` / `d`
 * shortcuts; a ctrl or meta chord does nothing. A question card owns none of them: the
 * `ChatInput` inside it owns the typing keys, the return that submits and — through the
 * screen's `onDismiss` — escape, which closes the card and declines the question.
 *
 * A `question` ask carrying a question set is a fourth kind, `choice-question`, and none of
 * this file draws it: `ChoiceQuestionCard` owns its rows, its state and its keys, and the
 * layout and measurement delegate the kind to `choice-question-layout.ts`.
 *
 * The countdown is a `setTimeout` chain of `COUNTDOWN_TICK_MS`, cleared with `clearTimeout` on
 * unmount and once nothing is left to count; `setInterval` could not stop a queued tick.
 * `_askCardDeps` carries that clock, so a test moves time instead of waiting for it; both
 * cards read it from `countdown.ts`, re-exported here so an existing import keeps working.
 */
import { Box, type Key, useInput } from "ink";
import { type ReactElement, useEffect, useRef, useState } from "react";
import type { AskChoice, ChatAskController, ChatPendingAsk } from "@/chat";
import type {
  AskCardApproval,
  AskCardChoice,
  AskCardChoiceQuestion,
  AskCardModel,
  AskCardQuestion,
  AskOption,
} from "./ask-card";
import {
  type AskPicked,
  type AskSelection,
  selectionFor,
  startingSelection,
  steppedSelection,
} from "./ask-card-selection";
import { type AskCardTitle, askCardTitle } from "./ask-card-title";
import { resolveAsk, webReadRowLines } from "./ask-card-web";
import { ChatInput, INPUT_RULE_ROWS, type InputDraft, inputRows } from "./ChatInput";
import { ChoiceQuestionCard } from "./ChoiceQuestionCard";
import { initialChoiceState } from "./choice-question";
import { choiceQuestionLayout, choiceQuestionMeasurement } from "./choice-question-layout";
import { _askCardDeps, COUNTDOWN_TICK_MS, secondsLeft } from "./countdown";
import {
  type LayoutContext,
  oneLine,
  prefixedLine,
  resolveWidth,
  resultPrefix,
  SPACE,
  type SpanStyle,
  styled,
  textLines,
} from "./layout-lines";
import { displayWidth, type Span, type StyledLine, StyledLineView } from "./styled-line";
import type { ChatColorToken, ChatTheme } from "./theme";
import type { DiffLine } from "./tool-card";

export {
  _askCardDeps,
  type AskCountdown,
  COUNTDOWN_TICK_MS,
  COUNTDOWN_WARNING_SECONDS,
  countdownLabel,
} from "./countdown";

/** The columns a command and a summary are indented by; a diff takes the tool card's own. */
const INDENT_COLUMNS = 3;
/** The label's own words; the count is what changes. */
const ELIDED_ONE = "1 more line";
/**
 * What an empty answer box offers. The card's only guidance, so it is passed both to the input
 * that draws it and to the measurement that reserves its rows, and the two cannot disagree.
 */
const ANSWER_HINT = "type your answer · enter to send";
/**
 * One empty line: what separates the card's title from what it asks about, and what a blank
 * source line inside a card text draws. It carries a space, because a row of no spans draws
 * nothing at all — the row has to exist to be counted.
 */
const CARD_BLANK: StyledLine = [{ text: SPACE }];

/** The text a blank source line draws: one space, so the row it was measured as is a row on screen. */
const BLANK_ROW = SPACE;

/** Everything a card's rows depend on but the rows it is given. */
export interface AskCardContentOptions {
  /** The columns the card is drawn into. */
  readonly width: number;
  readonly theme: ChatTheme;
  /** The question card's own draft, which its input draws and this counts. */
  readonly answer: InputDraft;
  /** The ask's expiry, as the session reported it — the countdown's text. */
  readonly expiresAt: string;
  /** The clock the countdown is read at; absent means `_askCardDeps.now()`. */
  readonly nowMs?: number;
  /**
   * The option the pointer is on. It changes no row's width, so a measurement need not know it;
   * absent — or `undefined` — draws no pointer at all, which is how an approval opens (US-004).
   */
  readonly selected?: AskSelection;
}

export interface AskCardLayoutOptions extends AskCardContentOptions {
  /** The rows the screen can give the whole card. */
  readonly budget: number;
}

/**
 * A card this framed box draws: every ask model but the choice question, whose rows, keys and
 * rendering all belong to `ChoiceQuestionCard`.
 */
type FramedAskModel = Exclude<AskCardModel, AskCardChoiceQuestion>;

/** The rows the card draws, already fitted to the rows the screen can spare. */
export interface AskCardLayout {
  /** Everything above the question box: the top rule, the title row, the ask, any kept countdown. */
  readonly head: readonly StyledLine[];
  /**
   * The rows between the head and the tail. Only a `choice-question` uses them: its option
   * window and `Other...` row, or the list the review step draws. Every other card draws none.
   */
  readonly middle: readonly StyledLine[];
  /**
   * Everything below the box: an approval's options, countdown and bottom rule. A free-text
   * question draws none — the answer box is the card's last row.
   */
  readonly tail: readonly StyledLine[];
  /** The rows the question box draws, the two rules that frame it included; 0 on an approval. */
  readonly input: number;
  /**
   * The most **text** rows the box may draw — `ChatInput`'s `maxRows`, which counts the
   * editor's rows only. It is this, never `input`, that the card hands the input: a cap on
   * the whole box would let the two rule rows on top of it draw rows nobody reserved.
   */
  readonly inputMaxRows: number;
  /** How many of the card's content rows were withheld — the elision label names them. */
  readonly elided: number;
  /** Every row the card occupies: `head` (its countdown rows included) + `middle` + `input` + `tail`. */
  readonly rows: number;
}

/**
 * The card before it is fitted to a budget: the rows it can never give up, the rows it may
 * withhold behind the elision marker, and the tail the user acts on. Splitting a card this way
 * is what lets a measurement name a safe minimum — a title or an option row is not something a
 * short screen may take away.
 */
interface CardParts {
  /** Never withheld: the frame's top rule and the complete wrapped title with its attribution. */
  readonly frame: readonly StyledLine[];
  /**
   * The rows between the title and the tail — an approval's blank separator, command, summary,
   * reason and diff, or a question's text. Every row past `bodyFloor` may be withheld.
   */
  readonly body: readonly StyledLine[];
  /** Never withheld: the options the user chooses between, the countdown and the bottom rule. */
  readonly tail: readonly StyledLine[];
  /**
   * Never withheld, and never elided: the countdown rows a question keeps above its answer box
   * when they could not join the title row. They sit between the head and the box, so the box's
   * bottom rule still closes the card. An approval keeps its countdown in the tail instead.
   */
  readonly above: readonly StyledLine[];
  /** The body rows the card refuses to lose: a question keeps its first text row; an approval none. */
  readonly bodyFloor: number;
  /** Whether the card frames an answer box, whose fewest rows are `BOX_MIN_ROWS`. */
  readonly question: boolean;
}

/** The fewest rows the question's answer box is drawn in: its two rules and one text row. */
const BOX_MIN_ROWS = INPUT_RULE_ROWS + 1;

/** The frame's rule: the theme's rule glyph across the card, in the ask's border tone. */
function ruleRow(theme: ChatTheme, columns: number, border: StyledLine[number]["color"]): StyledLine {
  return [styled(theme.glyphs.rule.repeat(columns), { color: border })];
}

/**
 * A card text's rows: sanitised, split on its own line breaks, then each source line wrapped
 * behind `prefix`, which every continuation row keeps. A blank source line carries one space
 * rather than no span: a row of no spans draws nothing, so the card would count a row it never
 * drew.
 */
function textRows(text: string, prefix: StyledLine, style: SpanStyle, context: LayoutContext): readonly StyledLine[] {
  const source = textLines(text);
  const body = source.length === 0 ? [BLANK_ROW] : source;
  return body.flatMap((physical) =>
    prefixedLine([styled(physical === "" ? BLANK_ROW : physical, style)], prefix, context),
  );
}

/** A card text's rows, or none when it says nothing: an absent summary is not a blank row. */
function optionalRows(
  text: string | undefined,
  prefix: StyledLine,
  style: SpanStyle,
  context: LayoutContext,
): readonly StyledLine[] {
  return text === undefined || text === "" ? [] : textRows(text, prefix, style, context);
}

/**
 * A card's title row and the countdown it carries, which joins it at the row's right end when the
 * two fit one row together. What it could not join stays behind as rows for the card to place.
 */
function titled(spans: readonly Span[], options: AskCardContentOptions, context: LayoutContext): AskCardTitle {
  return askCardTitle(spans, { expiresAt: options.expiresAt, nowMs: options.nowMs ?? _askCardDeps.now(), context });
}

/** The title's spans, with the attribution tag a subagent's ask carries behind it. */
function titleSpans(model: AskCardApproval | AskCardChoice): readonly Span[] {
  const title: Span = { text: model.title, bold: true };
  const tag: readonly Span[] =
    model.kind === "choice" || model.tag === undefined ? [] : [{ text: `${SPACE}${model.tag}`, color: "muted" }];
  return [title, ...tag];
}

/** The pointer and the blank that keeps an unselected option's number in the same column. */
function optionPrefix(theme: ChatTheme, chosen: boolean): StyledLine {
  if (!chosen) return [styled(SPACE.repeat(displayWidth(theme.glyphs.pointer) + SPACE.length))];
  return [styled(`${theme.glyphs.pointer}${SPACE}`, { color: "accent" })];
}

/** One row per option, the number the card gives it and the pointer on the chosen one, if any. */
function optionRows(
  model: AskCardApproval | AskCardChoice,
  selected: AskSelection,
  context: LayoutContext,
): readonly StyledLine[] {
  return model.options.flatMap((option, at: number) => {
    const chosen = at === selected;
    const text = `${option.index}. ${option.label}`;
    const style: SpanStyle = chosen ? { bold: true } : {};
    return prefixedLine([styled(text, style)], optionPrefix(context.theme, chosen), context);
  });
}

/**
 * A diff line's style: the theme's background band when it has one, the tone's colour when it
 * does not — the rule `layout.ts` paints a tool card's diff by, so one replacement text reads
 * identically in both places.
 */
function diffStyle(sign: DiffLine["sign"], theme: ChatTheme): SpanStyle {
  if (sign === " ") return {};
  const background: ChatColorToken = sign === "-" ? "diffRemove" : "diffAdd";
  if (theme.colors[background] !== undefined) return { background };
  return { color: sign === "-" ? "danger" : "success" };
}

/** An Edit's diff, indented as far as the tool card indents its own. */
function diffRows(diff: readonly DiffLine[], context: LayoutContext): readonly StyledLine[] {
  const indent = SPACE.repeat(displayWidth(resultPrefix(context.theme)));
  return diff.flatMap((line) => {
    const style = diffStyle(line.sign, context.theme);
    return prefixedLine([styled(`${line.sign}${oneLine(line.text)}`, style)], [styled(indent, style)], context);
  });
}

/**
 * An approval's parts: what it wants to run, why and what it would change behind its title, and
 * the choices, countdown and bottom rule the user acts on beneath it. None of the body is
 * required — a short card may withhold all of it.
 */
function approvalParts(
  approval: AskCardApproval | AskCardChoice,
  options: AskCardContentOptions,
  context: LayoutContext,
): CardParts {
  const indent: StyledLine = [styled(SPACE.repeat(INDENT_COLUMNS))];
  const border = approval.kind === "choice" ? "warning" : approval.border;
  const title = titled(titleSpans(approval), options, context);
  return {
    frame: [ruleRow(context.theme, context.width, border), ...title.title],
    body: [
      CARD_BLANK,
      ...optionalRows(approval.kind === "choice" ? undefined : approval.command, indent, { bold: true }, context),
      ...optionalRows(approval.summary, indent, { color: "muted" }, context),
      ...optionalRows(approval.reason, [], {}, context),
      ...diffRows(approval.kind === "choice" ? [] : approval.diff, context),
    ],
    tail: [
      ...webReadRowLines(approval, context),
      ...optionRows(approval, options.selected, context),
      ...title.countdown,
      ruleRow(context.theme, context.width, border),
    ],
    above: [],
    bodyFloor: 0,
    question: false,
  };
}

/**
 * A question's parts: what nax asks, and the box the answer is typed into. The first
 * question-text row is part of the minimum — a card with its question cut away is unanswerable
 * — and a blank question keeps its own empty row. The card draws no bottom rule: the answer box
 * closes it, and a countdown that could not join the title row is kept above the box.
 */
function questionParts(model: AskCardQuestion, options: AskCardContentOptions, context: LayoutContext): CardParts {
  const body = textRows(model.text, [], {}, context);
  const title = titled([{ text: model.title, bold: true }], options, context);
  return {
    frame: [ruleRow(context.theme, context.width, model.border), ...title.title],
    body,
    tail: [],
    above: title.countdown,
    bodyFloor: Math.min(1, body.length),
    question: true,
  };
}

/** One card's parts, whichever kind of ask it draws. */
function cardParts(model: FramedAskModel, options: AskCardContentOptions, context: LayoutContext): CardParts {
  return model.kind === "question" ? questionParts(model, options, context) : approvalParts(model, options, context);
}

/** The elision label: the theme's ellipsis, then how many of the card's rows were withheld. */
function elisionRows(elided: number, context: LayoutContext): readonly StyledLine[] {
  const count = elided === 1 ? ELIDED_ONE : `${elided} more lines`;
  return textRows(`${context.theme.glyphs.ellipsis} ${count}`, [], { color: "muted" }, context);
}

/** The rows the marker takes for `elided` withheld rows at this card's width, wrapping included. */
function markerRows(elided: number, context: LayoutContext): number {
  return elided <= 0 ? 0 : elisionRows(elided, context).length;
}

/**
 * The fewest rows a card's head is drawn in: the frame, the floor body rows, and the marker's
 * own wrapped rows. Not a preference — a floor.
 */
function headFloorRows(parts: CardParts, context: LayoutContext): number {
  return parts.frame.length + parts.bodyFloor + markerRows(parts.body.length - parts.bodyFloor, context);
}

/** The question box's rows: the whole box as drawn, and the text-row cap it was measured with. */
interface QuestionBox {
  readonly rows: number;
  readonly maxRows: number;
}

/** An approval's box: none — an approval has no input. */
const NO_BOX: QuestionBox = { rows: 0, maxRows: 0 };

/**
 * The box a question draws in `budget` rows: as many text rows as the card has left once its
 * head, the marker, the countdown rows above the box and the tail are reserved. It never drops
 * below its three-row minimum, so the card's measurement is a row count the allocator trusts.
 */
function questionBox(
  parts: CardParts,
  budget: number,
  options: AskCardContentOptions,
  context: LayoutContext,
): QuestionBox {
  const desired = inputRows(options.answer, { width: options.width, container: options.width, hint: ANSWER_HINT });
  const room = budget - parts.tail.length - parts.above.length - headFloorRows(parts, context);
  const rows = Math.min(Math.max(room, BOX_MIN_ROWS), desired);
  const maxRows = Math.max(1, rows - INPUT_RULE_ROWS);
  return {
    rows: inputRows(options.answer, { width: options.width, container: options.width, maxRows, hint: ANSWER_HINT }),
    maxRows,
  };
}

/** What a fitted head is: the rows it draws, and how many content rows it withheld. */
interface FittedHead {
  readonly head: readonly StyledLine[];
  readonly elided: number;
}

/**
 * Fit the head into the rows the card has left. The frame is kept whatever the budget — the
 * top rule and the title are what the card is — and the body loses its tail: the largest body
 * that fits beside the marker's own wrapped rows wins, so the marker never pushes the options
 * or the countdown off the card. The body floor is kept too: below it the card is drawn taller
 * than the rows it was given, which the measurement reports so the allocator can choose its
 * diagnostic instead.
 */
function fitHead(parts: CardParts, available: number, context: LayoutContext): FittedHead {
  const roomForBody = available - parts.frame.length;
  if (parts.body.length <= roomForBody) return { head: [...parts.frame, ...parts.body], elided: 0 };
  for (let kept = Math.min(parts.body.length, roomForBody); kept > parts.bodyFloor; kept--) {
    const withheld = parts.body.length - kept;
    if (kept + markerRows(withheld, context) > roomForBody) continue;
    return {
      head: [...parts.frame, ...parts.body.slice(0, kept), ...elisionRows(withheld, context)],
      elided: withheld,
    };
  }
  const elided = parts.body.length - parts.bodyFloor;
  return {
    head: [
      ...parts.frame,
      ...parts.body.slice(0, parts.bodyFloor),
      ...(elided === 0 ? [] : elisionRows(elided, context)),
    ],
    elided,
  };
}

/**
 * The rows the card draws at a given width and budget: an approval's identity, reason, diff and
 * options, or a question's text above the box its answer is typed into. A `choice-question` is
 * not this card's to lay out: its rows come from `choiceQuestionLayout`, which delegates the
 * kind because the choice card has no answer box and windows its options in the middle.
 */
export function askCardLayout(model: AskCardModel, options: AskCardLayoutOptions): AskCardLayout {
  if (model.kind === "choice-question") {
    const drawn = choiceQuestionLayout(model, initialChoiceState(model.questions), {
      width: options.width,
      budget: options.budget,
      theme: options.theme,
      expiresAt: options.expiresAt,
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    });
    return { ...drawn, input: 0, inputMaxRows: 0 };
  }
  const context: LayoutContext = { width: resolveWidth(options.width), theme: options.theme, expanded: false };
  const budget = Math.max(1, Math.floor(options.budget));
  const parts = cardParts(model, options, context);
  const box = parts.question ? questionBox(parts, budget, options, context) : NO_BOX;
  const reserved = box.rows + parts.tail.length + parts.above.length;
  const fitted = fitHead(parts, budget - reserved, context);
  return {
    // The countdown rows that could not join a question's title are drawn above the box, so
    // they are part of the head the component renders and never a body row `fitHead` may cut.
    head: [...fitted.head, ...parts.above],
    middle: [],
    tail: parts.tail,
    input: box.rows,
    inputMaxRows: box.maxRows,
    elided: fitted.elided,
    rows: fitted.head.length + reserved,
  };
}

/** What a card measures: the rows it cannot be drawn in fewer of, and the rows it would like. */
export interface AskCardMeasurement {
  /**
   * The fewest rows the card is drawn in without losing its title, the options it offers, the
   * countdown, the frame's rules or the minimum of its answer box — the elision marker it has to
   * draw included. A budget below this cannot show a safe card, so the screen says so instead.
   */
  readonly minimum: number;
  /** Every row the card draws when nothing is withheld: its whole head, box and tail. */
  readonly desired: number;
  /** The content rows the minimum withholds — exactly the count the elision marker names. */
  readonly elided: number;
  /** The rows that marker occupies at this width, its wrapping included; 0 when nothing is withheld. */
  readonly marker: number;
}

/**
 * The card measured at the width, theme, answer draft and clock it is drawn with. The screen
 * allocates the bottom region from these numbers: a budget at or above `minimum` draws every row
 * the user acts on, and one below it is a diagnostic.
 */
export function measureAskCard(model: AskCardModel, options: AskCardContentOptions): AskCardMeasurement {
  if (model.kind === "choice-question") return measureChoiceQuestion(model, options);
  const context: LayoutContext = { width: resolveWidth(options.width), theme: options.theme, expanded: false };
  const parts = cardParts(model, options, context);
  const elided = parts.body.length - parts.bodyFloor;
  const boxDesired = parts.question
    ? inputRows(options.answer, { width: options.width, container: options.width, hint: ANSWER_HINT })
    : NO_BOX.rows;
  return {
    minimum:
      headFloorRows(parts, context) +
      parts.above.length +
      (parts.question ? BOX_MIN_ROWS : NO_BOX.rows) +
      parts.tail.length,
    desired: parts.frame.length + parts.body.length + parts.above.length + boxDesired + parts.tail.length,
    elided,
    marker: markerRows(elided, context),
  };
}

/**
 * A choice card measured without its state: the rows every tab and the review step draw are what
 * the screen reserves, so `desired` is the largest of them. The window's `(n more ...)` rows
 * stand in for an elision marker, so `elided` and `marker` are 0 at every budget.
 */
function measureChoiceQuestion(model: AskCardChoiceQuestion, options: AskCardContentOptions): AskCardMeasurement {
  const content = {
    width: options.width,
    theme: options.theme,
    expiresAt: options.expiresAt,
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
  };
  return { ...choiceQuestionMeasurement(model, content), elided: 0, marker: 0 };
}
export interface AskCardProps {
  readonly ask: ChatPendingAsk;
  /** The pure model for this ask: `askCardModel`'s approval or question card. */
  readonly model: AskCardModel;
  readonly controller: ChatAskController;
  /** The columns the card is drawn into. */
  readonly width: number;
  /** The rows the screen can give the whole card. */
  readonly budget: number;
  readonly theme: ChatTheme;
  /** The question card's typed answer — its own draft, never the chat input's. */
  readonly answer: InputDraft;
  readonly onAnswerChange: (draft: InputDraft) => void;
  /** Reports a No, so the screen can free the input to say what to do instead. */
  readonly onDeclined?: () => void;
  /**
   * The screen's escape on a question card: the question is declined rather than answered.
   * Passing it replaces the answer box's own two-press clear, the one other meaning a question
   * card's escape could have.
   */
  readonly onDismiss?: () => void;
  readonly active?: boolean;
}

/**
 * The key that chose an option, or undefined when the key chose none. A number key addresses an
 * option by the number the card drew beside it, and `a` / `s` / `d` are the approval's own
 * shortcuts — none of them while ctrl or meta is held.
 */
function chosenOption(
  input: string,
  key: Key,
  options: readonly AskOption[],
  selected: AskSelection,
): AskChoice | undefined {
  // A neutral card has nothing for return to answer: the person has to pick an option first.
  if (key.return) return selected === undefined ? undefined : options[selected]?.choice;
  if (key.ctrl || key.meta) return undefined;
  const numbered = options.find((option) => String(option.index) === input);
  if (numbered !== undefined) return numbered.choice;
  if (input === "a") return "allow_once";
  if (input === "s") return options.some((option) => option.choice === "allow_session") ? "allow_session" : undefined;
  if (input === "d") return "deny";
  return undefined;
}

/**
 * The ask card. A `choice-question` has its own card — its rows, its state and its keys are none
 * of this file's — so that kind is delegated whole; everything else is the framed box below.
 */
export function AskCard(props: AskCardProps): ReactElement {
  const { model } = props;
  if (model.kind === "choice-question") return <ChoiceQuestionCard {...props} model={model} />;
  return <FramedAskCard {...props} model={model} />;
}

/**
 * The framed ask card. It draws exactly the rows `askCardLayout` measured, resolves the ask
 * through the screen's controller, and reports a No so the screen can hint what to type
 * instead.
 */
function FramedAskCard({
  ask,
  model,
  controller,
  width,
  budget,
  theme,
  answer,
  onAnswerChange,
  onDeclined,
  onDismiss,
  active = true,
}: AskCardProps & { readonly model: FramedAskModel }): ReactElement {
  const [nowMs, setNowMs] = useState<number>(() => _askCardDeps.now());
  /**
   * The selection, and the ask it was made for: an approval opens neutral (US-004), and a card
   * handed a replacement request while it stays mounted opens neutral again rather than keeping
   * the pointer the previous ask's person moved.
   */
  const [picked, setPicked] = useState<AskPicked>(() => startingSelection(ask.requestId, model.kind));
  /**
   * The newest selection, ahead of the card's re-render. Two keys in one batch both run before
   * React re-renders, so reading only the drawn state would make the second key discard the
   * first one's move — and a return in that batch would choose an option the card no longer
   * shows. Every handler reads and writes this ref, as `ChatInput` does for its draft.
   */
  const latestSelected = useRef<AskPicked>(picked);
  const options = model.kind === "question" ? [] : model.options;

  /** The option this ask's pointer is on — neutral while it is unmoved, or moved for another ask. */
  const selected = (): AskSelection => selectionFor(latestSelected.current, ask.requestId, model.kind);

  /** Move the pointer, publishing the move for the next render. A clamped move stays put. */
  const moveSelection = (next: AskSelection): void => {
    latestSelected.current = { requestId: ask.requestId, selected: next };
    setPicked(latestSelected.current);
  };

  // The countdown's clock: a `setTimeout` chain, cancelled on unmount and once nothing is
  // left to count. `setInterval` cannot be stopped by the cleanup before its next tick fires.
  useEffect(() => {
    let handle: ReturnType<typeof _askCardDeps.setTimeout> | undefined;
    let live = true;
    const tick = (): void => {
      const now = _askCardDeps.now();
      setNowMs(now);
      if (!live || secondsLeft(ask.expiresAt, now) === 0) return;
      handle = _askCardDeps.setTimeout(tick, COUNTDOWN_TICK_MS);
    };
    if (secondsLeft(ask.expiresAt, _askCardDeps.now()) > 0) handle = _askCardDeps.setTimeout(tick, COUNTDOWN_TICK_MS);
    return () => {
      live = false;
      if (handle !== undefined) _askCardDeps.clearTimeout(handle);
    };
  }, [ask.expiresAt]);

  const choose = (choice: AskChoice): void => {
    resolveAsk({ controller, ask, model, choice });
    if (choice === "deny") onDeclined?.();
  };

  /** Bare arrows move either selectable card; shifted arrows belong to the viewport. */
  const moveFromKey = (key: Key): void => {
    if (key.shift) return;
    if (key.upArrow) moveSelection(steppedSelection(selected(), -1, options.length));
    else if (key.downArrow) moveSelection(steppedSelection(selected(), 1, options.length));
  };

  /** Choice ids never pass through the approval decision shortcuts. */
  const chooseFromKey = (input: string, key: Key): void => {
    if (model.kind !== "choice") return;
    if (key.escape) {
      controller.resolveChoice(ask.requestId, model.fallback);
      return;
    }
    if (key.ctrl || key.meta) return;
    const at = selected();
    const option = key.return
      ? at === undefined
        ? undefined
        : model.options[at]
      : model.options.find((option) => String(option.index) === input);
    if (option) controller.resolveChoice(ask.requestId, option.id);
    else moveFromKey(key);
  };

  useInput(
    (input, key) => {
      if (model.kind === "question") return;
      if (model.kind === "choice") {
        chooseFromKey(input, key);
        return;
      }
      // ink reports a lone escape as `escape` *and* `meta`, so escape is taken first: the
      // ctrl/meta rule below is about letters, which must never answer an approval.
      if (key.escape) {
        choose("deny");
        return;
      }
      const choice = chosenOption(input, key, model.options, selected());
      if (choice !== undefined) {
        choose(choice);
        return;
      }
      moveFromKey(key);
    },
    { isActive: active },
  );

  // What the card draws is the published selection, so a move for another ask never draws.
  const shown = selectionFor(picked, ask.requestId, model.kind);
  const layout = askCardLayout(model, {
    width,
    budget,
    theme,
    answer,
    expiresAt: ask.expiresAt,
    nowMs,
    selected: shown,
  });
  return (
    <Box flexDirection="column">
      {layout.head.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the card's rows are positional and redrawn whole.
        <StyledLineView key={`head-${index}`} line={line} theme={theme} />
      ))}
      {model.kind === "question" ? (
        <ChatInput
          draft={answer}
          onDraftChange={onAnswerChange}
          onSubmit={(text) => controller.answerQuestion(ask.requestId, text)}
          onEscape={onDismiss}
          hint={ANSWER_HINT}
          width={width}
          theme={theme}
          active={active}
          maxRows={layout.inputMaxRows}
        />
      ) : null}
      {layout.middle.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the card's rows are positional and redrawn whole.
        <StyledLineView key={`middle-${index}`} line={line} theme={theme} />
      ))}
      {layout.tail.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the card's rows are positional and redrawn whole.
        <StyledLineView key={`tail-${index}`} line={line} theme={theme} />
      ))}
    </Box>
  );
}
