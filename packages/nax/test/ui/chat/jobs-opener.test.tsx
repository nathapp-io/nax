import { afterEach, describe, expect, mock, test } from "bun:test";
import { mountChatPicker as mount } from "@test/helpers";
import { cleanup } from "ink-testing-library";
import type { BackgroundTask, ChatBackgroundTasks } from "@/chat/background/task-types";
import type { ChatJobs } from "@/chat/jobs/job-runner";
import { fakeMouse } from "./mouse";

const CTRL_G = "\x07";
const CTRL_O = "\x0f";
const CTRL_X = "\x18";
const RETURN = "\r";
const TITLE = "Jobs and tasks · enter output · ctrl+x stop";
const MODEL_TITLE = "Switch model";
const BUSY_NOTICE = "wait for the turn to finish (Ctrl-C to interrupt)";
const UNAVAILABLE = "jobs are not available in this session";
const TASK_ID = "bash-1a2b3c4d";
const COMMAND = "bun run test";
/** One running task is one part on the strip; the command itself is no longer drawn there. */
const STRIP = "1 shell";
const LISTING = `bash ${COMMAND} · running`;
const FLUSHES = 6;
afterEach(cleanup);

function task(patch: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: TASK_ID,
    command: COMMAND,
    origin: "agent",
    startedAt: new Date().toISOString(),
    state: "running",
    logPath: "/log",
    ...patch,
  };
}

function fakeTasks(rows: BackgroundTask[], read: ChatBackgroundTasks["output"] = async () => "") {
  const stop = mock<ChatBackgroundTasks["stop"]>((id) => rows.find((row) => row.id === id) ?? task());
  const port: ChatBackgroundTasks = {
    adopt: () => {
      throw new Error("unused");
    },
    adoptAgent: () => {
      throw new Error("unused");
    },
    foreground: () => () => {},
    stop,
    stopAll: async () => {},
    moveForeground: () => false,
    agentRun: () => undefined,
    onAgentEvents: () => () => {},
    hasForeground: () => false,
    peekNotice: () => undefined,
    releaseNotice: () => {},
    takeNotice: () => undefined,
    onChange: () => () => {},
    list: () => rows,
    get: (id) => rows.find((row) => row.id === id),
    running: () => rows.filter((row) => row.state === "running"),
    output: read,
  };
  return { port, stop };
}

function fakeJobs(): ChatJobs {
  return {
    list: () => [],
    running: () => [],
    owned: () => [],
    get: () => undefined,
    start: async () => {
      throw new Error("unused");
    },
    cancel: async () => {
      throw new Error("unused");
    },
    canCancel: async () => ({ ok: true }),
    attach: async () => {},
    logTail: async () => "",
    dispose: () => {},
    peekNotice: () => undefined,
    takeNotice: () => undefined,
    onChange: () => () => {},
  };
}

type Ui = ReturnType<typeof mount>;

const text = (ui: Ui): string => ui.rows().join("\n");
const flush = async (ui: Ui): Promise<void> => {
  for (let at = 0; at < FLUSHES; at += 1) await ui.settle();
};

/** A mounted screen with one running task and a fake mouse; the strip's cell is read off the frame. */
function withStrip(options: { tasks?: ReturnType<typeof fakeTasks> } = {}) {
  const mouse = fakeMouse();
  const tasks = options.tasks ?? fakeTasks([task()]);
  const ui = mount({ tasks: tasks.port, mouse: mouse.events });
  const rows = ui.rows();
  const footerRow = rows.length;
  const footer = rows[footerRow - 1] ?? "";
  const stripColumn = footer.indexOf(STRIP) + 1;
  /** A press and a release, each in its own act so the frame read afterwards is the one they produced. */
  const click = (press: { x: number; y: number }, release = press, button: "left" | "right" = "left"): void => {
    mouse.emit("press", { button, ...press });
    mouse.emit("release", { button, ...release });
  };
  return { ui, mouse, tasks, footerRow, stripColumn, click };
}

describe("ctrl+g", () => {
  test("AC-6 opens the jobs picker over a running task", async () => {
    const ui = mount({ tasks: fakeTasks([task()]).port });
    ui.press(CTRL_G);
    await flush(ui);
    expect(ui.rows()).toContain(TITLE);
  });
  test("AC-7 leaves an open model picker alone", async () => {
    const ui = mount({ tasks: fakeTasks([task()]).port });
    await ui.submit("/model");
    ui.press(CTRL_G);
    await flush(ui);
    expect(ui.rows()).toContain(MODEL_TITLE);
    expect(ui.rows()).not.toContain(TITLE);
  });
  test("AC-8 opens no picker while an approval ask card is pending", async () => {
    const ui = mount({ tasks: fakeTasks([task()]).port });
    await ui.settleAfter(() => {
      void ui.host.asks.requestHostApproval({ tool: "bash", summary: "run it", reason: "needs approval" });
    });
    expect(ui.host.asks.pending()).toHaveLength(1);
    ui.press(CTRL_G);
    await flush(ui);
    expect(ui.rows()).not.toContain(TITLE);
  });
  test("AC-9 opens no picker while the slash menu is shown", async () => {
    const ui = mount({ tasks: fakeTasks([task()]).port });
    ui.press("/");
    await flush(ui);
    expect(text(ui)).toContain("/help");
    ui.press(CTRL_G);
    await flush(ui);
    expect(ui.rows()).not.toContain(TITLE);
  });
  test("AC-10 notes that jobs are unavailable on a host with neither jobs nor tasks", async () => {
    const ui = mount();
    ui.press(CTRL_G);
    await flush(ui);
    expect(text(ui)).toContain(UNAVAILABLE);
    expect(ui.rows()).not.toContain(TITLE);
  });
});

describe("a click on the footer strip", () => {
  test.each([5, 8, 24])(
    "US-004 AC-3 AC-4 AC-14 footer at height %s freezes in diagnostic and restores",
    async (height) => {
      const output = mock(async () => "task output");
      const { ui, mouse, click } = withStrip({ tasks: fakeTasks([task()], output) });
      const resize = async (rows: number) => {
        Object.defineProperty(ui.ui.stdout, "rows", { value: rows, configurable: true });
        Object.defineProperty(ui.ui.stdout, "columns", { value: 80, configurable: true });
        await ui.settleAfter(() => ui.ui.stdout.emit("resize"));
      };
      await resize(height);
      const footer = ui.rows().at(-1) ?? "";
      const point = { x: footer.indexOf(STRIP) + 1, y: ui.rows().length };
      expect(point.x).toBeGreaterThan(0);
      const before = ui.rows();
      await resize(2);
      click(point);
      ui.press(CTRL_G);
      mouse.emit("wheelUp", point);
      await flush(ui);
      expect(output).not.toHaveBeenCalled();
      expect(ui.rows()).toEqual(["Terminal too small — enlarge to continue"]);
      await resize(height);
      expect(ui.rows()).toEqual(before);
      click(point);
      await flush(ui);
      expect(output).toHaveBeenCalledTimes(1);
      await resize(24);
      ui.press(CTRL_G);
      await flush(ui);
      expect(ui.rows()).toContain(TITLE);
    },
  );

  test.each([RETURN, CTRL_X])(
    "US-004 AC-12 AC-13 hidden jobs picker cannot choose/stop; restored %j acts",
    async (key) => {
      const output = mock(async () => "task output");
      const tasks = fakeTasks([task()], output);
      const { ui } = withStrip({ tasks });
      ui.press(CTRL_G);
      await flush(ui);
      const before = ui.rows();
      Object.defineProperty(ui.ui.stdout, "rows", { value: 2, configurable: true });
      await ui.settleAfter(() => ui.ui.stdout.emit("resize"));
      ui.press(RETURN);
      ui.press(CTRL_X);
      expect(output).not.toHaveBeenCalled();
      expect(tasks.stop).not.toHaveBeenCalled();
      Object.defineProperty(ui.ui.stdout, "rows", { value: 24, configurable: true });
      await ui.settleAfter(() => ui.ui.stdout.emit("resize"));
      expect(ui.rows()).toEqual(before);
      ui.press(key);
      await flush(ui);
      expect(tasks.stop).toHaveBeenCalledTimes(key === CTRL_X ? 1 : 0);
      expect(output).toHaveBeenCalledTimes(key === RETURN ? 1 : 0);
    },
  );
  test("US-004 footer actions intersect the synchronous control lock", async () => {
    const output = mock(async () => "task output");
    const { ui, click, footerRow, stripColumn } = withStrip({ tasks: fakeTasks([task()], output) });
    const gate = Promise.withResolvers<void>();
    ui.host.switchTo = () => gate.promise;
    // US-003: the first press only previews the widening and the second confirms it, so the
    // switch — the control lock this case is about — starts on the press that follows.
    ui.press("\x1b[Z");
    ui.press("\x1b[Z");
    click({ x: stripColumn, y: footerRow });
    ui.press(CTRL_G);
    await flush(ui);
    expect(output).not.toHaveBeenCalled();
    expect(ui.rows()).not.toContain(TITLE);
    await ui.settleAfter(() => gate.resolve());
    ui.press(CTRL_G);
    await flush(ui);
    expect(ui.rows()).toContain(TITLE);
  });

  test("AC-11 a click on the strip's first column lists the lone shell's output", async () => {
    const { ui, footerRow, stripColumn, click } = withStrip();
    expect(stripColumn).toBeGreaterThan(0);
    click({ x: stripColumn, y: footerRow });
    await flush(ui);
    expect(text(ui)).toContain(LISTING);
    expect(ui.rows()).not.toContain(TITLE);
  });
  test("the strip's last column lists it too", async () => {
    const { ui, footerRow, stripColumn, click } = withStrip();
    click({ x: stripColumn + STRIP.length - 1, y: footerRow });
    await flush(ui);
    expect(text(ui)).toContain(LISTING);
    expect(ui.rows()).not.toContain(TITLE);
  });
  test("AC-12 one column left of the strip opens nothing", async () => {
    const { ui, footerRow, stripColumn, click } = withStrip();
    click({ x: stripColumn - 1, y: footerRow });
    await flush(ui);
    expect(ui.rows()).not.toContain(TITLE);
    expect(text(ui)).not.toContain(LISTING);
  });
  test("AC-13 a release on a different cell opens nothing", async () => {
    const { ui, footerRow, stripColumn, click } = withStrip();
    click({ x: stripColumn, y: footerRow }, { x: stripColumn + 1, y: footerRow });
    await flush(ui);
    expect(ui.rows()).not.toContain(TITLE);
  });
  test("AC-14 a right-button click opens nothing", async () => {
    const { ui, footerRow, stripColumn, click } = withStrip();
    click({ x: stripColumn, y: footerRow }, undefined, "right");
    await flush(ui);
    expect(ui.rows()).not.toContain(TITLE);
    expect(text(ui)).not.toContain(LISTING);
  });
  test("AC-15 opens nothing while an approval ask card is pending", async () => {
    const { ui, footerRow, stripColumn, click } = withStrip();
    await ui.settleAfter(() => {
      void ui.host.asks.requestHostApproval({ tool: "bash", summary: "run it", reason: "needs approval" });
    });
    click({ x: stripColumn, y: footerRow });
    await flush(ui);
    expect(ui.rows()).not.toContain(TITLE);
  });
  test("AC-16 leaves an open picker as it was", async () => {
    const { ui, footerRow, stripColumn, click } = withStrip();
    await ui.submit("/model");
    click({ x: stripColumn, y: footerRow });
    await flush(ui);
    expect(ui.rows()).toContain(MODEL_TITLE);
    expect(ui.rows()).not.toContain(TITLE);
  });
  test("AC-17 opens nothing while the slash menu is shown", async () => {
    const { ui, footerRow, stripColumn, click } = withStrip();
    ui.press("/");
    await flush(ui);
    click({ x: stripColumn, y: footerRow });
    await flush(ui);
    expect(ui.rows()).not.toContain(TITLE);
  });
  test("drops its mouse subscription when the screen unmounts", () => {
    const { ui, mouse } = withStrip();
    const mounted = mouse.listeners.size;
    expect(mounted).toBeGreaterThan(0);
    ui.ui.unmount();
    expect(mouse.listeners.size).toBe(0);
  });
});

describe("while a turn is running", () => {
  /** The turn opens and its stream stays open: the host's send has not settled. */
  async function running(tasks: ReturnType<typeof fakeTasks>): Promise<Ui> {
    const ui = mount({ tasks: tasks.port, jobs: fakeJobs() });
    await ui.submit("hello");
    await ui.submit("/help");
    expect(text(ui)).toContain(BUSY_NOTICE);
    return ui;
  }

  test("AC-18 ctrl+g opens the jobs picker", async () => {
    const ui = await running(fakeTasks([task()]));
    ui.press(CTRL_G);
    await flush(ui);
    expect(ui.rows()).toContain(TITLE);
    await ui.finish();
  });
  test("AC-19 Enter on a task lists its output in the transcript", async () => {
    const tasks = fakeTasks([task()], async () => "line1\nline2");
    const ui = await running(tasks);
    ui.press(CTRL_G);
    await flush(ui);
    ui.press(RETURN);
    await flush(ui);
    expect(ui.rows()).not.toContain(TITLE);
    expect(text(ui)).toContain(`bash ${COMMAND} · running`);
    // The listing opens collapsed, so ctrl+o is what reveals the output it counted.
    ui.press(CTRL_O);
    await flush(ui);
    expect(text(ui)).toContain("line2");
    await ui.finish();
  });
  test("AC-20 ctrl+x stops the highlighted running task", async () => {
    const tasks = fakeTasks([task()]);
    const ui = await running(tasks);
    ui.press(CTRL_G);
    await flush(ui);
    ui.press(CTRL_X);
    await flush(ui);
    expect(tasks.stop).toHaveBeenCalledTimes(1);
    expect(tasks.stop).toHaveBeenCalledWith(TASK_ID);
    await ui.finish();
  });
});
