/**
 * US-004: `/feature` with no name lists the repository's features, and choosing one loads it.
 *
 * Every frame here is the mounted screen's own output: the command is typed and submitted with
 * the keys a terminal sends, the pointer is moved and the choice made with the same keys, and
 * what the screen then shows — or refuses to show — is read off that frame. The feature listing
 * is stubbed at its `_deps` seam, so no case needs a feature tree on disk, and the chosen line
 * runs the real `/feature <name>` command through the prompt, which is why the notice a missing
 * spec earns is the command's own.
 *
 * US-007 adds the query: a fragment is matched against every feature's name before the newest-30
 * cap takes its rows, so a spec older than the drawn window is still one keystroke away.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  assertDefined,
  pickerEntryRows as entryRows,
  pickerFrameOf as frameOf,
  pickerLabelOf as labelOf,
  mountChatPicker as mount,
} from "@test/helpers";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { _featureListDeps } from "@/tui/chat/feature-list";
import { type ChatPicker, useChatPicker } from "@/tui/chat/Picker";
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

/** 31 features, newest spec first: `feature-01` holds the newest spec, `feature-31` the oldest. */
const MANY = Array.from({ length: 31 }, (_unused, index) => `feature-${String(index + 1).padStart(2, "0")}`);
const MANY_TIMES: Readonly<Record<string, number>> = Object.fromEntries(
  MANY.map((name, index) => [name, Date.parse("2026-05-01T12:00:00.000Z") - index * 60_000]),
);
const OLDEST = "feature-31";
/** A fragment only the oldest name holds, in the opposite case. */
const OLDEST_FRAGMENT = "TURE-31";

/** The labels of the rows the open feature picker draws. */
function featureLabels(ui: ReturnType<typeof mount>): string[] {
  return entryRows(frameOf(ui.rows(), TITLE).inside).map(labelOf);
}

/** `/feature` over the stubbed listing, with the list settled. */
async function openFeaturePicker(): Promise<ReturnType<typeof mount>> {
  const ui = mount();
  await ui.submit("/feature");
  await ui.settle();
  await flushListing();
  return ui;
}

/** The picker hook over the helper's fake host: what a typed query does to the list it draws. */
function featureHook() {
  const { host } = mount();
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
    });
    return null;
  }
  render(<Harness />);
  const current = (): ChatPicker => {
    assertDefined(picker, "hook result");
    return picker;
  };
  return {
    open: () => act(() => current().open("feature")),
    setQuery: (query: string) => act(() => current().setQuery(query)),
    entries: () => current().model?.entries.map((entry) => entry.value) ?? [],
    note: () => current().model?.note?.text,
  };
}

describe("/feature with more specs than it draws (US-007)", () => {
  test("AC-7 typing a case-insensitive fragment of the oldest name returns that feature", async () => {
    stubFeatures(MANY, MANY_TIMES);
    const ui = await openFeaturePicker();
    // The cap draws the newest rows; the oldest is not among them until the query names it.
    expect(featureLabels(ui)).toContain(MANY[0]);
    expect(featureLabels(ui)).not.toContain(OLDEST);
    ui.press(OLDEST_FRAGMENT);
    expect(featureLabels(ui)).toEqual([OLDEST]);
    expect(text(ui)).toContain(`Filter: ${OLDEST_FRAGMENT}`);
  });

  test("AC-8 a query matching 35 features yields the newest 30 matches", async () => {
    const matches = Array.from({ length: 35 }, (_unused, index) => `match-${String(index + 1).padStart(2, "0")}`);
    /** Newer features the query does not match: the cap must count matches, not rows. */
    const others = ["ahead-01", "ahead-02"];
    const names = [...others, ...matches];
    const newest = MANY_TIMES[MANY[0] ?? ""] ?? 0;
    stubFeatures(names, Object.fromEntries(names.map((name, index) => [name, newest - index * 60_000])));
    const picker = featureHook();
    picker.open();
    await flushListing();
    picker.setQuery("MATCH");
    expect(picker.entries()).toEqual(matches.slice(0, 30));
    expect(picker.note()).toBe("5 older not shown · type /feature <name>");
  });

  test("AC-9 clearing the feature filter restores the unfiltered newest 30", async () => {
    stubFeatures(MANY, MANY_TIMES);
    const picker = featureHook();
    picker.open();
    await flushListing();
    picker.setQuery(OLDEST_FRAGMENT);
    expect(picker.entries()).toEqual([OLDEST]);
    picker.setQuery("");
    expect(picker.entries()).toEqual(MANY.slice(0, 30));
  });

  test("AC-10 a nonmatching query says No matching features", async () => {
    stubFeatures(MANY, MANY_TIMES);
    const ui = await openFeaturePicker();
    ui.press("zzz");
    expect(featureLabels(ui)).toEqual([]);
    expect(text(ui)).toContain("No matching features");
  });

  test("AC-11 a batched fragment and Return load the filtered feature's own spec once", async () => {
    stubFeatures(MANY, MANY_TIMES);
    const reads: string[] = [];
    _slashCommandDeps.readText = async (path) => {
      reads.push(path);
      return path.endsWith(`/${OLDEST}/spec.md`) ? "# oldest spec" : undefined;
    };
    const ui = await openFeaturePicker();
    act(() => {
      for (const char of OLDEST_FRAGMENT) ui.ui.stdin.write(char);
      ui.ui.stdin.write(RETURN);
    });
    await ui.settle();
    expect(reads.filter((path) => path.endsWith(`/${OLDEST}/spec.md`))).toHaveLength(1);
    expect(text(ui)).not.toContain(TITLE);
    expect(ui.host.send).toHaveBeenCalledTimes(1);
    expect(ui.host.send).toHaveBeenCalledWith(
      expect.stringContaining("# oldest spec"),
      expect.anything(),
      expect.anything(),
    );
  });

  test("AC-12 Escape while filtered dismisses the picker without sending anything", async () => {
    stubFeatures(MANY, MANY_TIMES);
    const ui = await openFeaturePicker();
    ui.press(OLDEST_FRAGMENT);
    expect(text(ui)).toContain(`Filter: ${OLDEST_FRAGMENT}`);
    ui.press(ESCAPE);
    await ui.settle();
    expect(text(ui)).not.toContain(TITLE);
    expect(text(ui)).not.toContain(OLDEST_FRAGMENT);
    expect(ui.host.send).not.toHaveBeenCalled();
    expect(text(ui)).toContain('Try "explain how nax run picks a model"');
  });

  test("a keyboard choice over a filtered list stops at the rows the cap keeps", async () => {
    // 35 features all match the query, so only the newest 30 are offered: the pointer must not
    // walk past them into a row the picker never draws.
    const matches = Array.from({ length: 35 }, (_unused, index) => `match-${String(index + 1).padStart(2, "0")}`);
    const newest = MANY_TIMES[MANY[0] ?? ""] ?? 0;
    stubFeatures(matches, Object.fromEntries(matches.map((name, index) => [name, newest - index * 60_000])));
    _slashCommandDeps.readText = async () => undefined;
    const ui = await openFeaturePicker();
    ui.press("match");
    for (let step = 0; step < 40; step += 1) ui.press(DOWN);
    ui.press(RETURN);
    await ui.settle();
    expect(text(ui)).not.toContain(TITLE);
    expect(text(ui)).toContain("no feature match-30 (looked in /repo/.nax/features/match-30)");
    expect(text(ui)).not.toContain("match-31");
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
