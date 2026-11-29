/**
 * US-001: the choice card's option rows, its item-aware option window, and the floor that
 * reserves the tallest option item.
 *
 * The rows are built by `choice-question-rows.ts` and windowed by
 * `choice-question-window.ts`. Neither is exported from a barrel — both are module-internal to
 * `src/tui/chat/` — so every case here reaches them the way the screen does: through
 * `choiceQuestionLayout` and `choiceQuestionMeasurement`.
 */
import { describe, expect, test } from "bun:test";
import type { ChoiceQuestion } from "@nathapp/nax-agent";
import type { ChatPendingAsk } from "@/chat";
import { type AskCardChoiceQuestion, askCardModel } from "@/tui/chat/ask-card";
import { type ChoiceState, initialChoiceState } from "@/tui/chat/choice-question";
import {
  type ChoiceQuestionMeasurement,
  choiceQuestionLayout,
  choiceQuestionMeasurement,
} from "@/tui/chat/choice-question-layout";
import { displayWidth, plainText, type StyledLine } from "@/tui/chat/styled-line";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";

/** Colour off: every row is the plain characters, so a row can be compared whole. */
const THEME: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 0 });
/** Wide enough that no row in these cases wraps. */
const WIDTH = 80;
/** An expiry that does not parse, so the countdown is the one row `expires in 0:00`. */
const EXPIRES_AT = "later";
/** The instant the card's clock is read at; the model reads none. */
const NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");
/** "Unlimited": a budget no card can reach, so nothing is withheld. */
const UNLIMITED = Number.POSITIVE_INFINITY;
/** The pointer row's prefix, and the blank columns that keep an option's numbers in column. */
const POINTER = `${THEME.glyphs.pointer} `;
const BLANK_POINTER = " ".repeat(displayWidth(THEME.glyphs.pointer) + 1);
/** A label row ends with its own `N. label`; a description row never does. */
const LABEL_ROW = /\. option \d+$/;
/** What a description row's text starts with: an option's own words, not its number. */
const DESCRIPTION_MARK = "about ";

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

/** Twelve options that each draw two rows: rows and options cannot be confused. */
const MANY_DESCRIBED: readonly ChoiceQuestion[] = [
  question({
    allowOther: false,
    options: Array.from({ length: 12 }, (_unused, index) => ({
      label: `option ${index + 1}`,
      description: `${DESCRIPTION_MARK}${index + 1}`,
    })),
  }),
];

/** Three options with no description, and the same three with one. */
const PLAIN_OPTIONS = [{ label: "one" }, { label: "two" }, { label: "three" }];
const DESCRIBED_OPTIONS = PLAIN_OPTIONS.map((option) => ({ ...option, description: `the ${option.label}` }));

/** Whether a drawn row is one of the window's markers rather than an option's row. */
function isMarker(row: string): boolean {
  return row.includes("more above") || row.includes("more below");
}

describe("choice card option rows", () => {
  test("AC-1: a single-select option draws the pointer and no box", () => {
    const card = model([question({ allowOther: false })]);
    const drawn = rows(draw(card, stateFor(card)));
    expect(drawn).toContain(`${POINTER}1. bun`);
    expect(drawn).toContain(`${BLANK_POINTER}2. vitest`);
    expect(drawn.join("\n")).not.toContain("( )");
    expect(drawn.join("\n")).not.toContain("(*)");
  });

  test("AC-2: a chosen single-select option ends with a space and the check glyph", () => {
    const card = model([question({ allowOther: false })]);
    const drawn = rows(draw(card, stateFor(card, { selected: [[1]] })));
    const chosen = drawn.find((row) => row.includes("2. vitest"));
    expect(chosen).toBe(`${BLANK_POINTER}2. vitest ${THEME.glyphs.check}`);
    expect(chosen?.endsWith(` ${THEME.glyphs.check}`)).toBe(true);
    // The row the pointer is on is unchanged: choosing is not the cursor.
    expect(drawn).toContain(`${POINTER}1. bun`);
  });

  test("F2: a chosen option keeps its check glyph when its label is cut to the width", () => {
    const card = model([question({ allowOther: false, options: [{ label: "y".repeat(60) }, { label: "vitest" }] })]);
    const drawn = draw(card, stateFor(card, { selected: [[0]], cursor: 0 }), UNLIMITED, 20);
    const row = drawn.middle.map(plainText)[0] ?? "";
    // The row is cut to the card and marked: the check is bought out of the label's columns,
    // not dropped with the text past them.
    expect(displayWidth(row)).toBeLessThanOrEqual(20);
    expect(row).toContain(THEME.glyphs.ellipsis);
    expect(row.endsWith(` ${THEME.glyphs.check}`)).toBe(true);
  });

  test("AC-3: a multi-select draws [x] on a chosen option and [ ] on the other", () => {
    const card = model([question({ multiSelect: true, allowOther: false })]);
    const drawn = rows(draw(card, stateFor(card, { selected: [[0]], cursor: 1 })));
    expect(drawn).toContain(`${BLANK_POINTER}[x] 1. bun`);
    expect(drawn).toContain(`${POINTER}[ ] 2. vitest`);
  });

  test("AC-14: a label carrying a line break is drawn as one flattened row", () => {
    const card = model([question({ allowOther: false, options: [{ label: "bun\nextra row" }, { label: "vitest" }] })]);
    const drawn = draw(card, stateFor(card));
    expect(drawn.middle.map(plainText)).toEqual([`${POINTER}1. bun extra row`, `${BLANK_POINTER}2. vitest`]);
  });
});

describe("choice card option description rows", () => {
  /** One described option above one plain one: the label rows are otherwise identical. */
  function described(description: string): AskCardChoiceQuestion {
    return model([question({ allowOther: false, options: [{ label: "merge", description }, { label: "rebase" }] })]);
  }

  test("AC-4: a description is its own muted row under its label", () => {
    const card = described("Squash-merge with --admin");
    const drawn = draw(card, stateFor(card));
    expect(drawn.middle.map(plainText)).toEqual([
      `${POINTER}1. merge`,
      `${BLANK_POINTER}Squash-merge with --admin`,
      `${BLANK_POINTER}2. rebase`,
    ]);
    // The description's own span carries the muted style; the indent before it does not.
    expect(drawn.middle[1]?.find((span) => span.text === "Squash-merge with --admin")?.color).toBe("muted");
  });

  test("AC-5: a description wider than the card is cut to the width and marked", () => {
    const card = described("x".repeat(200));
    const drawn = draw(card, stateFor(card), UNLIMITED, 40);
    const row = drawn.middle.map(plainText)[1] ?? "";
    expect(displayWidth(row)).toBe(40);
    expect(row.endsWith(THEME.glyphs.ellipsis)).toBe(true);
  });

  test("AC-6: a description carrying a line break is drawn as one flattened row", () => {
    const card = described("fast\nruntime");
    expect(draw(card, stateFor(card)).middle.map(plainText)).toEqual([
      `${POINTER}1. merge`,
      `${BLANK_POINTER}fast runtime`,
      `${BLANK_POINTER}2. rebase`,
    ]);
  });

  test("AC-13: a whitespace-only description draws no second row", () => {
    const blank = model([
      question({ allowOther: false, options: [{ label: "bun", description: "   " }, { label: "vitest" }] }),
    ]);
    const drawn = draw(blank, stateFor(blank)).middle.map(plainText);
    expect(drawn).toEqual([`${POINTER}1. bun`, `${BLANK_POINTER}2. vitest`]);
    // The guard is what keeps the row off the card, not a shorter row: a description with
    // words in it does draw its second row on the very same option shape.
    const words = model([
      question({ allowOther: false, options: [{ label: "bun", description: "fast" }, { label: "vitest" }] }),
    ]);
    expect(draw(words, stateFor(words)).middle.map(plainText)).toEqual([
      `${POINTER}1. bun`,
      `${BLANK_POINTER}fast`,
      `${BLANK_POINTER}2. vitest`,
    ]);
  });
});

describe("choice card option window", () => {
  test("AC-7: no window edge shows a description row without its label row above it", () => {
    const card = model(MANY_DESCRIBED);
    const full = draw(card, stateFor(card));
    const { minimum } = measure(card);
    expect(minimum).toBeLessThan(full.rows);
    // From one row of list budget — below the minimum, where the card is starved — upwards.
    const starved = full.head.length + full.tail.length + 1;
    expect(starved).toBeLessThan(minimum);
    let drawn = 0;
    for (let budget = starved; budget <= full.rows; budget += 1) {
      for (const cursor of [0, 4, 11]) {
        const middle = draw(card, stateFor(card, { cursor }), budget).middle.map(plainText);
        // The options the window kept, with its `(n more ...)` rows taken off: its own edges.
        const kept = middle.filter((row) => !isMarker(row));
        // A budget too small for one whole item draws no option at all.
        if (kept.length === 0) continue;
        drawn += 1;
        // The window never opens on a description: its first option row is a label row.
        expect(kept[0]).not.toContain(DESCRIPTION_MARK);
        expect(kept[0]).toMatch(LABEL_ROW);
        // Nor does it split an option inside itself.
        for (const [index, row] of kept.entries()) {
          if (!row.includes(DESCRIPTION_MARK)) continue;
          expect(index).toBeGreaterThan(0);
          expect(kept[index - 1]).toMatch(LABEL_ROW);
        }
      }
    }
    // The rule was exercised, not skipped through.
    expect(drawn).toBeGreaterThan(0);
  });

  test("AC-8: no window edge ends on a label row whose description is withheld", () => {
    const card = model(MANY_DESCRIBED);
    const full = draw(card, stateFor(card));
    const { minimum } = measure(card);
    const options = MANY_DESCRIBED[0].options.length;
    // From one row of list budget — below the minimum, where the card is starved — upwards.
    const starved = full.head.length + full.tail.length + 1;
    expect(starved).toBeLessThan(minimum);
    let windowed = 0;
    for (let budget = starved; budget <= full.rows; budget += 1) {
      for (const cursor of [0, 4, 11]) {
        const middle = draw(card, stateFor(card, { cursor }), budget).middle.map(plainText);
        // The options the window kept, with its `(n more ...)` rows taken off: its own edges.
        const kept = middle.filter((row) => !isMarker(row));
        // A budget too small for one whole item draws no option at all — never half of one.
        expect(kept.length % 2).toBe(0);
        if (kept.length === 0) continue;
        const last = kept.at(-1) ?? "";
        if (kept.length < options * 2) windowed += 1;
        // The last option it drew is whole: its description row, never a bare label.
        expect(last).toContain(DESCRIPTION_MARK);
        expect(last).not.toMatch(LABEL_ROW);
      }
    }
    // The window really did withhold options, so the rule above is not vacuous.
    expect(windowed).toBeGreaterThan(0);
  });

  test("F1: a budget too small for one whole item draws none of it, never half", () => {
    const card = model([question({ allowOther: false, options: DESCRIBED_OPTIONS })]);
    const full = draw(card, stateFor(card));
    // The rows the option window's budget does not share: the head and the tail without their
    // blank rows — a blank is optional, given up whenever the window needs the row, so counting
    // one here would be counting a row the window already has.
    const blank = (row: StyledLine): boolean => plainText(row).trim() === "";
    const fixed = full.head.filter((row) => !blank(row)).length + full.tail.filter((row) => !blank(row)).length;
    // `head` already carries the question row, so one more row is all the list is given: a
    // two-row option item cannot fit in it at all.
    const oneRow = draw(card, stateFor(card, { cursor: 1 }), fixed + 1);
    expect(oneRow.middle).toEqual([]);
    expect(oneRow.elided).toBe(DESCRIBED_OPTIONS.length);
    // One row more fits the item itself — its marker rows are what is given up — and it is
    // drawn whole, label row and description row together.
    const itemOnly = draw(card, stateFor(card, { cursor: 1 }), fixed + 2);
    expect(itemOnly.middle.map(plainText)).toEqual([`${POINTER}2. two`, `${BLANK_POINTER}the two`]);
    // The floor is what those budgets are below: at `minimum` the item keeps its markers too.
    expect(draw(card, stateFor(card, { cursor: 1 }), measure(card).minimum).middle.map(plainText)).toContain(
      `${POINTER}2. two`,
    );
  });

  test("AC-9: the more-below marker counts withheld options, not withheld rows", () => {
    const card = model(MANY_DESCRIBED);
    const options = MANY_DESCRIBED[0].options.length;
    const middle = draw(card, stateFor(card, { cursor: 0 }), measure(card).minimum + 2).middle.map(plainText);
    const drawnLabels = middle.filter((row) => LABEL_ROW.test(row)).length;
    const withheld = options - drawnLabels;
    const withheldRows = options * 2 - drawnLabels * 2;
    expect(withheld).toBeGreaterThan(0);
    // Every option is a label row and a description row, so the rows withheld are twice the
    // options: the marker must name the options.
    expect(withheldRows).toBe(withheld * 2);
    expect(middle.find((row) => row.includes("more below"))).toBe(`(${withheld} more below)`);
  });
});

describe("choice card measurement of described options", () => {
  test("AC-11: each description row counts towards the rows the card wants", () => {
    const plain = model([question({ allowOther: false, options: PLAIN_OPTIONS })]);
    const described = model([question({ allowOther: false, options: DESCRIBED_OPTIONS })]);
    expect(measure(described).desired - measure(plain).desired).toBe(DESCRIBED_OPTIONS.length);
  });

  test("AC-10: at the minimum the cursor option is drawn with its description", () => {
    const card = model([question({ allowOther: false, options: DESCRIBED_OPTIONS })]);
    const { minimum } = measure(card);
    // An interior cursor: the window has to name the options it withheld either side too, so
    // the floor is what reserves the item, not the marker rows squeezing it in.
    const fitted = draw(card, stateFor(card, { cursor: 1 }), minimum);
    const drawn = rows(fitted);
    expect(fitted.rows).toBeLessThanOrEqual(minimum);
    expect(fitted.middle.map(plainText)).toEqual([
      "(1 more above)",
      `${POINTER}2. two`,
      `${BLANK_POINTER}the two`,
      "(1 more below)",
    ]);
    // The label row and its description, the hint and the countdown: none of them is what paid
    // for the description.
    const label = drawn.indexOf(`${POINTER}2. two`);
    expect(label).toBeGreaterThanOrEqual(0);
    expect(drawn[label + 1]).toBe(`${BLANK_POINTER}the two`);
    expect(drawn.join("\n")).toContain("enter chooses");
    expect(drawn.join("\n")).toContain("expires in");
  });
});
