/**
 * US-003: the choice card's spacing and emphasis — the blank rows it draws, the bold question,
 * and the order in which a short budget withholds those blanks before it cuts a row the person
 * needs.
 *
 * A blank row is a row holding one space span, never an empty `StyledLine`: ink draws no row at
 * all for a line of no spans, so a blank of no spans would be a row the measurement reserved and
 * the screen never drew. Every case here reads the drawn rows through the layout the card itself
 * uses, and the last one mounts the card so the row is on a screen, not only in a measurement.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { AnswerReply, ChoiceQuestion } from "@nathapp/nax-agent";
import { cleanup, render } from "ink-testing-library";
import { createElement } from "react";
import { type ChatPendingAsk, createChatAskController } from "@/chat";
import { AskCard, measureAskCard } from "@/tui/chat/AskCard";
import { type AskCardChoiceQuestion, askCardModel } from "@/tui/chat/ask-card";
import { EMPTY_DRAFT } from "@/tui/chat/ChatInput";
import { type ChoiceState, initialChoiceState } from "@/tui/chat/choice-question";
import { choiceQuestionLayout } from "@/tui/chat/choice-question-layout";
import { displayWidth, plainText, type StyledLine } from "@/tui/chat/styled-line";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";

afterEach(cleanup);

/** Colour off: every row is the plain characters, so a row can be compared whole. */
const THEME: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 0 });
/** Wide enough that no row in these cases wraps. */
const WIDTH = 80;
/** An expiry that does not parse, so the countdown is the one row `expires in 0:00`. */
const EXPIRES_AT = "later";
/** The instant the card's clock is read at. */
const NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");
/** "Unlimited": a budget no card can reach, so nothing is withheld. */
const UNLIMITED = Number.POSITIVE_INFINITY;
/** The pointer row's prefix, and the blank columns that keep the rows in column. */
const POINTER = `${THEME.glyphs.pointer} `;
const BLANK_POINTER = " ".repeat(displayWidth(THEME.glyphs.pointer) + 1);
/** What a blank row reads as: one space, which `trim()` takes to nothing. */
const BLANK = " ";
/** The card's title row, as the plain theme draws it. */
const TITLE = "nax asks";
/** The countdown's label at this expiry. */
const COUNTDOWN = "expires in 0:00";

/**
 * The title row at `width` columns: the card's title, the blank columns that reach across it and
 * the countdown at its right end, where it rides whenever the two fit one row together.
 */
function titleRow(width: number): string {
  return `${TITLE}${" ".repeat(width - TITLE.length - COUNTDOWN.length)}${COUNTDOWN}`;
}

type ChatQuestion = Extract<ChatPendingAsk, { type: "question" }>;

/** One choice question as the shared contract carries it. */
function question(overrides: Partial<ChoiceQuestion> = {}): ChoiceQuestion {
  return {
    header: "Runner",
    question: "Which runner?",
    options: [{ label: "bun" }, { label: "vitest" }],
    multiSelect: false,
    allowOther: true,
    required: true,
    ...overrides,
  };
}

/** Two questions, so the card draws a tab strip above its body. */
const TWO_QUESTIONS: readonly ChoiceQuestion[] = [
  question({ header: "Runner" }),
  question({ header: "Scope", question: "Which scope?", options: [{ label: "unit" }, { label: "e2e" }] }),
];

/** One question ask, as the session raises it: `questions` makes it a choice ask. */
function ask(questions: readonly ChoiceQuestion[], prompt?: string): ChatQuestion {
  return {
    type: "question",
    sessionId: "s1",
    turnId: "t1",
    at: "2026-01-01T00:00:00.000Z",
    metadata: {},
    requestId: "q1",
    text: "the rendered text the card does not draw",
    expiresAt: EXPIRES_AT,
    questions,
    ...(prompt === undefined ? {} : { prompt }),
  };
}

/** The choice-question model the card draws, built the way the screen builds it. */
function model(questions: readonly ChoiceQuestion[], prompt?: string): AskCardChoiceQuestion {
  const built = askCardModel(ask(questions, prompt), { canRemember: false, entries: [] });
  if (built.kind !== "choice-question") throw new Error(`expected a choice-question, got ${built.kind}`);
  return built;
}

/** A card's state on its first tab: nothing chosen, nothing open. */
function stateFor(card: AskCardChoiceQuestion, overrides: Partial<ChoiceState> = {}): ChoiceState {
  return { ...initialChoiceState(card.questions), ...overrides };
}

/** The card's rows at one width and budget, in the plain theme. */
function draw(card: AskCardChoiceQuestion, state: ChoiceState, budget = UNLIMITED, width = WIDTH) {
  return choiceQuestionLayout(card, state, { width, budget, theme: THEME, expiresAt: EXPIRES_AT, nowMs: NOW_MS });
}

/** What the card measures at one width. */
function measure(card: AskCardChoiceQuestion, width = WIDTH) {
  return measureAskCard(card, { width, theme: THEME, answer: EMPTY_DRAFT, expiresAt: EXPIRES_AT, nowMs: NOW_MS });
}

/** Every row the card draws, in the order it draws them. */
function drawnLines(layout: ReturnType<typeof choiceQuestionLayout>): StyledLine[] {
  return [...layout.head, ...layout.middle, ...layout.tail];
}

/** Every row the card draws, as the plain text the screen shows. */
function drawnRows(layout: ReturnType<typeof choiceQuestionLayout>): string[] {
  return drawnLines(layout).map(plainText);
}

/** Whether a drawn row is one of the card's blank rows: a row holding one space span. */
function isBlank(line: StyledLine): boolean {
  return line.length === 1 && line[0]?.text === BLANK;
}

/** Whether a drawn row reads as blank: nothing left once its spaces are trimmed. */
function isBlankText(row: string): boolean {
  return row.trim() === "";
}

/**
 * One single-select question with a one-row prompt, three options without descriptions and
 * `allowOther: false` — the card the minimum's blank accounting is pinned on.
 */
function threeOptionCard(): AskCardChoiceQuestion {
  return model(
    [question({ allowOther: false, options: [{ label: "bun" }, { label: "vitest" }, { label: "node" }] })],
    "pick one",
  );
}

describe("choiceQuestionLayout blank rows", () => {
  test("AC-1: a non-empty prompt draws a blank row directly after the title row", () => {
    const card = model([question()], "pick one");
    const head = draw(card, stateFor(card)).head.map(plainText);
    expect(head[0]).toBe(THEME.glyphs.rule.repeat(WIDTH));
    expect(head[1]).toBe(titleRow(WIDTH));
    expect(head[2]).toBe(BLANK);
    expect(head[3]).toBe("pick one");
  });

  test("AC-2: two questions draw the blank row after the tab strip, none between title and strip", () => {
    const card = model(TWO_QUESTIONS, "pick one");
    const head = draw(card, stateFor(card)).head.map(plainText);
    expect(head[1]).toBe(titleRow(WIDTH));
    // The strip is the very next row: the title is not separated from it by a blank.
    expect(head[2]).toContain("[Runner]");
    expect(head[2]).toContain("Submit");
    expect(head[3]).toBe(BLANK);
  });

  test("AC-3: a non-empty prompt draws a blank row between its last row and the question row", () => {
    const card = model([question()], "context ".repeat(12).trim());
    const head = draw(card, stateFor(card), UNLIMITED, 40).head.map(plainText);
    const at = head.indexOf("Which runner?");
    expect(at).toBeGreaterThan(2);
    // The blank sits between the prompt's last row and the question, not above the prompt.
    expect(head[at - 1]).toBe(BLANK);
    expect(head[at - 2]?.startsWith("context ")).toBe(true);
  });

  test("AC-4: an empty prompt draws the question row directly after the title's blank row", () => {
    const card = model([question()]);
    const head = draw(card, stateFor(card)).head.map(plainText);
    expect(head[1]).toBe(titleRow(WIDTH));
    expect(head[2]).toBe(BLANK);
    expect(head[3]).toBe("Which runner?");
  });

  test("AC-5: the question row is bold, and so is its elided form", () => {
    const card = model([question()]);
    const row = draw(card, stateFor(card)).head.find((line) => plainText(line) === "Which runner?");
    expect(row?.length).toBeGreaterThan(0);
    expect(row?.every((span) => span.bold === true)).toBe(true);

    // Collapsed to one marked row under a short budget, the line keeps its weight.
    const long = model([question({ question: "word ".repeat(40).trim() })]);
    const { minimum } = measure(long, 40);
    const elided = draw(long, stateFor(long), minimum, 40).head.find((line) => {
      const text = plainText(line);
      return text.startsWith("word ") && text.endsWith(THEME.glyphs.ellipsis);
    });
    expect(elided?.length).toBeGreaterThan(0);
    // The theme's ellipsis keeps its own muted mark; the words it cut keep the row's weight.
    const spans = elided ?? [];
    expect(spans.some((span) => span.bold === true)).toBe(true);
    expect(spans.filter((span) => span.text !== THEME.glyphs.ellipsis).every((span) => span.bold === true)).toBe(true);
  });
});

describe("choiceQuestionMeasurement blank rows", () => {
  test("AC-6: desired minus minimum is the three blank rows the card draws", () => {
    const card = threeOptionCard();
    const measurement = measure(card, 100);
    const blanks = drawnRows(draw(card, stateFor(card), UNLIMITED, 100)).filter(isBlankText);
    expect(blanks).toHaveLength(3);
    expect(measurement.desired - measurement.minimum).toBe(blanks.length);
    expect(measurement.minimum).toBeLessThanOrEqual(measurement.desired);
  });

  test("AC-7: at the minimum every option row and the hint are drawn and no blank row is", () => {
    const card = threeOptionCard();
    const { minimum } = measure(card, 100);
    // The budget is the minimum this story defines: `desired` less the card's three blanks.
    expect(measure(card, 100).desired - minimum).toBe(3);
    const fitted = draw(card, stateFor(card), minimum, 100);
    expect(fitted.rows).toBeLessThanOrEqual(minimum);
    expect(fitted.middle.map(plainText)).toEqual([
      `${POINTER}1. bun`,
      `${BLANK_POINTER}2. vitest`,
      `${BLANK_POINTER}3. node`,
    ]);
    expect(fitted.elided).toBe(0);
    const drawn = drawnRows(fitted);
    expect(drawn.filter(isBlankText)).toEqual([]);
    expect(drawn.join("\n")).toContain("enter chooses");
    expect(drawn.at(-1)).toBe(THEME.glyphs.rule.repeat(100));
    // Nothing else is lost either: the row is the whole drawing less its blank rows.
    const full = drawnLines(draw(card, stateFor(card), UNLIMITED, 100));
    expect(drawnLines(fitted)).toEqual(full.filter((line) => !isBlank(line)));
  });

  test("AC-8: one row short of desired withholds only the blank row before the hint", () => {
    const card = threeOptionCard();
    const { desired, minimum } = measure(card, 100);
    expect(desired - minimum).toBe(3);
    const fitted = draw(card, stateFor(card), desired - 1, 100);
    const drawn = drawnRows(fitted);
    expect(fitted.rows).toBeLessThanOrEqual(desired - 1);
    expect(fitted.elided).toBe(0);
    // The hint follows the last option row directly: no blank row above it.
    expect(plainText(fitted.tail[0] ?? [])).toContain("enter chooses");
    // The other two blanks are still there: after the title row and under the prompt.
    expect(drawn.filter(isBlankText)).toHaveLength(2);
    expect(drawn[2]).toBe(BLANK);
    expect(drawn[drawn.indexOf("Which runner?") - 1]).toBe(BLANK);
  });

  test("AC-9: two rows short of desired keeps only the blank row after the title row", () => {
    const card = threeOptionCard();
    const { desired } = measure(card, 100);
    const fitted = draw(card, stateFor(card), desired - 2, 100);
    const drawn = drawnRows(fitted);
    expect(fitted.rows).toBeLessThanOrEqual(desired - 2);
    expect(drawn.filter(isBlankText)).toHaveLength(1);
    expect(drawn[2]).toBe(BLANK);
    // The prompt now sits directly above the question, and the last option above the hint.
    expect(drawn[drawn.indexOf("Which runner?") - 1]).toBe("pick one");
    expect(fitted.middle.map(plainText)).toHaveLength(3);
  });

  test("AC-10: the review step draws the title's blank and the hint's, none between groups", () => {
    const card = model(TWO_QUESTIONS);
    const state = stateFor(card, { review: true, selected: [[0], [0]] });
    const fitted = draw(card, state);
    const drawn = drawnRows(fitted);
    // No tab strip in the review step, so the blank follows the title row directly.
    expect(drawn[1]).toBe(titleRow(WIDTH));
    expect(drawn[2]).toBe(BLANK);
    // The hint is preceded by a blank row.
    expect(plainText(fitted.tail[0] ?? [])).toBe(BLANK);
    expect(plainText(fitted.tail[1] ?? [])).toContain("enter submits");
    // Each question's three rows follow the previous one's directly: no blank between groups.
    const at = drawn.indexOf("Runner");
    expect(at).toBeGreaterThan(2);
    expect(drawn.slice(at, at + 6)).toEqual(["Runner", "Which runner?", "  bun", "Scope", "Which scope?", "  unit"]);
  });
});

describe("choiceQuestionLayout under a short budget", () => {
  test("AC-12: blank rows go before any nonblank row changes, and the elision follows them", () => {
    const card = model(
      [
        question({
          allowOther: true,
          options: [{ label: "bun" }, { label: "vitest" }, { label: "node" }, { label: "deno" }],
        }),
      ],
      "context ".repeat(12).trim(),
    );
    const width = 40;
    const full = drawnLines(draw(card, stateFor(card), UNLIMITED, width));
    const blanks = full.filter(isBlank);
    const nonblank = full.filter((line) => !isBlank(line));
    const { desired } = measure(card, width);
    expect(blanks).toHaveLength(3);
    expect(nonblank.length).toBeGreaterThan(blanks.length);

    // From one row short of desired down to the point where no blank is left, every nonblank
    // row keeps its text, its style, its order and its place: only the blanks go.
    for (let budget = desired - 1; budget >= desired - blanks.length; budget -= 1) {
      const fitted = draw(card, stateFor(card), budget, width);
      const lines = drawnLines(fitted);
      expect(fitted.rows).toBeLessThanOrEqual(budget);
      expect(fitted.elided).toBe(0);
      expect(lines.filter((line) => !isBlank(line))).toEqual(nonblank);
      expect(lines.filter(isBlank)).toHaveLength(blanks.length - (desired - budget));
    }

    // One row below that, the card has nothing optional left to give: the elision rules apply.
    const starving = draw(card, stateFor(card), desired - blanks.length - 1, width);
    expect(starving.rows).toBeLessThanOrEqual(desired - blanks.length - 1);
    expect(drawnLines(starving).filter((line) => !isBlank(line))).not.toEqual(nonblank);
  });
});

describe("AskCard blank rows", () => {
  /** Mount the choice card over a real controller, the way the chat screen does. */
  function mount(event: ChatQuestion): string[] {
    const answer = mock((_id: string, _reply: AnswerReply) => {});
    const controller = createChatAskController({ mode: "guarded", answer });
    controller.handle(event);
    const pending = controller.pending()[0];
    if (pending === undefined) throw new Error("the ask was not queued");
    const view = render(
      createElement(AskCard, {
        ask: pending,
        model: askCardModel(pending, { canRemember: false, entries: [] }),
        controller,
        width: WIDTH,
        budget: 40,
        theme: THEME,
        answer: EMPTY_DRAFT,
        onAnswerChange: () => {},
      }),
    );
    return (view.lastFrame() ?? "").split("\n").map((row) => Bun.stripANSI(row).trimEnd());
  }

  test("AC-11: a mounted choice ask with a prompt draws an empty row under the title row", () => {
    const frame = mount(ask([question()], "pick one"));
    // The title row carries the countdown at its right end, so it is found by its first word.
    const title = frame.findIndex((row) => row.startsWith(TITLE));
    expect(title).toBeGreaterThanOrEqual(0);
    // The row between the title and the first prompt row is empty once trimmed.
    expect(frame[title + 1]?.trim()).toBe("");
    expect(frame[title + 2]?.trim()).toBe("pick one");
  });
});
