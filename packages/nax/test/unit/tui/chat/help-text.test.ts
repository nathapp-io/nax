/**
 * US-005 — the chat's keyboard keys and block, and its resource summary line.
 *
 * Two pure texts behind `/help`: the terminal controls the chat actually implements, and the
 * one-line catalog summary. `CHAT_KEYS` and the block derived from it are pinned word for word
 * here — every other help test composes its expectation from the exports, so this is the file
 * that says what they must be. The summary is pinned for the empty catalog (no line at all) and
 * for the singular/plural pairs a one-command or one-skill catalog produces.
 */
import { describe, expect, test } from "bun:test";
import { CHAT_KEYBOARD_HELP, CHAT_KEYS, resourceHelp } from "@/tui/chat/help-text";

/**
 * The key/action pairs of § Help keys, in order. A literal on purpose: this is the assertion
 * every other help test defers to, so comparing the export to itself would assert nothing.
 * US-005 reworded three rows — shift+tab now names the confirming press full mode needs, ctrl+c
 * separates discarding a draft (confirmed by a second press) from interrupting a turn, and up
 * says queued editing comes before history recall — and the order is unchanged.
 */
const TARGET_KEYS = [
  { key: "enter", action: "send" },
  { key: "shift+enter", action: "newline (also alt+enter, ctrl+j)" },
  { key: "pgup/pgdn", action: "scroll a page" },
  { key: "shift+up/down", action: "scroll a line" },
  { key: "home/end", action: "top / latest" },
  { key: "ctrl+o", action: "expand/collapse details" },
  { key: "ctrl+g", action: "jobs" },
  { key: "shift+tab", action: "cycle mode (full needs a second press to confirm)" },
  { key: "ctrl+t", action: "cycle reasoning effort" },
  { key: "ctrl+v", action: "paste image" },
  { key: "esc", action: "close overlay or interrupt turn" },
  { key: "ctrl+b", action: "move the running command to the background (twice in tmux)" },
  { key: "ctrl+c", action: "interrupt when running; idle, twice to discard a draft or quit" },
  { key: "ctrl+s", action: "steer the running turn (or interrupt and send)" },
  { key: "up", action: "edit queued messages, then history recall (empty prompt)" },
];

/**
 * The block as the feature spec writes it: the heading, then one `<key>  <action>` row per key
 * pair. A literal for the same reason `TARGET_KEYS` is one.
 */
const TARGET_KEYBOARD_HELP = [
  "Keyboard",
  "enter  send",
  "shift+enter  newline (also alt+enter, ctrl+j)",
  "pgup/pgdn  scroll a page",
  "shift+up/down  scroll a line",
  "home/end  top / latest",
  "ctrl+o  expand/collapse details",
  "ctrl+g  jobs",
  "shift+tab  cycle mode (full needs a second press to confirm)",
  "ctrl+t  cycle reasoning effort",
  "ctrl+v  paste image",
  "esc  close overlay or interrupt turn",
  "ctrl+b  move the running command to the background (twice in tmux)",
  "ctrl+c  interrupt when running; idle, twice to discard a draft or quit",
  "ctrl+s  steer the running turn (or interrupt and send)",
  "up  edit queued messages, then history recall (empty prompt)",
].join("\n");

describe("CHAT_KEYS", () => {
  test("AC-1 is the fifteen key/action pairs of the spec, in that order", () => {
    expect(CHAT_KEYS).toEqual(TARGET_KEYS);
  });

  test("holds no duplicate key and no row break inside a key or an action", () => {
    // A repeated key, or one carrying a row break, would put a row's action out of line with
    // every other row's — the block is one row per key.
    expect(new Set(CHAT_KEYS.map((entry) => entry.key)).size).toBe(CHAT_KEYS.length);
    expect(CHAT_KEYS.every((entry) => !entry.key.includes("\n") && !entry.action.includes("\n"))).toBe(true);
  });
});

describe("CHAT_KEYBOARD_HELP", () => {
  test("AC-2 is the sixteen-line block the spec fixes, joined with newlines", () => {
    expect(CHAT_KEYBOARD_HELP).toBe(TARGET_KEYBOARD_HELP);
  });

  test("AC-2 is the heading followed by one key/action row per CHAT_KEYS entry", () => {
    expect(CHAT_KEYBOARD_HELP.split("\n").slice(1)).toEqual(CHAT_KEYS.map((entry) => `${entry.key}  ${entry.action}`));
  });

  test("AC-2 names the sixteen rows the block has, Keyboard first", () => {
    const rows = CHAT_KEYBOARD_HELP.split("\n");
    expect(rows).toHaveLength(16);
    expect(rows[0]).toBe("Keyboard");
  });

  test("AC-13 names the queued-message recall, before history recall, as its last row", () => {
    // US-005: the row now says what Up offers after the queue is empty, so a reader knows the
    // history is still there behind it.
    expect(CHAT_KEYBOARD_HELP.split("\n").at(-1)).toBe("up  edit queued messages, then history recall (empty prompt)");
  });
});

describe("resourceHelp", () => {
  test("AC-2 an empty catalog has no summary line at all", () => {
    expect(resourceHelp(0, 0)).toBeUndefined();
  });

  test("AC-3 one command and two skills are both singular and plural as they count", () => {
    expect(resourceHelp(1, 2)).toBe("1 command · 2 skills — type / to search; /skills for details");
  });

  test("AC-4 three commands and one skill keep the plural command and singular skill", () => {
    expect(resourceHelp(3, 1)).toBe("3 commands · 1 skill — type / to search; /skills for details");
  });

  test("a catalog with skills only still has a summary line", () => {
    expect(resourceHelp(0, 1)).toBe("0 commands · 1 skill — type / to search; /skills for details");
  });

  test("a catalog with commands only still has a summary line", () => {
    expect(resourceHelp(1, 0)).toBe("1 command · 0 skills — type / to search; /skills for details");
  });
});
