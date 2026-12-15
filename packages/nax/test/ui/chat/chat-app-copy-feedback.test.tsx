/**
 * The mounted screen's copy feedback (US-009): what the footer says while a copy is pending, what
 * it settles to once the transports report, and how a later key, press or copy keeps an older
 * promise from reviving it. Every case drives the real mouse gesture over the real clipboard
 * module with its writer, platform and helper seams substituted for in-memory ones.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { SessionEvent } from "@nathapp/nax-agent";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { ChatApp } from "@/tui/chat";
import { _clipboardDeps, osc52 } from "@/tui/chat/clipboard";
import type { MouseEvents } from "@/tui/chat/mouse-input";
import { fakeMouse } from "./mouse";

afterEach(() => {
  cleanup();
  mock.restore();
});

const STATE: ChatHostState = {
  sessionId: "copy-session",
  mode: "guarded",
  model: "test-model",
  meta: {
    schemaVersion: 1,
    sessionId: "copy-session",
    cwd: "/repo",
    mode: "ask",
    model: "test-model",
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
    costUsd: 0,
  },
};

/** A host whose scripted turn never settles: the screen is idle, the transcript has one row. */
function fakeHost(): ChatHost {
  const gate = Promise.withResolvers<void>();
  const send = mock<ChatHost["send"]>(async (_message: string, _onEvent: (event: SessionEvent) => void) => {
    await gate.promise;
  });
  return {
    repoRoot: "/repo",
    models: [STATE.model],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: () => STATE,
    notice: () => undefined,
    send,
    cancel: mock(() => {}),
    close: mock(async () => {}),
    start: async () => {},
    clear: async () => {},
    resume: async () => {},
    switchTo: async () => {},
    listSessions: async () => [],
  };
}

/** The mounted screen: its frame's rows, and the keys, resize and submit a case drives it with. */
function mountScreen(mouse?: MouseEvents) {
  const ui = render(<ChatApp host={fakeHost()} {...(mouse === undefined ? {} : { mouse })} />);
  const rows = (): string[] => (ui.lastFrame() ?? "").split("\n");
  const type = (text: string) =>
    act(() => {
      ui.stdin.write(text);
    });
  const resize = async (columns: number, terminalRows: number) => {
    Object.defineProperty(ui.stdout, "columns", { value: columns, configurable: true });
    Object.defineProperty(ui.stdout, "rows", { value: terminalRows, configurable: true });
    await Promise.resolve(
      act(async () => {
        ui.stdout.emit("resize");
      }),
    );
  };
  /** Send the one user row the transcript holds, with no reply behind it. */
  const start = async () => {
    await Promise.resolve(
      act(async () => {
        ui.stdin.write("hello");
        ui.stdin.write("\r");
      }),
    );
  };
  return { rows, type, resize, start };
}

describe("US-009 ChatApp clipboard feedback", () => {
  const original = { ..._clipboardDeps };
  afterEach(() => Object.assign(_clipboardDeps, original));

  /** The transport seams a case configures; each is what that helper would report. */
  interface ClipboardSeams {
    readonly platform?: string;
    readonly inTmux?: boolean;
    readonly write?: (text: string) => void;
    readonly tmux?: () => Promise<number>;
    readonly pbcopy?: () => Promise<number>;
  }

  async function copyScreen(seams: ClipboardSeams = {}) {
    const mouse = fakeMouse();
    const writes = mock((text: string) => seams.write?.(text));
    const pbcopy = mock(async (_text: string) => (seams.pbcopy === undefined ? 0 : seams.pbcopy()));
    const tmux = mock(async (_text: string) => (seams.tmux === undefined ? 0 : seams.tmux()));
    Object.assign(_clipboardDeps, {
      write: writes,
      platform: seams.platform ?? "linux",
      inTmux: () => seams.inTmux === true,
      spawnTmux: tmux,
      spawnCopy: pbcopy,
    });
    const ui = mountScreen(mouse.events);
    // One viewport row directly below the three header rows.
    await ui.resize(80, 9);
    await ui.start();
    expect(ui.rows()[3]).toBe("> hello");
    const event = (kind: "press" | "drag" | "release", x: number) =>
      act(() => mouse.emit(kind, { button: "left", x, y: 4 }));
    const drag = async () => {
      event("press", 3);
      event("drag", 7);
      await Promise.resolve(
        act(async () => {
          event("release", 7);
        }),
      );
    };
    /** The footer row the screen draws now. */
    const footer = () => ui.rows().at(-1) ?? "";
    return { ui, writes, pbcopy, tmux, event, drag, footer };
  }

  /** Let a helper's promise chain settle inside act, so the settled feedback is painted. */
  const settleCopy = () => Promise.resolve(act(async () => {}));

  /** Settle one deferred helper, inside the act that redraws the feedback after it. */
  const resolveHelper = async (deferred: PromiseWithResolvers<number>, value: number) =>
    Promise.resolve(
      act(async () => {
        deferred.resolve(value);
      }),
    );

  test("a click makes no copy and shows no feedback", async () => {
    const { writes, event, footer } = await copyScreen();
    expect(footer()).not.toContain("Copy requested");
    event("press", 3);
    event("release", 3);
    expect(writes).not.toHaveBeenCalled();
    expect(footer()).not.toContain("Copy requested");
  });

  test("AC-3 a pending macOS mouse copy says Copy requested before pbcopy settles", async () => {
    const pending = Promise.withResolvers<number>();
    const { writes, drag, footer } = await copyScreen({ platform: "darwin", pbcopy: () => pending.promise });
    await drag();
    expect(writes).toHaveBeenCalledWith(osc52("hello"));
    expect(footer()).toContain("Copy requested");
    expect(footer()).not.toContain("copied");
    await Promise.resolve(
      act(async () => {
        pending.resolve(0);
      }),
    );
    expect(footer()).toContain("copied 5 chars");
  });

  test("AC-4 a zero pbcopy exit confirms the character count of hello", async () => {
    const pending = Promise.withResolvers<number>();
    const { pbcopy, drag, footer } = await copyScreen({ platform: "darwin", pbcopy: () => pending.promise });
    await drag();
    expect(pbcopy).toHaveBeenCalledWith("hello");
    expect(footer()).not.toContain("copied");
    await resolveHelper(pending, 0);
    expect(footer()).toContain("copied 5 chars");
  });

  test("AC-5 a nonzero pbcopy exit with no local success is unconfirmed", async () => {
    const { drag, footer } = await copyScreen({ platform: "darwin", pbcopy: async () => 1 });
    await drag();
    await settleCopy();
    expect(footer()).toContain("Copy unconfirmed · select text");
    expect(footer()).not.toContain("copied");
  });

  test("AC-6 a rejected pbcopy with no local success is unconfirmed", async () => {
    const { drag, footer } = await copyScreen({
      platform: "darwin",
      pbcopy: async () => {
        throw new Error("pbcopy unavailable");
      },
    });
    await drag();
    await settleCopy();
    expect(footer()).toContain("Copy unconfirmed · select text");
    expect(footer()).not.toContain("copied");
  });

  test("AC-7 a successful tmux buffer load alone reports Saved to tmux", async () => {
    const { drag, footer } = await copyScreen({ inTmux: true, tmux: async () => 0 });
    await drag();
    await settleCopy();
    expect(footer()).toContain("Saved to tmux");
    expect(footer()).not.toContain("copied");
  });

  test("AC-8 a failed tmux load with no other local helper is unconfirmed", async () => {
    const { drag, footer } = await copyScreen({ inTmux: true, tmux: async () => 1 });
    await drag();
    await settleCopy();
    expect(footer()).toContain("Copy unconfirmed · select text");
    expect(footer()).not.toContain("Saved to tmux");
  });

  test("AC-9 a successful pbcopy takes precedence over a failed tmux load", async () => {
    const pending = Promise.withResolvers<number>();
    const { drag, footer } = await copyScreen({
      platform: "darwin",
      inTmux: true,
      tmux: async () => {
        throw new Error("no tmux");
      },
      pbcopy: () => pending.promise,
    });
    await drag();
    expect(footer()).not.toContain("copied");
    await resolveHelper(pending, 0);
    expect(footer()).toContain("copied 5 chars");
    expect(footer()).not.toContain("Saved to tmux");
  });

  test("AC-10 a successful tmux load with a failed pbcopy reports only the tmux buffer", async () => {
    const { drag, footer } = await copyScreen({
      platform: "darwin",
      inTmux: true,
      tmux: async () => 0,
      pbcopy: async () => 1,
    });
    await drag();
    await settleCopy();
    expect(footer()).toContain("Saved to tmux");
    expect(footer()).not.toContain("copied");
  });

  test("AC-11 a later key dismisses feedback even when the helper settles afterwards", async () => {
    const pending = Promise.withResolvers<number>();
    const { ui, drag, footer } = await copyScreen({ platform: "darwin", pbcopy: () => pending.promise });
    await drag();
    expect(footer()).toContain("Copy requested");
    ui.type("a");
    expect(footer()).not.toContain("Copy requested");
    await Promise.resolve(
      act(async () => {
        pending.resolve(0);
      }),
    );
    expect(footer()).not.toContain("copied");
  });

  test("AC-12 a later mouse press dismisses feedback even when the helper settles afterwards", async () => {
    const pending = Promise.withResolvers<number>();
    const { event, drag, footer } = await copyScreen({ platform: "darwin", pbcopy: () => pending.promise });
    await drag();
    expect(footer()).toContain("Copy requested");
    event("press", 3);
    expect(footer()).not.toContain("Copy requested");
    await Promise.resolve(
      act(async () => {
        pending.resolve(0);
      }),
    );
    expect(footer()).not.toContain("copied");
  });

  test("AC-13 an older helper settling late cannot overwrite the newest copy result", async () => {
    const older = Promise.withResolvers<number>();
    const newer = Promise.withResolvers<number>();
    const answers = [older.promise, newer.promise];
    const { drag, footer } = await copyScreen({
      platform: "darwin",
      pbcopy: () => answers.shift() ?? Promise.resolve(1),
    });
    await drag();
    await drag();
    // The superseded copy settles first and is refused: the newer request is still the screen's.
    await resolveHelper(older, 0);
    expect(footer()).toContain("Copy requested");
    expect(footer()).not.toContain("copied");
    await resolveHelper(newer, 1);
    expect(footer()).toContain("Copy unconfirmed · select text");
    expect(footer()).not.toContain("copied");
  });

  test("AC-13 a slower older helper cannot overwrite the newest settled result", async () => {
    const older = Promise.withResolvers<number>();
    const newer = Promise.withResolvers<number>();
    const answers = [older.promise, newer.promise];
    const { drag, footer } = await copyScreen({
      platform: "darwin",
      pbcopy: () => answers.shift() ?? Promise.resolve(1),
    });
    await drag();
    await drag();
    expect(footer()).toContain("Copy requested");
    await resolveHelper(newer, 0);
    expect(footer()).toContain("copied 5 chars");
    await resolveHelper(older, 1);
    expect(footer()).toContain("copied 5 chars");
    expect(footer()).not.toContain("Copy unconfirmed");
  });

  test("AC-14 a throwing OSC writer with no local helper is unconfirmed", async () => {
    const { drag, footer } = await copyScreen({
      write: () => {
        throw new Error("stdout closed");
      },
    });
    await drag();
    await settleCopy();
    expect(footer()).toContain("Copy unconfirmed · select text");
    expect(footer()).not.toContain("Copy requested");
  });

  test("AC-15 an OSC write exception still runs both helpers, tmux before pbcopy", async () => {
    const order: string[] = [];
    const tmux = Promise.withResolvers<number>();
    const pbcopy = Promise.withResolvers<number>();
    const { drag, footer } = await copyScreen({
      platform: "darwin",
      inTmux: true,
      write: () => {
        throw new Error("stdout closed");
      },
      tmux: () => {
        order.push("tmux");
        return tmux.promise;
      },
      pbcopy: () => {
        order.push("pbcopy");
        return pbcopy.promise;
      },
    });
    await drag();
    expect(order).toEqual(["tmux"]);
    expect(footer()).toContain("Copy requested");
    await resolveHelper(tmux, 0);
    expect(order).toEqual(["tmux", "pbcopy"]);
    await resolveHelper(pbcopy, 0);
    expect(footer()).toContain("copied 5 chars");
  });

  test.each([
    ["a pbcopy success confirms the count", 0, 0, "copied 5 chars"],
    ["a tmux success alone reports the buffer", 0, 1, "Saved to tmux"],
    ["neither helper succeeding is unconfirmed", 1, 1, "Copy unconfirmed · select text"],
  ])("AC-16 after an OSC write exception %s", async (_label, tmuxExit, pbcopyExit, expected) => {
    const tmux = Promise.withResolvers<number>();
    const pbcopy = Promise.withResolvers<number>();
    const { drag, footer } = await copyScreen({
      platform: "darwin",
      inTmux: true,
      write: () => {
        throw new Error("stdout closed");
      },
      tmux: () => tmux.promise,
      pbcopy: () => pbcopy.promise,
    });
    await drag();
    expect(footer()).toContain("Copy requested");
    await resolveHelper(tmux, tmuxExit);
    await resolveHelper(pbcopy, pbcopyExit);
    expect(footer()).toContain(expected);
  });
});
