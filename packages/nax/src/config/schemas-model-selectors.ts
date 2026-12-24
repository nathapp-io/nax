/**
 * The declared-tier rule for the explicit `{ agent, tier }` selector (US-001).
 *
 * A `{ agent, tier }` object names a tier, so at config load that tier must be
 * declared by the selector's agent or by the default agent (`resolveTierMembership`,
 * the same fallback-inclusive lookup dispatch makes). The `{ agent, model }`
 * spelling is not checked here: after US-003 its `model` is always a model id,
 * and its tier-naming forebears were rewritten by `convertConfigModelSelectors`.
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
import { MODEL_SELECTOR_SITES, valuesAtSite, WILDCARD } from "./model-selector-sites";
import type { ModelsConfig } from "./schema-types";
import { resolveTierMembership } from "./schema-types";

/** The one selector site this rule leaves alone: a fallback rung is exempt. */
const FALLBACK_RUNG_SITE = ["agent", "fallback", "map", WILDCARD, WILDCARD].join(".");

/**
 * Every config path that holds a `ConfiguredModel` selector this rule checks.
 * The site list itself is `MODEL_SELECTOR_SITES`, owned by the converter.
 */
const SELECTOR_SITE_PATHS: readonly (readonly string[])[] = MODEL_SELECTOR_SITES.filter(
  (segments) => segments.join(".") !== FALLBACK_RUNG_SITE,
);

/** One `{ agent, tier }` selector found at its config path. */
interface TierSelector {
  readonly agent: string;
  readonly tier: string;
}

/** The selector when `value` is the explicit `{ agent, tier }` shape, else undefined. */
function tierSelectorOf(value: unknown): TierSelector | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { agent?: unknown; tier?: unknown };
  if (typeof record.agent !== "string" || typeof record.tier !== "string") return undefined;
  return { agent: record.agent, tier: record.tier };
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
  for (const site of SELECTOR_SITE_PATHS.flatMap((segments) => valuesAtSite(config, segments))) {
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
