/**
 * What a selector object may name, checked at config load.
 *
 * - `{ agent, tier }`: the tier must be declared by that agent itself. The default
 *   agent's tier of the same name is not borrowed (nax#3228).
 * - `{ agent, model }`: `model` is always a model id, so one that names a tier is
 *   refused with the spelling to write instead. Before nax#3228 it was converted.
 *
 * Every refusal carries the config path (`plan.model`, `advisor.model`, …), so the
 * operator knows which selector to fix.
 */
import type { z } from "zod";
import { DEFAULT_AGENT_NAME } from "./agent-defaults";
import { effortlessSiteName, MODEL_SELECTOR_SITES, valuesAtSite } from "./model-selector-sites";
import type { ModelsConfig } from "./schema-types";
import { classifyModelSelector, resolveTierMembership } from "./schema-types";

/** The string at `key` of a selector object, or undefined when it holds none. */
function stringAt(value: unknown, key: string): string | undefined {
  const found = readOwn(value, key);
  return typeof found === "string" ? found : undefined;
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

interface DeclaredModels {
  readonly models: ModelsConfig;
  readonly defaultAgent: string;
}

/** Why `{ agent, tier }` cannot be read, or undefined when its own agent declares the tier. */
function undeclaredTier(agent: string, tier: string, { models, defaultAgent }: DeclaredModels): string | undefined {
  const membership = resolveTierMembership(models, agent, tier, defaultAgent);
  if (membership.isTier && !membership.viaDefaultAgentFallback) return undefined;
  const borrowed = membership.isTier
    ? ` (the default agent "${defaultAgent}" declares it, but a tier is not borrowed)`
    : "";
  return `tier "${tier}" is not declared for agent "${agent}" in config.models${borrowed} — declare models.${agent}.${tier} or name a declared tier`;
}

/**
 * Why a `{ agent, model }` whose `model` names a tier cannot be read, or undefined
 * when it names none.
 *
 * A tier of the agent itself is refused even when the name is also a model id
 * (`opus`): older releases dispatched the tier, so accepting it would change what
 * the config runs without a word. A tier of the default agent alone says nothing
 * about this agent, so there a model id the agent knows is taken as one.
 */
function tierNamingModel(
  agent: string,
  model: string,
  effortlessSite: string | undefined,
  { models, defaultAgent }: DeclaredModels,
): string | undefined {
  const named = classifyModelSelector(models, agent, model, defaultAgent);
  if (named.kind === "model") return undefined;
  const { tier, effort } = named;
  const lost = effort !== undefined && effortlessSite !== undefined;
  const withEffort = effort === undefined || lost ? "" : `, "effort": ${JSON.stringify(effort)}`;
  const spelling = `{ "agent": ${JSON.stringify(agent)}, "tier": ${JSON.stringify(tier)}${withEffort} }`;
  const head = `"model" always names a model id, but "${model}" names a tier`;
  const note = lost ? ` (${effortlessSite} carries no effort, so [${effort}] is lost)` : "";
  if (named.viaDefaultAgentFallback) {
    return `${head} that only the default agent "${defaultAgent}" declares — declare models.${agent}.${tier} and write ${spelling}${note}, or name a model id`;
  }
  // The migration leaves a selector whose effort it would lose to the operator.
  const migrate = lost ? "" : ", or run `nax config migrate`";
  return `${head} of agent "${agent}" — write ${spelling}${note}${migrate}`;
}

/** Refuse every selector object naming a tier it cannot name. Adds one issue per site, at its config path. */
export function validateConfiguredModelTierDeclarations(config: unknown, ctx: z.RefinementCtx): void {
  const declared: DeclaredModels = { models: readModels(config), defaultAgent: readDefaultAgent(config) };
  for (const segments of MODEL_SELECTOR_SITES) {
    for (const { path, value } of valuesAtSite(config, segments)) {
      const agent = stringAt(value, "agent");
      if (agent === undefined) continue;
      const tier = stringAt(value, "tier");
      const model = stringAt(value, "model");
      const message =
        tier !== undefined
          ? undeclaredTier(agent, tier, declared)
          : model !== undefined
            ? tierNamingModel(agent, model, effortlessSiteName(segments), declared)
            : undefined;
      if (message !== undefined) ctx.addIssue({ code: "custom", path: [...path], message });
    }
  }
}
