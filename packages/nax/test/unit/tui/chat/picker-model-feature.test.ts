/**
 * US-004: the feature picker's rows, title and notes. A row is one repository feature, its
 * detail the age of its spec and whether the feature has a PRD; a loading list and an empty one
 * each say so, and the rows left out by the cap are counted rather than drawn.
 *
 * US-007: the query is matched against every name first, so the cap counts matches, not rows.
 */
import { describe, expect, test } from "bun:test";
import type { FeatureRow } from "@/tui/chat/feature-list";
import { MAX_FEATURE_PICKER_ROWS } from "@/tui/chat/feature-list";
import { type PickerModelInput, pickerModel, queryEntries } from "@/tui/chat/picker-model";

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

  test("no row is marked current", () => {
    const features = [row({ name: "alpha" }), row({ name: "beta" })];
    const model = featureModel({ features });
    for (const entry of model.entries) expect(entry.current).not.toBe(true);
  });
});

describe("pickerModel feature query (US-007)", () => {
  /** 35 features, newest spec first: `feature-01` is the newest, `feature-35` the oldest. */
  const NAMES = Array.from({ length: 35 }, (_unused, index) => `feature-${String(index + 1).padStart(2, "0")}`);
  /** Three newer features whose names the query does not match; they sort ahead of the 35. */
  const OTHERS = ["other-01", "other-02", "other-03"];
  const LISTED = [...OTHERS, ...NAMES];
  const FEATURES = LISTED.map((name, index) => row({ name, specModifiedAt: at((index + 1) * MIN_MS) }));

  test("AC-8 a query matching 35 features yields the newest 30 matches", () => {
    const model = featureModel({ features: FEATURES, query: "FEATURE" });
    // The 30 newest matches, and none of the three newer features the query does not match.
    expect(model.entries.map((entry) => entry.value)).toEqual(NAMES.slice(0, MAX_FEATURE_PICKER_ROWS));
    expect(model.note).toEqual({ text: "5 older not shown · type /feature <name>", tone: "muted" });
  });

  test("AC-7 a query matches a name fragment case-insensitively, past the row cap", () => {
    const model = featureModel({ features: FEATURES, query: "E-35" });
    expect(model.entries.map((entry) => entry.value)).toEqual(["feature-35"]);
    expect(model.note).toBeUndefined();
  });

  test("AC-9 clearing the query restores the unfiltered newest 30", () => {
    const filtered = featureModel({ features: FEATURES, query: "TURE-35" });
    expect(filtered.entries.map((entry) => entry.value)).toEqual(["feature-35"]);
    const cleared = featureModel({ features: FEATURES, query: "" });
    expect(cleared.entries.map((entry) => entry.value)).toEqual(LISTED.slice(0, MAX_FEATURE_PICKER_ROWS));
  });

  test("AC-10 a query matching no feature says No matching features", () => {
    const model = featureModel({ features: FEATURES, query: "zzz" });
    expect(model.entries).toEqual([]);
    expect(model.note).toEqual({ text: "No matching features", tone: "muted" });
  });

  test("a loading and an empty list keep their own note under a query", () => {
    expect(featureModel({ query: "a" }).note).toEqual({ text: "loading…", tone: "muted" });
    expect(featureModel({ features: [], query: "a" }).note).toEqual({
      text: "no features with a spec.md",
      tone: "muted",
    });
  });

  test("every feature is kept in allEntries, so the picker filters the whole list", () => {
    const model = featureModel({ features: FEATURES, query: "E-35" });
    expect(model.allEntries?.map((entry) => entry.value)).toEqual(LISTED);
    expect(model.query).toBe("E-35");
  });

  test("AC-8 the rows a query offers a kind are the capped rows for features, every match for models", () => {
    // The Picker navigates and chooses from this list, so it must hold exactly what the model draws.
    const features = featureModel({ features: FEATURES }).allEntries ?? [];
    expect(queryEntries("feature", features, "FEATURE").entries.map((entry) => entry.value)).toEqual(
      NAMES.slice(0, MAX_FEATURE_PICKER_ROWS),
    );
    expect(queryEntries("feature", features, "FEATURE").matches).toBe(35);
    // The model list has no cap, so a query over 35 models still offers all 35.
    const models = NAMES.map((name) => `p/${name}`);
    const modelRows = pickerModel({
      kind: "model",
      models,
      currentModel: models[0] ?? "",
      currentMode: "guarded",
    }).allEntries;
    expect(queryEntries("model", modelRows ?? [], "p/feature").entries).toHaveLength(35);
  });
});
