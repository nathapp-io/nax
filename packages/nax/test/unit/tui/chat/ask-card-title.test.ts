/**
 * US-004: the countdown on the title row.
 *
 * Every ask card draws `expires in m:ss` at the right end of its title row when the title fits
 * one row and the title, two blank columns and the label fit the card's width; otherwise the
 * countdown keeps the row of its own it has always drawn. `ask-card-title.ts` owns that
 * decision, and these cases drive it the way the cards do — through `askCardLayout` for the
 * framed cards and `choiceQuestionLayout` for the choice card — plus a few direct calls for
 * the boundary the label's own width decides.
 */
import { describe, expect, test } from "bun:test";
import type { ChoiceQuestion } from "@nathapp/nax-agent";
import type { ChatApproval, ChatPendingAsk, HostChoiceAsk } from "@/chat";
import { askCardLayout } from "@/tui/chat/AskCard";
import { type AskCardChoiceQuestion, askCardModel } from "@/tui/chat/ask-card";
import { askCardTitle } from "@/tui/chat/ask-card-title";
import { EMPTY_DRAFT } from "@/tui/chat/ChatInput";
import { initialChoiceState } from "@/tui/chat/choice-question";
import { choiceQuestionLayout } from "@/tui/chat/choice-question-layout";
import { countdownRows } from "@/tui/chat/countdown";
import { type LayoutContext, styled } from "@/tui/chat/layout-lines";
import { displayWidth, plainText, type StyledLine } from "@/tui/chat/styled-line";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";

/** Colour off: every row is the plain characters, so a row can be compared whole. */
const THEME: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 0 });
/** Wide enough that a title and its countdown fit one row with room to spare. */
const WIDTH = 80;
/** The instant every case reads the clock at; the countdown is a function of it. */
const NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");
/** 9:59 left, so the label is `expires in 9:59` — fifteen columns. */
const EXPIRES_AT = new Date(NOW_MS + 599_000).toISOString();
/** The label those fifteen columns read as. */
const LABEL = "expires in 9:59";
/** More rows than any card here needs, so nothing is withheld. */
const BUDGET = 40;
/** A blank run of `columns` columns: what fills the space between a title and its countdown. */
const blanks = (columns: number): string => " ".repeat(columns);

type ChatQuestion = Extract<ChatPendingAsk, { type: "question" }>;

/** The layout context a card draws at, as `layout-lines` carries it. */
function contextAt(width: number): LayoutContext {
  return { width, theme: THEME, expanded: false };
}

/** One approval as the session raises it: a Bash ask that wants to run the tests. */
function approval(overrides: Partial<ChatApproval> = {}): ChatApproval {
  return {
    type: "approval_requested",
    sessionId: "s1",
    turnId: "t1",
    at: "2026-01-01T00:00:00.000Z",
    metadata: {},
    requestId: "ask-1",
    tool: "Bash",
    command: "npm test",
    summary: "Run the tests",
    reason: "nax needs to run the tests",
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

/** One free-text question as the session raises it. */
function question(overrides: Partial<ChatQuestion> = {}): ChatQuestion {
  return {
    type: "question",
    sessionId: "s1",
    turnId: "t1",
    at: "2026-01-01T00:00:00.000Z",
    metadata: {},
    requestId: "q1",
    text: "which package?",
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

/** One host choice ask: the card that resolves a controller choice by its id. */
function choiceAsk(overrides: Partial<HostChoiceAsk> = {}): HostChoiceAsk {
  return {
    type: "host_choice",
    requestId: "choice-1",
    at: "2026-01-01T00:00:00.000Z",
    expiresAt: EXPIRES_AT,
    tool: "nax-close",
    summary: "Quit?",
    reason: "Tasks are running",
    fallback: "stay",
    choices: [
      { id: "stop", label: "Quit and stop them" },
      { id: "stay", label: "Stay and keep working" },
    ],
    ...overrides,
  };
}

/** One choice question as the shared contract carries it. */
function choiceQuestion(overrides: Partial<ChoiceQuestion> = {}): ChoiceQuestion {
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

/** The choice-question model the card draws, built the way the screen builds it. */
function choiceModel(questions: readonly ChoiceQuestion[]): AskCardChoiceQuestion {
  const built = askCardModel(question({ questions }), { canRemember: false, entries: [] });
  if (built.kind !== "choice-question") throw new Error(`expected a choice-question, got ${built.kind}`);
  return built;
}

/** The card's model, built the way the screen builds it. */
function modelOf(ask: ChatPendingAsk) {
  return askCardModel(ask, { canRemember: true, entries: [] });
}

/** One framed card's rows at `width`, read at the fixture's clock. */
function layoutOf(ask: ChatPendingAsk, width: number) {
  return askCardLayout(modelOf(ask), {
    width,
    budget: BUDGET,
    theme: THEME,
    answer: EMPTY_DRAFT,
    expiresAt: ask.expiresAt,
    nowMs: NOW_MS,
  });
}

/** Every row a framed layout draws, in the order the card draws them. */
function rowsOf(layout: ReturnType<typeof askCardLayout>): StyledLine[] {
  return [...layout.head, ...layout.middle, ...layout.tail];
}

/** The row that holds the card's title: the frame's top rule is the row above it. */
function titleRow(layout: ReturnType<typeof askCardLayout>): StyledLine {
  return layout.head[1] ?? [];
}

/** The rows that carry the countdown label, anywhere on the card. */
function rowsWithLabel(layout: ReturnType<typeof askCardLayout>): string[] {
  return rowsOf(layout)
    .map(plainText)
    .filter((row) => row.includes(LABEL));
}

describe("askCardLayout countdown on the title row", () => {
  test("AC-1: a Bash approval draws the title, blank columns, then the label ending at column 80", () => {
    const layout = layoutOf(approval(), WIDTH);
    const title = plainText(titleRow(layout));
    // The title, the blank columns that fill the space, and the label hard against column 80.
    expect(title).toBe(`Bash command${blanks(WIDTH - "Bash command".length - LABEL.length)}${LABEL}`);
    expect(displayWidth(title)).toBe(WIDTH);
    // And it is the only row the label is on: no countdown row survives beside it.
    expect(rowsWithLabel(layout)).toEqual([title]);
  });

  test("AC-2: a width that cannot hold the title, two spaces and the label keeps the countdown's own row", () => {
    // 12 + 2 + 15 = 29 columns, so 24 leaves the label nowhere to go.
    const layout = layoutOf(approval(), 24);
    expect(plainText(titleRow(layout))).toBe("Bash command");
    expect(layout.tail.map(plainText)).toContain(LABEL);
    expect(layout.head.map(plainText).join("\n")).not.toContain("expires in");
  });

  test("AC-3: a host choice ask draws the countdown at the right end of its title row", () => {
    const layout = layoutOf(choiceAsk(), WIDTH);
    const title = plainText(titleRow(layout));
    // US-005 titles the host's own choice: the row carries that title, not the tool id.
    const drawn = "Quit nax chat";
    expect(title).toBe(`${drawn}${blanks(WIDTH - drawn.length - LABEL.length)}${LABEL}`);
    expect(displayWidth(title)).toBe(WIDTH);
    expect(rowsWithLabel(layout)).toEqual([title]);
  });

  test("AC-4: a free-text question draws the countdown at the right end of the nax asks title row", () => {
    const layout = layoutOf(question(), WIDTH);
    const title = plainText(titleRow(layout));
    expect(title).toBe(`nax asks${blanks(WIDTH - "nax asks".length - LABEL.length)}${LABEL}`);
    expect(displayWidth(title)).toBe(WIDTH);
    // The card's tail is the answer box's own: the countdown has no row left to occupy.
    expect(layout.tail).toEqual([]);
    expect(rowsWithLabel(layout)).toEqual([title]);
  });

  test("AC-6: inside the last minute the title row's countdown is the warning style the row uses today", () => {
    const expiresAt = new Date(NOW_MS + 48_000).toISOString();
    const layout = layoutOf(approval({ expiresAt }), WIDTH);
    const spans = titleRow(layout);
    // The countdown's own row, drawn the way the card has always drawn it.
    const ownRow = countdownRows(expiresAt, NOW_MS, contextAt(WIDTH));
    expect(spanAt(spans, -1)).toEqual(ownRow[0]?.[0] ?? []);
    expect(spanAt(spans, -1)).toEqual({ text: "expires in 0:48", color: "warning" });
  });

  test("AC-7: a subagent approval draws the title, the tag, blank columns, then the label at column 80", () => {
    const layout = layoutOf(approval({ reason: "[agent explore] nax needs to run the tests" }), WIDTH);
    const title = plainText(titleRow(layout));
    const drawn = `Bash command [agent explore]`;
    expect(title).toBe(`${drawn}${blanks(WIDTH - drawn.length - LABEL.length)}${LABEL}`);
    expect(displayWidth(title)).toBe(WIDTH);
    // The tag keeps the muted style it has always carried.
    expect(spanAt(titleRow(layout), 1)).toEqual({ text: " [agent explore]", color: "muted" });
    expect(rowsWithLabel(layout)).toEqual([title]);
  });

  test("AC-8: a title, tag and label too wide for one row keep the countdown's own row", () => {
    // `Bash command [agent explore]` is 28 columns, and 28 + 2 + 15 is past this width.
    const layout = layoutOf(approval({ reason: "[agent explore] nax needs to run the tests" }), 40);
    expect(plainText(titleRow(layout))).toBe("Bash command [agent explore]");
    expect(layout.tail.map(plainText)).toContain(LABEL);
    expect(plainText(titleRow(layout))).not.toContain("expires in");
  });
});

describe("choiceQuestionLayout countdown on the title row", () => {
  test("AC-5: the choice card draws the countdown on its title row and no separate countdown row", () => {
    const card = choiceModel([choiceQuestion()]);
    const layout = choiceQuestionLayout(card, initialChoiceState(card.questions), {
      width: WIDTH,
      budget: BUDGET,
      theme: THEME,
      expiresAt: EXPIRES_AT,
      nowMs: NOW_MS,
    });
    const title = plainText(layout.head[1] ?? []);
    expect(title).toBe(`nax asks${blanks(WIDTH - "nax asks".length - LABEL.length)}${LABEL}`);
    expect(displayWidth(title)).toBe(WIDTH);
    const rows = [...layout.head, ...layout.middle, ...layout.tail].map(plainText);
    expect(rows.filter((row) => row.includes(LABEL))).toEqual([title]);
    // The tail closes on the frame's bottom rule, with no countdown row above it.
    expect(layout.tail.map(plainText).at(-1)).toBe(THEME.glyphs.rule.repeat(WIDTH));
    expect(layout.tail.map(plainText).at(-2)).toContain("enter");
  });
});

describe("askCardTitle", () => {
  /** The title's spans as a card draws them: one bold word. */
  const TITLE = [styled("Bash command", { bold: true })];

  /** The title row drawn at `width`, read at the fixture's clock. */
  function title(width: number, spans: readonly ReturnType<typeof styled>[] = TITLE) {
    return askCardTitle(spans, { expiresAt: EXPIRES_AT, nowMs: NOW_MS, context: contextAt(width) });
  }

  test("two blank columns is the narrowest gap the label joins a title on", () => {
    const exact = title("Bash command".length + 2 + LABEL.length);
    expect(plainText(exact.title[0] ?? [])).toBe(`Bash command  ${LABEL}`);
    expect(exact.countdown).toEqual([]);
    // One column narrower and the countdown goes back to its own rows.
    const short = title("Bash command".length + 1 + LABEL.length);
    expect(plainText(short.title[0] ?? [])).toBe("Bash command");
    expect(short.countdown.map(plainText)).toEqual([LABEL]);
  });

  test("a title that wraps keeps every row it drew and leaves the countdown its own", () => {
    const wrapped = title(10, [styled("Bash command and more", { bold: true })]);
    expect(wrapped.title.length).toBeGreaterThan(1);
    expect(wrapped.title.map(plainText).join(" ")).toBe("Bash command and more");
    expect(wrapped.countdown.map(plainText)).toEqual(["expires in", "9:59"]);
  });

  test("the joined row ends exactly at the card's width", () => {
    const joined = title(WIDTH);
    expect(displayWidth(plainText(joined.title[0] ?? []))).toBe(WIDTH);
    expect(joined.countdown).toEqual([]);
  });
});

/** One span of a row, `at` counting from the end when it is negative. */
function spanAt(spans: StyledLine, at: number): StyledLine[number] | undefined {
  return at < 0 ? spans[spans.length + at] : spans[at];
}
