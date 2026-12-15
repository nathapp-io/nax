/**
 * US-002 — the keys the screen already binds, in the kitty encodings the requested key modes
 * bring, observed through the mounted `ChatApp`.
 *
 * Requesting the kitty keyboard protocol changes what a terminal sends for every key it
 * disambiguates, so the keys nax binds have to be pinned in their kitty form *before* the
 * request goes out: these are characterization cases, and they pass without the story's
 * production change. Escape twice still cancels a running turn once, ctrl-c still cancels and
 * arms the footer's quit hint, shift+tab still cycles the mode, and alt+enter is still a
 * prompt newline.
 *
 * Every frame here is the screen's own output: the cancel counts are the host's calls and the
 * mode is what the footer draws, never a hook's return value. The fixture is the shared
 * `mountChatPicker`, whose `switchTo` the case supplies — the same one `effort-keys.test.tsx`
 * uses, so a mode switch lands in the frame the case reads.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mountChatPicker } from "@test/helpers";
import { cleanup } from "ink-testing-library";
import { act } from "react";
import { _chatKeyDeps } from "@/tui/chat/useChatKeys";

/** What kitty flag 1 sends for Esc: the codepoint alone, no modifier. */
const KITTY_ESC = "\u001b[27u";
/** What kitty flag 1 sends for ctrl+c: codepoint 99 ('c'), modifier 5 (ctrl). */
const KITTY_CTRL_C = "\u001b[99;5u";
/** What kitty flag 1 sends for shift+tab: codepoint 9 (tab), modifier 2 (shift). */
const KITTY_SHIFT_TAB = "\u001b[9;2u";
/** What kitty flag 1 sends for alt+enter: codepoint 13 (return), modifier 3 (alt). */
const KITTY_ALT_ENTER = "\u001b[13;3u";
/** The legacy shift+tab every terminal already sends. */
const SHIFT_TAB = "\u001b[Z";
const RETURN = "\r";

/** The footer's two mode segments, as the theme draws them. */
const GUARDED_MODE = "⏵ guarded";
const FULL_MODE = "⏵⏵ full";
const QUIT_HINT = "press ctrl-c again to quit";

const originalNow = _chatKeyDeps.now;
afterEach(() => {
  cleanup();
  _chatKeyDeps.now = originalNow;
});

type Screen = ReturnType<typeof mountChatPicker>;

/** The whole drawn frame as one string, so a case can ask what it carries anywhere. */
function frameText(rows: readonly string[]): string {
  return rows.join("\n");
}

/** The frame a promise the screen was waiting on has produced. */
function settle(ui: Screen): Promise<void> {
  return ui.settle();
}

/** Return on its own, for a case that typed its draft a keypress at a time. */
function submitTyped(ui: Screen): Promise<void> {
  return Promise.resolve(
    act(async () => {
      ui.ui.stdin.write(RETURN);
    }),
  );
}

/** A mounted screen whose scripted turn is running: `hello` sent, and `turn_start` emitted. */
async function runningTurn(): Promise<Screen> {
  const ui = mountChatPicker();
  await ui.submit("hello");
  ui.emit({ type: "turn_start" });
  return ui;
}

/** A screen with no turn running, whose `switchTo` applies the switch to the session it reports. */
function idleScreen(): Screen {
  const ui = mountChatPicker({
    current: { mode: "guarded" },
    switchTo: async (next) => {
      Object.assign(ui.host.current(), next);
    },
  });
  return ui;
}

describe("ChatApp kitty keys", () => {
  test("US-002 AC-6 two kitty escapes cancel one running turn once", async () => {
    const ui = await runningTurn();
    ui.press(KITTY_ESC);
    ui.press(KITTY_ESC);
    expect(ui.host.cancel).toHaveBeenCalledTimes(1);
  });

  test("US-002 AC-7 one kitty ctrl-c cancels the running turn once", async () => {
    const ui = await runningTurn();
    ui.press(KITTY_CTRL_C);
    expect(ui.host.cancel).toHaveBeenCalledTimes(1);
  });

  test("US-002 AC-8 one kitty ctrl-c makes the footer offer the quit", async () => {
    // The footer's hint is armed on the chat key clock: a fixed one keeps the window open.
    _chatKeyDeps.now = () => 0;
    const ui = await runningTurn();
    ui.press(KITTY_CTRL_C);
    expect(ui.rows().at(-1) ?? "").toContain(QUIT_HINT);
  });

  test("US-002 AC-9 legacy shift+tab confirms a widening of an idle guarded session", async () => {
    const ui = idleScreen();
    expect(frameText(ui.rows())).toContain(GUARDED_MODE);
    // US-003: the first press shows the preview and leaves the mode where it is; the second,
    // in either encoding, is the one that widens it.
    ui.press(SHIFT_TAB);
    await settle(ui);
    expect(ui.host.current().mode).toBe("guarded");
    ui.press(SHIFT_TAB);
    await settle(ui);
    expect(ui.host.current().mode).toBe("full");
    expect(frameText(ui.rows())).toContain(FULL_MODE);
  });

  test("US-002 AC-10 kitty shift+tab narrows a full session at once", async () => {
    const ui = idleScreen();
    ui.press(SHIFT_TAB);
    await settle(ui);
    ui.press(KITTY_SHIFT_TAB);
    await settle(ui);
    expect(frameText(ui.rows())).toContain(FULL_MODE);
    // Narrowing is never previewed: one press takes the permission back.
    ui.press(KITTY_SHIFT_TAB);
    await settle(ui);
    expect(ui.host.current().mode).toBe("guarded");
    expect(frameText(ui.rows())).toContain(GUARDED_MODE);
    expect(frameText(ui.rows())).not.toContain(FULL_MODE);
  });

  test("US-002 AC-11 kitty alt+enter still inserts a prompt newline", async () => {
    const ui = mountChatPicker();
    for (const char of "hello") ui.press(char);
    ui.press(KITTY_ALT_ENTER);
    ui.press("x");
    await submitTyped(ui);
    expect(ui.host.send).toHaveBeenCalledTimes(1);
    expect(ui.host.send).toHaveBeenCalledWith("hello\nx", expect.any(Function));
  });
});
