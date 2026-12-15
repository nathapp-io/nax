/**
 * US-006: the `/model` picker over a host that remembers recently used models.
 *
 * The screen reads the host's list at the moment it builds the rows, so choosing a recent row
 * must hand the host back the exact id that row remembered — effort included — rather than the
 * bare base the catalogue row would have sent.
 *
 * US-007 keeps the model the session is on visible when discovery does not list it: the picker
 * appends it as the last row, marked `(current)` and labelled `Not discovered`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  pickerEntryRows as entryRows,
  pickerFrameOf as frameOf,
  pickerLabelOf as labelOf,
  mountChatPicker as mount,
} from "@test/helpers";
import { cleanup } from "ink-testing-library";

const RETURN = "\r";
const MODELS = ["a/x", "b/y", "c/z"];
afterEach(cleanup);

const entries = (ui: ReturnType<typeof mount>) => entryRows(frameOf(ui.rows(), "Switch model").inside);

describe("the model picker's recent rows", () => {
  test("AC-25 choosing a recent row switches to the effort that row remembers", async () => {
    const ui = mount({ models: MODELS, recents: ["b/y[high]"], current: { model: "a/x" } });
    await ui.submit("/model");
    expect(entries(ui)).toEqual([
      "❯ b/y  recent · effort high",
      "  a/x  effort default  (current)",
      "  c/z  effort default",
    ]);
    ui.press(RETURN);
    await ui.settle();
    expect(ui.switchTo).toHaveBeenCalledTimes(1);
    expect(ui.switchTo).toHaveBeenCalledWith({ model: "b/y[high]" });
  });

  test("a recent row can be cycled and chosen like any other row", async () => {
    const ui = mount({ models: MODELS, recents: ["b/y[high]"], current: { model: "a/x" } });
    await ui.submit("/model");
    ui.press("\x1b[C");
    expect(entries(ui)[0]).toBe("❯ b/y  recent · effort xhigh");
    ui.press(RETURN);
    await ui.settle();
    expect(ui.switchTo).toHaveBeenCalledWith({ model: "b/y[xhigh]" });
  });

  test("without a recent-model list the picker lists the catalogue alone", async () => {
    const ui = mount({ models: MODELS, current: { model: "a/x" } });
    await ui.submit("/model");
    expect(entries(ui)).toEqual(["❯ a/x  effort default  (current)", "  b/y  effort default", "  c/z  effort default"]);
  });
});

describe("US-007 the session's own model when discovery misses it", () => {
  /** What the host discovered: the session's own model is not among them. */
  const DISCOVERED = ["a/x", "b/y"];
  const ACTIVE = "openai/gpt-4o";

  test("AC-1 a nonempty current model absent from discovery appears once, after every other row", async () => {
    const ui = mount({ models: DISCOVERED, recents: ["b/y[low]"], current: { model: ACTIVE } });
    await ui.submit("/model");
    // The label column is as wide as the longest row's, which the override's base now sets.
    expect(entries(ui)).toEqual([
      "❯ b/y            recent · effort low",
      "  a/x            effort default",
      "  openai/gpt-4o  Not discovered · effort default  (current)",
    ]);
    expect(entries(ui).filter((row) => row.includes(ACTIVE))).toHaveLength(1);
  });

  test("AC-2 filtering by the model's name finds the active row discovery missed", async () => {
    const ui = mount({ models: DISCOVERED, current: { model: ACTIVE } });
    await ui.submit("/model");
    ui.press("gpt-4o");
    expect(entries(ui)).toEqual(["❯ openai/gpt-4o  Not discovered · effort default  (current)"]);
    ui.press(RETURN);
    await ui.settle();
    expect(ui.switchTo).toHaveBeenCalledTimes(1);
    expect(ui.switchTo).toHaveBeenCalledWith({ model: ACTIVE });
  });

  test("AC-3 the override is labelled Not discovered and choosing it keeps its own effort", async () => {
    const ui = mount({ models: DISCOVERED, current: { model: `${ACTIVE}[high]` } });
    await ui.submit("/model");
    const row = entries(ui).find((entry) => entry.includes(ACTIVE)) ?? "";
    expect(row).toContain("Not discovered");
    expect(row).toContain("(current)");
    ui.press("gpt-4o");
    ui.press(RETURN);
    await ui.settle();
    expect(ui.switchTo).toHaveBeenCalledWith({ model: `${ACTIVE}[high]` });
  });

  test("AC-4 a current base in recents and discovery adds no second row", async () => {
    const ui = mount({ models: DISCOVERED, recents: ["a/x[high]"], current: { model: "a/x[high]" } });
    await ui.submit("/model");
    expect(entries(ui)).toEqual(["❯ a/x  recent · effort high  (current)", "  b/y  effort default"]);
    expect(entries(ui).filter((row) => row.includes("a/x"))).toHaveLength(1);
    expect(ui.rows().join("\n")).not.toContain("Not discovered");
    // The same catalogue gains a row only when discovery really misses the session's base (AC-1).
    const missed = mount({ models: DISCOVERED, recents: ["a/x[high]"], current: { model: "q/missed" } });
    await missed.submit("/model");
    expect(entries(missed)).toHaveLength(3);
  });

  test("AC-5 an empty current model adds no synthetic row", async () => {
    const ui = mount({ models: DISCOVERED, current: { model: "" } });
    await ui.submit("/model");
    expect(entries(ui)).toEqual(["❯ a/x  effort default", "  b/y  effort default"]);
    expect(ui.rows().join("\n")).not.toContain("Not discovered");
    // A nonempty undiscovered base does add its row, which is what an empty one must not do.
    const active = mount({ models: DISCOVERED, current: { model: ACTIVE } });
    await active.submit("/model");
    expect(entries(active)).toHaveLength(3);
  });

  test("AC-6 a non-current recent base missing from discovery stays excluded", async () => {
    const ui = mount({ models: DISCOVERED, recents: ["q/gone[high]", "b/y[low]"], current: { model: "a/x" } });
    await ui.submit("/model");
    expect(entries(ui)).toEqual(["❯ b/y  recent · effort low", "  a/x  effort default  (current)"]);
    expect(ui.rows().join("\n")).not.toContain("q/gone");
    // The same missing base is listed when the session is on it: exclusion is about recents.
    const active = mount({ models: DISCOVERED, recents: ["q/gone[high]"], current: { model: "q/gone" } });
    await active.submit("/model");
    expect(entries(active).map(labelOf)).toEqual(["a/x", "b/y", "q/gone"]);
  });
});
