/**
 * US-006: what the screen says about a turn that failed or was never answered.
 *
 * Every case drives the real `ChatApp` through an injected host and reads the frame it draws:
 * the narrow failure row that closes the transcript, the provider detail a wider frame
 * restores, and what a resumed session says about the turn it last ran.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { SessionEvent, SessionEventBody } from "@nathapp/nax-agent";
import { assertDefined } from "@test/helpers";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { type ChatHistory, type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { ACP_FRESH_SESSION_NOTICE, ACP_HANDOFF_TRIMMED_NOTICE } from "@/chat/acp";
import { ChatApp } from "@/tui/chat";

const RETURN = "\r";
const UP = "\u001b[A";

/** One saved session as the harness's store holds it. */
interface SessionSeed {
  readonly id: string;
  readonly title: string | null;
  readonly history: ChatHistory;
  readonly notice?: string;
}

/** A session with nothing said yet: what a fresh launch opens on. */
const NO_HISTORY: ChatHistory = { messages: [] };
const ANSWERED: ChatHistory = {
  messages: [
    { role: "user", content: "earlier question" },
    { role: "assistant", content: "earlier answer" },
  ],
};
const UNANSWERED: ChatHistory = { messages: [{ role: "user", content: "unanswered question" }] };

const TURN_COMPLETED = {
  type: "turn_end",
  status: "completed",
  output: "done",
  usage: { inputTokens: 0, outputTokens: 0 },
  costUsd: 0,
} as const satisfies SessionEventBody;

const TURN_ERRORED = {
  type: "turn_end",
  status: "errored",
  output: "",
  usage: { inputTokens: 0, outputTokens: 0 },
  costUsd: 0,
  error: { code: "PROVIDER_ERROR", message: "provider detail" },
} as const satisfies SessionEventBody;

const TURN_FAIL_AUTH = {
  ...TURN_ERRORED,
  error: { code: "fail-auth", message: "401 invalid x-api-key" },
} as const satisfies SessionEventBody;

/** The turn a person interrupted, as the stream reports it. */
const TURN_INTERRUPTED = { ...TURN_COMPLETED, status: "interrupted" } as const satisfies SessionEventBody;

const INTERRUPTED_NOTICE = "The last turn was interrupted. Send a message to continue it.";
const AUTH_ROW = "✗ Auth failed · /model";
const FAILED_ROW = "✗ Turn failed · Up to edit";
const UNANSWERED_ROW = "No reply recorded · check /model";
/** The provider's own words, which only a frame wide enough to carry them shows. */
const PROVIDER_DETAIL = "fail-auth: 401 invalid x-api-key";

interface MountOptions {
  /** The terminal the frame is drawn for; absent leaves the harness stream's own size. */
  readonly columns?: number;
  readonly rows?: number;
  readonly sessions?: readonly SessionSeed[];
}

/**
 * The mounted screen over an injected host. Each session keeps its own history, title and
 * resume notice, so `/clear` and `/resume` move between real stored answers, and every send
 * stays open until `end()` so a case can emit the turn's events.
 */
async function mount(options: MountOptions = {}) {
  const seeds = options.sessions ?? [{ id: "s1", title: "first session", history: NO_HISTORY }];
  const store = new Map(seeds.map((seed) => [seed.id, seed]));
  const opening = seeds[0];
  assertDefined(opening, "the harness's first session");
  let openId = opening.id;
  const seed = (): SessionSeed => {
    const found = store.get(openId);
    if (found === undefined) throw new Error(`no session ${openId} in the harness store`);
    return found;
  };
  const stateOf = (): ChatHostState => ({
    sessionId: seed().id,
    mode: "guarded",
    model: "p/m",
    meta: {
      schemaVersion: 1,
      sessionId: seed().id,
      cwd: "/repo",
      mode: "ask",
      model: "p/m",
      bashApproval: "gated",
      title: seed().title,
      createdAt: "now",
      updatedAt: null,
      costUsd: 0,
    },
  });
  /** One resolver per send, so a second turn opens its own stream. */
  const streams: (() => void)[] = [];
  let onEvent: (event: SessionEvent) => void = () => {};
  const send = mock<ChatHost["send"]>(async (_message, listener) => {
    onEvent = listener;
    await new Promise<void>((resolve) => {
      streams.push(resolve);
    });
  });
  const host: ChatHost = {
    repoRoot: "/repo",
    models: ["p/m"],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: stateOf,
    history: () => seed().history,
    notice: () => seed().notice,
    send,
    cancel: mock(() => {}),
    close: mock(async () => {}),
    start: async () => {},
    clear: async () => {
      store.set("cleared", { id: "cleared", title: null, history: NO_HISTORY });
      openId = "cleared";
    },
    resume: async ({ id }) => {
      if (id !== undefined) openId = id;
    },
    switchTo: async () => {},
    listSessions: async () => seeds.map(({ id, title }) => ({ sessionId: id, title, updatedAt: null })),
  };
  const ui = render(<ChatApp host={host} />);
  /** The frame's rows as the terminal shows them: no escape codes, no trailing blanks. */
  const rows = (): string[] =>
    Bun.stripANSI(ui.lastFrame() ?? "")
      .split("\n")
      .map((row) => row.trimEnd());
  const press = (sequence: string): void =>
    act(() => {
      ui.stdin.write(sequence);
    });
  /** A line typed a keypress at a time, then the return that submits it. */
  const submit = async (text: string): Promise<void> => {
    for (const char of text) press(char);
    await Promise.resolve(
      act(async () => {
        ui.stdin.write(RETURN);
      }),
    );
  };
  /** One session event from the turn the case's last send opened. */
  const emit = (body: SessionEventBody, metadata: Readonly<Record<string, string>> = {}): void =>
    act(() => {
      onEvent({ sessionId: stateOf().sessionId, turnId: "t1", at: "now", metadata, ...body });
    });
  /** Let a promise the screen is holding settle, and redraw after it. */
  const settle = (): Promise<void> =>
    Promise.resolve(
      act(async () => {
        await Promise.resolve();
      }),
    );
  /** End the open turn's stream, so the screen is idle again. */
  const end = (): Promise<void> =>
    Promise.resolve(
      act(async () => {
        for (const resolve of streams.splice(0)) resolve();
        await Promise.resolve();
      }),
    );
  const resize = async (columns: number, terminalRows: number): Promise<void> => {
    Object.defineProperty(ui.stdout, "columns", { value: columns, configurable: true });
    Object.defineProperty(ui.stdout, "rows", { value: terminalRows, configurable: true });
    await Promise.resolve(
      act(async () => {
        ui.stdout.emit("resize");
      }),
    );
  };
  /** One whole turn in the open session: a line sent, the stream's events, the settle. */
  const turn = async (text: string, ...events: readonly SessionEventBody[]): Promise<void> => {
    await submit(text);
    for (const event of events) emit(event);
    await end();
  };
  /** Close the screen's session and open the saved one again, as a resume does. */
  const reopen = async (id = "s1"): Promise<void> => {
    await submit("/clear");
    await submit(`/resume ${id}`);
    await settle();
  };
  if (options.columns !== undefined && options.rows !== undefined) await resize(options.columns, options.rows);
  return {
    host,
    send,
    rows,
    press,
    submit,
    emit,
    settle,
    end,
    resize,
    turn,
    reopen,
    /** What the harness's store holds for a session, so a `/resume` reads the turn it ran. */
    save: (id: string, changes: Partial<SessionSeed>): void => {
      const found = store.get(id);
      if (found !== undefined) store.set(id, { ...found, ...changes });
    },
  };
}

/** The transcript's own rows: everything between the header's rule and the next region's. */
function transcriptRows(rows: readonly string[]): readonly string[] {
  const closed = rows.findIndex((row, index) => index > 2 && /^─+$/.test(row));
  return rows.slice(3, closed < 0 ? rows.length : closed).filter((row) => row.trim() !== "");
}

/** The last row of the transcript the frame draws. */
function lastTranscriptRow(rows: readonly string[]): string | undefined {
  return transcriptRows(rows).at(-1);
}

/** Whether the transcript draws a row naming `text` — its own glyph precedes it. */
function transcriptHas(rows: readonly string[], text: string): boolean {
  return transcriptRows(rows).some((row) => row.includes(text));
}

/** The composer's own rows: everything below the rule that opens it. */
function composerRows(rows: readonly string[]): readonly string[] {
  const ruled = rows.flatMap((row, index) => (/^─+$/.test(row) ? [index] : []));
  const top = ruled.at(-2);
  return top === undefined ? [] : rows.slice(top + 1);
}

afterEach(cleanup);

describe("US-006 a failed turn", () => {
  test("AC-1 a fail-auth error closes the narrow transcript with the auth row", async () => {
    const ui = await mount({ columns: 32, rows: 10 });
    await ui.submit("who am i");
    ui.emit(TURN_FAIL_AUTH);
    expect(lastTranscriptRow(ui.rows())).toBe(AUTH_ROW);
    ui.press(UP);
    expect(composerRows(ui.rows()).filter((row) => row.includes("who am i"))).toEqual(["> who am i"]);
  });

  test("AC-2 widening the fail-auth frame exposes the provider detail", async () => {
    const ui = await mount({ columns: 32, rows: 10 });
    await ui.submit("who am i");
    ui.emit(TURN_FAIL_AUTH);
    expect(lastTranscriptRow(ui.rows())).toBe(AUTH_ROW);
    expect(ui.rows().join("\n")).not.toContain(PROVIDER_DETAIL);
    await ui.resize(81, 24);
    expect(ui.rows().join("\n")).toContain(PROVIDER_DETAIL);
    expect(lastTranscriptRow(ui.rows())).toBe(AUTH_ROW);
  });

  test.each([
    ["another error code", TURN_ERRORED],
    ["an absent error object", { ...TURN_ERRORED, error: undefined }],
  ] as const)("AC-3 %s closes the narrow transcript with the edit row", async (_name, body) => {
    const ui = await mount({ columns: 32, rows: 10 });
    await ui.submit("a prompt");
    ui.emit(body);
    expect(lastTranscriptRow(ui.rows())).toBe(FAILED_ROW);
  });

  test("AC-10 a resumed failure sends nothing again", async () => {
    const ui = await mount();
    await ui.turn("who am i", TURN_FAIL_AUTH);
    expect(ui.send).toHaveBeenCalledTimes(1);
    ui.save("s1", { history: { messages: [{ role: "user", content: "who am i" }] } });
    await ui.reopen();
    expect(ui.send).toHaveBeenCalledTimes(1);
    expect(transcriptRows(ui.rows())).toContain(AUTH_ROW);
  });

  test("AC-11 up on the empty composer recalls the failed draft", async () => {
    const ui = await mount();
    await ui.submit("who am i");
    ui.emit(TURN_FAIL_AUTH);
    expect(composerRows(ui.rows()).filter((row) => row.includes("who am i"))).toEqual([]);
    ui.press(UP);
    expect(composerRows(ui.rows()).filter((row) => row.includes("who am i"))).toEqual(["> who am i"]);
  });
});

describe("US-006 a resumed session", () => {
  test("AC-4 clear and resume identifies the previous failed turn", async () => {
    const ui = await mount();
    await ui.turn("who am i", TURN_FAIL_AUTH);
    ui.save("s1", { history: { messages: [{ role: "user", content: "who am i" }] } });
    await ui.reopen();
    expect(transcriptRows(ui.rows())).toContain(AUTH_ROW);
  });

  test("AC-5 a later completed turn supersedes the failure", async () => {
    const ui = await mount();
    await ui.turn("who am i", TURN_FAIL_AUTH);
    await ui.turn("again", TURN_COMPLETED);
    ui.save("s1", { history: ANSWERED });
    await ui.reopen();
    expect(transcriptRows(ui.rows())).not.toContain(AUTH_ROW);
    await ui.turn("one more", TURN_FAIL_AUTH);
    await ui.reopen();
    expect(transcriptRows(ui.rows())).toContain(AUTH_ROW);
  });

  test("AC-6 another session opens without the previous session's failure", async () => {
    const ui = await mount({
      sessions: [
        { id: "s1", title: "first session", history: NO_HISTORY },
        { id: "s1b", title: "second session", history: ANSWERED },
      ],
    });
    await ui.turn("who am i", TURN_FAIL_AUTH);
    await ui.reopen("s1b");
    expect(ui.rows().join("\n")).not.toContain("Auth failed");
    expect(transcriptRows(ui.rows()).some((row) => row.includes("earlier answer"))).toBe(true);
    await ui.reopen("s1");
    expect(transcriptRows(ui.rows())).toContain(AUTH_ROW);
  });

  test("AC-7 an unanswered final user message says no reply was recorded", async () => {
    const ui = await mount({ sessions: [{ id: "s1", title: "first session", history: UNANSWERED }] });
    expect(transcriptHas(ui.rows(), UNANSWERED_ROW)).toBe(true);
  });

  test("AC-8 the host interruption notice wins over the unknown-outcome fallback", async () => {
    const quiet = await mount({ sessions: [{ id: "s1", title: "first session", history: UNANSWERED }] });
    expect(quiet.rows().join("\n")).toContain(UNANSWERED_ROW);
    cleanup();
    const ui = await mount({
      sessions: [{ id: "s1", title: "first session", history: UNANSWERED, notice: INTERRUPTED_NOTICE }],
    });
    await ui.settle();
    expect(ui.rows().join("\n")).not.toContain("No reply recorded");
    expect(ui.rows().join("\n")).toContain(INTERRUPTED_NOTICE);
  });

  test.each([
    ["an ACP fresh-session fallback", ACP_FRESH_SESSION_NOTICE("Claude")],
    ["a capped ACP handoff", ACP_HANDOFF_TRIMMED_NOTICE("Claude", 3)],
  ] as const)("AC-7 AC-8 an unanswered session carrying %s still says no reply was recorded", async (_name, notice) => {
    const ui = await mount({
      columns: 160,
      rows: 40,
      sessions: [{ id: "s1", title: "first session", history: UNANSWERED, notice }],
    });
    await ui.settle();
    // The notice says how the session was opened; it says nothing about the turn, so it neither
    // stands in for the outcome nor silences the fallback.
    expect(ui.rows().join("\n")).toContain(notice);
    expect(transcriptHas(ui.rows(), UNANSWERED_ROW)).toBe(true);
  });

  test("AC-9 an empty history draws the welcome and no unanswered row", async () => {
    const ui = await mount();
    expect(ui.rows().join("\n")).toContain("skills 0 · commands 0");
    expect(ui.rows().join("\n")).not.toContain("No reply recorded");
  });

  test("AC-12 a nested subagent failure leaves no parent failure notice", async () => {
    const ui = await mount();
    await ui.submit("who am i");
    ui.emit(TURN_FAIL_AUTH, { subagentTask: "child" });
    ui.emit(TURN_COMPLETED);
    await ui.end();
    ui.save("s1", { history: ANSWERED });
    await ui.reopen();
    expect(transcriptRows(ui.rows())).not.toContain(AUTH_ROW);
    await ui.turn("one more", TURN_FAIL_AUTH);
    await ui.reopen();
    expect(transcriptRows(ui.rows())).toContain(AUTH_ROW);
  });

  test.each(["cancelled", "timed_out"] as const)("AC-13 a later %s turn supersedes the failure", async (status) => {
    const ui = await mount();
    await ui.turn("who am i", TURN_FAIL_AUTH);
    await ui.turn("again", { ...TURN_COMPLETED, status });
    await ui.reopen();
    expect(transcriptRows(ui.rows())).not.toContain(AUTH_ROW);
    await ui.turn("one more", TURN_FAIL_AUTH);
    await ui.reopen();
    expect(transcriptRows(ui.rows())).toContain(AUTH_ROW);
  });

  test("AC-14 a later interrupted turn keeps the host interruption notice", async () => {
    const ui = await mount();
    await ui.turn("who am i", TURN_FAIL_AUTH);
    ui.save("s1", { history: { messages: [{ role: "user", content: "who am i" }] } });
    await ui.reopen();
    expect(transcriptRows(ui.rows())).toContain(AUTH_ROW);
    await ui.turn("again", TURN_INTERRUPTED);
    ui.save("s1", { notice: INTERRUPTED_NOTICE });
    await ui.reopen();
    expect(transcriptRows(ui.rows())).not.toContain(AUTH_ROW);
    expect(ui.rows().join("\n")).toContain(INTERRUPTED_NOTICE);
  });
});
