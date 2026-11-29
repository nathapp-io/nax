/**
 * US-002: the choice card's tab strip, its review step, its hint and the blank row between the
 * last option and that hint.
 *
 * The rows are built by `choice-question-rows.ts`, which is module-internal to `src/tui/chat/`
 * (no barrel export), so every case here reaches them the way the screen does: through
 * `choiceQuestionLayout`.
 */
import { describe, expect, test } from "bun:test";
import type { ChoiceQuestion } from "@nathapp/nax-agent";
import type { ChatPendingAsk } from "@/chat";
import { type AskCardChoiceQuestion, askCardModel } from "@/tui/chat/ask-card";
import { type ChoiceState, initialChoiceState, reduceChoiceKey } from "@/tui/chat/choice-question";
import {
  type ChoiceQuestionMeasurement,
  choiceQuestionLayout,
  choiceQuestionMeasurement,
} from "@/tui/chat/choice-question-layout";
import { displayWidth, plainText } from "@/tui/chat/styled-line";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";

/** Colour off: every row is the plain characters, so a row can be compared whole. */
const THEME: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 0 });
/** Wide enough that no row in these cases wraps. */
const WIDTH = 160;
/** An expiry that does not parse, so the countdown is the one row `expires in 0:00`. */
const EXPIRES_AT = "later";
/** The instant the card's clock is read at; the model reads none. */
const NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");
/** "Unlimited": a budget no card can reach, so nothing is withheld. */
const UNLIMITED = Number.POSITIVE_INFINITY;
/** An answered tab's mark, and what separates two tabs. */
const CHECK = `${THEME.glyphs.check} `;
const TWO_SPACES = "  ";
/** What separates the parts of the hint row. */
const HINT_SEPARATOR = " · ";
/** The blank row a card draws: one space, because a row of no spans draws nothing at all. */
const BLANK_ROW = " ";
/** The blank columns that keep the rows in column. */
const BLANK_POINTER = " ".repeat(displayWidth(THEME.glyphs.pointer) + 1);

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

/** One question ask, as the session raises it. */
function ask(questions: readonly ChoiceQuestion[]): ChatQuestion {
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
  };
}

/** The choice-question model the card draws, built the way the screen builds it. */
function model(questions: readonly ChoiceQuestion[]): AskCardChoiceQuestion {
  const built = askCardModel(ask(questions), { canRemember: false, entries: [] });
  if (built.kind !== "choice-question") throw new Error(`expected a choice-question, got ${built.kind}`);
  return built;
}

/** A card's state on its first tab: nothing chosen, nothing open. */
function stateFor(card: AskCardChoiceQuestion, overrides: Partial<ChoiceState> = {}): ChoiceState {
  return { ...initialChoiceState(card.questions), ...overrides };
}

/** Every row the card draws, in the order it draws them. */
function rows(layout: ReturnType<typeof choiceQuestionLayout>): string[] {
  return [...layout.head, ...layout.middle, ...layout.tail].map(plainText);
}

/** The card's rows at one width and budget, in the plain theme. */
function draw(card: AskCardChoiceQuestion, state: ChoiceState, budget = UNLIMITED, width = WIDTH) {
  return choiceQuestionLayout(card, state, { width, budget, theme: THEME, expiresAt: EXPIRES_AT, nowMs: NOW_MS });
}

/** What the card measures at one width. */
function measure(card: AskCardChoiceQuestion, width = WIDTH): ChoiceQuestionMeasurement {
  return choiceQuestionMeasurement(card, { width, theme: THEME, expiresAt: EXPIRES_AT, nowMs: NOW_MS });
}

/** The one row of a drawing that carries `marker`. */
function rowWith(drawn: ReturnType<typeof choiceQuestionLayout>, marker: string): string {
  const found = rows(drawn).filter((row) => row.includes(marker));
  expect(found).toHaveLength(1);
  return found[0] ?? "";
}

/** Two questions: enough for a tab strip, and enough for a two-group review. */
function twoQuestions(): readonly ChoiceQuestion[] {
  return [
    question({ header: "Runner" }),
    question({ header: "Scope", question: "Which scope?", options: [{ label: "unit" }, { label: "e2e" }] }),
  ];
}

describe("choiceQuestionLayout tab strip", () => {
  test("AC-1: only the active tab is bracketed", () => {
    const card = model(twoQuestions());
    const strip = rowWith(draw(card, stateFor(card)), "Submit");
    expect(strip).toBe(`[Runner]${TWO_SPACES}Scope${TWO_SPACES}Submit`);
    expect(strip).toContain("[Runner]");
    // The second header carries no brackets of its own.
    expect(strip).not.toContain("[Scope");
  });

  test("AC-2: an answered tab starts with the check glyph and keeps no brackets while it is inactive", () => {
    const card = model(twoQuestions());
    // The first question is answered and the second tab is the one shown.
    const strip = rowWith(draw(card, stateFor(card, { selected: [[0], []], tab: 1 })), "Submit");
    expect(strip).toBe(`${CHECK}Runner${TWO_SPACES}[Scope]${TWO_SPACES}Submit`);
    expect(strip.startsWith(THEME.glyphs.check + " ")).toBe(true);
  });

  test("AC-3: an active answered tab wraps the check and the header in one pair of brackets", () => {
    const card = model(twoQuestions());
    const strip = rowWith(draw(card, stateFor(card, { selected: [[0], []], tab: 0 })), "Submit");
    expect(strip).toBe(`[${CHECK}Runner]${TWO_SPACES}Scope${TWO_SPACES}Submit`);
    expect(strip.startsWith(`[${THEME.glyphs.check} Runner]`)).toBe(true);
  });

  test("AC-4: the strip ends in an unbracketed Submit, two spaces from the tab before it", () => {
    const card = model(twoQuestions());
    const strip = rowWith(draw(card, stateFor(card)), "Submit");
    expect(strip.endsWith("Submit")).toBe(true);
    expect(strip).not.toContain("[Submit]");
    // Splitting on exactly two spaces gives the three tabs and nothing between them.
    expect(strip.split(TWO_SPACES)).toEqual(["[Runner]", "Scope", "Submit"]);
    expect(strip).not.toContain("   ");
  });

  test("AC-18: a header carrying a line break stays on the one strip row, flattened", () => {
    const card = model([question({ header: "Spec\nwriter" }), question({ header: "Scope", question: "Which scope?" })]);
    const drawn = draw(card, stateFor(card));
    const strip = rows(drawn).filter((row) => row.includes("Submit"));
    expect(strip).toHaveLength(1);
    expect(strip[0]).toBe(`[Spec writer]${TWO_SPACES}Scope${TWO_SPACES}Submit`);
    expect(rows(drawn).some((row) => row.includes("\n"))).toBe(false);
  });
});

describe("choiceQuestionLayout review step", () => {
  test("AC-5: each question draws its header, its question text and its indented answer", () => {
    const card = model(twoQuestions());
    const drawn = draw(card, stateFor(card, { review: true, selected: [[1], [0]] }));
    expect(drawn.middle.map(plainText)).toEqual([
      "Runner",
      "Which runner?",
      "  vitest",
      "Scope",
      "Which scope?",
      "  unit",
    ]);
    // The header is bold, the question text muted, and the answer indented by two spaces.
    expect(drawn.middle[0]?.[0]?.bold).toBe(true);
    expect(drawn.middle[1]?.[0]?.color).toBe("muted");
    expect(plainText(drawn.middle[2] ?? []).startsWith("  ")).toBe(true);
  });

  test("AC-6: the answer row carries the labels alone, not the question text", () => {
    const checks = question({
      header: "Checks",
      question: "Which checks?",
      multiSelect: true,
      allowOther: false,
      options: [{ label: "lint" }, { label: "tests" }, { label: "e2e" }],
    });
    const card = model([checks]);
    const drawn = draw(card, stateFor(card, { review: true, selected: [[0, 1]] }));
    expect(plainText(drawn.middle[2] ?? [])).toBe("  lint, tests");
    expect(plainText(drawn.middle[2] ?? [])).not.toContain("Which checks?");
  });

  test("AC-7: an unanswered question's answer row reads (skipped)", () => {
    const optional = question({ header: "Notes", question: "Any notes?", required: false });
    const card = model([optional]);
    const drawn = draw(card, stateFor(card, { review: true }));
    expect(plainText(drawn.middle[2] ?? [])).toBe("  (skipped)");
  });

  test("AC-8: a question text wider than the card is one row, cut and marked", () => {
    const wordy = question({ question: "word ".repeat(20).trim() });
    const card = model([wordy]);
    const drawn = draw(card, stateFor(card, { review: true, selected: [[0]] }), UNLIMITED, 40);
    // Three rows for the one question: the cut text did not become a second row.
    expect(drawn.middle).toHaveLength(3);
    const questionRow = plainText(drawn.middle[1] ?? []);
    expect(displayWidth(questionRow)).toBe(40);
    expect(questionRow.endsWith(THEME.glyphs.ellipsis)).toBe(true);
  });

  test("AC-19: an answer carrying a line break stays on the one answer row", () => {
    const card = model([question({ allowOther: true })]);
    const drawn = draw(card, stateFor(card, { review: true, selected: [[]], other: ["fix\nlater"] }));
    expect(drawn.middle.map(plainText)).toEqual(["Runner", "Which runner?", '  Other: "fix later"']);
    expect(rows(drawn)).toHaveLength(drawn.rows);
  });
});

describe("choiceQuestionLayout hint", () => {
  test("AC-13: a multi-question card names the tab key beside the arrows", () => {
    const card = model(twoQuestions());
    const hint = rowWith(draw(card, stateFor(card)), "enter chooses");
    expect(hint).toContain("tab or left/right for tabs");
  });

  test("AC-14: a single-select hint says how many numbers pick an option", () => {
    const three = question({ allowOther: false, options: [{ label: "bun" }, { label: "vitest" }, { label: "node" }] });
    const card = model([three]);
    const hint = rowWith(draw(card, stateFor(card)), "enter chooses");
    expect(hint.startsWith(`enter chooses${HINT_SEPARATOR}1-3 picks`)).toBe(true);
  });

  test("AC-15: the picks count stops at nine", () => {
    const many = question({
      allowOther: false,
      options: Array.from({ length: 12 }, (_unused, index) => ({ label: `option ${index + 1}` })),
    });
    const card = model([many]);
    const hint = rowWith(draw(card, stateFor(card)), "enter chooses");
    expect(hint).toContain("1-9 picks");
    expect(hint).not.toContain("1-12 picks");
  });

  test("AC-16: a multi-select hint states no picks count", () => {
    const card = model([question({ multiSelect: true })]);
    const hint = rowWith(draw(card, stateFor(card)), "space toggles");
    expect(hint).not.toContain("picks");
  });
});

describe("choiceQuestionMeasurement with an answered tab strip", () => {
  /**
   * Four nine-column headers over described options: at a narrow width the strip already wraps
   * unanswered, and every answered tab adds the theme's check glyph and a space in front of its
   * header — so answering is what makes the strip the tallest the card can draw. The labels and
   * descriptions are short enough to be drawn whole in the ten columns the card gets.
   */
  function wrappingQuestions(
    headers = ["Question1", "Question2", "Question3", "Question4"],
  ): readonly ChoiceQuestion[] {
    return headers.map((header, index) =>
      question({
        header,
        question: `Which option ${index + 1}?`,
        allowOther: false,
        options: [
          { label: "bun", description: "fast" },
          { label: "vet", description: "slow" },
          { label: "nod", description: "slack" },
        ],
      }),
    );
  }

  /** The state a person reaches after answering every question and stepping back to the last tab. */
  function answeredAndRevisited(card: AskCardChoiceQuestion): ChoiceState {
    let state = initialChoiceState(card.questions);
    for (let round = 0; round < card.questions.length; round += 1) {
      // A number key chooses the option and moves on; the last answer opens the review step.
      state = reduceChoiceKey(state, card.questions, { kind: "char", char: "1" }).state;
    }
    expect(state.review).toBe(true);
    // Left returns to the last question; down walks the pointer off the option it chose.
    state = reduceChoiceKey(state, card.questions, { kind: "left" }).state;
    state = reduceChoiceKey(state, card.questions, { kind: "down" }).state;
    return state;
  }

  test("AC-10: the floor reserves the answered strip, so the minimum still draws the cursor's option", () => {
    const card = model(wrappingQuestions());
    // Narrow enough that the strip wraps, and that the check glyphs change how it wraps.
    const width = 10;
    const { minimum } = measure(card, width);
    const state = answeredAndRevisited(card);
    const fitted = draw(card, state, minimum, width);
    const drawn = rows(fitted);
    // Nothing is drawn into a row nobody reserved.
    expect(fitted.rows).toBeLessThanOrEqual(minimum);
    // The option the cursor is on, and the description row under it, are both drawn: the strip
    // grew, and what it grew by was not taken out of the option window.
    const label = drawn.findIndex((row) => row.includes("2. vet"));
    expect(label).toBeGreaterThan(-1);
    expect(drawn[label + 1]).toContain("slow");
    expect(drawn[label + 1]).not.toMatch(/^\s*\d\. /);
    // The hint and the countdown are still there, on rows of their own.
    expect(drawn.some((row) => row.includes("enter"))).toBe(true);
    expect(drawn.some((row) => row.includes("expires"))).toBe(true);
  });

  test("desired covers an unanswered strip with a header truncated at a space", () => {
    // `Use local cache only` is truncated to 16 characters by the question parser.
    const headers = ["DDDDDDDDD", "Use local cache ", "FFFFFFFFFFFFFFFF"];
    const card = model(wrappingQuestions(headers));
    const width = 25;
    const full = draw(card, stateFor(card, { tab: 2 }), UNLIMITED, width);
    expect(measure(card, width).desired).toBeGreaterThanOrEqual(full.rows);
  });

  test("AC-20: desired is at least the drawing an answered tab strip produces", () => {
    const card = model(wrappingQuestions());
    const width = 10;
    const state = answeredAndRevisited(card);
    // The largest drawing the card can produce: this answered state, at no budget at all.
    const full = draw(card, state, UNLIMITED, width);
    expect(measure(card, width).desired).toBeGreaterThanOrEqual(full.rows);
  });
});

describe("choiceQuestionMeasurement with a partly answered tab strip", () => {
  /**
   * Four headers of different widths over three described options each. The check glyph an
   * answered tab carries is two columns wide, and where those two columns land decides where the
   * strip's wrap breaks: once the strip wraps, a partly answered strip can be a row taller than
   * the all-answered one, so answering every question is not the tallest the strip can be drawn.
   */
  function unevenQuestions(): readonly ChoiceQuestion[] {
    return ["A", "BBBBBBBBBB", "CC", "D"].map((header, index) =>
      question({
        header,
        question: `Which option ${index + 1}?`,
        allowOther: false,
        options: [
          { label: "bun", description: "fast" },
          { label: "vet", description: "slow" },
          { label: "nod", description: "slack" },
        ],
      }),
    );
  }

  /** The card drawn with the questions `mask` names answered, showing the tab at `tab`. */
  function answeredState(card: AskCardChoiceQuestion, mask: number, tab: number): ChoiceState {
    return {
      ...initialChoiceState(card.questions),
      tab,
      selected: card.questions.map((_question, index) => (((mask >> index) & 1) === 1 ? [0] : [])),
    };
  }

  /** The tallest unlimited drawing of every answered combination and tab the card can be in. */
  function tallestDrawing(card: AskCardChoiceQuestion, width: number): number {
    let tallest = 0;
    for (let mask = 0; mask < 1 << card.questions.length; mask += 1) {
      for (let tab = 0; tab < card.questions.length; tab += 1) {
        tallest = Math.max(tallest, draw(card, answeredState(card, mask, tab), UNLIMITED, width).rows);
      }
    }
    return tallest;
  }

  test("AC-10: desired is the tallest drawing over every combination of answered questions", () => {
    const card = model(unevenQuestions());
    const width = 10;
    // Five strip rows exist at width 10 — the two last questions answered, the second tab
    // shown — against four for both the untouched strip and the all-answered one.
    const mixed = draw(card, answeredState(card, 0b1100, 1), UNLIMITED, width).rows;
    const untouched = Math.max(
      ...card.questions.map((_unused, tab) => draw(card, answeredState(card, 0, tab), UNLIMITED, width).rows),
    );
    const all = Math.max(
      ...card.questions.map((_unused, tab) => draw(card, answeredState(card, 0b1111, tab), UNLIMITED, width).rows),
    );
    expect(mixed).toBeGreaterThan(Math.max(untouched, all));
    expect(measure(card, width).desired).toBe(tallestDrawing(card, width));
  });

  test("AC-10: at the measured minimum the mixed strip still leaves the cursor's option drawn", () => {
    const card = model(unevenQuestions());
    const width = 10;
    // The state the finding names: the last two questions answered, the second tab shown.
    const state = answeredState(card, 0b1100, 1);
    const full = draw(card, state, UNLIMITED, width);
    const { minimum, desired } = measure(card, width);
    expect(desired).toBeGreaterThanOrEqual(full.rows);
    const fitted = draw(card, state, minimum, width);
    const drawn = rows(fitted);
    // Nothing is drawn into a row nobody reserved.
    expect(fitted.rows).toBeLessThanOrEqual(minimum);
    // The strip took the rows it drew from the body only if they were not reserved: the cursor's
    // option row and the description row under it are both still on screen.
    const label = drawn.findIndex((row) => row.includes("1. bun"));
    expect(label).toBeGreaterThan(-1);
    expect(drawn[label + 1]).toContain("fast");
    expect(drawn[label + 1]).not.toMatch(/^\s*\d\. /);
    // The hint and the countdown are still there, on rows of their own.
    expect(drawn.some((row) => row.includes("enter"))).toBe(true);
    expect(drawn.some((row) => row.includes("expires"))).toBe(true);
  });
});

describe("choiceQuestionLayout blank row before the hint", () => {
  test("AC-17: a blank row separates the Other... row from the first hint row", () => {
    const card = model([question({ allowOther: true })]);
    const drawn = rows(draw(card, stateFor(card)));
    const other = drawn.indexOf(`${BLANK_POINTER}Other...`);
    expect(other).toBeGreaterThan(-1);
    expect(drawn[other + 1]).toBe(BLANK_ROW);
    expect(drawn[other + 2]).toContain("enter chooses");
  });

  test("AC-17: without an Other... row the blank follows the last option", () => {
    const card = model([question({ allowOther: false })]);
    const drawn = rows(draw(card, stateFor(card)));
    const last = drawn.indexOf(`${BLANK_POINTER}2. vitest`);
    expect(last).toBeGreaterThan(-1);
    expect(drawn[last + 1]).toBe(BLANK_ROW);
    expect(drawn[last + 2]).toContain("enter chooses");
    // The blank row is a row with a space in it, not an empty line ink would not draw.
    expect(drawn).toHaveLength(draw(card, stateFor(card)).rows);
  });

  test("AC-17: the blank is a row carrying one space, counted as a row", () => {
    const card = model([question({ allowOther: true })]);
    const drawn = draw(card, stateFor(card));
    // A row of no spans draws nothing at all, so the blank carries one space and is a row the
    // layout counts: the drawing is as many rows as it says it is.
    const blanks = [...drawn.middle, ...drawn.tail].map(plainText).filter((row) => row === BLANK_ROW);
    expect(blanks).toHaveLength(1);
    expect(rows(drawn)).toHaveLength(drawn.rows);
  });
});
