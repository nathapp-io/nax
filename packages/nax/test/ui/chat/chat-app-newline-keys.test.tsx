/**
 * US-001 — the newline keys at the prompt, observed through the mounted `ChatApp`.
 *
 * Three encodings reach the prompt and each must leave one newline in the draft: the kitty
 * ctrl+j form a disambiguating terminal sends, the kitty shift+enter form the mouse input
 * translates xterm's modifyOtherKeys Enter into, and a legacy line feed (ctrl+j as it arrives
 * without any key mode). A bare CR still submits, which is also what a terminal that supports
 * neither requested mode sends for shift+enter. Every frame here is the screen's own output —
 * the draft is read back from what `host.send` is handed, not from an editor call.
 *
 * The mount helper is the one `chat-app-keys.test.tsx` uses (not exported), kept here with only
 * the verbs these four cases need.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { ChatApp } from "@/tui/chat";

const ESC = "\u001b";
/** What a terminal with kitty flag 1 sends for ctrl+j: codepoint 106 ('j'), modifier 5 (ctrl). */
const KITTY_CTRL_J = `${ESC}[106;5u`;
/** What the mouse input hands Ink for xterm's modifyOtherKeys shift+enter: return, modifier 2. */
const KITTY_SHIFT_ENTER = `${ESC}[13;2u`;
/** A legacy ctrl+j: the line feed every terminal sends for it. */
const LINE_FEED = "\n";
/** A bare carriage return — Enter, and also shift+enter from a terminal that ignores both modes. */
const RETURN = "\r";

const STATE: ChatHostState = {
  sessionId: "newline-session",
  mode: "guarded",
  model: "test-model",
  meta: {
    schemaVersion: 1,
    sessionId: "newline-session",
    cwd: "/repo",
    mode: "ask",
    model: "test-model",
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
    costUsd: 0,
  },
};

afterEach(() => {
  cleanup();
  mock.restore();
});

/**
 * The mounted screen over a typed fake host whose `send` stays open until the test ends, so the
 * screen sees a turn in flight exactly as it does under `chat-app-keys.test.tsx`. Verbs run
 * inside `act`, so a frame read after one is the frame the key produced.
 */
function mount() {
  const state = STATE;
  const gate = Promise.withResolvers<void>();
  // The turn stays in flight for the whole test, as a real one does until the host settles it.
  const send = mock<ChatHost["send"]>(async () => {
    await gate.promise;
  });
  const host: ChatHost = {
    repoRoot: "/repo",
    models: [state.model],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: () => state,
    notice: () => undefined,
    send,
    cancel: mock(() => {}),
    close: mock(async () => {}),
    start: async () => {},
    clear: async () => {},
    resume: async () => {},
    switchTo: async () => {},
    listSessions: async () => [],
  };
  const ui = render(<ChatApp host={host} />);
  const press = (sequence: string): void =>
    act(() => {
      ui.stdin.write(sequence);
    });
  /** One keypress per frame, the way a terminal delivers typing. */
  const type = (text: string): void => {
    for (const char of text) press(char);
  };
  /** Return on its own, for a case that typed its draft a keypress at a time. */
  const submitTyped = (): Promise<void> =>
    Promise.resolve(
      act(async () => {
        ui.stdin.write(RETURN);
      }),
    );
  return { ui, send, press, type, submitTyped };
}

/** A mounted screen on a 30-row terminal with `hello` typed into the prompt. */
async function typedHello() {
  const screen = mount();
  await Promise.resolve(
    act(async () => {
      Object.defineProperty(screen.ui.stdout, "columns", { value: 80, configurable: true });
      Object.defineProperty(screen.ui.stdout, "rows", { value: 30, configurable: true });
      screen.ui.stdout.emit("resize");
    }),
  );
  screen.type("hello");
  return screen;
}

/** The draft the screen handed `host.send` on its one call. */
function sentText(send: ReturnType<typeof mount>["send"]): string | undefined {
  return send.mock.calls[0]?.[0];
}

describe("ChatApp newline keys", () => {
  test("AC-15 the kitty ctrl+j form inserts a newline instead of being dropped", async () => {
    const ui = await typedHello();
    ui.press(KITTY_CTRL_J);
    ui.type("x");
    await ui.submitTyped();
    expect(ui.send).toHaveBeenCalledTimes(1);
    expect(sentText(ui.send)).toBe("hello\nx");
  });

  test("AC-16 the translated xterm shift+enter inserts a newline", async () => {
    const ui = await typedHello();
    ui.press(KITTY_SHIFT_ENTER);
    ui.type("x");
    await ui.submitTyped();
    expect(ui.send).toHaveBeenCalledTimes(1);
    expect(sentText(ui.send)).toBe("hello\nx");
  });

  test("AC-17 a lone line feed still inserts a newline", async () => {
    const ui = await typedHello();
    ui.press(LINE_FEED);
    ui.type("x");
    await ui.submitTyped();
    expect(ui.send).toHaveBeenCalledTimes(1);
    expect(sentText(ui.send)).toBe("hello\nx");
  });

  test("AC-18 a bare CR submits the draft as it stands", async () => {
    const ui = await typedHello();
    ui.press(RETURN);
    expect(ui.send).toHaveBeenCalledTimes(1);
    expect(sentText(ui.send)).toBe("hello");
  });
});
