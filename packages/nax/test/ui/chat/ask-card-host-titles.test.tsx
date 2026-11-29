/**
 * US-005, drawn: a nax-jobs launch approval's card.
 *
 * The model names the job in the user's words and drops the summary the command already states,
 * so the card the screen mounts draws the title `nax bot fix`, the exact argv the job will run,
 * and no near-duplicate summary row under it. These cases mount the card rather than reading the
 * model: whether an empty summary really suppresses its row is only settled by the frame ink
 * draws.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { act, type ReactElement } from "react";
import { type ChatApproval, createChatAskController } from "@/chat";
import { _askCardDeps, AskCard } from "@/tui/chat/AskCard";
import { askCardModel } from "@/tui/chat/ask-card";
import { EMPTY_DRAFT } from "@/tui/chat/ChatInput";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";

afterEach(cleanup);

/** Colour off: every row the frame carries is the plain characters. */
const THEME: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 0 });
/** Wide enough that neither the title nor the command wraps: a row is read whole. */
const WIDTH = 80;
/** More rows than the card needs, so nothing is withheld in these cases. */
const BUDGET = 40;
/** The instant the card's clock is read at, so the countdown is not a coin toss. */
const NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");
const EXPIRES_AT = new Date(NOW_MS + 599_000).toISOString();

const originalDeps = { ..._askCardDeps };
afterEach(() => Object.assign(_askCardDeps, originalDeps));

/** One approval as a nax job raises it: the tool is `nax-jobs__<kind>`. */
function jobApproval(overrides: Partial<ChatApproval> = {}): ChatApproval {
  return {
    type: "approval_requested",
    sessionId: "s1",
    turnId: "t1",
    at: "2026-01-01T00:00:00.000Z",
    metadata: {},
    requestId: "ask-1",
    tool: "nax-jobs__bot_fix",
    command: "nax bot fix 3078 --profile bot-astra",
    summary: "nax bot fix #3078",
    reason: "A bot fix is billed",
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

/**
 * The card mounted the way the screen frames it: over a real ask controller, at `width`
 * columns, with the countdown's clock frozen so the rows below the title do not shift.
 */
function mountCard(ask: ChatApproval) {
  _askCardDeps.now = () => NOW_MS;
  const controller = createChatAskController({ mode: "guarded", answer: () => {} });
  controller.handle(ask);
  const pending = controller.pending()[0];
  if (pending === undefined) throw new Error("the ask was not queued");
  function Frame(): ReactElement {
    return (
      <Box flexDirection="column" width={WIDTH}>
        <AskCard
          ask={pending}
          model={askCardModel(pending, { canRemember: false, entries: [] })}
          controller={controller}
          width={WIDTH}
          budget={BUDGET}
          theme={THEME}
          answer={EMPTY_DRAFT}
          onAnswerChange={() => {}}
        />
      </Box>
    );
  }
  const ui = render(<Frame />);
  Object.defineProperty(ui.stdout, "columns", { value: WIDTH, configurable: true });
  act(() => {
    ui.rerender(<Frame />);
  });
  return {
    ...ui,
    /** Every drawn row, escape codes and trailing padding removed. */
    rows: () => (ui.lastFrame() ?? "").split("\n").map((row) => Bun.stripANSI(row).trimEnd()),
  };
}

describe("AskCard nax-jobs launch approval", () => {
  test("AC-12: draws the command row and no row reading the summary text", () => {
    const rows = mountCard(jobApproval()).rows();
    // The title row names the job in the user's words (its countdown rides at the right end).
    expect(rows[1]?.startsWith("nax bot fix")).toBe(true);
    expect(rows.join("\n")).not.toContain("MCP tool");
    expect(rows.some((row) => row.trim() === "nax bot fix 3078 --profile bot-astra")).toBe(true);
    // The summary the command already states is drawn nowhere on the card.
    expect(rows.filter((row) => row.includes("#3078"))).toEqual([]);
  });

  // The control for the case above: this harness does draw a summary row when the model keeps
  // one, so "no row reads the summary" is a suppressed row and not an unread frame.
  test("a chain approval still draws its summary under the command", () => {
    const rows = mountCard(
      jobApproval({
        tool: "nax-jobs__chain",
        command: "nax plan f1\nnax run f1",
        summary: "full run of 2 steps: plan → run",
      }),
    ).rows();
    expect(rows.filter((row) => row.includes("full run of 2 steps"))).toHaveLength(1);
  });
});
