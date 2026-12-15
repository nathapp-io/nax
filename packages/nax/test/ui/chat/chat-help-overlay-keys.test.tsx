/**
 * US-004 — paging the pickers, and running a command chosen from the `/help` overlay.
 *
 * The overlay lists thirty-four rows: eighteen built-ins, the `Keyboard` heading and fifteen
 * key rows. A 24-row terminal draws fewer of them than that, so it is the overlay's own window —
 * not the list — that pageUp and pageDown move through, one window at a time, and the closing
 * rule says how many rows the window withholds. The other half of the story is what Return does
 * on a row that names a command: it closes the overlay and runs the line the row names through
 * the same submit path a typed line takes. A row whose value is empty — the `Keyboard` heading
 * and every key under it — only closes; nothing is sent.
 *
 * Every frame here is the screen's own output at 80x24, the terminal size the story is about.
 * Keys are the sequences a terminal sends, the rows are read back off the frame, and the host
 * answers through the typed fake the helper mounts, so a case asserts what the user sees and
 * what the host was asked to do — never a handler's internals. The last block drops to the hook
 * itself, because the mounted screen always supplies the command callback: the picker's
 * closure without one is only reachable by mounting it directly.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  assertDefined,
  pickerEntryRows as entryRows,
  pickerFrameOf as frameOf,
  mountChatPicker as mount,
} from "@test/helpers";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import type { ChatHost } from "@/chat";
import { helpPickerModel } from "@/tui/chat/help-picker";
import { type ChatPicker, useChatPicker } from "@/tui/chat/Picker";

const RETURN = "\r";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
/** The pointer the picker draws on the row it would choose. */
const POINTER = "❯";
/** The overlay's title row, and the list `/model` draws — what locates each frame. */
const HELP_TITLE = "Help";
const MODEL_TITLE = "Switch model";
const MODE_TITLE = "Permission mode";
/** The placeholder an idle prompt draws: the screen's proof that the input is back. */
const INPUT_PLACEHOLDER = 'Try "explain how nax run picks a model" · / for commands';
/** The overlay's last row: `up` padded to thirteen key columns, two spaces, then its action. */
const LAST_KEYBOARD_ROW = `up${" ".repeat(13)}edit queued messages, then history recall (empty prompt)`;
/** The overlay's rows in list order, so a case can say which row the pointer should be on. */
const HELP_ENTRIES = helpPickerModel({}).entries;

afterEach(() => {
  cleanup();
  mock.restore();
});

/** The index of the first overlay row `matches` names, or -1 when the list has none. */
function indexOfEntry(matches: (entry: (typeof HELP_ENTRIES)[number]) => boolean): number {
  return HELP_ENTRIES.findIndex(matches);
}

const COST_INDEX = indexOfEntry((entry) => entry.value === "cost");
const MODE_INDEX = indexOfEntry((entry) => entry.value === "mode");
const KEYBOARD_INDEX = indexOfEntry((entry) => entry.label === "Keyboard");

/** The row the pointer sits on, and the label a row at `index` draws. */
function pointerRow(rows: readonly string[]): string {
  return rows.find((row) => row.startsWith(POINTER)) ?? "";
}

function labelAt(index: number): string {
  return (HELP_ENTRIES[index]?.label ?? "").trimEnd();
}

/** The mounted screen at 80x24 with the frame's rows, its overlay's rows and the keys a case drives it with. */
function mountAt(options: Parameters<typeof mount>[0] = {}) {
  const ui = mount(options);
  /** Give the screen the story's terminal size: ink's testing stream reports none of its own. */
  const resize = async (columns: number, rows: number): Promise<void> => {
    await Promise.resolve(
      ui.settleAfter(() => {
        Object.defineProperty(ui.ui.stdout, "columns", { value: columns, configurable: true });
        Object.defineProperty(ui.ui.stdout, "rows", { value: rows, configurable: true });
        ui.ui.stdout.emit("resize");
      }),
    );
  };
  const frame = (): string => ui.rows().join("\n");
  /** The help overlay's entry rows, as the frame draws them. */
  const helpRows = (): string[] => entryRows(frameOf(ui.rows(), HELP_TITLE).inside);
  /** The model list's entry rows, as the frame draws them. */
  const modelRows = (): string[] => entryRows(frameOf(ui.rows(), MODEL_TITLE).inside);
  /** Down arrow `times` times, one keypress each, as a terminal delivers them. */
  const moveDown = (times: number): void => {
    for (let step = 0; step < times; step++) ui.press(DOWN);
  };
  return { ...ui, resize, frame, helpRows, modelRows, moveDown };
}

describe("paging the help overlay at 80x24", () => {
  test("AC-1 the overlay draws fewer than 35 help entry rows", async () => {
    const ui = mountAt();
    await ui.resize(80, 24);
    await ui.submit("/help");
    const drawn = ui.helpRows();
    // The whole list is 35 rows, so a shorter window is what makes paging mean anything.
    expect(HELP_ENTRIES).toHaveLength(35);
    expect(drawn.length).toBeGreaterThan(0);
    expect(drawn.length).toBeLessThan(HELP_ENTRIES.length);
  });

  test("AC-2 pageDown moves the pointer down by the entry rows the window shows", async () => {
    const ui = mountAt();
    await ui.resize(80, 24);
    await ui.submit("/help");
    expect(pointerRow(ui.helpRows())).toContain(labelAt(0));
    const windowRows = ui.helpRows().length;
    ui.press(PAGE_DOWN);
    // A page is the window's own height, so the pointer leaves the rows that were drawn for it.
    expect(pointerRow(ui.helpRows())).toContain(labelAt(windowRows));
    expect(labelAt(windowRows)).not.toBe(labelAt(0));
  });

  test("AC-3 pageUp returns the pointer to the /help row", async () => {
    const ui = mountAt();
    await ui.resize(80, 24);
    await ui.submit("/help");
    ui.press(PAGE_DOWN);
    expect(pointerRow(ui.helpRows())).not.toContain(labelAt(0));
    ui.press(PAGE_UP);
    expect(pointerRow(ui.helpRows())).toContain(labelAt(0));
  });

  test("AC-4 pageDown until the pointer stops leaves it on the last keyboard row", async () => {
    const ui = mountAt();
    await ui.resize(80, 24);
    await ui.submit("/help");
    // Two pages reach past the end of a 34-row list drawn a window at a time; the clamp the
    // arrows use then holds the pointer on the last row however many more arrive.
    for (let page = 0; page < 4; page++) ui.press(PAGE_DOWN);
    expect(pointerRow(ui.helpRows())).toBe(`${POINTER} ${LAST_KEYBOARD_ROW}`);
    // One more page moves nothing: the pointer is already on the list's last row.
    ui.press(PAGE_DOWN);
    expect(pointerRow(ui.helpRows())).toBe(`${POINTER} ${LAST_KEYBOARD_ROW}`);
    expect(HELP_ENTRIES.at(-1)?.label).toBe(LAST_KEYBOARD_ROW);
  });

  test("AC-13 the closing rule says how many rows the window withholds", async () => {
    const ui = mountAt();
    await ui.resize(80, 24);
    await ui.submit("/help");
    // The overlay is a block of text with no paging affordance of its own, so the rule under
    // the window is the only row that says rows were withheld — and which side of it they are.
    const rule = ui.rows().find((row) => row.startsWith("── ") && row.includes("more below"));
    assertDefined(rule, "the help overlay's closing rule with its withheld-rows cue");
    expect(rule).toContain("more below");
  });
});

describe("a command chosen from the help overlay", () => {
  test("AC-5 return on the /cost row closes the overlay and brings the prompt back", async () => {
    const ui = mountAt();
    await ui.resize(80, 24);
    await ui.submit("/help");
    ui.moveDown(COST_INDEX);
    expect(pointerRow(ui.helpRows())).toContain(labelAt(COST_INDEX));
    ui.press(RETURN);
    await ui.settle();
    expect(ui.rows()).not.toContain(HELP_TITLE);
    expect(ui.frame()).toContain(INPUT_PLACEHOLDER);
  });

  test("AC-6 the transcript shows the Cost listing with $0.00", async () => {
    const ui = mountAt();
    await ui.resize(80, 24);
    await ui.submit("/help");
    ui.moveDown(COST_INDEX);
    ui.press(RETURN);
    await ui.settle();
    const rows = ui.rows();
    // The listing is a title row and the line `/cost` shows: not a notice, not a sent turn.
    const title = rows.indexOf("Cost");
    expect(title).toBeGreaterThanOrEqual(0);
    expect(rows[title + 1]).toBe("$0.00");
  });

  test("AC-7 return on the /mode row opens the Permission mode picker", async () => {
    const ui = mountAt();
    await ui.resize(80, 24);
    await ui.submit("/help");
    ui.moveDown(MODE_INDEX);
    expect(pointerRow(ui.helpRows())).toContain(labelAt(MODE_INDEX));
    ui.press(RETURN);
    await ui.settle();
    expect(ui.rows()).toContain(MODE_TITLE);
    expect(ui.rows()).not.toContain(HELP_TITLE);
    // `/mode` names its picker; nothing was chosen for the session by running it.
    expect(ui.switchTo).not.toHaveBeenCalled();
  });
});

describe("a help row with no command", () => {
  test("AC-8 return on the Keyboard row closes the overlay and brings the prompt back", async () => {
    const ui = mountAt();
    await ui.resize(80, 24);
    await ui.submit("/help");
    ui.moveDown(KEYBOARD_INDEX);
    expect(pointerRow(ui.helpRows())).toContain(labelAt(KEYBOARD_INDEX));
    ui.press(RETURN);
    await ui.settle();
    expect(ui.rows()).not.toContain(HELP_TITLE);
    expect(ui.frame()).toContain(INPUT_PLACEHOLDER);
  });

  test("AC-9 return on the Keyboard row sends nothing at all", async () => {
    const send = mock<ChatHost["send"]>(async () => {});
    const ui = mountAt({ send });
    await ui.resize(80, 24);
    await ui.submit("/help");
    ui.moveDown(KEYBOARD_INDEX);
    ui.press(RETURN);
    await ui.settle();
    // An empty value closes the overlay and runs no line: nothing reaches the brain.
    expect(ui.rows()).not.toContain(HELP_TITLE);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("paging the model picker at 80x24", () => {
  /** The catalogue the model cases offer: twenty bases, in the picker's own order. */
  const MODELS = Array.from({ length: 20 }, (_unused, index) => `p/model-${index + 1}`);

  test("AC-10 pageDown moves the pointer to the 9th model", async () => {
    const ui = mountAt({ models: MODELS });
    await ui.resize(80, 24);
    await ui.submit("/model");
    // The list is windowed to eight rows, so one page is the eight rows it draws, and the
    // ninth model is the first row of the page the pointer lands on.
    const windowRows = ui.modelRows().length;
    expect(windowRows).toBe(8);
    expect(pointerRow(ui.modelRows())).toBe(`❯ ${MODELS[0]}  effort default`);
    ui.press(PAGE_DOWN);
    expect(pointerRow(ui.modelRows())).toContain(MODELS[windowRows]);
    expect(pointerRow(ui.modelRows())).toContain("p/model-9");
  });

  test("AC-11 pageUp returns the pointer to the 1st model", async () => {
    const ui = mountAt({ models: MODELS });
    await ui.resize(80, 24);
    await ui.submit("/model");
    ui.press(PAGE_DOWN);
    expect(pointerRow(ui.modelRows())).not.toContain(MODELS[0]);
    ui.press(PAGE_UP);
    expect(pointerRow(ui.modelRows())).toContain(`❯ ${MODELS[0]}`);
  });
});

describe("the help choice's command callback", () => {
  /** The picker hook over the helper's fake host, with whatever command callback a case supplies. */
  function mountHook(runCommand?: (name: string) => void) {
    const { host, resume, switchTo } = mount();
    let picker: ChatPicker | undefined;
    function Harness() {
      picker = useChatPicker({
        host,
        runControl: async (task) => {
          await task();
          return true;
        },
        onError: () => {},
        show: () => {},
        ...(runCommand === undefined ? {} : { runCommand }),
      });
      return null;
    }
    render(<Harness />);
    const current = (): ChatPicker => {
      assertDefined(picker, "the picker hook's result");
      return picker;
    };
    return { current, resume, switchTo };
  }

  test("a command row closes the overlay and hands over its unprefixed name", () => {
    const ran: string[] = [];
    const hook = mountHook((name) => ran.push(name));
    act(() => hook.current().open("help"));
    act(() => hook.current().choose({ value: "cost", label: "/cost     " }));
    expect(ran).toEqual(["cost"]);
    // Closed before the command ran, so the overlay has already let go of its own lifecycle.
    expect(hook.current().model).toBeUndefined();
    expect(hook.resume).not.toHaveBeenCalled();
  });

  test("an empty row closes the overlay and runs nothing", () => {
    const ran: string[] = [];
    const hook = mountHook((name) => ran.push(name));
    act(() => hook.current().open("help"));
    act(() => hook.current().choose({ value: "", label: "Keyboard" }));
    expect(ran).toEqual([]);
    expect(hook.current().model).toBeUndefined();
  });

  test("a picker with no callback closes on a command row and runs nothing", () => {
    const hook = mountHook();
    act(() => hook.current().open("help"));
    act(() => hook.current().choose({ value: "cost", label: "/cost     " }));
    // The close-only path US-003 introduced is retained: no command, no host action, no resume.
    expect(hook.current().model).toBeUndefined();
    expect(hook.resume).not.toHaveBeenCalled();
    expect(hook.switchTo).not.toHaveBeenCalled();
  });
});
