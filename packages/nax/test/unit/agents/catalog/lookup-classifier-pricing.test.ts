/**
 * `lookupClassifierPricing(provider, model)` reads nax-ai's classifier catalog
 * (separate from the chat/completion catalog `lookupPricing` reads), fail-open.
 * Tests inject `_catalogDeps.classifierModel`; no real catalog data is read.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { assertDefined } from "@test/helpers";
import { _catalogDeps, lookupClassifierPricing } from "@/agents/catalog";

describe("lookupClassifierPricing", () => {
  let original: typeof _catalogDeps.classifierModel;

  beforeEach(() => {
    original = _catalogDeps.classifierModel;
  });

  afterEach(() => {
    _catalogDeps.classifierModel = original;
  });

  test("returns the classifier model's pricing for a known model", async () => {
    const seen: string[] = [];
    _catalogDeps.classifierModel = async (provider, id) => {
      seen.push(`${provider}|${id}`);
      return { pricing: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 } };
    };
    const rates = await lookupClassifierPricing("openrouter", "~typesafe/jev-latest");
    assertDefined(rates, "rates");
    expect(rates.input).toBe(0.042);
    expect(seen).toEqual(["openrouter|~typesafe/jev-latest"]);
  });

  test("an unknown model (the classifier throws) resolves to undefined", async () => {
    _catalogDeps.classifierModel = async (_provider, id) => {
      throw new Error(`Unknown classifier model "${id}"`);
    };
    expect(await lookupClassifierPricing("openai", "nope")).toBeUndefined();
  });

  test("fills missing cache rates from the input rate", async () => {
    _catalogDeps.classifierModel = async () => ({ pricing: { input: 0.1, output: 0 } });
    const rates = await lookupClassifierPricing("openai", "gpt-6-luna");
    assertDefined(rates, "rates");
    expect(rates.cacheRead).toBe(0.1);
    expect(rates.cacheWrite).toBe(0.1);
  });

  test("keeps tiers and published cache rates unchanged", async () => {
    const tiers = [{ inputTokensAbove: 272_000, input: 0.2, output: 0, cacheRead: 0.2, cacheWrite: 0.2 }];
    _catalogDeps.classifierModel = async () => ({
      pricing: { input: 0.1, output: 0, cacheRead: 0.05, cacheWrite: 0.07, tiers },
    });
    const rates = await lookupClassifierPricing("openai", "gpt-6-luna");
    expect(rates).toEqual({ input: 0.1, output: 0, cacheRead: 0.05, cacheWrite: 0.07, tiers });
  });
});
