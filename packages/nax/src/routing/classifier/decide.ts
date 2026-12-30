/**
 * Pure level rules for the story classifier: answers in, required level out.
 */

import type { Complexity, FloorFlag } from "@/config";
import type { Level } from "../ladder";

export interface StoryAnswers {
  /** clamped to [0, 3] */
  difficulty: number;
  /** probabilities, clamped to [0, 1] */
  config_or_rename: number;
  new_subsystem: number;
  security_critical: number;
  novel_algorithm: number;
  convention_heavy: number;
}

export type LevelOverride = "ceiling" | "floor" | "ac-floor" | null;

const FLAG_THRESHOLD = 0.5;
/** The ceiling only applies to stories scored easier than this. */
const CEILING_DIFFICULTY_BELOW = 1.5;
const DIFFICULTY_MAX = 3;

const BOOL_KEYS = [
  "config_or_rename",
  "new_subsystem",
  "security_critical",
  "novel_algorithm",
  "convention_heavy",
] as const;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Returns clamped answers. A missing bool answer defaults to 0; undefined when
 * difficulty is missing or any present field is not a finite number.
 */
export function clampAnswers(raw: Record<string, unknown>): StoryAnswers | undefined {
  const num = (k: string): number | undefined => {
    const v = raw[k];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };
  const difficulty = num("difficulty");
  if (difficulty === undefined) return undefined;
  const bools: Partial<Record<(typeof BOOL_KEYS)[number], number>> = {};
  for (const key of BOOL_KEYS) {
    const v = raw[key] === undefined ? 0 : num(key);
    if (v === undefined) return undefined;
    bools[key] = clamp(v, 0, 1);
  }
  return { difficulty: clamp(difficulty, 0, DIFFICULTY_MAX), ...(bools as Omit<StoryAnswers, "difficulty">) };
}

/** The story's size and the configured size floor; `floorAcCount` undefined means no size floor. */
export interface StorySize {
  acCount: number;
  floorAcCount?: number;
}

/**
 * @design The size floor runs last, so it also holds against the config_or_rename ceiling: a story
 * with many acceptance criteria has a lot to get right whatever kind of change it is. It records
 * its own override, "ac-floor", so run data can tell it from a flag floor. `size` is required so a
 * caller cannot skip the floor by leaving it out.
 */
export function requiredLevel(
  a: StoryAnswers,
  t: { level2At: number; level3At: number },
  floorFlags: readonly FloorFlag[],
  size: StorySize,
): { level: Level; override: LevelOverride } {
  const difficulty = clamp(a.difficulty, 0, DIFFICULTY_MAX);
  let level: Level = difficulty < t.level2At ? 1 : difficulty < t.level3At ? 2 : 3;
  let override: LevelOverride = null;

  if (a.config_or_rename >= FLAG_THRESHOLD && difficulty < CEILING_DIFFICULTY_BELOW && level !== 1) {
    level = 1;
    override = "ceiling";
  }
  if (level === 1 && floorFlags.some((flag) => a[flag] >= FLAG_THRESHOLD)) {
    level = 2;
    override = "floor";
  }
  if (level === 1 && size.floorAcCount !== undefined && size.acCount >= size.floorAcCount) {
    level = 2;
    override = "ac-floor";
  }
  return { level, override };
}

const LEVEL_COMPLEXITY: Readonly<Record<Level, Complexity>> = { 1: "simple", 2: "medium", 3: "complex" };

export function levelToComplexity(level: Level): Complexity {
  return LEVEL_COMPLEXITY[level];
}
