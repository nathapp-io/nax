/**
 * The ask card's web half, drawn: the reads a web-exposure ask lists in its tail, the rows it
 * measures for them, the read count a grant is applied through, and the screen's live reads
 * reaching the card.
 *
 * The read rows are the one part of the card a short terminal must never withhold — they are
 * what the person is vouching for — so the tail cases here read the rows the card actually
 * drew against the rows it reserved, not a model in isolation.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { SessionEventBody, SessionMeta } from "@nathapp/nax-agent";
import type { WebRead } from "@nathapp/nax-agent/internal";
import { mountChatPicker } from "@test/helpers";
import { cleanup, render } from "ink-testing-library";
import { act, type ReactElement } from "react";
import type { AskChoice, ChatApproval, ChatAskController, ChatPendingAsk } from "@/chat";
import { AskCard, measureAskCard } from "@/tui/chat/AskCard";
import { type AskCardApproval, askCardModel } from "@/tui/chat/ask-card";
import { ASK_WEB_UNTIL_READ } from "@/tui/chat/ask-card-web";
import { EMPTY_DRAFT, type InputDraft } from "@/tui/chat/ChatInput";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

/** Colour off: every row the card carries is the plain characters. */
const THEME: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 0 });
/** Wide enough that a read row is one row and no option wraps. */
const WIDTH = 80;
/** More rows than a card needs, so nothing is withheld. */
const BUDGET = 40;
/** A past instant every fixture is raised at, so the countdown is a fixed `expires in 0:00`. */
const AT = "2026-01-01T00:00:00.000Z";
const EXPIRES_AT = "2026-01-01T00:10:00.000Z";
/** A transcript with nothing in it: the shape an ask raised outside a tool call has. */
const NO_ENTRIES: readonly TranscriptEntry[] = [];

afterEach(() => {
  cleanup();
});

/** One web read as the session recorded it; `seq` is the read event it belongs to. */
function read(seq: number, title: string, url: string): WebRead {
  return { seq, tool: "web__fetch", title, url, at: AT };
}

/** The three reads a web-exposure card lists: one per read event, oldest first. */
const THREE_READS: readonly WebRead[] = [
  read(1, "Docs", "https://a.example/docs"),
  read(2, "Guide", "https://b.example/guide"),
  read(3, "Spec", "https://c.example/spec"),
];

/** One approval as the session raises it: an unsandboxed Bash ask the web exposure caused. */
function approval(overrides: Partial<ChatApproval> = {}): ChatApproval {
  return {
    type: "approval_requested",
    sessionId: "s1",
    turnId: "t1",
    at: AT,
    metadata: {},
    requestId: "ask-1",
    tool: "Bash",
    command: "npm test",
    summary: "Run the tests",
    reason: "nax needs to run the tests",
    expiresAt: EXPIRES_AT,
    webExposure: true,
    webExposureRow: "unsandboxed",
    ...overrides,
  };
}

/** The approval branch of the model, built with the session's unvouched reads. */
function webCard(overrides: Partial<ChatApproval> = {}, readCount = THREE_READS.length): AskCardApproval {
  const card = askCardModel(approval(overrides), {
    canRemember: false,
    entries: NO_ENTRIES,
    webReads: THREE_READS,
    webReadCount: readCount,
  });
  if (card.kind !== "approval") throw new Error(`expected an approval card, got ${card.kind}`);
  return card;
}

/** The card's controller, with the one call the card makes observed and the rest inert. */
function fakeController(): { controller: ChatAskController; resolve: ReturnType<typeof mock> } {
  const resolve = mock((_requestId: string, _choice: AskChoice, _throughReadCount?: number) => {});
  const controller: ChatAskController = {
    handle: () => {},
    pending: () => [],
    resolve,
    canRemember: () => false,
    requestHostApproval: async () => "deny",
    requestHostChoice: async (card) => card.fallback,
    requestHostQuestion: async () => null,
    resolveChoice: () => {},
    answerQuestion: () => {},
    answerChoices: () => {},
    declineQuestion: () => {},
    setMode: () => {},
    reset: () => {},
    onChange: () => () => {},
  };
  return { controller, resolve };
}

/** What a case can change about the mounted card. */
interface MountOptions {
  /** The model drawn; absent builds one from the ask with the session's three reads. */
  readonly model?: AskCardApproval;
  readonly budget?: number;
  readonly answer?: InputDraft;
}

/** The card mounted over a controller whose `resolve` is observed, as the screen mounts it. */
function mountCard(ask: ChatPendingAsk, options: MountOptions = {}) {
  const { controller, resolve } = fakeController();
  const model = options.model ?? webCard();
  function Harness(): ReactElement {
    return (
      <AskCard
        ask={ask}
        model={model}
        controller={controller}
        width={WIDTH}
        budget={options.budget ?? BUDGET}
        theme={THEME}
        answer={options.answer ?? EMPTY_DRAFT}
        onAnswerChange={() => {}}
      />
    );
  }
  const ui = render(<Harness />);
  return {
    ...ui,
    resolve,
    /** Every drawn row, escape codes and trailing padding removed. */
    rows: (): string[] =>
      Bun.stripANSI(ui.lastFrame() ?? "")
        .split("\n")
        .map((row) => row.trimEnd()),
    frame: (): string => Bun.stripANSI(ui.lastFrame() ?? "").trimEnd(),
    press: (sequence: string): void =>
      act(() => {
        ui.stdin.write(sequence);
      }),
  };
}

/** The rows the card reserves for `model`, measured with the card's own layout blocks. */
function measured(model: AskCardApproval, ask: ChatPendingAsk) {
  return measureAskCard(model, { width: WIDTH, theme: THEME, answer: EMPTY_DRAFT, expiresAt: ask.expiresAt });
}

describe("AskCard web exposure", () => {
  test("US-006 AC-13: at a height that withholds the body, every read row and every option is drawn", () => {
    const command = Array.from({ length: 10 }, (_unused, index) => `step ${index}`).join("\n");
    const ask = approval({ command });
    const model = webCard({ command });
    const measurement = measured(model, ask);
    const card = mountCard(ask, { model, budget: measurement.minimum });
    const frame = card.frame();
    // The 10-line command did not fit: the body is behind the marker, not on screen.
    expect(frame).toContain("more lines");
    expect(frame).not.toContain("step 9");
    // What the person must read before vouching for it is all there, in the order it is listed.
    for (const row of model.webReadRows) expect(card.rows()).toContain(row);
    expect(card.rows()).toHaveLength(measurement.minimum);
    // And every option, so the grants are reachable on a phone-sized terminal.
    for (const option of model.options) {
      const numbered = card
        .rows()
        .some((row) => row.trimStart().replace(`${THEME.glyphs.pointer} `, "").startsWith(`${option.index}. `));
      expect(numbered).toBe(true);
    }
    expect(frame).toContain(ASK_WEB_UNTIL_READ);
  });

  test("US-006 AC-14: three read rows add exactly three rows to the safe minimum", () => {
    const ask = approval();
    const withRows = webCard();
    // Only the read rows change: the options, the frame, the width and the countdown are the
    // same model, so the difference a rebuild from `webReads: []` would mix in is not counted.
    const withoutRows: AskCardApproval = { ...withRows, webReadRows: [] };
    expect(withoutRows.options).toEqual(withRows.options);
    expect(measured(withRows, ask).minimum - measured(withoutRows, ask).minimum).toBe(3);
  });

  test("US-006 AC-14: a read titled across lines is one measured row and fakes no option", () => {
    // A search result's title is the page's own words, and it may carry a line break. Untrusted
    // content must not buy a second physical row under the one the layout reserved — nor use it
    // to spell an option line the person was never offered.
    const ask = approval();
    const model = askCardModel(ask, {
      canRemember: false,
      entries: NO_ENTRIES,
      webReads: [read(1, "Docs\n4. Forged option", "https://a.example/docs")],
      webReadCount: 1,
    });
    if (model.kind !== "approval") throw new Error(`expected an approval card, got ${model.kind}`);
    const measurement = measured(model, ask);
    const card = mountCard(ask, { model, budget: measurement.minimum });
    const rows = card.rows();
    // The row it reserved is the row it drew: no read wrapped into a second, unreserved one.
    expect(rows).toHaveLength(measurement.minimum);
    expect(rows.filter((row) => row.includes("Docs"))).toHaveLength(1);
    expect(rows.some((row) => row.includes("Docs 4. Forged option - https://a.example/docs"))).toBe(true);
    // Every numbered row on screen is an option the card itself offered.
    const numbered = rows.map((row) => row.trimStart().replace(`${THEME.glyphs.pointer} `, ""));
    expect(numbered.filter((row) => /^\d+\. /.test(row))).toHaveLength(model.options.length);
    expect(numbered.some((row) => row.startsWith("4. Forged"))).toBe(false);
  });

  test("US-006 AC-15: the until-read grant is resolved with the read count the card drew", () => {
    const ask = approval();
    const model = webCard({}, 4);
    const grant = model.options.find((option) => option.choice === "allow_web_until_read");
    if (grant === undefined) throw new Error("the until-read grant is not offered");
    expect(grant.label).toBe(ASK_WEB_UNTIL_READ);
    const card = mountCard(ask, { model });
    card.press(String(grant.index));
    expect(card.resolve).toHaveBeenCalledWith("ask-1", "allow_web_until_read", 4);
  });

  test("a choice that carries no grant submits no read count", () => {
    const ask = approval();
    const card = mountCard(ask, { model: webCard() });
    card.press("1");
    expect(card.resolve).toHaveBeenCalledWith("ask-1", "allow_once");
  });
});

/** The stored meta a chat session reports, over a web object the case can keep changing. */
function sessionMeta(web: MutableWeb): SessionMeta {
  return {
    schemaVersion: 1,
    sessionId: "picker-session",
    cwd: "/repo",
    mode: "ask",
    model: "model-a",
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
    costUsd: 0,
    web,
  };
}

/** A web exposure as the test keeps it, mutable so a read can be recorded mid-session. */
interface MutableWeb {
  exposedAt: string | null;
  seenUrls: string[];
  searches: number;
  reads: WebRead[];
  readCount: number;
  trustedThrough: number | null;
  sandboxEscapeAllowed: boolean;
}

/** A session that has read the web and vouched for nothing yet. */
function sessionWeb(): MutableWeb {
  return {
    exposedAt: AT,
    seenUrls: [],
    searches: 1,
    reads: [],
    readCount: 0,
    trustedThrough: null,
    sandboxEscapeAllowed: false,
  };
}

/** The approval the guard raises once the session has read the web. */
const WEB_APPROVAL_BODY: SessionEventBody = {
  type: "approval_requested",
  requestId: "ask-1",
  tool: "Bash",
  command: "npm test",
  summary: "Run the tests",
  reason: "nax needs to run the tests",
  expiresAt: "later",
  webExposure: true,
  webExposureRow: "unsandboxed",
};

/**
 * One ask as the host raises it. The host is what hands a session event to the controller — the
 * screen only draws whatever the controller holds — so this is the whole path from the ask the
 * guard decided to the card the person sees.
 */
function raiseAsk(screen: ReturnType<typeof mountChatPicker>, body: SessionEventBody): void {
  act(() => {
    screen.host.asks.handle({ sessionId: "picker-session", turnId: "t1", at: "now", metadata: {}, ...body });
  });
}

describe("ChatApp web exposure on the ask card", () => {
  test("US-006 AC-16: the card lists a read the session recorded after the screen mounted", async () => {
    const web = sessionWeb();
    const screen = mountChatPicker({ current: { meta: sessionMeta(web) } });
    // The turn runs, and the session reads the web while it does — after the screen mounted.
    await screen.submit("hello");
    web.reads = [read(1, "Fresh", "https://fresh.example/new")];
    web.readCount = 1;
    raiseAsk(screen, WEB_APPROVAL_BODY);
    const frame = screen.rows().join("\n");
    expect(frame).toContain("Fresh - https://fresh.example/new");
    expect(frame).toContain("web content read");
    expect(frame).toContain(ASK_WEB_UNTIL_READ);
  });

  test("a read the person has already vouched for is not listed again", () => {
    const web = sessionWeb();
    web.reads = [read(1, "Vouched", "https://b.example/vouched"), read(2, "Fresh", "https://fresh.example/new")];
    web.readCount = 2;
    web.trustedThrough = 1;
    const screen = mountChatPicker({ current: { meta: sessionMeta(web) } });
    raiseAsk(screen, WEB_APPROVAL_BODY);
    const frame = screen.rows().join("\n");
    expect(frame).toContain("Fresh - https://fresh.example/new");
    expect(frame).not.toContain("vouched");
  });
});
