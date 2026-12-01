/**
 * US-001 — the newline-key translation the chat's mouse input applies before Ink sees a key.
 *
 * Two layers are pinned here. `translateNewlineKeys` is the pure rule: xterm's modifyOtherKeys
 * Enter form becomes the kitty form with the same modifier, and everything else — a bare CR, a
 * legacy line feed, another modifyOtherKeys key — comes back unchanged. The `createMouseInput`
 * cases drive a real source and read the adapter's own Ink stream, so the translation is proven
 * where it is wired (AC-9 to AC-12), not by calling the function again.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createMouseInput, type MouseEvent, type MouseInput } from "@/tui/chat/mouse-input";
import { DISABLE_KEY_MODES, ENABLE_KEY_MODES, translateNewlineKeys } from "@/tui/chat/newline-keys";

const ESC = "\u001b";
/** xterm's modifyOtherKeys Enter form with the shift modifier. */
const XTERM_SHIFT_ENTER = `${ESC}[27;2;13~`;
/** The kitty form of the same key: codepoint 13 (return) with modifier 2 (shift). */
const KITTY_SHIFT_ENTER = `${ESC}[13;2u`;
/** An SGR wheel-up report: the bytes `filterReports` removes before the translation runs. */
const WHEEL_UP = `${ESC}[<64;3;4M`;

const inputs: MouseInput[] = [];
afterEach(() => {
  for (const input of inputs) input.dispose();
  inputs.length = 0;
});

/**
 * A `createMouseInput` over a writable source, with the Ink stream's text and the emitted mouse
 * events collected. The harness is the same shape `mouse-input.test.ts` drives — a `PassThrough`
 * stands in for the terminal — kept local because that file's helper is not exported.
 */
function setup() {
  const source = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode: mock((_mode: boolean) => source),
    ref: mock(() => source),
    unref: mock(() => source),
  });
  const input = createMouseInput(source);
  inputs.push(input);
  const events: MouseEvent[] = [];
  input.events.subscribe((event) => events.push(event));
  return { source, input, events };
}

/** Everything the adapter has written to Ink so far. */
function readText(input: MouseInput): string {
  return input.stdin.read()?.toString() ?? "";
}

describe("translateNewlineKeys", () => {
  test.each([
    ["AC-1", XTERM_SHIFT_ENTER, KITTY_SHIFT_ENTER],
    ["AC-2", `${ESC}[27;3;13~`, `${ESC}[13;3u`],
    ["AC-3", `a${XTERM_SHIFT_ENTER}b${XTERM_SHIFT_ENTER}`, `a${KITTY_SHIFT_ENTER}b${KITTY_SHIFT_ENTER}`],
    ["AC-4", "\n", "\n"],
    ["AC-5", "\r", "\r"],
    ["AC-6", `${ESC}[27;5;105~`, `${ESC}[27;5;105~`],
  ] satisfies [string, string, string][])("%s rewrites only the modifyOtherKeys Enter form", (_ac, keys, expected) => {
    expect(translateNewlineKeys(keys)).toBe(expected);
  });
});

describe("key mode constants", () => {
  test("AC-7 ENABLE_KEY_MODES pushes kitty disambiguate and asks for modifyOtherKeys mode 1", () => {
    expect(ENABLE_KEY_MODES).toBe(`${ESC}[>1u${ESC}[>4;1m`);
  });

  test("AC-8 DISABLE_KEY_MODES pops the kitty flags and restores modifyOtherKeys", () => {
    expect(DISABLE_KEY_MODES).toBe(`${ESC}[<u${ESC}[>4m`);
  });
});

describe("createMouseInput — newline keys", () => {
  test("AC-9 forwards xterm's shift+Enter to Ink as the kitty form", () => {
    const { source, input } = setup();
    source.write(XTERM_SHIFT_ENTER);
    expect(readText(input)).toBe(KITTY_SHIFT_ENTER);
  });

  test("AC-10 still emits the mouse event of a report sent with a modifyOtherKeys Enter", () => {
    const { source, events } = setup();
    source.write(`${WHEEL_UP}${XTERM_SHIFT_ENTER}`);
    expect(events).toEqual([{ kind: "wheelUp", button: "none", x: 3, y: 4 }]);
  });

  test("AC-11 forwards only the translated key when a report and the Enter arrive in one chunk", () => {
    const { source, input } = setup();
    source.write(`${WHEEL_UP}${XTERM_SHIFT_ENTER}`);
    expect(readText(input)).toBe(KITTY_SHIFT_ENTER);
  });

  test("AC-12 forwards a legacy line feed unchanged", () => {
    const { source, input } = setup();
    source.write("\n");
    expect(readText(input)).toBe("\n");
  });
});
