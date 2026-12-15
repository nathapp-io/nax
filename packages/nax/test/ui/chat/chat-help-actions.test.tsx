/**
 * US-005 — what a Help row's Return does, and the two rows that only stage their command.
 *
 * `/help` used to run every row's command on Return, `/clear` and `/quit` included: one press
 * on either ended the session the user was reading about. Each built-in row now advertises
 * what Return does with it — and the two that end the session advertise that they stage the
 * line into the prompt instead. Submitting that staged line is what clears the conversation or
 * closes the host, and it then takes the ordinary typed-command path, close confirmation
 * included. The heading and the key rows name no command and only dismiss.
 *
 * Every frame here is the screen's own output at 80 columns: `/help` is typed with the keys a
 * terminal sends, the rows are read back off the frame, and what the screen asked the host to
 * do is read off the typed fake host. The rows are read at fifty terminal rows so the whole
 * overlay is drawn — the paging cases live in `chat-help-overlay-keys.test.tsx`.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { assertDefined } from "@test/helpers";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { type ChatHistory, type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { ChatApp } from "@/tui/chat";
import { COMMANDS } from "@/tui/chat/slash-commands";

const RETURN = "\r";
const DOWN = "\x1b[B";
/** The pointer the picker draws on the row it would choose, and the blank of an unchosen row. */
const POINTER = "❯";
/** The overlay's title, and the hint its footer promises while it is open. */
const HELP_TITLE = "Help";
const ESC_HINT = "esc to close help";
/** What Return does on an ordinary Help row, and on one that stages its command (US-005). */
const RUN_HINT = "Enter runs";
const STAGE_HINT = "Enter stages";
/** The placeholder an idle prompt draws: the screen's proof that the input is back. */
const INPUT_PLACEHOLDER = 'Try "explain how nax run picks a model" · / for commands';
/** The welcome card's stable label, and the row a resumed conversation replays. */
const WELCOME = "skills 0 · commands 0";
const EARLIER = "earlier question";
const HISTORY: ChatHistory = { messages: [{ role: "user", content: EARLIER }] };
/** The two built-ins whose Help row stages the command rather than running it (US-005). */
const STAGED = ["clear", "quit"] as const;

/** The index of a built-in's row in the overlay: the built-ins are listed in `COMMANDS` order. */
function rowIndex(name: string): number {
  return COMMANDS.indexOf(name as (typeof COMMANDS)[number]);
}

/** The heading above the key rows is the entry after the last built-in. */
const KEYBOARD_INDEX = COMMANDS.length;

function session(id: string): ChatHostState {
  return {
    sessionId: id,
    mode: "guarded",
    model: "help-model",
    meta: {
      schemaVersion: 1,
      sessionId: id,
      cwd: "/repo",
      mode: "ask",
      model: "help-model",
      bashApproval: "gated",
      title: null,
      createdAt: "now",
      updatedAt: null,
      costUsd: 0,
    },
  };
}

interface MountOptions {
  /** The host's close confirmation, for the cases that stage `/quit`. */
  readonly confirmBeforeClose?: ChatHost["confirmBeforeClose"];
  /** The conversation the session opens with. */
  readonly history?: ChatHistory;
}

/**
 * The mounted screen over a typed fake host whose `/clear` opens a fresh session the way a
 * real one does: `clear()` replaces the session id and empties the conversation, which is what
 * the screen rebuilds its transcript from.
 */
function mount(options: MountOptions = {}) {
  let state = session("help-session");
  let history: ChatHistory = options.history ?? { messages: [] };
  const clear = mock(async () => {
    state = session("fresh-session");
    history = { messages: [] };
  });
  const close = mock(async () => {});
  const send = mock<ChatHost["send"]>(async () => {});
  const host: ChatHost = {
    repoRoot: "/repo",
    models: [state.model],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    ...(options.confirmBeforeClose === undefined ? {} : { confirmBeforeClose: options.confirmBeforeClose }),
    current: () => state,
    history: () => history,
    notice: () => undefined,
    send,
    cancel: mock(() => {}),
    close,
    start: async () => {},
    clear,
    resume: mock(async () => {}),
    switchTo: mock(async () => {}),
    listSessions: async () => [],
  };
  const ui = render(<ChatApp host={host} />);
  /** The frame's rows as the terminal shows them: no escape codes, no trailing blanks. */
  const rows = (): string[] =>
    Bun.stripANSI(ui.lastFrame() ?? "")
      .split("\n")
      .map((row) => row.trimEnd());
  const frame = (): string => rows().join("\n");
  /** Give the screen the story's terminal size: ink's testing stream reports none of its own. */
  const resize = async (columns: number, terminalRows: number): Promise<void> => {
    await Promise.resolve(
      act(async () => {
        Object.defineProperty(ui.stdout, "columns", { value: columns, configurable: true });
        Object.defineProperty(ui.stdout, "rows", { value: terminalRows, configurable: true });
        ui.stdout.emit("resize");
      }),
    );
  };
  /** Drain the microtasks a command's own `await`s run, with no wall-clock wait. */
  const flush = async (): Promise<void> => {
    for (let turn = 0; turn < 5; turn++) {
      await Promise.resolve(
        act(async () => {
          await Promise.resolve();
        }),
      );
    }
  };
  /** One keypress in its own act, so the frame read afterwards is the frame it produced. */
  const press = (sequence: string): void =>
    act(() => {
      ui.stdin.write(sequence);
    });
  /** A line typed one keypress at a time, then the return that submits it. */
  const submit = async (text: string): Promise<void> => {
    for (const char of text) press(char);
    press(RETURN);
    await flush();
  };
  /** Return on the prompt as it stands, and let what it started settle. */
  const submitTyped = async (): Promise<void> => {
    press(RETURN);
    await flush();
  };
  /** Down arrow `times` times, one keypress each, as a terminal delivers them. */
  const moveDown = (times: number): void => {
    for (let step = 0; step < times; step++) press(DOWN);
  };
  /** The row the pointer sits on. */
  const pointerRow = (): string => rows().find((row) => row.startsWith(POINTER)) ?? "";
  /** The prompt's text row: the screen's own proof of what the composer holds. */
  const promptRow = (): string => {
    const row = rows()
      .filter((line) => line.startsWith("> "))
      .at(-1);
    assertDefined(row, "the prompt's text row");
    return row;
  };
  /** One built-in's row as the overlay draws it: past the pointer's two columns. */
  const rowFor = (name: string): string => {
    const row = rows().find((line) => line.slice(2).startsWith(`/${name} `));
    assertDefined(row, `the overlay's /${name} row`);
    return row;
  };
  /** One keyboard row as the overlay draws it: its key padded, then its action. */
  const keyRow = (key: string): string => {
    const row = rows().find((line) => line.slice(2).startsWith(`${key} `));
    assertDefined(row, `the overlay's ${key} row`);
    return row;
  };
  return {
    ui,
    host,
    clear,
    close,
    send,
    rows,
    frame,
    resize,
    flush,
    press,
    submit,
    submitTyped,
    moveDown,
    pointerRow,
    promptRow,
    rowFor,
    keyRow,
  };
}

/** Open `/help` at 80 columns and move the pointer onto the row `index` names. */
async function openHelpAt(ui: Awaited<ReturnType<typeof mount>>, index = 0): Promise<void> {
  await ui.resize(80, 50);
  await ui.submit("/help");
  ui.moveDown(index);
  expect(ui.pointerRow()).not.toBe("");
}

afterEach(() => {
  cleanup();
  mock.restore();
});

describe("what a Help row advertises Return does", () => {
  test("AC-1 an ordinary command row reads Enter runs beside the esc hint at 80 columns", async () => {
    const ui = mount();
    await openHelpAt(ui);
    const row = ui.rowFor("cost");
    // The row keeps its description and adds what Return does with it, uncut at eighty columns.
    expect(row).toContain("Show session cost");
    expect(row).toContain(RUN_HINT);
    // The hint Return sits beside is the footer's own escape hint, drawn in the same frame.
    expect(ui.frame()).toContain(ESC_HINT);
  });

  test("AC-3 the /clear and /quit rows advertise Enter stages", async () => {
    const ui = mount();
    await openHelpAt(ui);
    for (const name of STAGED) {
      const row = ui.rowFor(name);
      expect(row).toContain(STAGE_HINT);
      expect(row).not.toContain(RUN_HINT);
    }
    // Every other built-in still advertises that its Return runs it.
    for (const name of COMMANDS.filter((entry) => !STAGED.some((staged) => staged === entry))) {
      expect(ui.rowFor(name)).toContain(RUN_HINT);
    }
  });
});

describe("an ordinary Help row runs its command", () => {
  test("AC-2 Enter on /cost displays the session cost once", async () => {
    const ui = mount();
    await openHelpAt(ui, rowIndex("cost"));
    // The row is an ordinary one, so it promises what its Return does — and delivers exactly that.
    expect(ui.rowFor("cost")).toContain(RUN_HINT);
    expect(ui.pointerRow()).toContain("/cost");
    ui.press(RETURN);
    await ui.flush();
    const rows = ui.rows();
    // One listing, one cost line: the row ran the command exactly once, and the overlay is gone.
    expect(rows.filter((row) => row === "Cost")).toHaveLength(1);
    expect(rows.filter((row) => row === "$0.00")).toHaveLength(1);
    expect(rows).not.toContain(HELP_TITLE);
  });
});

describe("a disruptive Help row stages its command", () => {
  test("AC-4 Return on the /clear row puts its exact command in the editable prompt", async () => {
    const ui = mount();
    await openHelpAt(ui, rowIndex("clear"));
    expect(ui.pointerRow()).toContain("/clear");
    ui.press(RETURN);
    await ui.flush();
    // The overlay is gone and the line it names is the draft, with the cursor in it.
    expect(ui.rows()).not.toContain(HELP_TITLE);
    expect(ui.promptRow()).toBe("> /clear");
  });

  test("AC-4 Return on the /quit row puts its exact command in the editable prompt", async () => {
    const ui = mount();
    await openHelpAt(ui, rowIndex("quit"));
    expect(ui.pointerRow()).toContain("/quit");
    ui.press(RETURN);
    await ui.flush();
    expect(ui.rows()).not.toContain(HELP_TITLE);
    expect(ui.promptRow()).toBe("> /quit");
  });

  test("AC-5 the first Return on /clear leaves the current session intact", async () => {
    const ui = mount({ history: HISTORY });
    await openHelpAt(ui, rowIndex("clear"));
    ui.press(RETURN);
    await ui.flush();
    expect(ui.clear).not.toHaveBeenCalled();
    expect(ui.host.current().sessionId).toBe("help-session");
    // The conversation the user was reading is still on the screen behind the prompt.
    expect(ui.promptRow()).toBe("> /clear");
    expect(ui.frame()).toContain(EARLIER);
  });

  test("AC-6 the first Return on /quit leaves the host open", async () => {
    const confirm = mock(async () => true);
    const ui = mount({ confirmBeforeClose: confirm });
    await openHelpAt(ui, rowIndex("quit"));
    ui.press(RETURN);
    await ui.flush();
    expect(ui.close).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    // The screen is still the screen: its prompt holds the staged line and nothing was sent.
    expect(ui.promptRow()).toBe("> /quit");
    expect(ui.send).not.toHaveBeenCalled();
  });

  test("AC-7 submitting the staged /clear starts a fresh conversation", async () => {
    const ui = mount({ history: HISTORY });
    await openHelpAt(ui, rowIndex("clear"));
    ui.press(RETURN);
    await ui.flush();
    // Nothing has run yet: the line is in the prompt, waiting for the Return that submits it.
    expect(ui.promptRow()).toBe("> /clear");
    expect(ui.clear).not.toHaveBeenCalled();
    await ui.submitTyped();
    // The typed line took the ordinary `/clear` path: a new session, and its welcome alone.
    expect(ui.clear).toHaveBeenCalledTimes(1);
    expect(ui.host.current().sessionId).toBe("fresh-session");
    const frame = ui.frame();
    expect(frame).toContain(WELCOME);
    expect(frame).not.toContain(EARLIER);
  });

  test("AC-8 submitting the staged /quit asks the host's close confirmation and closes once it agrees", async () => {
    const confirm = mock(async () => true);
    const ui = mount({ confirmBeforeClose: confirm });
    await openHelpAt(ui, rowIndex("quit"));
    ui.press(RETURN);
    await ui.flush();
    expect(ui.promptRow()).toBe("> /quit");
    expect(confirm).not.toHaveBeenCalled();
    await ui.submitTyped();
    // The ordinary close path: the host is asked first, and closes on its agreement.
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(ui.close).toHaveBeenCalledTimes(1);
  });

  test("AC-8 a refused confirmation keeps the host open after the staged /quit is submitted", async () => {
    const confirm = mock(async () => false);
    const ui = mount({ confirmBeforeClose: confirm });
    await openHelpAt(ui, rowIndex("quit"));
    ui.press(RETURN);
    await ui.flush();
    await ui.submitTyped();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(ui.close).not.toHaveBeenCalled();
  });
});

describe("a Help row with no command", () => {
  test("AC-9 Return on the Keyboard heading dismisses Help without dispatching a command", async () => {
    const ui = mount();
    await openHelpAt(ui);
    // The heading is the row of the overlay that advertises no Return at all — which is what
    // the ordinary rows above it do advertise, so the absence is the heading's own.
    const heading = ui.rows().find((row) => row.slice(2).startsWith("Keyboard"));
    assertDefined(heading, "the Keyboard heading row");
    expect(heading).toBe("  Keyboard");
    expect(ui.rowFor("quit")).toContain(STAGE_HINT);
    ui.moveDown(KEYBOARD_INDEX);
    expect(ui.pointerRow()).toContain("Keyboard");
    ui.press(RETURN);
    await ui.flush();
    expect(ui.rows()).not.toContain(HELP_TITLE);
    expect(ui.frame()).toContain(INPUT_PLACEHOLDER);
    // Nothing was dispatched: no line ran, no session was opened and the host was not closed.
    expect(ui.send).not.toHaveBeenCalled();
    expect(ui.clear).not.toHaveBeenCalled();
    expect(ui.close).not.toHaveBeenCalled();
  });
});

describe("what the Help guidance explains", () => {
  test("AC-10 the Up row explains queued editing before history recall from an empty prompt", async () => {
    const ui = mount();
    await openHelpAt(ui);
    const row = ui.keyRow("up");
    expect(row).toContain("queued");
    expect(row).toContain("history");
    expect(row).toContain("empty prompt");
    // The queued editing is what the key offers first; history recall is what follows it.
    expect(row.indexOf("queued")).toBeLessThan(row.indexOf("history"));
  });

  test("AC-11 the Ctrl+C row distinguishes draft discard confirmation from running interruption", async () => {
    const ui = mount();
    await openHelpAt(ui);
    const row = ui.keyRow("ctrl+c");
    expect(row).toContain("interrupt");
    expect(row).toContain("discard");
    // The discard is confirmed by a second press, exactly as quitting is.
    expect(row).toContain("twice");
  });

  test("AC-12 the Shift+Tab row explains confirming full mode", async () => {
    const ui = mount();
    await openHelpAt(ui);
    const row = ui.keyRow("shift+tab");
    expect(row).toContain("full");
    expect(row).toContain("second press");
    expect(row).toContain("confirm");
  });

  test("AC-13 the /copy row explains the optional N with 1 meaning latest", async () => {
    const ui = mount();
    await openHelpAt(ui);
    const row = ui.rowFor("copy");
    expect(row).toContain("N");
    expect(row).toContain("1 = latest");
  });
});
