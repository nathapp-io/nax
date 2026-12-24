/**
 * The declared-tier rule for the explicit `{ agent, tier }` selector (US-001).
 *
 * A `{ agent, tier }` object names a tier, so at config load that tier must be
 * declared by the selector's agent or by the default agent (`resolveTierMembership`,
 * the same fallback-inclusive lookup dispatch makes). The `{ agent, model }`
 * spelling is deliberately not checked here: until US-003 its `model` may still
 * be a tier label or a literal id, and its behaviour is unchanged.
 *
 * `agent.fallback.map` rungs are the one exemption, for the same reason they are
 * exempt from the `[effort]`-suffix refusal: `{ agent, tier }` rungs are
 * accepted there today. A routing profile target is a selector and is checked.
 *
 * The refusal carries the config path (`plan.model`, `advisor.model`, …) and
 * the tier name, so the operator knows which selector to fix.
 */
import type { z } from "zod";
import { DEFAULT_AGENT_NAME } from "./agent-defaults";
import type { ModelsConfig } from "./schema-types";
import { resolveTierMembership } from "./schema-types";

/** A path segment matching every index of an array. */
const ARRAY_WILDCARD = "*";

/** Every config path that holds a `ConfiguredModel` selector. */
const SELECTOR_SITE_PATHS: readonly (readonly string[])[] = [
  ["plan", "model"],
  ["routing", "llm", "model"],
  ["review", "semantic", "model"],
  ["review", "adversarial", "model"],
  ["review", "fixReview", "model"],
  ["finish", "reviewers", "spec"],
  ["finish", "reviewers", "quality"],
  ["finish", "reviewers", "narrative"],
  ["finish", "reviewers", "fix"],
  ["advisor", "model"],
  ["advisor", "fallbackModels", ARRAY_WILDCARD],
  ["bot", "models", "review"],
  ["bot", "models", "fix"],
  ["bot", "models", "checks"],
  ["bot", "models", "rulings"],
  ["workflow", "models", "storyReview"],
  ["workflow", "models", "branchReview"],
  ["workflow", "models", "branchFix"],
  ["memory", "compact", "model"],
  ["routing", "agents", "profiles", ARRAY_WILDCARD, "target"],
];

/** One `{ agent, tier }` selector found at its config path. */
interface TierSelector {
  readonly agent: string;
  readonly tier: string;
}

interface Site {
  readonly path: (string | number)[];
  readonly value: unknown;
}

/** The selector when `value` is the explicit `{ agent, tier }` shape, else undefined. */
function tierSelectorOf(value: unknown): TierSelector | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { agent?: unknown; tier?: unknown };
  if (typeof record.agent !== "string" || typeof record.tier !== "string") return undefined;
  return { agent: record.agent, tier: record.tier };
}

/** Walk one path template, pushing every value it reaches (wildcards fan out over arrays). */
function collectPath(
  node: unknown,
  segments: readonly string[],
  index: number,
  path: (string | number)[],
  sites: Site[],
): void {
  if (index === segments.length) {
    sites.push({ path, value: node });
    return;
  }
  const segment = segments[index] as string;
  if (segment === ARRAY_WILDCARD) {
    if (!Array.isArray(node)) return;
    for (const [i, item] of node.entries()) collectPath(item, segments, index + 1, [...path, i], sites);
    return;
  }
  if (node === null || typeof node !== "object" || Array.isArray(node)) return;
  if (!Object.hasOwn(node, segment)) return;
  collectPath((node as Record<string, unknown>)[segment], segments, index + 1, [...path, segment], sites);
}

/** Every selector site present in the parsed config. */
function collectSelectorSites(config: unknown): Site[] {
  const sites: Site[] = [];
  for (const segments of SELECTOR_SITE_PATHS) collectPath(config, segments, 0, [], sites);
  return sites;
}

/** Own-property read of one key off an unknown (parsed) config object. */
function readOwn(node: unknown, key: string): unknown {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return undefined;
  return Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined;
}

/** The parsed config's `models`, or an empty map. */
function readModels(config: unknown): ModelsConfig {
  const models = readOwn(config, "models");
  if (models === null || typeof models !== "object" || Array.isArray(models)) return {};
  return models as ModelsConfig;
}

/** The parsed config's default agent, or the built-in default. */
function readDefaultAgent(config: unknown): string {
  const agent = readOwn(config, "agent");
  const declared = readOwn(agent, "default");
  return typeof declared === "string" ? declared : DEFAULT_AGENT_NAME;
}

/**
 * Refuse every `{ agent, tier }` selector naming a tier neither the selector's
 * agent nor the default agent declares in `config.models`. Adds one issue per
 * offending site, at that site's config path.
 */
export function validateConfiguredModelTierDeclarations(config: unknown, ctx: z.RefinementCtx): void {
  const models = readModels(config);
  const defaultAgent = readDefaultAgent(config);
  for (const site of collectSelectorSites(config)) {
    const selector = tierSelectorOf(site.value);
    if (selector === undefined) continue;
    const membership = resolveTierMembership(models, selector.agent, selector.tier, defaultAgent);
    if (membership.isTier) continue;
    ctx.addIssue({
      code: "custom",
      path: [...site.path],
      message: `tier "${selector.tier}" is not declared for agent "${selector.agent}" nor the default agent "${defaultAgent}" in config.models — declare models.${selector.agent}.${selector.tier} or name a declared tier`,
    });
  }
}
