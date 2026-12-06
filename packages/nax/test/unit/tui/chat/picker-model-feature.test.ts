/**
 * US-004: the feature picker's rows, title and notes. A row is one repository feature, its
 * detail the age of its spec and whether the feature has a PRD; a loading list and an empty one
 * each say so, and the rows left out by the cap are counted rather than drawn.
 */
import { describe, expect, test } from "bun:test";
import type { FeatureRow } from "@/tui/chat/feature-list";
import { MAX_FEATURE_PICKER_ROWS } from "@/tui/chat/feature-list";
import { type PickerModelInput, pickerModel } from "@/tui/chat/picker-model";

const NOW_MS = Date.parse("2026-05-01T12:00:00.000Z");
const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;

function at(msAgo: number): string {
  return new Date(NOW_MS - msAgo).toISOString();
}

/** One feature row: a spec an hour old without a PRD unless the case says otherwise. */
function row(over: Partial<FeatureRow> & { name: string }): FeatureRow {
  return { specModifiedAt: at(HOUR_MS), hasPrd: false, ...over };
}

function featureModel(extra: Partial<PickerModelInput> = {}) {
  return pickerModel({
    kind: "feature",
    models: [],
    currentModel: "",
    currentMode: "guarded",
    nowMs: NOW_MS,
    ...extra,
  });
}

describe("pickerModel feature kind", () => {
  test("AC-11 a list that has not settled is titled Load a feature and says it is loading", () => {
    const model = featureModel();
    expect(model.kind).toBe("feature");
    expect(model.title).toBe("Load a feature");
    expect(model.entries).toEqual([]);
    expect(model.note).toEqual({ text: "loading…", tone: "muted" });
  });

  test("AC-12 an empty list notes that no feature has a spec", () => {
    const model = featureModel({ features: [] });
    expect(model.entries).toEqual([]);
    expect(model.note).toEqual({ text: "no features with a spec.md", tone: "muted" });
  });

  test("AC-13 a feature with a PRD carries its name and the age of its spec", () => {
    const model = featureModel({
      features: [row({ name: "chat-overlays", specModifiedAt: at(2 * HOUR_MS), hasPrd: true })],
    });
    expect(model.entries).toHaveLength(1);
    expect(model.entries[0]?.value).toBe("chat-overlays");
    expect(model.entries[0]?.label).toBe("chat-overlays");
    expect(model.entries[0]?.detail).toBe("2 h ago · prd");
  });

  test("AC-14 a feature without a PRD says spec only", () => {
    const [entry] = featureModel({ features: [row({ name: "spec-only" })] }).entries;
    expect(entry?.detail?.endsWith("· spec only")).toBe(true);
  });

  test("AC-15 a spec with no readable time gives the PRD state alone, with no leading separator", () => {
    const [withPrd] = featureModel({ features: [row({ name: "a", specModifiedAt: "", hasPrd: true })] }).entries;
    expect(withPrd?.detail).toBe("prd");
    const [specOnly] = featureModel({ features: [row({ name: "b", specModifiedAt: "" })] }).entries;
    expect(specOnly?.detail).toBe("spec only");
  });

  test("AC-16 caps the rows and counts the ones left out", () => {
    const features = Array.from({ length: 35 }, (_unused, index) =>
      row({ name: `feature-${String(index).padStart(2, "0")}`, specModifiedAt: at((index + 1) * MIN_MS) }),
    );
    const model = featureModel({ features });
    expect(MAX_FEATURE_PICKER_ROWS).toBe(30);
    expect(model.entries).toHaveLength(30);
    expect(model.note).toEqual({ text: "5 older not shown · type /feature <name>", tone: "muted" });
  });

  test("a list exactly at the cap draws every row and no count note", () => {
    const features = Array.from({ length: 30 }, (_unused, index) => row({ name: `feature-${String(index)}` }));
    const model = featureModel({ features });
    expect(model.entries).toHaveLength(30);
    expect(model.note).toBeUndefined();
  });

  test("the detail's time part is pickerTime, so an old spec reads as a date and a clock time", () => {
    const [entry] = featureModel({ features: [row({ name: "old", specModifiedAt: at(5 * 24 * HOUR_MS) })] }).entries;
    expect(entry?.detail).toBe("Apr 26 12:00 · spec only");
  });

  test("no row is marked current, and typing does not filter", () => {
    const features = [row({ name: "alpha" }), row({ name: "beta" })];
    const model = featureModel({ features, query: "zzz" });
    expect(model.entries.map((entry) => entry.value)).toEqual(["alpha", "beta"]);
    for (const entry of model.entries) expect(entry.current).not.toBe(true);
  });
});
