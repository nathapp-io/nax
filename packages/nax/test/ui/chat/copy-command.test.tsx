/**
 * `/copy [N]` on the mounted screen: a reply is streamed by the scripted host, the command is
 * typed with the keys a terminal sends, and what reached the clipboard is read off the
 * clipboard's injected terminal write (the OSC 52 sequence every copy sends first).
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mountChatPicker as mount } from "@test/helpers";
import { cleanup } from "ink-testing-library";
import { _clipboardDeps, osc52 } from "@/tui/chat/clipboard";

const RETURN = "\r";
const DOWN = "\x1b[B";
const ESCAPE = "\x1b";
const USAGE = { inputTokens: 0, outputTokens: 0 };

const original = { ..._clipboardDeps };
const write = mock((_text: string): void => {});

beforeEach(() => {
  write.mockClear();
  Object.assign(_clipboardDeps, { write, platform: "linux", inTmux: () => false });
});
afterEach(() => {
  cleanup();
  Object.assign(_clipboardDeps, original);
});

/** The copies the screen made, decoded from the OSC 52 writes. */
function copied(): string[] {
  return write.mock.calls.map(([sequence]) => sequence).filter((sequence) => sequence.startsWith("\u001b]52;"));
}

async function withReply(text: string) {
  const ui = mount();
  await ui.submit("hello");
  ui.emit({ type: "text_delta", round: 1, text });
  ui.emit({ type: "turn_end", status: "completed", output: "", costUsd: 0, usage: USAGE });
  await ui.finish();
  return ui;
}

describe("/copy on the chat screen", () => {
  test("a reply without code copies whole, and an OSC-only write reports a request", async () => {
    const ui = await withReply("the answer");
    await ui.submit("/copy");
    await ui.settle();
    expect(copied()).toEqual([osc52("the answer")]);
    expect(ui.rows().join("\n")).toContain("Copy requested");
    expect(ui.rows().join("\n")).not.toContain("copied 10 chars");
    expect(ui.rows().join("\n")).not.toContain("Copy response");
  });

  test("a reply with a code block opens the picker; choosing the block copies only its body", async () => {
    const ui = await withReply("run this:\n```sh\nbun run test\n```");
    await ui.submit("/copy");
    await ui.settle();
    const frame = ui.rows().join("\n");
    expect(frame).toContain("Copy response");
    expect(frame).toContain("Full response");
    expect(frame).toContain("sh  bun run test");
    expect(copied()).toEqual([]);
    ui.press(DOWN);
    ui.press(RETURN);
    await ui.settle();
    expect(copied()).toEqual([osc52("bun run test")]);
    expect(write.mock.calls).toEqual([[osc52("bun run test")]]);
    expect(ui.rows().join("\n")).toContain("Copy requested");
    expect(ui.rows().join("\n")).not.toContain("copied 12 chars");
    expect(ui.rows().join("\n")).not.toContain("Copy response");
  });

  test("a /copy typed while the turn runs waits for it, like every built-in", async () => {
    const ui = mount();
    await ui.submit("hello");
    ui.emit({ type: "text_delta", round: 1, text: "streaming" });
    await ui.submit("/copy");
    expect(copied()).toEqual([]);
    expect(ui.rows().join("\n")).toContain("wait for the turn to finish");
  });

  test("escape closes the copy picker without copying", async () => {
    const ui = await withReply("```\nx\n```");
    await ui.submit("/copy");
    await ui.settle();
    ui.press(ESCAPE);
    await ui.settle();
    expect(copied()).toEqual([]);
    expect(ui.rows().join("\n")).not.toContain("Copy response");
  });

  test("before any reply the screen says there is nothing to copy", async () => {
    const ui = mount();
    await ui.submit("/copy");
    await ui.settle();
    expect(ui.rows().join("\n")).toContain("no response to copy yet");
    expect(copied()).toEqual([]);
  });

  test("a number past the oldest response says how many there are", async () => {
    const ui = await withReply("only one");
    await ui.submit("/copy 2");
    await ui.settle();
    expect(ui.rows().join("\n")).toContain("only 1 response to copy");
  });
});
