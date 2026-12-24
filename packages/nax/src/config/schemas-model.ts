/**
 * Model & tier primitive schemas for nax configuration.
 * Extracted from schemas.ts to stay within the 600-line file limit.
 */

import { parseModelSpec } from "@nathapp/nax-agent";
import { z } from "zod";
import type { ConfiguredModel } from "./schema-types";

/**
 * One threshold-based rate override (nax#1847), mirroring nax-ai's
 * `PricingTier`. It carries no `tiers` of its own: nax-ai's `PricingTier`
 * extends `PricingRates` rather than `Pricing`, so tiers do not nest.
 */
const ConfigPricingTierSchema = z.object({
  inputPer1M: z.number().min(0),
  outputPer1M: z.number().min(0),
  cacheReadPer1M: z.number().min(0).optional(),
  cacheCreationPer1M: z.number().min(0).optional(),
  inputTokensAbove: z.number().int().min(0),
});

const ConfigPricingSchema = z.object({
  inputPer1M: z.number().min(0),
  outputPer1M: z.number().min(0),
  cacheReadPer1M: z.number().min(0).optional(),
  cacheCreationPer1M: z.number().min(0).optional(),
  // Without this the field is not merely unvalidated -- Zod strips unknown
  // keys, so a configured `tiers` array would be dropped at load with no
  // error, and the run would silently bill at base rates.
  tiers: z.array(ConfigPricingTierSchema).optional(),
});

/**
 * nax#1982: mirror of nax-ai's `ThinkingLevel` union. See the hand-written
 * `ThinkingLevel` in schema-types.ts for why this is hand-mirrored.
 */
export const ThinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Catalog-override rates use nax-ai's `Pricing` vocabulary (per 1M tokens).
 * All four are required: an omitted rate would otherwise have to be guessed,
 * and a guessed cache rate silently mis-bills. `.strict()` so a typo is a
 * load error, not a stripped key.
 */
export const CatalogPricingSchema = z
  .object({
    input: z.number().min(0),
    output: z.number().min(0),
    cacheRead: z.number().min(0),
    cacheWrite: z.number().min(0),
  })
  .strict();

/**
 * A throughput floor or latency ceiling: one positive number (applies to p50)
 * or per-percentile positive cutoffs. An empty percentile object is refused
 * for the same reason as an empty routing block: it would reach the wire as
 * a stated preference that says nothing.
 */
const PercentileCutoffSchema = z
  .object({
    p50: z.number().positive().optional(),
    p75: z.number().positive().optional(),
    p90: z.number().positive().optional(),
    p99: z.number().positive().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "a percentile cutoff object must not be empty" });

const PercentileTargetSchema = z.union([z.number().positive(), PercentileCutoffSchema]);

/**
 * nax#2191: mirror of nax-ai 0.1.15's `OpenRouterRouting`. Keys stay
 * snake_case because they are the wire field names and pass through
 * unmapped. `.strict()` so a casing typo (`quantizaton`) is a load error,
 * not a stripped field that leaves the routing request going to OpenRouter's
 * own default ordering (the same silent-drop trap as pricing.tiers #1847 and
 * contextWindow #1848).
 *
 * nax-ai owns the protocol and emptiness checks (`assertOverrideModelRouting`
 * rejects routing on a non-`openai-completions` protocol and on `{}`); nax's
 * only role is the schema gate, and an empty declaration is rejected here so
 * the user gets a config-load error rather than an opaque runtime failure on
 * the first dispatch.
 */
export const OpenRouterRoutingSchema = z
  .object({
    allow_fallbacks: z.boolean().optional(),
    require_parameters: z.boolean().optional(),
    data_collection: z.enum(["deny", "allow"]).optional(),
    zdr: z.boolean().optional(),
    order: z.array(z.string().min(1)).optional(),
    only: z.array(z.string().min(1)).optional(),
    ignore: z.array(z.string().min(1)).optional(),
    quantizations: z.array(z.string().min(1)).optional(),
    sort: z.enum(["price", "throughput", "latency"]).optional(),
    preferred_min_throughput: PercentileTargetSchema.optional(),
    preferred_max_latency: PercentileTargetSchema.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, {
    message: "openRouterRouting must not be empty — omit the key to leave the model's routing unset",
  });

const ThinkingBudgetsSchema = z
  .object({
    minimal: z.number().int().positive().optional(),
    low: z.number().int().positive().optional(),
    medium: z.number().int().positive().optional(),
    high: z.number().int().positive().optional(),
  })
  .strict()
  .refine((budgets) => Object.values(budgets).some((value) => value !== undefined), {
    message: "thinkingBudgets must not be empty",
  });

export const CatalogModelOverrideSchema = z
  .object({
    id: z.string().min(1, "id must be non-empty"),
    protocol: z.string().min(1, "protocol must be non-empty"),
    contextWindow: z.number().int().positive(),
    // nax#1982: nax-ai 0.1.11 synthesises an override from a bundled sibling and
    // inherits that sibling's output ceiling unless the override declares one.
    // Stated explicitly rather than left to the sibling, or a newer model with a
    // larger ceiling is silently truncated at the wire.
    maxTokens: z.number().int().positive().optional(),
    input: z
      .array(z.enum(["text", "image"]))
      .min(1)
      .optional(),
    supportsTools: z.boolean(),
    thinkingLevels: z.array(ThinkingLevelSchema),
    pricing: CatalogPricingSchema,
    // nax#2191: forwarded verbatim to nax-ai's `ResolvedModel.openRouterRouting`.
    // Omitted when undeclared — the mapper (`packages/nax-agent/src/native/models.ts`
    // `toProviderOverrides`) is conditional on `!== undefined`, and nax-ai's
    // protocol-side check rejects both an empty declaration and routing on a
    // non-`openai-completions` protocol.
    openRouterRouting: OpenRouterRoutingSchema.optional(),
    // nax#2696: a model declaration, never a provider-wide compat override.
    thinkingFormat: z.enum(["openai", "qwen", "qwen-chat-template", "deepseek", "zai", "openrouter"]).optional(),
    // nax-ai owns reserved-name and protocol validation, as for thinkingFormat.
    thinkingBudgetField: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/)
      .optional(),
    thinkingBudgets: ThinkingBudgetsSchema.optional(),
  })
  .strict()
  .superRefine((model, ctx) => {
    if (model.thinkingBudgets === undefined) return;
    if (model.thinkingBudgetField === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["thinkingBudgetField"],
        message: "thinkingBudgets requires thinkingBudgetField",
      });
    }
    for (const [level, budget] of Object.entries(model.thinkingBudgets)) {
      if (budget === undefined) continue;
      const declared = model.thinkingLevels.some(
        (supported) => supported === level || (level === "high" && (supported === "xhigh" || supported === "max")),
      );
      if (!declared) {
        ctx.addIssue({
          code: "custom",
          path: ["thinkingBudgets", level],
          message: `thinkingBudgets.${level} requires ${level} in thinkingLevels (high also accepts xhigh or max)`,
        });
      }
    }
  });

/**
 * Hosts for which plaintext http is accepted: a local proxy never leaves the
 * machine, and a local shim is the motivating use case for a redirect (e.g.
 * injecting a provider-routing block a vendor API supports but nax-ai's
 * request options do not expose).
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const BASE_URL_MESSAGE = "baseUrl must be an http or https URL and must not embed credentials";

/** Shared plaintext destination decision for schema validation and precheck. */
export function isRemotePlainHttp(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Provider-scoped and config-global: keyed on (provider, model id), applied
 * below the config surface in the nax-ai catalog, so every pin route (tier
 * entry, literal {agent, model}, fallback rung) sees it.
 *
 * `baseUrl` and `headers` are PROVIDER-wide, not per model, even though the
 * rest of this override is model-scoped — they map onto nax-ai's
 * `ProviderOverride`, which applies them to the provider record
 * (`providers/catalog.ts`) and to the protocol entries
 * (`protocols/pi-client.ts`). nax#2019 admitted them; both stay optional
 * because nax-ai distinguishes "unset" from "set" by `!== undefined` and
 * raises a consistency error for a client-side value the protocol side does
 * not match (`protocols/override-declaration.ts`).
 *
 * `tiers` remains deliberately excluded — see the #1982 plan's Global
 * Constraints. Still `.strict()`, so a casing typo (`baseURL`) is a load
 * error rather than a silently stripped key that leaves requests going to the
 * provider's original endpoint.
 */
export const ProviderCatalogOverrideSchema = z
  .object({
    provider: z.string().min(1, "provider must be non-empty"),
    // Validated, not merely non-empty — this field REDIRECTS a provider whose
    // stored credential is selected by provider NAME alone. nax-ai's auth
    // resolver takes {provider, model} and deliberately carries no baseUrl
    // (`auth/resolver.ts`), and the redirect reaches every model of the
    // provider including bundled ones (`protocols/pi-client.ts`), so declaring
    // one throwaway model id is enough to reroute a real, credentialed model.
    // A scheme-less "proxy.test/v1" would also load clean under a bare string
    // check and fail deep inside pi-ai's fetch on the first dispatch.
    baseUrl: z.string().optional(),
    // The variable NAME stays readable in `nax config`; never put secrets here.
    authEnv: z
      .string()
      .regex(/^[A-Z_][A-Z0-9_]*$/, "authEnv names an environment variable (e.g. STRATA_API_KEY)")
      .optional(),
    allowInsecureHttp: z.boolean().optional(),
    // Non-empty when present. Headers REPLACE rather than merge on the nax-ai
    // side (`override?.headers ?? rawProvider.headers`, providers/catalog.ts),
    // and both layers gate on `!== undefined` rather than on emptiness — so
    // `{}` is not a no-op, it is a declaration that every header the bundled
    // provider carried is now absent. Declaring nothing is how you say
    // "leave them alone".
    headers: z
      .record(z.string(), z.string())
      .refine((h) => Object.keys(h).length > 0, {
        message: "headers must not be empty — omit the key to leave the provider's headers unchanged",
      })
      .optional(),
    models: z.array(CatalogModelOverrideSchema).min(1, "models must not be empty"),
  })
  .strict()
  .superRefine((override, ctx) => {
    if (override.baseUrl === undefined) return;
    let url: URL;
    try {
      url = new URL(override.baseUrl);
    } catch {
      ctx.addIssue({ code: "custom", path: ["baseUrl"], message: BASE_URL_MESSAGE });
      return;
    }
    if (url.username !== "" || url.password !== "" || !["http:", "https:"].includes(url.protocol)) {
      ctx.addIssue({ code: "custom", path: ["baseUrl"], message: BASE_URL_MESSAGE });
    } else if (isRemotePlainHttp(override.baseUrl) && override.allowInsecureHttp !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message:
          "baseUrl uses remote http; set allowInsecureHttp: true to send this provider's credential over plain http",
      });
    }
  });

const ModelDefSchema = z.object({
  provider: z.string().min(1, "Provider must be non-empty"),
  model: z.string().min(1, "Model must be non-empty"),
  pricing: ConfigPricingSchema.optional(),
  // nax#1848: overrides nax-ai's ResolvedModel.contextWindow. Without this
  // field Zod strips it silently at config load (the exact failure mode
  // #1847 shipped for pricing.tiers), and the override never reaches
  // packages/nax-agent/src/native/models.ts#resolveContextWindow.
  contextWindow: z.number().int().positive().optional(),
  env: z.record(z.string(), z.string()).optional(),
});

const ModelEntrySchema = z.union([z.string().min(1, "Model identifier must be non-empty"), ModelDefSchema]);

/**
 * Detect the legacy flat format: some top-level value is a model definition
 * rather than an agent's tier map.
 *
 * A definition shape is a string (`{ fast: "claude-haiku" }`) or an object whose
 * `provider` AND `model` are both strings. Key presence alone is not enough:
 * `{ model: "openai/one" }` used to match, so a per-agent tier map whose tiers
 * were named `model` or `provider` was migrated to `{ claude: <the map> }` and
 * then failed `ModelDefSchema` — `Invalid configuration` for a valid config.
 * An object holding only one of the two, or a non-string one (a tier mapped to
 * a definition object), is a tier map and must not be migrated.
 */
function isLegacyFlatModels(val: unknown): boolean {
  if (typeof val !== "object" || val === null) return false;
  const obj = val as Record<string, unknown>;
  for (const v of Object.values(obj)) {
    if (typeof v === "string") return true;
    if (isModelDefinition(v)) return true;
  }
  return false;
}

/** An object carrying both `provider` and `model` as strings — a `ModelDef`. */
function isModelDefinition(val: unknown): boolean {
  if (typeof val !== "object" || val === null) return false;
  const def = val as { provider?: unknown; model?: unknown };
  return typeof def.provider === "string" && typeof def.model === "string";
}

/** Per-agent model map: Record<agentName, Record<tierName, ModelEntry>> */
const TierMapSchema = z.record(z.string().min(1), ModelEntrySchema).superRefine((tiers, ctx) => {
  for (const key of Object.keys(tiers)) {
    if (key.startsWith("@")) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: 'tier names cannot start with "@" (reserved for model aliases)',
      });
    }
  }
});
const PerAgentModelMapSchema = z.record(z.string().min(1), TierMapSchema);

export const ModelMapSchema = z.preprocess((val) => {
  if (isLegacyFlatModels(val)) {
    return { claude: val };
  }
  return val;
}, PerAgentModelMapSchema);

export const ModelTierSchema = z
  .string()
  .min(1, "Tier name must be non-empty")
  .refine((value) => !value.startsWith("@"), {
    message:
      'an @alias is a model id, not a tier; where a model pin is accepted, write { "agent": "<agent>", "model": "<value>" }',
  });
/** Check incompatible keys before field types can abort a union branch with just "Invalid input". */
export function selectorKeys(site: "selector" | "routing profile target" | "fallback rung") {
  return z.unknown().superRefine((value, ctx) => {
    if (typeof value !== "object" || value === null) return;
    for (const [key, field] of Object.entries(value)) {
      if (["agent", "tier", "model", "effort"].includes(key) && typeof field !== "string") {
        ctx.addIssue({ code: "custom", path: [key], message: `"${key}" must be a string` });
      }
    }
    const model = Object.hasOwn(value, "model");
    if (model && Object.hasOwn(value, "tier")) {
      ctx.addIssue({
        code: "custom",
        path: ["tier"],
        message: `selects both "tier" and "model" — a ${site} names exactly one of the two`,
      });
    }
    if (Object.hasOwn(value, "effort") && (model || site !== "selector")) {
      ctx.addIssue({
        code: "custom",
        path: ["effort"],
        message:
          site === "selector"
            ? '"effort" applies only to a "tier" selector — a "model" id carries its own [effort] suffix'
            : `"effort" is not accepted on a ${site} — a ladder rung carries no effort; remove the key`,
      });
    }
  });
}

/** Unknown selector keys are still stripped. */
const ConfiguredModelObjectSchema = z
  .object({
    agent: z.string().min(1, "agent must be non-empty"),
    tier: z.string().min(1, "tier must be non-empty").optional(),
    model: z.string().min(1, "model must be non-empty").optional(),
    effort: z
      .string()
      .min(1, "effort must be non-empty")
      .refine((effort) => !effort.includes("[") && !effort.includes("]"), "effort must not contain brackets")
      .optional(),
  })
  .superRefine((value, ctx) => {
    const { tier, model } = value;
    if (tier === undefined && model === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: 'a model selector object must name either "tier" or "model"',
      });
      return;
    }
    if (tier !== undefined) {
      const suffix = parseModelSpec(tier).effort;
      if (suffix !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["tier"],
          message: `"tier" "${tier}" carries an [${suffix}] suffix — the suffix is not part of a tier name; use the "effort" key instead`,
        });
      }
    }
  });
/**
 * The transform narrows the parsed object to the two shapes `ConfiguredModel`
 * declares — `{ agent, tier, effort? }` or `{ agent, model }` — so a consumer
 * can narrow on `"tier" in selection` without an optional-field dance. It runs
 * only after the union accepted a value whose refusals already passed, so the
 * issue messages above are unaffected.
 */
export const ConfiguredModelSchema = selectorKeys("selector")
  .pipe(z.union([ModelTierSchema, ConfiguredModelObjectSchema]))
  .transform((selection): ConfiguredModel => {
    if (typeof selection === "string") return selection;
    if (selection.tier !== undefined) {
      return {
        agent: selection.agent,
        tier: selection.tier,
        ...(selection.effort !== undefined ? { effort: selection.effort } : {}),
      };
    }
    return { agent: selection.agent, model: selection.model ?? "" };
  });

export const TierConfigSchema = z.object({
  tier: z.string().min(1, "Tier name must be non-empty"),
  attempts: z.number().int().min(1).max(20, { message: "attempts must be 1-20" }),
  agent: z.string().min(1, { message: "agent must be non-empty" }).optional(),
});
