/**
 * US-004: `/feature` with no name lists the repository's features, and choosing one loads it.
 *
 * Every frame here is the mounted screen's own output: the command is typed and submitted with
 * the keys a terminal sends, the pointer is moved and the choice made with the same keys, and
 * what the screen then shows — or refuses to show — is read off that frame. The feature listing
 * is stubbed at its `_deps` seam, so no case needs a feature tree on disk, and the chosen line
 * runs the real `/feature <name>` command through the prompt, which is why the notice a missing
 * spec earns is the command's own.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  pickerEntryRows as entryRows,
  pickerFrameOf as frameOf,
  pickerLabelOf as labelOf,
  mountChatPicker as mount,
} from "@test/helpers";
import { cleanup } from "ink-testing-library";
import { act } from "react";
import { _featureListDeps } from "@/tui/chat/feature-list";
import { _slashCommandDeps } from "@/tui/chat/slash-commands";

const TITLE = "Load a feature";
const RETURN = "\r";
const DOWN = "\x1b[B";
const ESCAPE = "\x1b";

const ORIGINAL_SPEC_DIRS = _featureListDeps.specDirs;
const ORIGINAL_LAST_MODIFIED = _featureListDeps.lastModified;
const ORIGINAL_EXISTS = _featureListDeps.exists;
const ORIGINAL_READ_TEXT = _slashCommandDeps.readText;

afterEach(() => {
  cleanup();
  _featureListDeps.specDirs = ORIGINAL_SPEC_DIRS;
  _featureListDeps.lastModified = ORIGINAL_LAST_MODIFIED;
  _featureListDeps.exists = ORIGINAL_EXISTS;
  _slashCommandDeps.readText = ORIGINAL_READ_TEXT;
});

/** An error the way Node's fs reports one: the `code` is what the listing branches on. */
function fsError(code: string): Error {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

/** The feature a `<features>/<name>/spec.md` path belongs to. */
function featureNameOf(path: string): string {
  return path.split("/").at(-2) ?? "";
}

/** The listing the picker reads: `names` holding a spec, each with the spec time the case gives. */
function stubFeatures(names: readonly string[], modifiedMs: Readonly<Record<string, number>> = {}): void {
  _featureListDeps.specDirs = async () => names;
  _featureListDeps.lastModified = async (path) => modifiedMs[featureNameOf(path)];
  _featureListDeps.exists = async () => false;
}

/**
 * A listing whose scan is the one thing still outstanding: `scan` is the case's own promise, and
 * the per-row reads stay the sinks `stubFeatures` installs. A listing deferred this way settles on
 * the turn its scan's promise resolves, rather than waiting on the filesystem's own reads — which
 * one event-loop turn is not enough to guarantee.
 */
function deferredListing(scan: () => Promise<readonly string[]>): void {
  stubFeatures([]);
  _featureListDeps.specDirs = scan;
}

/** The frame as one string, for the assertions that are about a notice rather than a row. */
const text = (ui: ReturnType<typeof mount>): string => ui.rows().join("\n");

/**
 * Let a listing's whole chain run: `listFeatures` awaits the scan, then a stat and an existence
 * check per row, then the load's own handler. One macrotask turn drains every microtask the load
 * queued, so this waits on the work itself rather than on a clock, and the frame read afterwards
 * is the one the settled list produced.
 */
async function flushListing(): Promise<void> {
  await Promise.resolve(
    act(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }),
  );
}

describe("/feature with no name", () => {
  test("AC-19 draws a Load a feature picker with a row per feature holding a spec", async () => {
    stubFeatures(["alpha", "beta"], {
      alpha: Date.parse("2026-05-01T11:00:00.000Z"),
      beta: Date.parse("2026-05-01T10:00:00.000Z"),
    });
    const ui = mount();
    await ui.submit("/feature");
    await ui.settle();
    await flushListing();
    expect(ui.rows()).toContain(TITLE);
    expect(entryRows(frameOf(ui.rows(), TITLE).inside).map(labelOf)).toEqual(["alpha", "beta"]);
  });

  test("AC-24 a missing features directory notes that no feature has a spec rather than failing", async () => {
    _featureListDeps.specDirs = async () => {
      throw fsError("ENOENT");
    };
    const ui = mount();
    await ui.submit("/feature");
    await ui.settle();
    await flushListing();
    expect(ui.rows()).toContain(TITLE);
    expect(text(ui)).toContain("no features with a spec.md");
    expect(text(ui)).not.toContain("ENOENT");
  });
});

describe("choosing a feature row", () => {
  test("AC-20 Enter on beta closes the picker and loads /feature beta", async () => {
    stubFeatures(["alpha", "beta"]);
    // No spec.md for beta: the command the row names runs, and says what it did not find.
    _slashCommandDeps.readText = async () => undefined;
    const ui = mount();
    await ui.submit("/feature");
    await ui.settle();
    await flushListing();
    ui.press(DOWN);
    ui.press(RETURN);
    await ui.settle();
    expect(ui.rows()).not.toContain(TITLE);
    expect(text(ui)).toContain("no feature beta (looked in /repo/.nax/features/beta)");
    // The line was the command's, not a message to the agent, and nothing was resumed.
    expect(ui.host.send).not.toHaveBeenCalled();
    expect(ui.resume).not.toHaveBeenCalled();
  });

  test("AC-21 escape closes the picker, submits nothing and leaves the prompt as it was", async () => {
    stubFeatures(["alpha", "beta"]);
    const ui = mount();
    await ui.submit("/feature");
    await ui.settle();
    await flushListing();
    expect(ui.rows()).toContain(TITLE);
    ui.press(ESCAPE);
    await ui.settle();
    expect(ui.rows()).not.toContain(TITLE);
    expect(text(ui)).not.toContain("> /feature");
    expect(text(ui)).toContain('Try "explain how nax run picks a model"');
    expect(ui.host.send).not.toHaveBeenCalled();
  });
});

describe("a feature listing that fails or settles late", () => {
  test("AC-22 a rejected listing closes the picker and shows the error", async () => {
    _featureListDeps.specDirs = async () => {
      throw fsError("EACCES");
    };
    const ui = mount();
    await ui.submit("/feature");
    await ui.settle();
    await flushListing();
    expect(ui.rows()).not.toContain(TITLE);
    expect(text(ui)).toContain("EACCES: simulated");
  });

  test("AC-23 a listing that settles after the picker closed opens nothing", async () => {
    const gate = Promise.withResolvers<readonly string[]>();
    deferredListing(() => gate.promise);
    const ui = mount();
    await ui.submit("/feature");
    await ui.settle();
    await flushListing();
    expect(ui.rows()).toContain(TITLE);
    ui.press(ESCAPE);
    await ui.settle();
    expect(ui.rows()).not.toContain(TITLE);
    await ui.settleAfter(() => gate.resolve(["alpha", "beta"]));
    await ui.settle();
    expect(ui.rows()).not.toContain(TITLE);
    expect(text(ui)).not.toContain("alpha");
  });

  test("a listing that settles after a second /feature opened is dropped, not drawn", async () => {
    const first = Promise.withResolvers<readonly string[]>();
    const second = Promise.withResolvers<readonly string[]>();
    const reads = [first, second];
    let read = 0;
    deferredListing(() => reads[read++]?.promise ?? Promise.resolve([]));
    const ui = mount();
    await ui.submit("/feature");
    await ui.settle();
    await flushListing();
    ui.press(ESCAPE);
    await ui.settle();
    await ui.submit("/feature");
    await ui.settle();
    await flushListing();
    // The first picker's rows arrive while the second picker stands: they name a list the
    // user is no longer looking at, so they are dropped rather than drawn under it.
    await ui.settleAfter(() => first.resolve(["stale"]));
    await flushListing();
    expect(text(ui)).not.toContain("stale");
    await ui.settleAfter(() => second.resolve(["alpha", "beta"]));
    await flushListing();
    expect(entryRows(frameOf(ui.rows(), TITLE).inside).map(labelOf)).toEqual(["alpha", "beta"]);
  });
});
