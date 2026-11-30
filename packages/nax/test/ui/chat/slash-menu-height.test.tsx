/**
 * The slash menu's height follows the terminal.
 *
 * A bare `/` on a tall terminal used to draw the eight-row cap and `… 118 more`; the menu now
 * asks a third of the screen's height for its rows, so a fifty-row terminal lists fifteen
 * commands before it discloses the rest. Each frame here is the screen's own output, driven by
 * the key sequences a terminal sends, so the assertions are about what the user sees. The host
 * carries no catalog, so every row drawn is a built-in and its order is `COMMANDS`' own. The
 * screen reports its size through a `resize` event because `ink-testing-library`'s stream
 * carries no rows until one is defined.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { ChatApp } from "@/tui/chat";
import { COMMANDS } from "@/tui/chat/slash-commands";

/** The rows a slash query's menu draws at the two terminal sizes this story names. */
const TALL = { columns: 120, rows: 50 } as const;
const SHORT = { columns: 80, rows: 24 } as const;

/** The commands a menu row names: `❯ /help` and `  /mode` both answer `/help` and `/mode`. */
const ROW_COMMAND = /\/([a-z]+)/;

const STATE: ChatHostState = {
  sessionId: "height-session",
  mode: "guarded",
  model: "height-model",
  meta: {
    schemaVersion: 1,
    sessionId: "height-session",
    cwd: "/repo",
    mode: "ask",
    model: "height-model",
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
    costUsd: 0,
  },
};

/** A mounted screen over a typed fake host that has no catalog, at a given terminal size. */
async function screen(size: { readonly columns: number; readonly rows: number }) {
  const host: ChatHost = {
    repoRoot: "/repo",
    models: [STATE.model],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: () => STATE,
    notice: () => undefined,
    send: mock<ChatHost["send"]>(async () => {}),
    cancel: mock(() => {}),
    close: mock(async () => {}),
    start: async () => {},
    clear: async () => {},
    resume: mock(async (_input: { id?: string }) => {}),
    switchTo: async () => {},
    listSessions: async () => [],
  };
  const ui = render(<ChatApp host={host} />);
  await Promise.resolve(
    act(async () => {
      Object.defineProperty(ui.stdout, "columns", { value: size.columns, configurable: true });
      Object.defineProperty(ui.stdout, "rows", { value: size.rows, configurable: true });
      ui.stdout.emit("resize");
    }),
  );
  /** The frame's rows as the terminal shows them: no escape codes, no trailing blanks. */
  const rows = (): string[] =>
    Bun.stripANSI(ui.lastFrame() ?? "")
      .split("\n")
      .map((row) => row.trimEnd());
  /** One keypress per frame, the way a terminal delivers typing. */
  const type = (text: string): void => {
    for (const char of text) {
      act(() => {
        ui.stdin.write(char);
      });
    }
  };
  /**
   * The menu's own rows: everything under the prompt and above the footer, which is the last
   * row. The input draws its closing rule directly under the text, so the menu starts two rows
   * below the prompt's own.
   */
  const menu = (): string[] => {
    const frame = rows();
    return frame.slice(frame.indexOf("> /") + 2, -1);
  };
  return { ui, rows, type, menu };
}

/** The commands the menu's rows name, in the order they are drawn. */
function commandsDrawn(menu: readonly string[]): string[] {
  return menu.map((row) => ROW_COMMAND.exec(row)?.[1] ?? row);
}

afterEach(() => {
  cleanup();
  mock.restore();
});

describe("SlashMenu height on a tall terminal", () => {
  test("height AC-9 a 120x50 terminal lists fifteen commands from /help to /compact", async () => {
    const ui = await screen(TALL);
    ui.type("/");
    const drawn = ui.menu();
    expect(drawn).toHaveLength(16);
    // The overflow row is the last: the fifteen above it are the first fifteen built-ins, in
    // `COMMANDS` order, so the window ends on `/compact`.
    expect(commandsDrawn(drawn.slice(0, -1))).toEqual(COMMANDS.slice(0, 15));
    expect(drawn.at(-2)).toContain("/compact");
  });

  test("height AC-10 that menu's last row is `  … 3 more`", async () => {
    const ui = await screen(TALL);
    ui.type("/");
    expect(ui.menu().at(-1)).toBe("  … 3 more");
  });
});

describe("SlashMenu height on a 24-row terminal", () => {
  test("height AC-11 an 80x24 terminal lists seven commands from /help to /clear", async () => {
    const ui = await screen(SHORT);
    ui.type("/");
    const drawn = ui.menu();
    expect(drawn).toHaveLength(8);
    expect(commandsDrawn(drawn.slice(0, -1))).toEqual(COMMANDS.slice(0, 7));
    expect(drawn.at(-2)).toContain("/clear");
  });

  test("height AC-12 that menu's last row is `  … 11 more`", async () => {
    const ui = await screen(SHORT);
    ui.type("/");
    expect(ui.menu().at(-1)).toBe("  … 11 more");
  });
});
