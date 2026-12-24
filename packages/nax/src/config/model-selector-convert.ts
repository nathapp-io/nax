/**
 * The `{ agent, model }` selector spelling is converted at config load (US-003).
 *
 * Before US-003 a `{ agent, model }` selector's `model` could name either a tier
 * or a model id, so every reader had to guess with `classifyModelSelector`. After
 * it, `{ agent, model }` always names a model id and `{ agent, tier, effort? }`
 * names a tier. Old configs keep working: this module owns the list of selector
 * sites and rewrites every tier-naming selector into the explicit tier shape as
 * the config is loaded, warning once per site.
 *
 * The converter never mutates its input: it returns a copy carrying only the
 * rewritten selectors, so a caller that discards the result (a config the schema
 * refuses, say) leaves every other reader of the raw config untouched.
 *
 * `classifyModelSelector` is called inside this module and nowhere else in `src/`
 * afterwards; `toExplicitModelSelector` is the one entry point for a selector
 * that does not come from a config file (a CLI flag, a chat session model).
 */
import { parseModelSpec } from "@nathapp/nax-agent";
import { DEFAULT_AGENT_NAME } from "./agent-defaults";
import type { ConfiguredModel, ConfiguredModelTierObject, ModelsConfig } from "./schema-types";
import { classifyModelSelector, isConfiguredModelTierObject } from "./schema-types";
import { ModelMapSchema } from "./schemas-model";

/** A path segment matching every index of an array and every key of a record. */
const WILDCARD = "*";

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

/** A routing profile target: it assigns a ladder rung, which carries no effort. */
const PROFILE_TARGET_SITE = ["routing", "agents", "profiles", WILDCARD, "target"].join(".");

/** A fallback rung: it too assigns a ladder rung, which carries no effort. */
const FALLBACK_RUNG_SITE = ["agent", "fallback", "map", WILDCARD, WILDCARD].join(".");

/** How a no-effort site is named in the warning that drops an effort suffix. */
function noEffortSiteName(siteKey: string): string | undefined {
  if (siteKey === PROFILE_TARGET_SITE) return "a routing profile target";
  if (siteKey === FALLBACK_RUNG_SITE) return "a fallback rung";
  return undefined;
}

/** A `{ agent, model }` selector object, before it is classified. */
interface ModelNamingSelector {
  readonly agent: string;
  readonly model: string;
}

/**
 * One `{ agent, model }` selector found at a config site, as both the load-time
 * converter and `nax config migrate` (US-004) read it. The paths, the site key
 * and the no-effort site name all come from {@link MODEL_SELECTOR_SITES}, so
 * the two cannot disagree about where a selector lives.
 */
export interface ModelSelectorSite {
  /** The path to this selector, e.g. `["plan", "model"]`. */
  readonly path: readonly (string | number)[];
  /** The same path as an operator writes it, e.g. `plan.model`. */
  readonly pathText: string;
  readonly agent: string;
  readonly model: string;
  /** The object also holds `tier` or `effort` — the schema's own refusal, left for it to report. */
  readonly conflicting: boolean;
  /** The name of a site that assigns a ladder rung and carries no effort, or undefined. */
  readonly noEffortSite: string | undefined;
}

/** A selector object as it sits at a site, with the keys that make it unreadable. */
interface SelectorAtSite extends ModelNamingSelector {
  readonly conflicting: boolean;
}

interface SiteHit {
  readonly path: readonly (string | number)[];
  readonly value: unknown;
}

/** One value to put at a config path. */
export interface ModelSelectorReplacement {
  readonly path: readonly (string | number)[];
  readonly value: unknown;
}

interface ConvertContext {
  readonly models: ModelsConfig;
  readonly defaultAgent: string;
  readonly warn: (msg: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Own data property, so a `__proto__` key survives instead of setting the prototype. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** The config's `models` as `ModelMapSchema` parses it, or undefined when it does not parse. */
export function modelsOf(config: Record<string, unknown>): ModelsConfig | undefined {
  const parsed = ModelMapSchema.safeParse(config.models);
  return parsed.success ? (parsed.data as ModelsConfig) : undefined;
}

/** The config's default agent, or the built-in one when the config names none. */
export function defaultAgentOf(config: Record<string, unknown>): string {
  const agent = config.agent;
  if (!isPlainObject(agent)) return DEFAULT_AGENT_NAME;
  return typeof agent.default === "string" && agent.default !== "" ? agent.default : DEFAULT_AGENT_NAME;
}

/**
 * The `{ agent, model }` shape the value has, when it has one — including the
 * `tier`/`effort` keys the schema refuses beside it, so a caller that only
 * reports (`nax config migrate`) can say so while the converter leaves the
 * object for the schema to refuse.
 */
function selectorAtSite(value: unknown): SelectorAtSite | undefined {
  if (!isPlainObject(value)) return undefined;
  const { agent, model } = value as { agent?: unknown; model?: unknown };
  if (typeof agent !== "string" || typeof model !== "string") return undefined;
  return { agent, model, conflicting: Object.hasOwn(value, "tier") || Object.hasOwn(value, "effort") };
}

/** Walk one path template, pushing every value it reaches (wildcards fan out). */
function collectPath(
  node: unknown,
  segments: readonly string[],
  index: number,
  path: (string | number)[],
  out: SiteHit[],
): void {
  if (index === segments.length) {
    out.push({ path, value: node });
    return;
  }
  const segment = segments[index] as string;
  if (segment === WILDCARD) {
    if (Array.isArray(node)) {
      for (const [i, item] of node.entries()) collectPath(item, segments, index + 1, [...path, i], out);
      return;
    }
    if (!isPlainObject(node)) return;
    for (const key of Object.keys(node)) collectPath(node[key], segments, index + 1, [...path, key], out);
    return;
  }
  if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return;
  collectPath(node[segment], segments, index + 1, [...path, segment], out);
}

/** A config path as the operator writes it: `advisor.fallbackModels[1]`. */
function pathText(path: readonly (string | number)[]): string {
  return path
    .map((segment, i) => (typeof segment === "number" ? `[${segment}]` : i === 0 ? segment : `.${segment}`))
    .join("");
}

/** An object literal as a warning spells it: `{ "agent": "native", "tier": "powerful" }`. */
function spell(entries: readonly (readonly [string, unknown])[]): string {
  return `{ ${entries.map(([key, value]) => `"${key}": ${JSON.stringify(value)}`).join(", ")} }`;
}

/**
 * The explicit `{ agent, tier, effort? }` a tier-naming `{ agent, model }`
 * selector stands for, or undefined when its `model` is a model id. The one
 * place both the converter and `toExplicitModelSelector` classify against.
 */
function explicitTierSelector(
  models: ModelsConfig,
  defaultAgent: string,
  selector: ModelNamingSelector,
): ConfiguredModelTierObject | undefined {
  const selected = classifyModelSelector(models, selector.agent, selector.model, defaultAgent);
  if (selected.kind !== "tier") return undefined;
  return {
    agent: selector.agent,
    tier: selected.tier,
    ...(selected.effort === undefined ? {} : { effort: selected.effort }),
  };
}

/**
 * Every `{ agent, model }` selector in a raw config, in site order.
 *
 * The one walk over {@link MODEL_SELECTOR_SITES}: the load-time converter and
 * `nax config migrate` (US-004) both read the selectors it returns, so a site
 * added to the list is seen by both. Selectors the schema refuses for holding
 * `tier` or `effort` beside `model` are included with `conflicting` set — the
 * converter leaves them for the schema, the migration reports them.
 *
 * @param config - A raw config document, as JSON parsed it
 */
export function findModelSelectorSites(config: Record<string, unknown>): ModelSelectorSite[] {
  const sites: ModelSelectorSite[] = [];
  for (const segments of MODEL_SELECTOR_SITES) {
    const hits: SiteHit[] = [];
    collectPath(config, segments, 0, [], hits);
    const siteKey = segments.join(".");
    for (const hit of hits) {
      const selector = selectorAtSite(hit.value);
      if (selector === undefined) continue;
      sites.push({
        path: hit.path,
        pathText: pathText(hit.path),
        agent: selector.agent,
        model: selector.model,
        conflicting: selector.conflicting,
        noEffortSite: noEffortSiteName(siteKey),
      });
    }
  }
  return sites;
}

/**
 * Convert every tier-naming `{ agent, model }` selector in a merged raw config
 * to the explicit `{ agent, tier, effort? }` shape, warning once per site.
 *
 * A selector whose `model` is a model id is left alone, as is a config whose
 * `models` does not parse (`ModelMapSchema` then reports the error). The input
 * is never mutated: a config with nothing to convert is returned as given.
 *
 * @param config - The merged raw config, after model alias expansion
 * @param warn - Where each conversion is reported
 * @returns The config with every tier-naming selector rewritten, typed as it came
 */
export function convertConfigModelSelectors<T>(config: T, warn: (msg: string) => void): T {
  // Only a plain object can hold a selector; anything else is handed straight back.
  if (!isPlainObject(config)) return config;
  const models = modelsOf(config);
  if (models === undefined) return config;
  const context: ConvertContext = { models, defaultAgent: defaultAgentOf(config), warn };
  const replacements: ModelSelectorReplacement[] = [];
  for (const site of findModelSelectorSites(config)) {
    // A selector holding `tier` or `effort` too is the schema's own refusal to report.
    if (site.conflicting) continue;
    const converted = convertAt(site, context);
    if (converted !== undefined) replacements.push({ path: site.path, value: converted });
  }
  if (replacements.length === 0) return config;
  return applyModelSelectorReplacements(config, replacements) as unknown as T;
}

/** Rewrite one selector, warn about it, and hand back the new value. */
function convertAt(site: ModelSelectorSite, context: ConvertContext): ConfiguredModelTierObject | undefined {
  const selector: ModelNamingSelector = { agent: site.agent, model: site.model };
  const explicit = explicitTierSelector(context.models, context.defaultAgent, selector);
  if (explicit === undefined) return undefined;
  const effort = site.noEffortSite === undefined ? explicit.effort : undefined;
  const rewritten: ConfiguredModelTierObject = {
    agent: explicit.agent,
    tier: explicit.tier,
    ...(effort === undefined ? {} : { effort }),
  };
  context.warn(conversionMessage(selector, rewritten, site.path, site.noEffortSite));
  return rewritten;
}

/** The one warning a converted selector produces. */
function conversionMessage(
  before: ModelNamingSelector,
  after: ConfiguredModelTierObject,
  path: readonly (string | number)[],
  noEffortSite: string | undefined,
): string {
  const old = spell([
    ["agent", before.agent],
    ["model", before.model],
  ]);
  const entries: (readonly [string, unknown])[] = [
    ["agent", after.agent],
    ["tier", after.tier],
    ...(after.effort === undefined ? [] : ([["effort", after.effort]] as (readonly [string, unknown])[])),
  ];
  const head = `${pathText(path)}: ${old} names the tier "${after.tier}" — rewritten to ${spell(entries)}`;
  if (noEffortSite === undefined) {
    return `${head} (a "model" selector now always names a model id)`;
  }
  // The suffix is the one thing the explicit shape cannot carry at this site.
  const { effort } = parseModelSpec(before.model);
  if (effort === undefined) return `${head} (${noEffortSite} carries no effort)`;
  return `${head}; its [${effort}] effort suffix is dropped, because ${noEffortSite} carries no effort`;
}

/**
 * Apply every replacement, copying only the containers on the way to one — so
 * every key order and every untouched value of the input survive unchanged.
 *
 * @param config - The raw config document
 * @param replacements - The values to put at their paths, in order
 * @returns A copy of the config carrying the replacements
 */
export function applyModelSelectorReplacements(
  config: Record<string, unknown>,
  replacements: readonly ModelSelectorReplacement[],
): Record<string, unknown> {
  let out: unknown = config;
  for (const replacement of replacements) out = replaceAt(out, replacement.path, 0, replacement.value);
  return out as Record<string, unknown>;
}

function replaceAt(node: unknown, path: readonly (string | number)[], index: number, value: unknown): unknown {
  if (index === path.length) return value;
  const segment = path[index] as string | number;
  if (Array.isArray(node)) {
    const copy = [...node];
    copy[segment as number] = replaceAt(node[segment as number], path, index + 1, value);
    return copy;
  }
  const source = isPlainObject(node) ? node : {};
  const copy: Record<string, unknown> = { ...source };
  setOwn(copy, segment as string, replaceAt(source[segment as string], path, index + 1, value));
  return copy;
}

/**
 * The explicit shape of one selector that does not come from a config file —
 * a `--model` flag, a chat session model, a compaction override.
 *
 * A tier-naming `{ agent, model }` becomes `{ agent, tier, effort? }`; anything
 * else is returned as the same object, so a caller that has nothing to convert
 * keeps its own value.
 *
 * @param models - The loaded config's model maps
 * @param defaultAgent - The config's default agent, for the tier fallback lookup
 * @param selection - The selector as the surface spelled it
 */
export function toExplicitModelSelector(
  models: ModelsConfig,
  defaultAgent: string,
  selection: ConfiguredModel,
): ConfiguredModel {
  if (typeof selection === "string" || isConfiguredModelTierObject(selection)) return selection;
  return explicitTierSelector(models, defaultAgent, selection) ?? selection;
}
