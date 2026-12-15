/**
 * US-006: the model picker's recent rows.
 *
 * A recent row is the model the user reached for last, so it comes first, newest first, with
 * the effort it was used at — `recent · effort <level>` reads differently from the catalogue's
 * `effort <level>` because the value is remembered rather than configured. The catalogue then
 * fills in the bases those rows did not already show, in catalogue order, so nothing is listed
 * twice and nothing that was listed before disappears.
 *
 * US-007 makes the session's own model the last row when neither list names its base, deduped
 * the same way and labelled `Not discovered` — an unavailable recent still has no row.
 */
import { describe, expect, test } from "bun:test";
import type { PickerModelInput } from "@/tui/chat/picker-model";
import { pickerModel } from "@/tui/chat/picker-model";

const MODELS = ["a/x", "b/y", "c/z"] as const;

function model(extra: Partial<PickerModelInput> = {}) {
  return pickerModel({ kind: "model", models: MODELS, currentModel: "a/x", currentMode: "guarded", ...extra });
}

const values = (extra: Partial<PickerModelInput> = {}) => model(extra).entries.map((entry) => entry.value);
const row = (extra: Partial<PickerModelInput> = {}) => model(extra).entries.find((entry) => entry.value === "b/y");

describe("pickerModel recent rows", () => {
  test("AC-19 the recent row comes first, then the remaining catalogue rows in catalogue order", () => {
    expect(values({ recents: ["b/y[high]"] })).toEqual(["b/y", "a/x", "c/z"]);
  });

  test("AC-20 AC-21 AC-22 a recent row keeps its remembered effort, its stored id and its own detail", () => {
    expect(row({ recents: ["b/y[high]"] })).toMatchObject({
      effortLabel: "high",
      original: "b/y[high]",
      detail: "recent · effort high",
    });
  });

  test("recent rows are newest first and each base is listed once", () => {
    expect(values({ recents: ["c/z[low]", "b/y[high]", "c/z[max]", "b/y"] })).toEqual(["c/z", "b/y", "a/x"]);
  });

  test("AC-23 a recent whose base the host no longer offers produces no row", () => {
    expect(values({ recents: ["q/gone[high]", "b/y[high]"] })).toEqual(["b/y", "a/x", "c/z"]);
  });

  test("AC-24 a recent row on the session's own base is marked current", () => {
    const current = row({ recents: ["b/y[high]"], currentModel: "b/y[high]" });
    expect(current?.current).toBe(true);
    expect(row({ recents: ["b/y[high]"] })?.current).not.toBe(true);
    expect(model({ recents: ["b/y[high]"], currentModel: "b/y[high]" }).entries.filter((e) => e.current)).toHaveLength(
      1,
    );
  });

  test("a recent whose base is the current model still keeps the effort it was used at", () => {
    // The row is named by the list, not by the session: re-choosing it re-applies that effort.
    expect(row({ recents: ["b/y[low]"], currentModel: "b/y[high]" })).toMatchObject({
      current: true,
      original: "b/y[low]",
      effortLabel: "low",
    });
  });

  test("the note a recent row cannot use right now reads as the catalogue's does", () => {
    expect(row({ recents: ["b/y[high]"], modelNote: () => "not signed in" })?.detail).toBe(
      "unavailable: not signed in",
    );
  });

  test("a cycled effort wins over the remembered one", () => {
    const pending = new Map([["b/y", "low" as const]]);
    expect(row({ recents: ["b/y[high]"], pending })).toMatchObject({
      effortLabel: "low",
      detail: "recent · effort low",
    });
  });

  test("query matching still filters over the recent rows and their catalogue remainder", () => {
    expect(values({ recents: ["b/y[high]"], query: "z" })).toEqual(["c/z"]);
  });

  test("an empty recent list leaves the picker exactly as the catalogue builds it", () => {
    expect(model({ recents: [] }).entries).toEqual(model().entries);
  });

  test("AC-30 without recents the catalogue keeps its first-seen base order", () => {
    const entries = model({ models: ["a/x[low]", "b/y", "a/x[high]"], currentModel: "b/y[high]" });
    expect(entries.entries.map((entry) => entry.value)).toEqual(["a/x", "b/y"]);
  });

  test("AC-31 without recents the current model keeps the effort the session is on", () => {
    const entries = model({ models: ["a/x[low]", "b/y"], currentModel: "b/y[high]" });
    expect(entries.entries.find((entry) => entry.value === "b/y")).toMatchObject({
      original: "b/y[high]",
      effortLabel: "high",
      detail: "effort high",
      current: true,
    });
  });
});

describe("pickerModel US-007 current model override", () => {
  const ACTIVE = "openai/gpt-4o";

  test("AC-1 an undiscovered current base is appended last, once, as the current override", () => {
    const entries = model({ recents: ["c/z[low]"], currentModel: `${ACTIVE}[high]` }).entries;
    expect(entries.map((entry) => entry.value)).toEqual(["c/z", "a/x", "b/y", ACTIVE]);
    const override = entries.find((entry) => entry.value === ACTIVE);
    expect(override).toMatchObject({
      original: `${ACTIVE}[high]`,
      effortLabel: "high",
      detail: "Not discovered · effort high",
      current: true,
    });
    expect(entries.filter((entry) => entry.current)).toHaveLength(1);
  });

  test("AC-4 a current base in recents and discovery emits just one row", () => {
    const entries = model({ recents: ["b/y[low]"], currentModel: "b/y[high]" }).entries;
    expect(entries.map((entry) => entry.value)).toEqual(["b/y", "a/x", "c/z"]);
    expect(entries.filter((entry) => entry.current)).toHaveLength(1);
    expect(entries.some((entry) => entry.detail?.includes("Not discovered") ?? false)).toBe(false);
    // The same fixture gains a row only when discovery really misses the session's base (AC-1).
    expect(values({ recents: ["b/y[low]"], currentModel: "q/missed" })).toEqual(["b/y", "a/x", "c/z", "q/missed"]);
  });

  test("AC-5 an empty currentModel adds no synthetic row", () => {
    expect(values({ currentModel: "" })).toEqual(["a/x", "b/y", "c/z"]);
    expect(values({ currentModel: "  " })).toEqual(["a/x", "b/y", "c/z"]);
    // A nonempty undiscovered base does add its row, which is what an empty one must not do.
    expect(values({ currentModel: ACTIVE })).toEqual(["a/x", "b/y", "c/z", ACTIVE]);
  });

  test("AC-6 a non-current recent base missing from discovery stays excluded", () => {
    expect(values({ recents: ["q/gone[high]"], currentModel: "a/x" })).toEqual(["a/x", "b/y", "c/z"]);
    // The same missing base is shown when the session is on it — exclusion is about recents.
    expect(values({ recents: ["q/gone[high]"], currentModel: "q/gone" })).toEqual(["a/x", "b/y", "c/z", "q/gone"]);
  });

  test("an override keeps the availability diagnostic the host reports for it", () => {
    const override = model({ currentModel: "q/thing", modelNote: () => "not signed in" }).entries.find(
      (entry) => entry.value === "q/thing",
    );
    expect(override?.detail).toBe("Not discovered · unavailable: not signed in");
  });

  test("a query still matches the undiscovered row by its base", () => {
    expect(values({ currentModel: ACTIVE, query: "GPT-4O" })).toEqual([ACTIVE]);
  });
});
