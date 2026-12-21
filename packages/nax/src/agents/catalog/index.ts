/**
 * Catalog-backed pricing lookup. Owns the @nathapp/nax-ai boundary for the
 * non-native side of nax; see `packages/repo-tooling/scripts/check-nax-ai-imports.ts`.
 *
 * `lookupPricing(provider, model)` reads nax-ai's normalised catalog, returns
 * its `Pricing` shape unchanged (bar a defensive cache-rate fill), and returns
 * `undefined` when either lookup misses. The catalog is loaded exactly once per
 * `_catalogDeps.loadProviders` reference — a successful load short-circuits
 * later calls under the same reference; failures are fail-open.
 *
 * Keying the cache on the loader function lets tests swap `_catalogDeps`
 * without leaking cached state from earlier runs: each new mock gets its
 * own cache slot the first time `lookupPricing` resolves under it.
 *
 * It depends on neither `cost/` nor `native/`, so adding it as a third
 * nax-ai importer does not close any cycle.
 *
 * `CATALOG_VERSION` is computed locally from nax's own `package.json`,
 * not the catalog's manifest (the catalog's `exports` map declares only
 * the package root). The dependency pin is the build-time truth; the
 * bundler inlines the read as a constant, exactly like `NAX_VERSION`, so
 * a published `dist/nax.js` build carries the version without resolving
 * the catalog at runtime. `import pkg from "@/_pkg"` keeps the deep
 * `../../` relative import inside `src/_pkg.ts` where it stays one
 * level up (`../package.json`) and biome's `noRestrictedImports`
 * (`../../*` and `../../**`) does not flag it.
 */

import type { Catalog, Pricing, RawProvider, ThinkingLevel } from "@nathapp/nax-ai";
import { createClassifier, DEFAULT_PROTOCOL_NAMES, defaultProviders, normaliseCatalog } from "@nathapp/nax-ai";
import pkg from "@/_pkg";

/** Exact `X.Y.Z` pin, optionally with a prerelease tag; rejects ranges and tags like `latest`. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;

/**
 * Version of the pinned `@nathapp/nax-ai` catalog package, read at build
 * time from nax's own `package.json` `dependencies["@nathapp/nax-ai"]`.
 * The bundler inlines this as a constant — exactly like `NAX_VERSION` —
 * so a published `dist/nax.js` build carries the version without
 * resolving the catalog at runtime.
 *
 * The story pins the dependency exactly (no range). A maintainer who
 * ever wrote `"@nathapp/nax-ai": "^0.1.11"` or `"latest"` would
 * silently corrupt every persisted catalog-rates row's `catalogVersion`
 * — the field exists to record provenance, and recording `"^0.1.11"`
 * (or any non-conforming string) breaks both AC9 (dotted numeric form)
 * and the field's stated meaning. The strict-numeric guard here makes
 * the invariant observable: a range, a workspace reference, or any
 * other non-conforming value produces `undefined`, and a
 * successful catalog-priced row then omits `catalogVersion` rather than
 * persisting a malformed string.
 *
 * `undefined` when the declared pin is unreadable at build time — the
 * `package.json` cannot be imported (the bundler covers this), the
 * `dependencies` block is missing the catalog key, the value is empty
 * or non-string, or the value is not an exact `<major>.<minor>.<patch>`
 * version with an optional prerelease tag (`0.88.0-canary.1` — a canary
 * release pins nax-ai to its own prerelease). A cost row omits `catalogVersion` in that case
 * rather than recording an empty or placeholder string
 * (`catalogVersion: ""` would falsely imply a catalog origin). US-003
 * AC9 + AC12.
 */
export const CATALOG_VERSION: string | undefined = (() => {
  const dep = (pkg as { dependencies?: Record<string, unknown> }).dependencies?.["@nathapp/nax-ai"];
  return typeof dep === "string" && EXACT_VERSION.test(dep) ? dep : undefined;
})();

/** A rate card whose cache rates may be absent; the lookup fills them from `input`. */
type ClassifierPricing = Omit<Pricing, "cacheRead" | "cacheWrite"> & Partial<Pick<Pricing, "cacheRead" | "cacheWrite">>;

/** Injectable seams — tests replace these to drive `lookupPricing` deterministically. */
export interface CatalogDeps {
  loadProviders(ids?: readonly string[]): Promise<RawProvider[]>;
  normalise(raw: readonly RawProvider[]): Catalog;
  /**
   * The classifier catalog's model for `(provider, id)`; rejects on an unknown model.
   * nax-ai keeps classifier models apart from the chat/completion catalog, so
   * `loadProviders` never sees them. Reading the catalog needs no credentials.
   */
  classifierModel(provider: string, id: string): Promise<{ readonly pricing: ClassifierPricing }>;
}

let classifier: ReturnType<typeof createClassifier> | undefined;

export const _catalogDeps: CatalogDeps = {
  loadProviders: (ids) => defaultProviders(ids),
  normalise: (raw) => normaliseCatalog(raw),
  classifierModel: (provider, id) => {
    classifier ??= createClassifier();
    return classifier.model(provider, id);
  },
};

/**
 * Per-loader cache. Keyed on the loader function reference so swapping
 * `_catalogDeps.loadProviders` in tests creates a fresh slot rather than
 * inheriting whatever a previous test cached under the old reference.
 *
 * A `WeakMap` would also work, but a plain `Map` keeps the failure path
 * observable in a debugger (failed loaders are recorded as `null` so a
 * later call under the same loader does not retry). A loader that rejects
 * every time stays rejected — `loadCatalog` writes `null` once and never
 * re-runs.
 *
 * `inFlight` deduplicates concurrent loads under the same loader reference
 * so two near-simultaneous `lookupPricing` calls share one load instead of
 * racing two `loadProviders` invocations.
 */
const catalogCache = new Map<CatalogDeps["loadProviders"], Catalog | null>();
const inFlight = new Map<CatalogDeps["loadProviders"], Promise<Catalog | null>>();

/** Load and normalise the catalog. Fail-open: a rejecting loader yields null. */
function loadCatalog(loader: CatalogDeps["loadProviders"]): Promise<Catalog | null> {
  const cached = catalogCache.get(loader);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = inFlight.get(loader);
  if (pending !== undefined) return pending;
  const work = (async () => {
    try {
      const raw = await loader();
      const catalog = _catalogDeps.normalise(raw);
      catalogCache.set(loader, catalog);
      return catalog;
    } catch {
      catalogCache.set(loader, null);
      return null;
    } finally {
      inFlight.delete(loader);
    }
  })();
  inFlight.set(loader, work);
  return work;
}

/**
 * Look up a model's rate card by `(provider, model)`.
 *
 * - Returns `undefined` on catalog miss, load failure, or any thrown error
 *   from `catalog.model()` / the pricing mapping (the "no path throws"
 *   fail-open policy from US-001 AC2/AC6).
 * - Cache reads and writes that the catalog did not publish fall back to
 *   `input` (the conservative rate-card default).
 * - The catalog is loaded exactly once per `_catalogDeps.loadProviders`
 *   reference — a successful load short-circuits every subsequent call
 *   under the same reference (US-001 AC5).
 */
export async function lookupPricing(provider: string, model: string): Promise<Pricing | undefined> {
  const catalog = await loadCatalog(_catalogDeps.loadProviders);
  if (catalog === null) return undefined;
  try {
    const resolved = catalog.model(provider, model);
    if (resolved === undefined) return undefined;
    const p = resolved.pricing;
    // Fail-open fill kept from the pre-S1-1 mapping: a level the catalog shipped
    // without cache rates prices cache tokens at its input rate.
    return { ...p, cacheRead: p.cacheRead ?? p.input, cacheWrite: p.cacheWrite ?? p.input };
  } catch {
    // Fail-open per AC6: a misbehaving `catalog.model()` or an unexpected
    // Pricing shape should not propagate. Callers (resolveRateCard) treat
    // `undefined` the same as a normal catalog miss.
    return undefined;
  }
}

/**
 * Look up a classifier model's rate card by `(provider, model)`.
 *
 * Classifier models (story classification) live in nax-ai's classifier catalog,
 * not the chat/completion catalog `lookupPricing` reads, so that lookup never
 * resolves them. Same fail-open contract: `undefined` on an unknown model or any
 * thrown error, and the same cache-rate fill.
 */
export async function lookupClassifierPricing(provider: string, model: string): Promise<Pricing | undefined> {
  try {
    const p = (await _catalogDeps.classifierModel(provider, model)).pricing;
    return { ...p, cacheRead: p.cacheRead ?? p.input, cacheWrite: p.cacheWrite ?? p.input };
  } catch {
    return undefined;
  }
}

/**
 * Look up a model's context window by `(provider, model)`.
 *
 * Same fail-open contract as `lookupPricing` (US-003 AC-1..AC-4): `undefined`
 * on a catalog miss, on a load failure, and on any thrown error from
 * `catalog.model()`. It shares `loadCatalog`, so a context-window read beside a
 * pricing read costs one load under the same `_catalogDeps.loadProviders`
 * reference.
 *
 * The value is the catalog's own number. A per-model `contextWindow` override
 * from `config.models` is deliberately not applied — the chat footer shows the
 * catalog figure (spec US-003, Out of Scope).
 */
export async function lookupContextWindow(provider: string, model: string): Promise<number | undefined> {
  const catalog = await loadCatalog(_catalogDeps.loadProviders);
  if (catalog === null) return undefined;
  try {
    return catalog.model(provider, model)?.contextWindow;
  } catch {
    // Fail-open per AC-4: a misbehaving `catalog.model()` is reported as an
    // unknown context window, never as a rejected lookup.
    return undefined;
  }
}

/** Declared effort capabilities; unknown metadata must not block chat. */
export async function lookupThinkingLevels(
  provider: string,
  model: string,
): Promise<readonly ThinkingLevel[] | undefined> {
  const catalog = await loadCatalog(_catalogDeps.loadProviders);
  if (catalog === null) return undefined;
  try {
    return catalog.model(provider, model)?.thinkingLevels;
  } catch {
    // Fail-open like context-window lookup: a broken catalog leaves capabilities unknown.
    return undefined;
  }
}

/**
 * The protocols the native client actually registers — `buildNativeClient`
 * wires exactly `defaultProtocols()`, whose entries are `DEFAULT_PROTOCOL_NAMES`.
 * Widened to `string` because a model's protocol is catalog-supplied and
 * arbitrary: a provider may declare a wire protocol nax-ai has no backend for.
 */
const REGISTERED_PROTOCOLS: ReadonlySet<string> = new Set<string>(DEFAULT_PROTOCOL_NAMES);

/**
 * Tool-capable models in requested provider order and bundled catalog order.
 *
 * A model is offered only when its protocol is one the native client registers
 * (`DEFAULT_PROTOCOL_NAMES`) *and* it declares tool support. Filtering on
 * `supportsTools` alone let a discovered Google model into the picker and fail
 * the first request with "Unknown protocol" — the model existed in the catalog,
 * but nax-ai has no backend to send it to.
 *
 * Only discoveries are filtered here. Configured tier models and
 * `agent.native.catalogOverrides` entries are explicit local declarations and
 * stay selectable whatever their protocol; they never reach this function.
 */
export async function listCatalogModels(providerIds: readonly string[]): Promise<readonly string[]> {
  const catalog = await loadCatalog(_catalogDeps.loadProviders);
  if (catalog === null) return [];
  return providerIds.flatMap((provider) =>
    catalog
      .listModels(provider)
      .filter((model) => model.supportsTools && REGISTERED_PROTOCOLS.has(model.protocol))
      .map((model) => `${provider}/${model.id}`),
  );
}

/**
 * Whether the catalog's most recent load attempt for the current
 * `_catalogDeps.loadProviders` reference failed (returned `null` from
 * `loadCatalog`). Lets callers distinguish a load failure from a normal
 * catalog miss when `lookupPricing` returns `undefined`, so they can
 * emit a load-failure warning once instead of one warning per distinct
 * id (US-001 AC21).
 */
export function catalogLoadFailed(): boolean {
  return catalogCache.get(_catalogDeps.loadProviders) === null;
}
