import { afterEach, describe, expect, test } from "bun:test";
import { assertDefined, mountChatPicker as mount } from "@test/helpers";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { useChatKeys } from "@/tui/chat/useChatKeys";

const CTRL_T = "\x14";
const SHIFT_TAB = "\x1b[Z";
const LEVELS = ["default", "low", "high", "max"] as const;
/** What a queued switch to `full` reads as in the footer while the turn runs. */
const FULL_CUE = "guarded -> ⏵⏵ full after turn";
/** The cue's own last words: what no frame carries once the switch has landed. */
const CUE_TAIL = "after turn";
afterEach(cleanup);

/** Switches really advance current(), including across consecutive idle presses. */
function fixture(model = "p/m") {
  const ui = mount({
    current: { model, mode: "guarded" },
    effortLevels: () => LEVELS,
    switchTo: async (next) => {
      Object.assign(ui.host.current(), next);
    },
  });
  return ui;
}

/** The whole drawn frame as one string, so a case can ask what it carries anywhere. */
function frameText(rows: readonly string[]): string {
  return rows.join("\n");
}

describe("effort keys", () => {
  test.each([
    ["AC-7", "p/m[max]", "p/m"],
    ["AC-8", "p/m", "p/m[low]"],
  ])("US-002 %s idle ctrl+t switches supported effort", async (_ac, initial, expected) => {
    const ui = fixture(initial);
    ui.press(CTRL_T);
    await ui.settle();
    expect(ui.switchTo).toHaveBeenCalledTimes(1);
    expect(ui.switchTo).toHaveBeenLastCalledWith({ model: expected });
    expect(ui.host.current().model).toBe(expected);
    ui.press(CTRL_T);
    await ui.settle();
    expect(ui.switchTo).toHaveBeenCalledTimes(2);
    expect(ui.host.current().model).toBe(expected === "p/m" ? "p/m[low]" : "p/m[high]");
  });
  test("US-002 AC-9 AC-10 repeated busy ctrl+t queues one switch from queued effort", async () => {
    const ui = fixture("p/m[low]");
    await ui.submit("work");
    act(() => {
      ui.ui.stdin.write(CTRL_T);
      ui.ui.stdin.write(CTRL_T);
    });
    expect(ui.switchTo).not.toHaveBeenCalled();
    await ui.finish();
    expect(ui.switchTo).toHaveBeenCalledTimes(1);
    expect(ui.switchTo).toHaveBeenCalledWith({ model: "p/m[max]" });
  });
  test.each([
    ["AC-11", [SHIFT_TAB, SHIFT_TAB, CTRL_T], { mode: "full", model: "p/m[low]" }],
    ["AC-12", [SHIFT_TAB, SHIFT_TAB], { mode: "full" }],
    ["reverse combined order", [CTRL_T, SHIFT_TAB, SHIFT_TAB], { mode: "full", model: "p/m[low]" }],
  ] as const)("US-002 %s applies exactly one combined switch after the turn", async (_ac, keys, expected) => {
    const ui = fixture();
    await ui.submit("work");
    for (const key of keys) ui.press(key);
    expect(ui.switchTo).not.toHaveBeenCalled();
    await ui.finish();
    expect(ui.switchTo).toHaveBeenCalledTimes(1);
    expect(ui.switchTo).toHaveBeenCalledWith(expected);
    if (!("model" in expected)) expect(Object.keys(ui.switchTo.mock.calls[0]?.[0] ?? {})).toEqual(["mode"]);
  });
});

/** A fixture mid-turn: one submitted turn still running, and `keys` already pressed. */
async function busyAfter(...keys: readonly string[]) {
  const ui = fixture();
  await ui.submit("work");
  for (const key of keys) ui.press(key);
  return ui;
}

/** The same fixture once its turn has ended and the frame after it has been drawn. */
async function settledAfter(...keys: readonly string[]) {
  const ui = await busyAfter(...keys);
  await ui.finish();
  await ui.settle();
  return ui;
}

describe("queued mode cue", () => {
  test("AC-7 a busy widening draws the pending switch before the turn ends", async () => {
    // US-003: the widening takes a preview and a confirming press before it queues anything.
    const ui = await busyAfter(SHIFT_TAB, SHIFT_TAB);
    expect(frameText(ui.rows())).toContain(FULL_CUE);
    expect(ui.switchTo).not.toHaveBeenCalled();
  });

  test("AC-8 the cue is gone once the running turn ends and the screen settles", async () => {
    const ui = await busyAfter(SHIFT_TAB, SHIFT_TAB);
    expect(frameText(ui.rows())).toContain(FULL_CUE);
    await ui.finish();
    await ui.settle();
    expect(frameText(ui.rows())).not.toContain(CUE_TAIL);
  });

  test("AC-9 the settled footer carries the mode the switch applied", async () => {
    const ui = await settledAfter(SHIFT_TAB, SHIFT_TAB);
    expect(frameText(ui.rows())).toContain("⏵⏵ full");
  });

  test("AC-10 the settled switch is the one queued mode, applied to the host", async () => {
    const ui = await settledAfter(SHIFT_TAB, SHIFT_TAB);
    expect(ui.switchTo.mock.calls).toEqual([[{ mode: "full" }]]);
    expect(ui.host.current().mode).toBe("full");
  });

  test("AC-11 a lone busy shift+tab previews and queues nothing", async () => {
    const ui = await busyAfter(SHIFT_TAB);
    expect(frameText(ui.rows())).not.toContain(CUE_TAIL);
    expect(ui.switchTo).not.toHaveBeenCalled();
  });

  test("AC-11 a further busy shift+tab after the confirmed widening draws no cue", async () => {
    const ui = await busyAfter(SHIFT_TAB, SHIFT_TAB);
    expect(frameText(ui.rows())).toContain(FULL_CUE);
    ui.press(SHIFT_TAB);
    expect(frameText(ui.rows())).not.toContain(CUE_TAIL);
    expect(ui.switchTo).not.toHaveBeenCalled();
  });

  test("AC-12 an idle widening switches on the confirming press", async () => {
    const ui = fixture();
    ui.press(SHIFT_TAB);
    await ui.settle();
    expect(ui.switchTo).not.toHaveBeenCalled();
    expect(ui.host.current().mode).toBe("guarded");
    ui.press(SHIFT_TAB);
    await ui.settle();
    expect(ui.switchTo).toHaveBeenCalledTimes(1);
    expect(ui.switchTo).toHaveBeenCalledWith({ mode: "full" });
    expect(ui.host.current().mode).toBe("full");
  });

  test("AC-12 an armed idle preview is spent by another key before it can confirm", async () => {
    const ui = fixture();
    ui.press(SHIFT_TAB);
    ui.press("x");
    await ui.settle();
    expect(ui.switchTo).not.toHaveBeenCalled();
    ui.press(SHIFT_TAB);
    await ui.settle();
    expect(ui.switchTo).not.toHaveBeenCalled();
    expect(ui.host.current().mode).toBe("guarded");
  });

  test("AC-13 an idle switch draws no cue", async () => {
    const ui = fixture();
    ui.press(SHIFT_TAB);
    ui.press(SHIFT_TAB);
    await ui.settle();
    expect(frameText(ui.rows())).not.toContain(CUE_TAIL);
  });
});

/**
 * The hook's own accessor, read from a component ink mounts: `useChatKeys` may only be called
 * inside a render, so the probe is the smallest screen that returns it. The host comes from
 * the shared fixture, whose `switchTo` copies the switch onto `current()`.
 */
function probe(running: boolean) {
  const mounted = fixture();
  mounted.ui.unmount();
  const runningRef = { current: running };
  let keys: ReturnType<typeof useChatKeys> | undefined;
  function Probe() {
    keys = useChatKeys({ host: mounted.host, running: runningRef, refresh: () => {}, onError: () => {} });
    return null;
  }
  const ui = render(<Probe />);
  const press = (sequence: string): void =>
    act(() => {
      ui.stdin.write(sequence);
    });
  /** The hook's return value: `render` has drawn the probe before this is ever called. */
  const session = (): ReturnType<typeof useChatKeys> => {
    assertDefined(keys, "the probe's useChatKeys result");
    return keys;
  };
  return { press, session, switchTo: mounted.switchTo, host: mounted.host };
}

/** End the probe's turn, inside the act that draws the frame the end produces. */
function finishTurn(keys: ReturnType<typeof useChatKeys>): Promise<void> {
  return Promise.resolve(
    act(async () => {
      await keys.finishTurn();
    }),
  );
}

describe("queuedMode accessor", () => {
  test("AC-14 a busy preview queues nothing; the confirming press queues the widening", async () => {
    const ui = probe(true);
    ui.press(SHIFT_TAB);
    expect(ui.session().queuedMode()).toBeUndefined();
    ui.press(SHIFT_TAB);
    expect(ui.session().queuedMode()).toBe("full");
  });

  test("AC-14 a third busy press restores the session's own mode, so the accessor reads none", async () => {
    const ui = probe(true);
    ui.press(SHIFT_TAB);
    ui.press(SHIFT_TAB);
    expect(ui.session().queuedMode()).toBe("full");
    ui.press(SHIFT_TAB);
    expect(ui.session().queuedMode()).toBeUndefined();
  });

  test("AC-15 the same-mode queue still applies its one switch when the turn ends", async () => {
    const ui = probe(true);
    ui.press(SHIFT_TAB);
    ui.press(SHIFT_TAB);
    ui.press(SHIFT_TAB);
    await finishTurn(ui.session());
    expect(ui.switchTo).toHaveBeenCalledTimes(1);
    expect(ui.switchTo).toHaveBeenCalledWith({ mode: "guarded" });
  });

  test("AC-16 the accessor reads none once finishTurn has cleared the pending switch", async () => {
    const ui = probe(true);
    ui.press(SHIFT_TAB);
    ui.press(SHIFT_TAB);
    expect(ui.session().queuedMode()).toBe("full");
    await finishTurn(ui.session());
    expect(ui.session().queuedMode()).toBeUndefined();
    expect(ui.host.current().mode).toBe("full");
  });
});
