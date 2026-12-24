/**
 * Finding and rewriting the retired `{ agent, model: "<tier>" }` selector spelling.
 *
 * `{ agent, model }` always names a model id and `{ agent, tier, effort? }` names a
 * tier. Config load refuses a `model` that names a tier
 * (`validateConfiguredModelTierDeclarations`, nax#3228); nothing converts it there.
 * What is left here is what `nax config migrate` rewrites such a file with, and
 * `toExplicitModelSelector`, the one entry point for a selector that does not come
 * from a config file (a CLI flag, a chat session model), where a name may still be
 * either.
 *
 * `classifyModelSelector` is called inside this module and nowhere else in `src/`.
 */
import { DEFAULT_AGENT_NAME } from "./agent-defaults";
import { effortlessSiteName, MODEL_SELECTOR_SITES, type SiteHit, valuesAtSite } from "./model-selector-sites";
import type { ConfiguredModel, ConfiguredModelTierObject, ModelSelectorClass, ModelsConfig } from "./schema-types";
import { classifyModelSelector, isConfiguredModelTierObject } from "./schema-types";
import { ModelMapSchema } from "./schemas-model";

export { MODEL_SELECTOR_SITES };

/** A `{ agent, model }` selector object, before it is classified. */
interface ModelNamingSelector {
  readonly agent: string;
  readonly model: string;
}

/**
 * One `{ agent, model }` selector found at a config site, as `nax config migrate`
 * reads it. The paths, the site key and the no-effort site name all come from
 * {@link MODEL_SELECTOR_SITES}, the list the load-time refusal walks too.
 */
export interface ModelSelectorSite extends SelectorAtSite {
  /** The path to this selector, e.g. `["plan", "model"]`. */
  readonly path: readonly (string | number)[];
  /** The same path as an operator writes it, e.g. `plan.model`. */
  readonly pathText: string;
  /** The name of a site that assigns a ladder rung and carries no effort, or undefined. */
  readonly noEffortSite: string | undefined;
}

/** A selector object as it sits at a site, with the keys that make it unreadable. */
interface SelectorAtSite extends ModelNamingSelector {
  /** Preserve all keys and their order for disk rewrites, never for display. */
  readonly original: Readonly<Record<string, unknown>>;
  readonly conflicting: boolean;
}

/** One value to put at a config path. */
export interface ModelSelectorReplacement {
  readonly path: readonly (string | number)[];
  readonly value: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Own data property, so a `__proto__` key survives instead of setting the prototype. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** The config's `models` as `ModelMapSchema` parses it, or undefined when it does not parse. */
export function modelsOf(config: Record<string, unknown>, defaults?: ModelsConfig): ModelsConfig | undefined {
  // A null overlay removes the key. Mirror the root schema default only at
  // merged-config boundaries, never for a malformed map or a raw fragment.
  if (config.models === undefined) return defaults;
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
 * `tier`/`effort` keys the schema refuses beside it, so `nax config migrate`
 * can report such a selector instead of rewriting it.
 */
function selectorAtSite(value: unknown): SelectorAtSite | undefined {
  if (!isPlainObject(value)) return undefined;
  const { agent, model } = value as { agent?: unknown; model?: unknown };
  if (typeof agent !== "string" || typeof model !== "string") return undefined;
  return { original: value, agent, model, conflicting: Object.hasOwn(value, "tier") || Object.hasOwn(value, "effort") };
}

/** A config path as the operator writes it: `advisor.fallbackModels[1]`. */
function pathText(path: readonly (string | number)[]): string {
  return path
    .map((segment, i) => (typeof segment === "number" ? `[${segment}]` : i === 0 ? segment : `.${segment}`))
    .join("");
}

/** Retain the fallback and suffix metadata needed to decide whether a disk rewrite is safe. */
export function classifySelectorSite(
  selector: ModelNamingSelector,
  context: { readonly models: ModelsConfig; readonly defaultAgent: string },
): ModelSelectorClass {
  return classifyModelSelector(context.models, selector.agent, selector.model, context.defaultAgent);
}

/**
 * The explicit `{ agent, tier, effort? }` a tier-naming `{ agent, model }`
 * selector stands for, or undefined when its `model` is a model id.
 */
function explicitTierSelector(
  models: ModelsConfig,
  defaultAgent: string,
  selector: ModelNamingSelector,
): ConfiguredModelTierObject | undefined {
  const selected = classifySelectorSite(selector, { models, defaultAgent });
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
 * Selectors the schema refuses for holding `tier` or `effort` beside `model` are
 * included with `conflicting` set, so the migration can report them.
 *
 * @param config - A raw config document, as JSON parsed it
 */
export function findModelSelectorSites(config: Record<string, unknown>): ModelSelectorSite[] {
  const sites: ModelSelectorSite[] = [];
  for (const segments of MODEL_SELECTOR_SITES) {
    for (const hit of valuesAtSite(config, segments)) {
      const selector = selectorAtSite(hit.value);
      if (selector === undefined) continue;
      sites.push({
        path: hit.path,
        pathText: pathText(hit.path),
        ...selector,
        noEffortSite: effortlessSiteName(segments),
      });
    }
  }
  return sites;
}

/** An old-style selector one file cannot be migrated from on its own. */
export interface UnresolvedSelector {
  readonly pathText: string;
  /** Absent when the file leaves the agent to a lower layer. */
  readonly agent?: string;
  readonly model: string;
  /** Where the selector must move first, when it sits in the retired `finish.autoFlow` block. */
  readonly moveTo?: string;
}

/**
 * The selectors a load may refuse but {@link findModelSelectorSites} cannot see in one raw file: an
 * overlay naming only `model`, which inherits its agent, and one under `finish.autoFlow`, which
 * the loader lifts to `finish`. `nax config migrate` reports them, so it never calls such a file clean.
 */
export function findUnresolvedSelectors(config: Record<string, unknown>): UnresolvedSelector[] {
  return MODEL_SELECTOR_SITES.flatMap((segments) => {
    const [section, ...rest] = segments;
    const legacy = section === "finish" ? valuesAtSite(config, [section, "autoFlow", ...rest]) : [];
    return [
      ...valuesAtSite(config, segments).flatMap((hit) => unresolvedAt(hit, undefined)),
      ...legacy.flatMap((hit) => unresolvedAt(hit, segments.join("."))),
    ];
  });
}

function unresolvedAt({ path, value }: SiteHit, moveTo: string | undefined): UnresolvedSelector[] {
  if (!isPlainObject(value) || typeof value.model !== "string") return [];
  const agent = typeof value.agent === "string" ? value.agent : undefined;
  if (agent !== undefined && moveTo === undefined) return [];
  return [
    {
      pathText: pathText(path),
      model: value.model,
      ...(agent === undefined ? {} : { agent }),
      ...(moveTo === undefined ? {} : { moveTo }),
    },
  ];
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
 * keeps its own value. A tier only the default agent declares becomes the tier
 * shape too, which the resolver then refuses: an agent never borrows a tier.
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
