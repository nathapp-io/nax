/**
 * US-003 — `/help` on the mounted screen: the overlay opens, says how to close itself, draws
 * the catalog's summary, and closes on Return without touching the session.
 *
 * Every frame here is the screen's own output. `/help` is typed with the keys a terminal
 * sends, the rows are read back off the frame, and what the screen asked the host to do is
 * read off the typed fake host — so the assertions are about what the user sees, never about a
 * handler's internals. The terminal is resized to 80x40 before `/help`, because the overlay is
 * twenty-eight rows tall and the testing stream carries no size of its own.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mountChatPicker as mount } from "@test/helpers";
import { cleanup } from "ink-testing-library";
import type { ChatHost } from "@/chat";
import { buildResourceCatalog, type ResourcePackage } from "@/resources";

const RETURN = "\r";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";
const POINTER = "❯";
const ORIGIN = { kind: "claude-project" } as const;
/** The row `/help` draws for itself: its padded label, its description, and what Return does. */
const HELP_ROW = `${POINTER} /help      Show commands and skills · Enter runs`;
/** The placeholder an idle prompt draws: the screen's proof that the input is back. */
const INPUT_PLACEHOLDER = 'Try "explain how nax run picks a model" · / for commands';
/** The hint the footer promises while the overlay is open. */
const HELP_HINT = "esc to close help";

afterEach(cleanup);

/** One package's commands, named so a shadowed copy of `deploy` is visible as a duplicate. */
function makePackage(name: string, commands: readonly string[]): ResourcePackage {
  return {
    id: name,
    origin: ORIGIN,
    root: `/${name}`,
    agents: [],
    mcpServers: [],
    hooks: [],
    diagnostics: [],
    skills: [],
    commands: commands.map((command) => ({
      kind: "command",
      name: command,
      qualifiedName: `${name}:${command}`,
      description: `Run ${command}`,
      template: `${command} $ARGUMENTS`,
      path: `/${name}/${command}.md`,
      origin: ORIGIN,
    })),
  };
}

/** The mounted screen with a terminal size, the frame's rows and the keys a case drives it with. */
function mountAt(options: { model?: string; catalog?: ChatHost["catalog"] } = {}) {
  const ui = mount(options.model === undefined ? {} : { current: { model: options.model } });
  if (options.catalog !== undefined) Object.assign(ui.host, { catalog: options.catalog });
  /** Give the screen a terminal size: ink's testing stream reports none until one is defined. */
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
  return { ...ui, resize, frame };
}

describe("/help opens the overlay", () => {
  test("AC-17 the overlay draws the /help row with its description", async () => {
    const ui = mountAt();
    await ui.resize(80, 40);
    await ui.submit("/help");
    expect(ui.rows()).toContain(HELP_ROW);
  });

  test("AC-18 the frame's title row reads Help", async () => {
    const ui = mountAt();
    await ui.resize(80, 40);
    await ui.submit("/help");
    expect(ui.rows()).toContain("Help");
  });

  test("AC-19 the footer hint names esc as the way out of the help overlay", async () => {
    const ui = mountAt();
    await ui.resize(80, 40);
    await ui.submit("/help");
    expect(ui.frame()).toContain(HELP_HINT);
  });

  test("AC-20 return on the /help row closes the overlay, and US-004's /help draws it again", async () => {
    const ui = mountAt();
    await ui.resize(80, 40);
    await ui.submit("/help");
    expect(ui.rows()).toContain(HELP_ROW);
    ui.press(RETURN);
    await ui.settle();
    // US-004 supersedes this AC's screen outcome. The row's value is the command's name, so the
    // choice closes the overlay and hands `/help` to the screen, whose answer is this overlay
    // again — drawn fresh, on its first row, with the prompt behind it rather than beside it.
    // The close-only outcome the AC pinned is still a real path: a picker mounted without that
    // callback closes and does nothing, which `picker.test.tsx` pins in isolation.
    expect(ui.rows()).toContain(HELP_ROW);
    expect(ui.frame()).not.toContain(INPUT_PLACEHOLDER);
  });

  test("AC-21 choosing the /help row resumes nothing at all", async () => {
    const ui = mountAt();
    await ui.resize(80, 40);
    await ui.submit("/help");
    // The overlay is open on the /help row, whose value is the command's name: a choice that
    // fell through to the resume action would hand "help" to the host as a session id.
    expect(ui.rows()).toContain(HELP_ROW);
    ui.press(RETURN);
    await ui.settle();
    expect(ui.resume).not.toHaveBeenCalled();
    expect(ui.switchTo).not.toHaveBeenCalled();
  });

  test("a help row chosen with the pointer moved resumes nothing either", async () => {
    const ui = mountAt();
    await ui.resize(80, 40);
    await ui.submit("/help");
    expect(ui.rows()).toContain(HELP_ROW);
    ui.press(DOWN);
    ui.press(RETURN);
    await ui.settle();
    expect(ui.resume).not.toHaveBeenCalled();
    expect(ui.rows()).not.toContain("Help");
  });

  test("escape closes the overlay without touching the host", async () => {
    const ui = mountAt();
    await ui.resize(80, 40);
    await ui.submit("/help");
    expect(ui.rows()).toContain(HELP_ROW);
    ui.press(ESCAPE);
    await ui.settle();
    expect(ui.rows()).not.toContain(HELP_ROW);
    expect(ui.frame()).toContain(INPUT_PLACEHOLDER);
    expect(ui.resume).not.toHaveBeenCalled();
  });
});

describe("/help under a catalog", () => {
  test("AC-22 two packages shipping the same command are counted once, under the rows", async () => {
    const ui = mountAt({
      catalog: buildResourceCatalog([makePackage("kit", ["deploy"]), makePackage("extra", ["deploy"])]),
    });
    await ui.resize(80, 40);
    await ui.submit("/help");
    expect(ui.rows()).toContain("1 command · 0 skills — type / to search; /skills for details");
  });
});

describe("/help on an ACP brain", () => {
  const catalog = buildResourceCatalog([makePackage("kit", ["deploy"])]);

  test("AC-23 the overlay still opens on the /help row", async () => {
    const ui = mountAt({ model: "acp:codex", catalog });
    await ui.resize(80, 40);
    await ui.submit("/help");
    expect(ui.rows()).toContain(HELP_ROW);
  });

  test("AC-24 nothing in the frame points at / search", async () => {
    const ui = mountAt({ model: "acp:codex", catalog });
    await ui.resize(80, 40);
    await ui.submit("/help");
    // The absence is asserted of the open overlay, not of a frame that failed to draw one.
    expect(ui.rows()).toContain(HELP_ROW);
    expect(ui.rows().some((row) => row.includes("type / to search"))).toBe(false);
  });
});
