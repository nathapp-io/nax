/**
 * Configuration Merger Utility
 *
 * Deep merge utility for NaxConfig with special handling:
 * - Arrays: replace (not merge)
 * - Null values: remove keys
 * - Hooks: concatenate from both configs
 * - Constitution content: concatenate with newline separator
 *
 * The two special-case handlers (and the SEC-07 primitives they share with
 * the rest of the config layer) live in `./merger-special-cases`; this file
 * sequences the per-key decision chain.
 */

import { DANGEROUS_MERGE_KEYS, isPlainObject, mergeConstitution } from "./merger-special-cases";
import { MODEL_SELECTOR_SITES } from "./model-selector-sites";
import type { NaxConfig } from "./schema";

export { DANGEROUS_MERGE_KEYS };

function isSelectorPath(path: readonly string[]): boolean {
  // Global files merge before the compatibility shim lifts autoFlow reviewers.
  // Normalize only for matching: legacy locations are not disk migration sites.
  const canonical = path[0] === "finish" && path[1] === "autoFlow" ? ["finish", ...path.slice(2)] : path;
  return MODEL_SELECTOR_SITES.some(
    (site) => site.length === canonical.length && site.every((field, i) => field === canonical[i]),
  );
}

/**
 * Apply one override key to the in-place result accumulator. Every branch of
 * the original loop settled the key (`continue`), so there is no fall-through:
 * the three guard arms skip/delete and the merge arms assign.
 */
function applyOverrideKey(result: Record<string, unknown>, path: readonly string[], overrideValue: unknown): void {
  const key = path[path.length - 1] as string;
  // SEC-07: never assign into __proto__/constructor/prototype — doing so
  // would tamper with `result`'s actual prototype chain or defeat
  // isPlainObject's constructor check on a later merge pass.
  if (DANGEROUS_MERGE_KEYS.has(key)) {
    return;
  }

  // Skip undefined values
  if (overrideValue === undefined) {
    return;
  }

  // This one list is additive across layers; null means inherit rather than delete.
  const isExtraStripEnvVarsPath = path.length === 2 && path[0] === "quality" && key === "extraStripEnvVars";
  if (isExtraStripEnvVarsPath && overrideValue === null) {
    return;
  }

  // Handle null values - remove key from result
  if (overrideValue === null) {
    delete result[key];
    return;
  }

  const baseValue = result[key];

  if (isExtraStripEnvVarsPath && Array.isArray(overrideValue)) {
    const baseNames = Array.isArray(baseValue) ? baseValue : [];
    result[key] = [...new Set([...baseNames, ...overrideValue])];
    return;
  }

  // Special case: constitution content concatenation
  if (key === "constitution" && isPlainObject(baseValue) && isPlainObject(overrideValue)) {
    result[key] = mergeConstitution(baseValue, overrideValue, (base, overlay) => mergeAt(base, overlay, path));
    return;
  }

  // Arrays replace completely (no merging)
  if (Array.isArray(overrideValue)) {
    result[key] = [...overrideValue];
    return;
  }

  // A model/tier override replaces the choice made by a lower selector.
  // Effort belongs to that choice, so it is discarded with the old selector fields.
  if (isPlainObject(overrideValue) && isPlainObject(baseValue)) {
    // Arrays replace wholesale, so only exact (non-wildcard) sites merge.
    // An alias or tier dictionary can have all the same field names.
    const lowerIsSelector =
      typeof baseValue.agent === "string" &&
      (typeof baseValue.model === "string" || typeof baseValue.tier === "string") &&
      isSelectorPath(path);
    const overlayChangesChoice = "model" in overrideValue || "tier" in overrideValue;
    const mergeBase =
      lowerIsSelector && overlayChangesChoice
        ? Object.fromEntries(
            Object.entries(baseValue).filter(([field]) => !["model", "tier", "effort"].includes(field)),
          )
        : baseValue;
    result[key] = mergeAt(mergeBase, overrideValue, path);
    return;
  }

  // Default: override replaces base
  result[key] = overrideValue;
}

/**
 * Deep merge two configuration objects.
 *
 * Rules:
 * - Objects are merged recursively
 * - Arrays replace (override completely replaces base)
 * - Null values in override remove the key from result
 * - Undefined values in override are skipped
 * - Hooks are concatenated (both base and override hooks preserved)
 * - Constitution content is concatenated with newline separator
 *
 * @param base - Base configuration object
 * @param override - Override configuration object
 * @returns New merged configuration (immutable - does not mutate inputs)
 */
export function deepMergeConfig<T = NaxConfig>(base: Record<string, unknown>, override: Record<string, unknown>): T {
  return mergeAt(base, override, []) as T;
}

function mergeAt(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  path: readonly string[],
): Record<string, unknown> {
  // Start with a clone of base to ensure immutability
  const result: Record<string, unknown> = { ...base };

  for (const key of Object.keys(override)) {
    applyOverrideKey(result, [...path, key], override[key]);
  }

  return result;
}
