/**
 * US-004, drawn: the free-text card's rules.
 *
 * The free-text question card no longer draws a bottom rule of its own — the answer box's
 * bottom rule closes it — and with the countdown on the title row its rows read: top rule,
 * title row, the question text, the answer box. When the countdown cannot join the title row
 * its rows sit between the question text and the box, so the box still closes the card.
 *
 * These cases mount the card rather than laying it out: the question is whether the rows ink
 * draws are the rows the card measured, and a rule row is only a rule row once it is on
 * screen.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { SessionEvent } from "@nathapp/nax-agent";
import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { act, type ReactElement } from "react";
import { createChatAskController } from "@/chat";
import { _askCardDeps, AskCard } from "@/tui/chat/AskCard";
import { askCardModel } from "@/tui/chat/ask-card";
import { EMPTY_DRAFT } from "@/tui/chat/ChatInput";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";

afterEach(cleanup);

/** Colour off: every row the frame carries is the plain characters. */
const THEME: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 0 });
/** More rows than the card needs, so nothing is withheld in these cases. */
const BUDGET = 40;
/** The instant the card's clock is read at: 9:59 left, so the label is fifteen columns. */
const NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");
const EXPIRES_AT = new Date(NOW_MS + 599_000).toISOString();
/** The label those fifteen columns read as, and the rows it wraps to at ten columns. */
const LABEL = "expires in 9:59";
const WRAPPED_LABEL = ["expires in", "9:59"];
/** The rule a frame of `columns` columns draws. */
const rule = (columns: number): string => THEME.glyphs.rule.repeat(columns);

/** One free-text question event, as the session raises it. */
type ChatQuestion = Extract<SessionEvent, { type: "question" }>;

const originalDeps = { ..._askCardDeps };
afterEach(() => Object.assign(_askCardDeps, originalDeps));

/** One free-text question as the session raises it, on the card's own frozen clock. */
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

/**
 * The card mounted the way the screen frames it: over a real ask controller, at `width`
 * columns, with the countdown's clock frozen so the label is the one the case read.
 */
function mountCard(ask: SessionEvent, width: number) {
  _askCardDeps.now = () => NOW_MS;
  const controller = createChatAskController({ mode: "guarded", answer: () => {} });
  controller.handle(ask);
  const pending = controller.pending()[0];
  if (pending === undefined) throw new Error("the ask was not queued");
  function Frame(): ReactElement {
    const card = (
      <AskCard
        ask={pending}
        model={askCardModel(pending, { canRemember: false, entries: [] })}
        controller={controller}
        width={width}
        budget={BUDGET}
        theme={THEME}
        answer={EMPTY_DRAFT}
        onAnswerChange={() => {}}
      />
    );
    // The card's `width` is a promise, not a boundary: under a narrower parent ink wraps a row
    // the layout counted as one, so the parent is exactly the columns the card is framed to.
    return (
      <Box flexDirection="column" width={width}>
        {card}
      </Box>
    );
  }
  const ui = render(<Frame />);
  Object.defineProperty(ui.stdout, "columns", { value: width, configurable: true });
  act(() => {
    ui.rerender(<Frame />);
  });
  return {
    ...ui,
    /** Every drawn row, escape codes and trailing padding removed. */
    rows: () => (ui.lastFrame() ?? "").split("\n").map((row) => Bun.stripANSI(row).trimEnd()),
  };
}

describe("AskCard free-text card rules", () => {
  test("AC-9: at width 80 the card draws its top rule and the answer box's two, and no other", () => {
    const card = mountCard(question(), 80);
    const rows = card.rows();
    // The card's own bottom rule is gone: the box's bottom rule is what closes the card.
    expect(rows.filter((row) => row === rule(80))).toHaveLength(3);
    expect(rows[0]).toBe(rule(80));
    expect(rows.at(-1)).toBe(rule(80));
    // The frame reads: top rule, the title with its countdown, the question, then the box.
    expect(rows[1]).toBe(`nax asks${" ".repeat(80 - "nax asks".length - LABEL.length)}${LABEL}`);
    expect(rows[2]).toBe("which package?");
    // The box's own two rules are the other two, and the hint sits between them.
    const hint = rows.findIndex((row) => row.includes("type your answer"));
    expect(rows[hint - 1]).toBe(rule(80));
    expect(rows[hint + 1]).toBe(rule(80));
  });

  test("AC-10: at width 10 the countdown's rows sit above the answer box, which still closes the card", () => {
    // 8 + 2 + 15 columns is past this width twice over, so the countdown keeps its own rows.
    const card = mountCard(question(), 10);
    const rows = card.rows();
    const at = rows.indexOf(WRAPPED_LABEL[0] ?? "");
    expect(at).toBeGreaterThan(0);
    // The countdown's rows, then the box's top rule, and the box's bottom rule at the end.
    expect(rows.slice(at, at + WRAPPED_LABEL.length)).toEqual([...WRAPPED_LABEL]);
    expect(rows[at + WRAPPED_LABEL.length]).toBe(rule(10));
    expect(rows.at(-1)).toBe(rule(10));
    // Relocated, not duplicated and not added to: the card still draws exactly three rules.
    expect(rows.filter((row) => row === rule(10))).toHaveLength(3);
    expect(rows[0]).toBe(rule(10));
    expect(rows.filter((row) => row.includes("expires in"))).toHaveLength(1);
  });
});
