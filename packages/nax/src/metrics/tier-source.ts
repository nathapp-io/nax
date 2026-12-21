import type { UserStory } from "@/prd/types";
import type { StoryMetrics } from "./types";

/**
 * The `tierSource` marker for a story's metrics: present only when the story's
 * starting tier came from the story classifier, so calibration can skip it.
 */
export function tierSourceField(story: Pick<UserStory, "routing"> | undefined): Pick<StoryMetrics, "tierSource"> {
  const tierSource = story?.routing?.tierSource;
  return tierSource !== undefined ? { tierSource } : {};
}
