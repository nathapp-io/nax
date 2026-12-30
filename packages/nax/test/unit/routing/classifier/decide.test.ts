import { describe, expect, test } from "bun:test";
import { makeStory } from "@test/helpers";
import { DEFAULT_FLOOR_FLAGS } from "@/config";
import type { StoryAnswers } from "@/routing/classifier/decide";
import { clampAnswers, levelToComplexity, requiredLevel } from "@/routing/classifier/decide";
import { STORY_QUESTIONS, storyState } from "@/routing/classifier/questions";
import type { Level } from "@/routing/ladder";

const T = { level2At: 1, level3At: 2 };
const base: StoryAnswers = {
  difficulty: 0,
  config_or_rename: 0,
  new_subsystem: 0,
  security_critical: 0,
  novel_algorithm: 0,
  convention_heavy: 0,
};
/** A story size with no size floor configured. */
const NO_SIZE = { acCount: 0 };
const a = (o: Partial<StoryAnswers>): StoryAnswers => ({ ...base, ...o });

describe("requiredLevel", () => {
  const cases: Array<[StoryAnswers, { level: Level; override: "ceiling" | "floor" | "ac-floor" | null }]> = [
    [a({ difficulty: 0.4 }), { level: 1, override: null }],
    [a({ difficulty: 1.4 }), { level: 2, override: null }],
    [a({ difficulty: 2.6 }), { level: 3, override: null }],
    [a({ difficulty: 1.2, config_or_rename: 0.9 }), { level: 1, override: "ceiling" }],
    [a({ difficulty: 0.3, config_or_rename: 0.9, novel_algorithm: 0.7 }), { level: 2, override: "floor" }],
    [a({ difficulty: 2.6, config_or_rename: 0.9 }), { level: 3, override: null }],
  ];
  test.each(cases)("%j -> %j", (answers, expected) => {
    expect(requiredLevel(answers, T, DEFAULT_FLOOR_FLAGS, NO_SIZE)).toEqual(expected);
  });

  test("the default floor is novel_algorithm only: a security flag no longer forces level 2", () => {
    expect(requiredLevel(a({ difficulty: 0.3, security_critical: 0.9 }), T, DEFAULT_FLOOR_FLAGS, NO_SIZE)).toEqual({
      level: 1,
      override: null,
    });
    expect(requiredLevel(a({ difficulty: 0.3, novel_algorithm: 0.9 }), T, DEFAULT_FLOOR_FLAGS, NO_SIZE)).toEqual({
      level: 2,
      override: "floor",
    });
  });

  test("floorFlags chooses which flags lift level 1 to level 2", () => {
    const sec = a({ difficulty: 0.3, security_critical: 0.9 });
    expect(requiredLevel(sec, T, ["security_critical"], NO_SIZE)).toEqual({ level: 2, override: "floor" });
    expect(requiredLevel(sec, T, ["security_critical", "novel_algorithm"], NO_SIZE)).toEqual({
      level: 2,
      override: "floor",
    });
  });

  test("an empty floorFlags list means no floor", () => {
    const both = a({ difficulty: 0.3, security_critical: 0.9, novel_algorithm: 0.9 });
    expect(requiredLevel(both, T, [], NO_SIZE)).toEqual({ level: 1, override: null });
  });

  test("floorAcCount lifts a level-1 story with at least that many acceptance criteria to level 2", () => {
    const easy = a({ difficulty: 0.3 });
    const at = (acCount: number, floorAcCount?: number) =>
      requiredLevel(easy, T, DEFAULT_FLOOR_FLAGS, {
        acCount,
        ...(floorAcCount !== undefined ? { floorAcCount } : {}),
      });
    expect(at(10, 10)).toEqual({ level: 2, override: "ac-floor" });
    expect(at(14, 10)).toEqual({ level: 2, override: "ac-floor" });
    expect(at(9, 10)).toEqual({ level: 1, override: null });
    expect(at(14)).toEqual({ level: 1, override: null });
  });

  test("floorAcCount also holds against the config_or_rename ceiling, and leaves higher levels alone", () => {
    const size = { acCount: 12, floorAcCount: 10 };
    expect(requiredLevel(a({ difficulty: 1.2, config_or_rename: 0.9 }), T, DEFAULT_FLOOR_FLAGS, size)).toEqual({
      level: 2,
      override: "ac-floor",
    });
    expect(requiredLevel(a({ difficulty: 1.4 }), T, DEFAULT_FLOOR_FLAGS, size)).toEqual({ level: 2, override: null });
    expect(requiredLevel(a({ difficulty: 2.6 }), T, DEFAULT_FLOOR_FLAGS, size)).toEqual({ level: 3, override: null });
  });

  test("clamps out-of-range values", () => {
    expect(requiredLevel(a({ difficulty: 9 }), T, DEFAULT_FLOOR_FLAGS, NO_SIZE).level).toBe(3);
    expect(requiredLevel(a({ difficulty: -4 }), T, DEFAULT_FLOOR_FLAGS, NO_SIZE).level).toBe(1);
  });
});

describe("clampAnswers", () => {
  test("clamps and returns a new object", () => {
    const raw = { ...base, difficulty: 7, security_critical: -1, new_subsystem: 3 };
    const out = clampAnswers(raw);
    expect(out?.difficulty).toBe(3);
    expect(out?.security_critical).toBe(0);
    expect(out?.new_subsystem).toBe(1);
    expect(raw.difficulty).toBe(7);
  });
  test("a missing bool answer defaults to 0", () => {
    const { security_critical: _omit, ...rest } = base;
    expect(clampAnswers({ ...rest, difficulty: 2 })).toEqual({ ...base, difficulty: 2 });
  });
  test("undefined when difficulty is missing or a bool is non-numeric", () => {
    expect(clampAnswers({ ...base, difficulty: undefined })).toBeUndefined();
    expect(clampAnswers({ ...base, novel_algorithm: Number.NaN })).toBeUndefined();
  });
});

describe("levelToComplexity", () => {
  test("maps levels", () => {
    expect(([1, 2, 3] as const).map((l) => levelToComplexity(l))).toEqual(["simple", "medium", "complex"]);
  });
});

describe("questions", () => {
  test("six questions, difficulty is a 4-criteria score", () => {
    expect(Object.keys(STORY_QUESTIONS)).toHaveLength(6);
    const d = STORY_QUESTIONS.difficulty;
    expect(d.type).toBe("score");
    expect(d.type === "score" && d.criteria.length).toBe(4);
    expect(STORY_QUESTIONS.security_critical.type).toBe("bool");
  });
  test("storyState", () => {
    expect(storyState(makeStory({ title: "t", description: "d" }))).toEqual({
      story: { title: "t", description: "d" },
    });
  });
});
