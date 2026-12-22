/**
 * bounded-text.ts unit tests
 *
 * The capture window keeps a head verbatim, a rolling tail, and a marker line
 * reporting every discarded UTF-16 unit. The window must not depend on how the
 * text arrived (one append or many), and no cut may leave a lone surrogate.
 */

import { describe, expect, test } from "bun:test";
import { createBoundedText, OUTPUT_HEAD_CHARS, OUTPUT_TAIL_CHARS } from "@/utils/bounded-text";

/** The marker line, exactly as `text()` renders it. */
function marker(dropped: number): string {
  return `\n[nax] ${dropped} characters of output dropped\n`;
}

/** True when `value` contains a surrogate code unit with no partner. */
function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const GRINNING_FACE = "\u{1F600}";

describe("createBoundedText", () => {
  test("AC-1: returns 1,000 characters from one append unchanged, dropping nothing", () => {
    const bounded = createBoundedText();
    const input = "a".repeat(1_000);

    bounded.append(input);

    expect(bounded.text()).toBe(input);
    expect(bounded.droppedChars()).toBe(0);
  });

  test("AC-2: keeps a head-plus-tail's worth of output whole, with no marker line", () => {
    const bounded = createBoundedText();
    const input = "h".repeat(OUTPUT_HEAD_CHARS) + "t".repeat(OUTPUT_TAIL_CHARS);

    bounded.append(input);

    expect(bounded.text()).toBe(input);
    expect(bounded.text()).not.toContain("[nax]");
    expect(bounded.droppedChars()).toBe(0);
  });

  test("AC-3: keeps the head, the marker line and the tail around a 1,000,000-character hole", () => {
    const bounded = createBoundedText();

    bounded.append("H".repeat(OUTPUT_HEAD_CHARS));
    bounded.append("x".repeat(1_000_000));
    bounded.append("T".repeat(OUTPUT_TAIL_CHARS));

    expect(bounded.text()).toBe("H".repeat(OUTPUT_HEAD_CHARS) + marker(1_000_000) + "T".repeat(OUTPUT_TAIL_CHARS));
    expect(bounded.droppedChars()).toBe(1_000_000);
  });

  test("AC-4: renders head, marker and tail around the discarded middle", () => {
    const bounded = createBoundedText({ headChars: 4, tailChars: 4 });

    bounded.append("abcdefghijkl");

    expect(bounded.text()).toBe(`abcd${marker(4)}ijkl`);
    expect(bounded.droppedChars()).toBe(4);
  });

  test("AC-5: one character per append produces the same text as one append of the whole string", () => {
    const oneShot = createBoundedText({ headChars: 4, tailChars: 4 });
    oneShot.append("abcdefghijkl");
    const incremental = createBoundedText({ headChars: 4, tailChars: 4 });
    for (const char of "abcdefghijkl") incremental.append(char);

    expect(incremental.text()).toBe(oneShot.text());
    expect(incremental.droppedChars()).toBe(oneShot.droppedChars());
  });

  test("AC-6: never splits a surrogate pair at either cut, and counts the moved units as dropped", () => {
    const bounded = createBoundedText({ headChars: 4, tailChars: 4 });
    // "abc" + astral (straddles the head cut at 4) + 20 x + astral (straddles the
    // tail cut) + "yyy" — 30 UTF-16 units in all.
    bounded.append(`abc${GRINNING_FACE}${"x".repeat(20)}${GRINNING_FACE}yyy`);

    const output = bounded.text();

    expect(hasLoneSurrogate(output)).toBe(false);
    // Only "abc" and "yyy" survive: every unit of both astral characters — the
    // one evicted from the head and the one evicted from the tail included — is
    // reported as dropped.
    expect(output).toBe(`abc${marker(24)}yyy`);
    expect(bounded.droppedChars()).toBe(24);
  });

  test("AC-7: never splits a surrogate pair whose halves arrive in separate appends", () => {
    const bounded = createBoundedText({ headChars: 4, tailChars: 4 });

    bounded.append("abc\uD83D");
    bounded.append("\uDE00");
    bounded.append("x".repeat(20));

    const output = bounded.text();

    expect(hasLoneSurrogate(output)).toBe(false);
    expect(output).toBe(`abc${marker(18)}xxxx`);
    expect(bounded.droppedChars()).toBe(18);
  });

  test("an empty append changes nothing", () => {
    const bounded = createBoundedText({ headChars: 4, tailChars: 4 });

    bounded.append("abcd");
    bounded.append("");
    bounded.append("efgh");

    expect(bounded.text()).toBe("abcdefgh");
    expect(bounded.droppedChars()).toBe(0);
  });
});
