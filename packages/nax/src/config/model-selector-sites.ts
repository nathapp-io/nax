/** A path segment matching every index of an array and every key of a record. */
export const WILDCARD = "*";

/** One value found at a config path. */
export interface SiteHit {
  readonly path: readonly (string | number)[];
  readonly value: unknown;
}

/** Every value one path template reaches in a config (wildcards fan out). */
export function valuesAtSite(
  node: unknown,
  segments: readonly string[],
  path: readonly (string | number)[] = [],
): SiteHit[] {
  const [segment, ...rest] = segments;
  if (segment === undefined) return [{ path, value: node }];
  if (segment === WILDCARD && Array.isArray(node)) {
    return node.flatMap((item, i) => valuesAtSite(item, rest, [...path, i]));
  }
  if (node === null || typeof node !== "object" || Array.isArray(node)) return [];
  const record = node as Record<string, unknown>;
  const keys = segment === WILDCARD ? Object.keys(record) : Object.hasOwn(record, segment) ? [segment] : [];
  return keys.flatMap((key) => valuesAtSite(record[key], rest, [...path, key]));
}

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

/** The sites that assign a ladder rung, which carries no effort, and how a message names them. */
const EFFORTLESS_SITES: ReadonlyMap<string, string> = new Map([
  ["routing.agents.profiles.*.target", "a routing profile target"],
  ["agent.fallback.map.*.*", "a fallback rung"],
]);

/** What a site that carries no effort is called, or undefined for one that does. */
export function effortlessSiteName(segments: readonly string[]): string | undefined {
  return EFFORTLESS_SITES.get(segments.join("."));
}
