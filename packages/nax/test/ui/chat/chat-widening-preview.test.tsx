/**
 * US-003 — what the widening preview and the `/mode` picker's full row say, at the three
 * terminal sizes the story supports.
 *
 * Every case mounts the real `ChatApp`, sets the terminal size, and reads the frame the screen
 * drew: the phrases that describe full mode, and whether a narrow row still carries them whole.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { ChatApp } from "@/tui/chat";

const SHIFT_TAB = "\x1b[Z";
const DOWN = "\x1b[B";
const RETURN = "\r";

/** The three sizes the story checks, as columns × rows. */
const SIZES = [
  [32, 10],
  [42, 12],
  [80, 24],
] as const;

const STATE: ChatHostState = {
  sessionId: "preview-session",
  mode: "guarded",
  model: "p/m",
  meta: {
    schemaVersion: 1,
    sessionId: "preview-session",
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

const AVAILABLE: ChatHostState["sandbox"] = { kind: "available", backend: "srt", network: "open" };
const UNAVAILABLE: ChatHostState["sandbox"] = {
  kind: "unavailable",
  backend: "srt",
  reason: "missing",
};
const DISABLED: ChatHostState["sandbox"] = { kind: "disabled" };

afterEach(() => {
  cleanup();
  mock.restore();
});

/** The mounted screen over a typed fake host reporting `sandbox`, sized by `resize`. */
function mount(options: { readonly sandbox?: ChatHostState["sandbox"] } = {}) {
  const state: ChatHostState = {
    ...STATE,
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
  };
  const switchTo = mock<ChatHost["switchTo"]>(async (next) => {
    Object.assign(state, next);
  });
  const host: ChatHost = {
    repoRoot: "/repo",
    models: [state.model],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: () => state,
    notice: () => undefined,
    send: async () => {},
    cancel: () => {},
    close: async () => {},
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
  const press = (sequence: string): void =>
    act(() => {
      ui.stdin.write(sequence);
    });
  const type = (text: string): void => {
    for (const char of text) press(char);
  };
  const flush = async (): Promise<void> => {
    for (let turn = 0; turn < 5; turn++) {
      await Promise.resolve(
        act(async () => {
          await Promise.resolve();
        }),
      );
    }
  };
  const submit = async (text: string): Promise<void> => {
    type(text);
    press(RETURN);
    await flush();
  };
  const resize = (columns: number, terminalRows: number): Promise<void> =>
    Promise.resolve(
      act(async () => {
        Object.defineProperty(ui.stdout, "columns", { value: columns, configurable: true });
        Object.defineProperty(ui.stdout, "rows", { value: terminalRows, configurable: true });
        ui.stdout.emit("resize");
      }),
    );
  return { ui, host, switchTo, rows, frame, press, type, flush, submit, resize };
}

/** A screen of the given size with a widening preview armed on it. */
async function armed(columns: number, rows: number, sandbox: ChatHostState["sandbox"] | undefined) {
  const ui = mount(sandbox === undefined ? {} : { sandbox });
  await ui.resize(columns, rows);
  ui.press(SHIFT_TAB);
  await ui.flush();
  return ui;
}

describe("ChatApp states what full mode means", () => {
  test.each(SIZES)("AC-1 the highlighted /mode full row describes Fewer prompts at %ix%i", async (columns, rows) => {
    const ui = mount({ sandbox: AVAILABLE });
    await ui.resize(columns, rows);
    await ui.submit("/mode");
    expect(ui.frame()).toContain("Permission mode");
    ui.press(DOWN);
    await ui.flush();
    // The phrase is whole on the row that names the mode it widens to, at every size.
    expect(ui.rows().some((row) => row.includes("full") && row.includes("Fewer prompts"))).toBe(true);
  });

  test.each(SIZES)("AC-2 an available sandbox reads Sandbox on at %ix%i", async (columns, rows) => {
    const ui = await armed(columns, rows, AVAILABLE);
    expect(ui.frame()).toContain("Fewer prompts");
    expect(ui.frame()).toContain("Sandbox on");
    expect(ui.switchTo).not.toHaveBeenCalled();
  });

  test.each(SIZES)("AC-3 an unavailable sandbox reads Outside sandbox at %ix%i", async (columns, rows) => {
    const ui = await armed(columns, rows, UNAVAILABLE);
    expect(ui.frame()).toContain("Fewer prompts");
    expect(ui.frame()).toContain("Outside sandbox");
  });

  test.each(SIZES)("AC-4 a disabled sandbox reads Sandbox off at %ix%i", async (columns, rows) => {
    const ui = await armed(columns, rows, DISABLED);
    expect(ui.frame()).toContain("Sandbox off");
  });

  test.each(SIZES)("AC-4 a host that reports no sandbox reads Sandbox off at %ix%i", async (columns, rows) => {
    const ui = await armed(columns, rows, undefined);
    expect(ui.frame()).toContain("Sandbox off");
  });

  test.each(SIZES)("AC-5 the web approval exception is readable at %ix%i", async (columns, rows) => {
    const ui = await armed(columns, rows, AVAILABLE);
    expect(ui.frame()).toContain("Web may ask");
  });

  test("AC-2 AC-5 the whole preview fits one row at 80x24", async () => {
    const ui = await armed(80, 24, AVAILABLE);
    expect(ui.rows()).toContain("Fewer prompts · Sandbox on · Web may ask");
  });
});
