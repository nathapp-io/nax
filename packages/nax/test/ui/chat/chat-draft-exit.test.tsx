/**
 * US-002 — ctrl-c on an idle screen protects the unsent draft.
 *
 * Every case mounts the real `ChatApp` and drives it through stdin, replacing only the host,
 * the image reader and the key clock. What is asserted is what a user sees: the prompt, the
 * attachment, the footer's warning and whether the close path ran at all.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { SessionEvent, SessionEventBody } from "@nathapp/nax-agent";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import type { ChatJobs } from "@/chat/jobs/job-runner";
import type { ChatJob } from "@/chat/jobs/job-types";
import { ChatApp } from "@/tui/chat";
import { _imageAttachDeps } from "@/tui/chat/use-image-attach";
import { _chatKeyDeps } from "@/tui/chat/useChatKeys";

/** The sequences ink parses into the keys these cases press. */
const ESCAPE = "\x1b";
const CTRL_C = "\x03";
const CTRL_V = "\x16";
const RETURN = "\r";
const BACKSPACE = "\x7f";
const LEFT = "\x1b[D";

/** What the footer says while an idle ctrl-c is waiting for its second press. */
const DISCARD_HINT = "Ctrl+C again to discard";

const STATE: ChatHostState = {
  sessionId: "draft-exit-session",
  mode: "guarded",
  model: "test-model",
  meta: {
    schemaVersion: 1,
    sessionId: "draft-exit-session",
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

const JOB: ChatJob = {
  schemaVersion: 1,
  id: "run-12345678",
  kind: "run",
  target: "f1",
  argv: [],
  cwd: "/repo",
  pid: 123,
  startedAt: "now",
  state: "running",
  logPath: "/log",
  sessionId: STATE.sessionId,
  approvedAt: "now",
};

const originalNow = _chatKeyDeps.now;
afterEach(() => {
  cleanup();
  _chatKeyDeps.now = originalNow;
  mock.restore();
});

/** A PNG: its signature, then an IHDR header the sniffer accepts. */
function png(width: number, height: number): Uint8Array {
  const header = [
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x48,
    0x44,
    0x52,
    (width >>> 24) & 0xff,
    (width >>> 16) & 0xff,
    (width >>> 8) & 0xff,
    width & 0xff,
    (height >>> 24) & 0xff,
    (height >>> 16) & 0xff,
    (height >>> 8) & 0xff,
    height & 0xff,
    0x08,
    0x06,
    0x00,
    0x00,
    0x00,
  ];
  return new Uint8Array(header);
}

/** A jobs ledger holding one running job, so the strip is drawn and the host has jobs to stop. */
function fakeJobs(running: readonly ChatJob[] = [JOB]): ChatJobs {
  return {
    running: () => running,
    list: () => running,
    owned: () => running,
    get: () => undefined,
    start: async () => JOB,
    cancel: async () => JOB,
    canCancel: async () => ({ ok: true }),
    attach: async () => {},
    logTail: async () => "",
    dispose: () => {},
    peekNotice: () => undefined,
    takeNotice: () => undefined,
    onChange: () => () => {},
  };
}

interface MountOptions {
  readonly confirmBeforeClose?: ChatHost["confirmBeforeClose"];
  readonly jobs?: ChatJobs;
}

/**
 * The mounted screen over a typed fake host whose `send` never settles, so a submitted line
 * leaves a turn in flight exactly as a real one does. `finish()` ends that stream.
 */
function mount(options: MountOptions = {}) {
  const gate = Promise.withResolvers<void>();
  let onEvent: (event: SessionEvent) => void = () => {};
  const send = mock<ChatHost["send"]>(async (_message: string, listener: (event: SessionEvent) => void) => {
    onEvent = listener;
    await gate.promise;
  });
  const cancel = mock(() => {});
  const close = mock(async () => {});
  const asks = createChatAskController({ mode: "guarded", answer: () => {} });
  const host: ChatHost = {
    repoRoot: "/repo",
    models: [STATE.model],
    asks,
    ...(options.jobs === undefined ? {} : { jobs: options.jobs }),
    ...(options.confirmBeforeClose === undefined ? {} : { confirmBeforeClose: options.confirmBeforeClose }),
    current: () => STATE,
    notice: () => undefined,
    // The session reads pictures, so an attached image travels with the message it stayed on.
    acceptsImages: async () => true,
    send,
    cancel,
    close,
    start: async () => {},
    clear: async () => {},
    resume: async () => {},
    switchTo: async () => {},
    listSessions: async () => [],
  };
  const ui = render(<ChatApp host={host} />);
  /** The frame's rows as the terminal shows them: no escape codes, no trailing blanks. */
  const rows = (): string[] =>
    Bun.stripANSI(ui.lastFrame() ?? "")
      .split("\n")
      .map((row) => row.trimEnd());
  const frame = (): string => rows().join("\n");
  /** One keypress in its own act, so the frame read afterwards is the frame it produced. */
  const press = (sequence: string): void =>
    act(() => {
      ui.stdin.write(sequence);
    });
  /** A line typed one code point at a time, so no chunk counts as a paste. */
  const type = (text: string): void => {
    for (const char of text) press(char);
  };
  /** Drain the microtasks a send's or a close's `await`s run, with no wall-clock wait. */
  const flush = async (): Promise<void> => {
    for (let turn = 0; turn < 5; turn++) {
      await Promise.resolve(
        act(async () => {
          await Promise.resolve();
        }),
      );
    }
  };
  /** Return on the prompt as it stands, and let what it started settle. */
  const submitTyped = async (): Promise<void> => {
    press(RETURN);
    await flush();
  };
  /** A line typed and then returned, as a person sends it. */
  const submit = async (text: string): Promise<void> => {
    type(text);
    await submitTyped();
  };
  /** End the scripted turn's stream, so the screen is idle again. */
  const finish = (): Promise<void> =>
    Promise.resolve(
      act(async () => {
        gate.resolve();
      }),
    );
  /** One session event from the turn the scripted send opened. */
  const emit = (body: SessionEventBody): void =>
    act(() => {
      onEvent({ sessionId: STATE.sessionId, turnId: "t1", at: "now", metadata: {}, ...body });
    });
  /**
   * Report a terminal size on the harness stream and redraw. `ink-testing-library`'s stdout
   * has a fixed `columns` of 100 and no `rows` until one is defined, so the screen sees the
   * size only after the `resize` event it listens for.
   */
  const resize = (columns: number, terminalRows: number): Promise<void> =>
    Promise.resolve(
      act(async () => {
        Object.defineProperty(ui.stdout, "columns", { value: columns, configurable: true });
        Object.defineProperty(ui.stdout, "rows", { value: terminalRows, configurable: true });
        ui.stdout.emit("resize");
      }),
    );
  return {
    ui,
    host,
    send,
    cancel,
    close,
    asks,
    rows,
    frame,
    press,
    type,
    flush,
    submitTyped,
    submit,
    finish,
    emit,
    resize,
  };
}

/** A screen at 80x30 with `text` typed into the prompt and nothing sent. */
async function drafting(text = "unsent message") {
  const ui = mount();
  await ui.resize(80, 30);
  ui.type(text);
  return ui;
}

describe("ChatApp idle ctrl-c keeps the draft", () => {
  test("AC-1 the first ctrl-c leaves the whole draft in the prompt and editable", async () => {
    const ui = await drafting("unsent message");
    ui.press(CTRL_C);
    expect(ui.close).not.toHaveBeenCalled();
    expect(ui.frame()).toContain("> unsent message");
    ui.type("!");
    await ui.submitTyped();
    expect(ui.send).toHaveBeenCalledWith("unsent message!", expect.any(Function));
  });

  test("AC-2 the first ctrl-c keeps a pending image attached", async () => {
    spyOn(_imageAttachDeps, "readClipboard").mockResolvedValue({ kind: "image", bytes: png(2, 3) });
    const ui = mount();
    await ui.resize(80, 30);
    ui.press(CTRL_V);
    await ui.flush();
    expect(ui.frame()).toContain("[Image #1]");
    ui.press(CTRL_C);
    expect(ui.close).not.toHaveBeenCalled();
    expect(ui.frame()).toContain("[Image #1]");
    await ui.submitTyped();
    const options = ui.send.mock.calls[0]?.[2];
    expect(options?.images).toHaveLength(1);
  });

  test("AC-3 the warning is drawn on a 32x10 terminal", async () => {
    const ui = mount();
    await ui.resize(32, 10);
    ui.type("draft");
    ui.press(CTRL_C);
    const rows = ui.rows();
    expect(rows.join("\n")).toContain(DISCARD_HINT);
    expect(Bun.stringWidth(rows.at(-1) ?? "")).toBeLessThanOrEqual(32);
  });

  test("AC-4 a second ctrl-c inside the window reaches the close path once", async () => {
    let now = 0;
    _chatKeyDeps.now = () => now;
    const ui = await drafting();
    ui.press(CTRL_C);
    expect(ui.frame()).toContain(DISCARD_HINT);
    await ui.flush();
    expect(ui.close).not.toHaveBeenCalled();
    now = 1_000;
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).toHaveBeenCalledTimes(1);
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).toHaveBeenCalledTimes(1);
  });

  test("AC-5 with active jobs a refused close confirmation keeps the screen and the draft", async () => {
    const confirm = mock(async () => false);
    const ui = mount({ confirmBeforeClose: confirm, jobs: fakeJobs() });
    await ui.resize(80, 30);
    expect(ui.frame()).toContain("run f1");
    ui.type("unsent message");
    ui.press(CTRL_C);
    expect(confirm).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(DISCARD_HINT);
    ui.press(CTRL_C);
    await ui.flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(ui.close).not.toHaveBeenCalled();
    expect(ui.frame()).toContain("> unsent message");
    expect(ui.frame()).not.toContain(DISCARD_HINT);
  });
});

describe("ChatApp disarmature", () => {
  test("AC-6 escape cancels the warning and the next ctrl-c starts a new one", async () => {
    let now = 0;
    _chatKeyDeps.now = () => now;
    const ui = await drafting("draft");
    ui.press(CTRL_C);
    expect(ui.frame()).toContain(DISCARD_HINT);
    ui.press(ESCAPE);
    expect(ui.frame()).not.toContain(DISCARD_HINT);
    now = 500;
    ui.press(CTRL_C);
    expect(ui.close).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(DISCARD_HINT);
    now = 1_000;
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).toHaveBeenCalledTimes(1);
  });

  test("AC-7 editing the armed draft makes the next ctrl-c a new warning", async () => {
    let now = 0;
    _chatKeyDeps.now = () => now;
    const ui = await drafting("draft");
    ui.press(CTRL_C);
    expect(ui.frame()).toContain(DISCARD_HINT);
    ui.type("!");
    expect(ui.frame()).not.toContain(DISCARD_HINT);
    now = 500;
    ui.press(CTRL_C);
    expect(ui.close).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(DISCARD_HINT);
    now = 1_000;
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).toHaveBeenCalledTimes(1);
  });

  test("AC-4 moving the cursor is no edit and leaves the armed warning standing", async () => {
    let now = 0;
    _chatKeyDeps.now = () => now;
    const ui = await drafting("draft");
    ui.press(CTRL_C);
    ui.press(LEFT);
    expect(ui.frame()).toContain(DISCARD_HINT);
    now = 1_000;
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).toHaveBeenCalledTimes(1);
  });

  test("AC-7 editing the armed draft and typing it back still starts a new warning", async () => {
    let now = 0;
    _chatKeyDeps.now = () => now;
    const ui = await drafting("draft");
    ui.press(CTRL_C);
    expect(ui.frame()).toContain(DISCARD_HINT);
    // Away and back to the very same text: the gesture was ended by the edit, so the draft that
    // stands now is not the one the warning was earned on.
    ui.type("!");
    ui.press(BACKSPACE);
    expect(ui.frame()).toContain("> draft");
    expect(ui.frame()).not.toContain(DISCARD_HINT);
    now = 500;
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(DISCARD_HINT);
    now = 1_000;
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).toHaveBeenCalledTimes(1);
  });

  test("AC-8 at two seconds the next idle ctrl-c arms a fresh warning", async () => {
    let now = 0;
    _chatKeyDeps.now = () => now;
    const ui = await drafting("draft");
    ui.press(CTRL_C);
    now = 2_000;
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(DISCARD_HINT);
    now = 3_000;
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).toHaveBeenCalledTimes(1);
  });
});

describe("ChatApp idle ctrl-c without a draft", () => {
  test("AC-9 an empty prompt closes on the first ctrl-c and offers no warning", async () => {
    const ui = mount();
    await ui.resize(80, 30);
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).toHaveBeenCalledTimes(1);
    expect(ui.frame()).not.toContain(DISCARD_HINT);
  });

  test("AC-9 emptying the draft ends the guard so the next ctrl-c closes on one press", async () => {
    const now = 0;
    _chatKeyDeps.now = () => now;
    const ui = await drafting("draft");
    // The guard first: the press that protects the draft arms its warning, and no press that
    // reaches the close path could have shown it.
    ui.press(CTRL_C);
    expect(ui.close).not.toHaveBeenCalled();
    expect(ui.frame()).toContain(DISCARD_HINT);
    // Deleting the text leaves nothing unsent, so the very next press is the close path again.
    for (let index = 0; index < "draft".length; index++) ui.press(BACKSPACE);
    expect(ui.frame()).not.toContain("> draft");
    expect(ui.frame()).not.toContain(DISCARD_HINT);
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.close).toHaveBeenCalledTimes(1);
    expect(ui.frame()).not.toContain(DISCARD_HINT);
  });
});

describe("ChatApp ctrl-c during a running turn", () => {
  test("AC-10 the first ctrl-c cancels the turn and keeps the draft, then AC-11 the settled screen protects it", async () => {
    let now = 0;
    _chatKeyDeps.now = () => now;
    const ui = mount();
    await ui.resize(80, 30);
    await ui.submit("hello");
    expect(ui.send).toHaveBeenCalledTimes(1);
    ui.emit({ type: "turn_start" });
    ui.type("unsent follow-up");
    ui.press(CTRL_C);
    expect(ui.cancel).toHaveBeenCalledTimes(1);
    expect(ui.close).not.toHaveBeenCalled();
    expect(ui.frame()).toContain("> unsent follow-up");
    await ui.finish();
    now = 1_000;
    ui.press(CTRL_C);
    await ui.flush();
    expect(ui.cancel).toHaveBeenCalledTimes(1);
    expect(ui.close).not.toHaveBeenCalled();
    expect(ui.frame()).toContain("> unsent follow-up");
    expect(ui.frame()).toContain(DISCARD_HINT);
  });
});
