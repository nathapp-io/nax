import type { RoutingConfig } from "@/config/selectors";
import { keywordRoute } from "@/routing";
import { makeStory } from "./mock-story";

/** Routes a story that has no routing of its own, as `resolveRouting` does when no plugin router claims it. */
export function routeByKeywords(
  title: string,
  description: string,
  acceptanceCriteria: string[],
  tags: string[],
  config: RoutingConfig,
) {
  return keywordRoute({ ...makeStory({ title, description, acceptanceCriteria }), tags }, config);
}
