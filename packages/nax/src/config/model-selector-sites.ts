/** A path segment matching every index of an array and every key of a record. */
export const WILDCARD = "*";

/**
 * Every config path that holds a model selector, as the schema places them.
 *
 * Everything but the last two is a path at which `NaxConfigSchema` uses
 * `ConfiguredModelSchema`; `routing.agents.profiles[].target` and
 * `agent.fallback.map.*[]` have their own rung schemas (a rung carries no
 * effort) but hold a selector all the same. `nax config migrate` (US-004)
 * rewrites the same list, so a new site cannot be missed by one of them.
 */
export const MODEL_SELECTOR_SITES: readonly (readonly string[])[] = [
  ["plan", "model"],
  ["routing", "llm", "model"],
  ["review", "semantic", "model"],
  ["review", "adversarial", "model"],
  ["review", "fixReview", "model"],
  ["finish", "reviewers", "spec"],
  ["finish", "reviewers", "quality"],
  ["finish", "reviewers", "narrative"],
  ["finish", "reviewers", "fix"],
  ["workflow", "models", "storyReview"],
  ["workflow", "models", "branchReview"],
  ["workflow", "models", "branchFix"],
  ["bot", "models", "review"],
  ["bot", "models", "fix"],
  ["bot", "models", "checks"],
  ["bot", "models", "rulings"],
  ["advisor", "model"],
  ["advisor", "fallbackModels", WILDCARD],
  ["memory", "compact", "model"],
  ["routing", "agents", "profiles", WILDCARD, "target"],
  ["agent", "fallback", "map", WILDCARD, WILDCARD],
];
