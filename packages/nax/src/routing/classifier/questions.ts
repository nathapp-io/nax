/**
 * Story classifier question set. Pure data plus the state builder; the
 * classify call itself lives elsewhere.
 */

import type { ClassifyQuestion } from "@nathapp/nax-agent";
import type { UserStory } from "@/prd";

export type StoryQuestionId =
  | "difficulty"
  | "config_or_rename"
  | "new_subsystem"
  | "security_critical"
  | "novel_algorithm"
  | "convention_heavy";

const YES_NO = { true: "yes", false: "no" } as const;

function bool(instructions: string): ClassifyQuestion {
  return { type: "bool", instructions, criteria: YES_NO };
}

export const STORY_QUESTIONS: Readonly<Record<StoryQuestionId, ClassifyQuestion>> = {
  difficulty: {
    type: "score",
    instructions: "How difficult is `story` to implement?",
    criteria: [
      "trivial: config, typo, re-export or rename",
      "easy: one small feature or fix in one or two files",
      "moderate: new behaviour across several files with tests",
      "hard: new subsystem, cross-cutting change, security or novel algorithm",
    ],
  },
  config_or_rename: bool(
    "Is `story` only a config change, rename, re-export, deletion or copy-paste refactor with no new behaviour?",
  ),
  new_subsystem: bool("Does `story` create a new module or subsystem, or integrate several existing components?"),
  security_critical: bool(
    "Does `story` involve authentication, authorization, secrets, sandboxing or other security-critical code?",
  ),
  novel_algorithm: bool("Does `story` need a novel algorithm or a complex architecture decision?"),
  convention_heavy: bool(
    "Does getting `story` right depend mostly on matching existing project conventions (UI patterns, wording, i18n keys, file layout)?",
  ),
};

/**
 * @design The model sees the story title and description only, not the acceptance criteria. An
 * offline eval over 1,523 story runs found that adding acceptance criteria raised the levels
 * without improving how well they separated easy from hard stories. Do not add them without
 * new data.
 */
export function storyState(story: UserStory): { story: { title: string; description: string } } {
  return { story: { title: story.title, description: story.description } };
}
