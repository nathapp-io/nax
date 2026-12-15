/**
 * US-003 — widening the chat's permission mode is previewed and deliberate.
 *
 * Every case mounts the real `ChatApp` and drives it through stdin, replacing only the host
 * and the key clock. What is asserted is what the user sees and what reached the host: the
 * mode the screen draws, the footer's action, and the `switchTo` calls that did or did not
 * happen.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { CompactResult, SessionEvent, SessionEventBody } from "@nathapp/nax-agent";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { type ChatHost, type ChatHostState, type ChatMode, createChatAskController } from "@/chat";
import { ChatApp } from "@/tui/chat";
import { _chatKeyDeps } from "@/tui/chat/useChatKeys";

/** The sequences ink parses into the keys these cases press. */
const SHIFT_TAB = "\x1b[Z";
const KITTY_SHIFT_TAB = "\u001b[9;2u";
const ESCAPE = "\x1b";
const RETURN = "\r";
const DOWN = "\x1b[B";
const CTRL_T = "\x14";
const CTRL_C = "\x03";

/** What the footer offers while a widening preview waits for its confirming press. */
const WIDEN_HINT = "Shift+Tab again for full";
/** The one fact of the preview that survives a footer taken over by another hint. */
const PREVIEW_FACT = "Fewer prompts";
/** The footer's two mode segments, as the theme draws them. */
const GUARDED_MODE = "⏵ guarded";
const FULL_MODE = "⏵⏵ full";

const STATE: ChatHostState = {
  sessionId: "widening-session",
  mode: "guarded",
  model: "p/m",
  sandbox: { kind: "available", backend: "srt", network: "open" },
  meta: {
    schemaVersion: 1,
    sessionId: "widening-session",
    cwd: "/repo",
    mode: "ask",
    model: "p/m",
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
    costUsd: 0,
  },
};

const APPROVAL = {
  type: "approval_requested",
  requestId: "a1",
  tool: "Bash",
  command: "echo hi",
  summary: "Print a greeting",
  reason: "Run this command",
  expiresAt: "later",
} as const satisfies SessionEventBody;

const originalNow = _chatKeyDeps.now;
afterEach(() => {
  cleanup();
  _chatKeyDeps.now = originalNow;
  mock.restore();
});

interface MountOptions {
  readonly mode?: ChatMode;
  readonly sandbox?: ChatHostState["sandbox"];
  readonly switchTo?: ChatHost["switchTo"];
  readonly effortLevels?: ChatHost["effortLevels"];
  readonly compact?: ChatHost["compact"];
}

/**
 * The mounted screen over a typed fake host whose `send` never settles, so a submitted line
 * leaves a turn in flight exactly as a real one does. `finish()` ends that stream, and the
 * default `switchTo` applies the switch to the state the screen reports.
 */
function mount(options: MountOptions = {}) {
  const state: ChatHostState = {
    ...STATE,
    mode: options.mode ?? "guarded",
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
  };
  const gate = Promise.withResolvers<void>();
  let onEvent: (event: SessionEvent) => void = () => {};
  const send = mock<ChatHost["send"]>(async (_message: string, listener: (event: SessionEvent) => void) => {
    onEvent = listener;
    await gate.promise;
  });
  const switchTo = mock<ChatHost["switchTo"]>(async (next) => {
    if (options.switchTo !== undefined) return options.switchTo(next);
    Object.assign(state, next);
  });
  const asks = createChatAskController({ mode: "guarded", answer: () => {} });
  const cancel = mock(() => {});
  const host: ChatHost = {
    repoRoot: "/repo",
    models: [state.model],
    asks,
    ...(options.effortLevels === undefined ? {} : { effortLevels: options.effortLevels }),
    ...(options.compact === undefined ? {} : { compact: options.compact }),
    current: () => state,
    notice: () => undefined,
    send,
    cancel,
    close: mock(async () => {}),
    start: async () => {},
    clear: async () => {},
    resume: async () => {},
    switchTo,
    listSessions: async () => [],
  };
  const ui = render(<ChatApp host={host} />);
  /** The frame's rows as the terminal shows them: no escape codes, no trailing blanks. */
  const rows = (): string[] =>
    Bun.stripANSI(ui.lastFrame() ?? "")
      .split("\n")
      .map((row) => row.trimEnd());
  const frame = (): string => rows().join("\n");
  /** One keypress in its own act, so the frame read afterwards is the frame it produced. */
  const press = (sequence: string): void =>
    act(() => {
      ui.stdin.write(sequence);
    });
  /** A line typed one code point at a time, so no chunk counts as a paste. */
  const type = (text: string): void => {
    for (const char of text) press(char);
  };
  /** Drain the microtasks a send's or a switch's `await`s run, with no wall-clock wait. */
  const flush = async (): Promise<void> => {
    for (let turn = 0; turn < 5; turn++) {
      await Promise.resolve(
        act(async () => {
          await Promise.resolve();
        }),
      );
    }
  };
  const submitTyped = async (): Promise<void> => {
    press(RETURN);
    await flush();
  };
  const submit = async (text: string): Promise<void> => {
    type(text);
    await submitTyped();
  };
  /** End the scripted turn's stream, so the screen is idle again. */
  const finish = (): Promise<void> =>
    Promise.resolve(
      act(async () => {
        gate.resolve();
      }),
    );
  /** One session event from the turn the scripted send opened. */
  const emit = (body: SessionEventBody): void =>
    act(() => {
      onEvent({ sessionId: state.sessionId, turnId: "t1", at: "now", metadata: {}, ...body });
    });
  /** A terminal size reported on the harness stream, and the frame it redraws. */
  const resize = (columns: number, terminalRows: number): Promise<void> =>
    Promise.resolve(
      act(async () => {
        Object.defineProperty(ui.stdout, "columns", { value: columns, configurable: true });
        Object.defineProperty(ui.stdout, "rows", { value: terminalRows, configurable: true });
        ui.stdout.emit("resize");
      }),
    );
  /** An approval raised by the session, as an ask card the person has to answer. */
  const raise = (body: SessionEventBody = APPROVAL): void =>
    act(() => {
      asks.handle({ sessionId: state.sessionId, turnId: "t1", at: "now", metadata: {}, ...body });
    });
  return {
    ui,
    host,
    asks,
    cancel,
    mockSwitchTo: switchTo,
    rows,
    frame,
    press,
    type,
    flush,
    submit,
    finish,
    emit,
    resize,
    raise,
  };
}

/** A screen at 80x24 whose key clock the case drives by hand. */
function clocked() {
  let now = 10_000;
  _chatKeyDeps.now = () => now;
  return {
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("ChatApp previews a widening shift+tab", () => {
  test("AC-6 AC-18 the first shift+tab arms a preview instead of switching", async () => {
    clocked();
    const ui = mount();
    await ui.resize(80, 24);
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.host.current().mode).toBe("guarded");
    expect(ui.frame()).toContain(WIDEN_HINT);
    expect(ui.frame()).toContain(GUARDED_MODE);
  });

  test("AC-6 the kitty encoding arms the same preview", async () => {
    clocked();
    const ui = mount();
    await ui.resize(80, 24);
    ui.press(KITTY_SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(WIDEN_HINT);
  });

  test("AC-6 a picker open still shows the widening preview", async () => {
    clocked();
    const ui = mount();
    await ui.resize(80, 24);
    await ui.submit("/model");
    expect(ui.frame()).toContain("Switch model");
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.frame()).toContain("Switch model");
    expect(ui.frame()).toContain(WIDEN_HINT);
    expect(ui.frame()).toContain("Fewer prompts");
  });

  test("AC-7 a second consecutive shift+tab switches to full once", async () => {
    clocked();
    const ui = mount();
    await ui.resize(80, 24);
    ui.press(SHIFT_TAB);
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).toHaveBeenCalledTimes(1);
    expect(ui.mockSwitchTo).toHaveBeenCalledWith({ mode: "full" });
    expect(ui.host.current().mode).toBe("full");
    expect(ui.frame()).toContain(FULL_MODE);
  });

  test("AC-7 a confirming kitty press switches exactly as the legacy key does", async () => {
    clocked();
    const ui = mount();
    await ui.resize(80, 24);
    ui.press(SHIFT_TAB);
    ui.press(KITTY_SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).toHaveBeenCalledTimes(1);
    expect(ui.mockSwitchTo).toHaveBeenCalledWith({ mode: "full" });
  });

  test("AC-8 escape leaves the preview and guarded mode stands", async () => {
    clocked();
    const ui = mount();
    await ui.resize(80, 24);
    ui.press(SHIFT_TAB);
    expect(ui.frame()).toContain(WIDEN_HINT);
    ui.press(ESCAPE);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.host.current().mode).toBe("guarded");
    expect(ui.frame()).not.toContain(WIDEN_HINT);
  });

  test("AC-9 at the two-second deadline a press opens a fresh preview", async () => {
    const time = clocked();
    const ui = mount();
    await ui.resize(80, 24);
    ui.press(SHIFT_TAB);
    time.advance(2_000);
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(WIDEN_HINT);
  });

  test("AC-10 an intervening printable key cancels the preview before dispatch", async () => {
    clocked();
    const ui = mount();
    await ui.resize(80, 24);
    ui.press(SHIFT_TAB);
    expect(ui.frame()).toContain(WIDEN_HINT);
    ui.type("x");
    await ui.flush();
    expect(ui.frame()).not.toContain(WIDEN_HINT);
    expect(ui.frame()).toContain("> x");
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    // The cancelled preview cannot be confirmed: the press after it arms a fresh one.
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(WIDEN_HINT);
  });

  test("AC-11 a full session narrows to guarded on one press", async () => {
    clocked();
    const ui = mount({ mode: "full" });
    await ui.resize(80, 24);
    expect(ui.frame()).toContain(FULL_MODE);
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).toHaveBeenCalledTimes(1);
    expect(ui.mockSwitchTo).toHaveBeenCalledWith({ mode: "guarded" });
    expect(ui.frame()).toContain(GUARDED_MODE);
  });

  test("AC-18 the armed action is readable at 32x10", async () => {
    clocked();
    const ui = mount();
    await ui.resize(32, 10);
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.frame()).toContain(WIDEN_HINT);
  });

  test("AC-16 choosing full with enter in /mode applies the displayed selection once", async () => {
    clocked();
    const ui = mount();
    await ui.resize(80, 24);
    await ui.submit("/mode");
    expect(ui.frame()).toContain("Permission mode");
    ui.press(DOWN);
    ui.press(RETURN);
    await ui.flush();
    expect(ui.mockSwitchTo).toHaveBeenCalledTimes(1);
    expect(ui.mockSwitchTo).toHaveBeenCalledWith({ mode: "full" });
    expect(ui.host.current().mode).toBe("full");
    expect(ui.frame()).toContain(FULL_MODE);
    expect(ui.frame()).not.toContain(WIDEN_HINT);
  });

  test("AC-17 a rejected widening leaves guarded with a retryable error", async () => {
    clocked();
    const ui = mount({
      switchTo: async () => {
        throw new Error("switch failed");
      },
    });
    await ui.resize(80, 24);
    ui.press(SHIFT_TAB);
    await ui.flush();
    // The preview comes before the host call: nothing is asked of the host by the first press.
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.frame()).toContain("switch failed");
    expect(ui.host.current().mode).toBe("guarded");
    expect(ui.frame()).toContain(GUARDED_MODE);
    // The refusal is retryable: the same two presses ask again.
    ui.press(SHIFT_TAB);
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).toHaveBeenCalledTimes(2);
  });
});

describe("ChatApp defers a confirmed widening while the turn is busy", () => {
  /** A screen mid-turn, with `keys` already pressed. */
  async function busy(...keys: readonly string[]) {
    const ui = mount();
    await ui.resize(80, 24);
    await ui.submit("work");
    for (const key of keys) ui.press(key);
    await ui.flush();
    return ui;
  }

  test("AC-12 a lone busy preview queues nothing", async () => {
    clocked();
    const ui = await busy(SHIFT_TAB);
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(WIDEN_HINT);
    expect(ui.frame()).not.toContain("after turn");
    await ui.finish();
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.host.current().mode).toBe("guarded");
  });

  test("AC-12 a lone preview during a compaction queues nothing", async () => {
    clocked();
    const compact = Promise.withResolvers<CompactResult>();
    const ui = mount({ compact: () => compact.promise });
    await ui.resize(80, 24);
    await ui.submit("/compact");
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.frame()).toContain(WIDEN_HINT);
    compact.resolve({
      compacted: true,
      tokensBefore: 40,
      tokensAfter: 20,
      usage: { inputTokens: 1, outputTokens: 1 },
      costUsd: 0,
    });
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.host.current().mode).toBe("guarded");
  });

  test("AC-13 two busy presses defer the full switch until settlement", async () => {
    clocked();
    const ui = await busy(SHIFT_TAB, SHIFT_TAB);
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.frame()).toContain("after turn");
    await ui.finish();
    await ui.flush();
    expect(ui.mockSwitchTo).toHaveBeenCalledTimes(1);
    expect(ui.mockSwitchTo).toHaveBeenCalledWith({ mode: "full" });
    expect(ui.host.current().mode).toBe("full");
  });

  test("AC-14 a queued effort change and a confirmed widening join one switch", async () => {
    clocked();
    const ui = mount({ effortLevels: () => ["default", "low", "high", "max"] });
    await ui.resize(80, 24);
    await ui.submit("work");
    ui.press(CTRL_T);
    ui.press(SHIFT_TAB);
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    await ui.finish();
    await ui.flush();
    expect(ui.mockSwitchTo).toHaveBeenCalledTimes(1);
    expect(ui.mockSwitchTo).toHaveBeenCalledWith({ model: "p/m[low]", mode: "full" });
  });

  test("AC-15 one further press after a confirmed busy widening restores guarded", async () => {
    clocked();
    const ui = await busy(SHIFT_TAB, SHIFT_TAB);
    expect(ui.frame()).toContain("after turn");
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.frame()).not.toContain("after turn");
    await ui.finish();
    await ui.flush();
    expect(ui.mockSwitchTo).toHaveBeenCalledWith({ mode: "guarded" });
    expect(ui.host.current().mode).toBe("guarded");
  });

  test("AC-20 settlement before confirmation disarms the busy preview", async () => {
    clocked();
    const ui = await busy(SHIFT_TAB);
    await ui.finish();
    await ui.flush();
    expect(ui.frame()).not.toContain(WIDEN_HINT);
    // The press after the settlement opens a fresh preview rather than confirming the old one.
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(WIDEN_HINT);
  });

  test("AC-6 a ctrl-c that cancels the turn spends the preview it interrupted", async () => {
    clocked();
    const ui = await busy(SHIFT_TAB);
    expect(ui.frame()).toContain(PREVIEW_FACT);
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.cancel).toHaveBeenCalledTimes(1);
    // The interruption is not the confirming press: the preview went with the ctrl-c. The footer
    // now offers the quit instead, so the preview's own fact is what says the arm is spent.
    expect(ui.frame()).not.toContain(PREVIEW_FACT);
    // The press after the interruption opens a fresh preview rather than confirming the spent one,
    // so a turn cancelled with ctrl-c never carries a widening nobody confirmed.
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.frame()).toContain(PREVIEW_FACT);
    expect(ui.frame()).not.toContain("after turn");
    // And confirming that fresh preview is what queues full, behind the turn that must settle first.
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    await ui.finish();
    await ui.flush();
    expect(ui.mockSwitchTo).toHaveBeenCalledTimes(1);
    expect(ui.mockSwitchTo).toHaveBeenCalledWith({ mode: "full" });
  });
});

describe("ChatApp gives a pending approval the focus ahead of the mode controls", () => {
  test("AC-19 a pending approval ignores shift+tab", async () => {
    clocked();
    const ui = mount();
    await ui.resize(80, 24);
    ui.raise();
    expect(ui.asks.pending()).toHaveLength(1);
    ui.press(SHIFT_TAB);
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.host.current().mode).toBe("guarded");
    expect(ui.frame()).not.toContain(WIDEN_HINT);
  });

  test("AC-21 an approval answered during a preview leaves the next press a fresh preview", async () => {
    clocked();
    const ui = mount();
    await ui.resize(80, 24);
    ui.press(SHIFT_TAB);
    expect(ui.frame()).toContain(WIDEN_HINT);
    ui.raise();
    expect(ui.frame()).not.toContain(WIDEN_HINT);
    act(() => {
      ui.asks.resolve("a1", "deny");
    });
    await ui.flush();
    expect(ui.asks.pending()).toHaveLength(0);
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(WIDEN_HINT);
    // And the press after that one is the confirmation the preview was asking for.
    ui.press(SHIFT_TAB);
    await ui.flush();
    expect(ui.mockSwitchTo).toHaveBeenCalledTimes(1);
    expect(ui.mockSwitchTo).toHaveBeenCalledWith({ mode: "full" });
  });
});
