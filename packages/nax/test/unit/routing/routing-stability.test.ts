// RE-ARCH: keep
/**
 * v0.18.4 Routing Stability Tests
 *
 * BUG-031: Keyword classifier inconsistency across retries
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { makeStory } from "@test/helpers";
import type { NaxConfig } from "@/config";
import { DEFAULT_CONFIG } from "@/config/defaults";
import { initLogger, resetLogger } from "@/logger";
import type { UserStory } from "@/prd/types";
import { classifyComplexity, complexityToModelTier, determineTestStrategy } from "@/routing";

/** Minimal keyword-route helper replacing the deleted keywordStrategy object. */
function keywordRoute(story: UserStory, config: NaxConfig) {
  const tddStrategy = config.tdd?.strategy ?? "auto";
  const complexity = classifyComplexity(story.title, story.description, story.acceptanceCriteria, story.tags ?? []);
  const modelTier = complexityToModelTier(complexity, config);
  const testStrategy = determineTestStrategy(complexity, story.title, story.description, story.tags ?? [], tddStrategy);
  return { complexity, modelTier, testStrategy };
}

const routeCtxConfig: NaxConfig = DEFAULT_CONFIG;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

beforeEach(() => {
  resetLogger();
  initLogger({ level: "silent" });
});

afterEach(() => {
  mock.restore();
  resetLogger();
});

// ---------------------------------------------------------------------------
// BUG-031: Keyword classifier stable across retries
// ---------------------------------------------------------------------------

// BUG-031
describe("keyword classifier produces identical results across retries", () => {
  test("classification is identical on first attempt and retry with same story", () => {
    const story = makeStory();
    const first = keywordRoute(story, routeCtxConfig);
    const retry = keywordRoute(story, routeCtxConfig);

    expect(first.complexity).toBe(retry.complexity);
    expect(first.testStrategy).toBe(retry.testStrategy);
    expect(first.modelTier).toBe(retry.modelTier);
  });

  test("description containing security/auth error text does NOT shift classification", () => {
    const clean = makeStory({ title: "Add color picker", description: "Simple UI change" });
    const withErrors = makeStory({
      title: "Add color picker",
      description:
        "Simple UI change\n\nPrior errors:\n- auth token expired\n- security check failed\n- refactor needed",
    });

    const cleanResult = keywordRoute(clean, routeCtxConfig);
    const errorResult = keywordRoute(withErrors, routeCtxConfig);

    // BUG-031 fix: description excluded from classification — results must be identical
    expect(cleanResult.complexity).toBe(errorResult.complexity);
    expect(cleanResult.testStrategy).toBe(errorResult.testStrategy);
    expect(cleanResult.modelTier).toBe(errorResult.modelTier);
  });

  test("description with complex keywords does NOT upgrade complexity", () => {
    const story = makeStory({
      title: "Fix button label",
      description: "architecture refactor security migration breaking change",
      tags: [],
      acceptanceCriteria: ["Label is correct"],
    });

    const result = keywordRoute(story, routeCtxConfig);
    expect(result.complexity).toBe("simple");
    // TS-001: simple → tdd-simple (not test-after)
    expect(result.testStrategy as string).toBe("tdd-simple");
  });

  test("complexity is driven by title and tags only (not description)", () => {
    const simple = makeStory({ title: "Update label", description: "auth security jwt rbac encryption" });
    const complex = makeStory({
      title: "Add JWT authentication",
      description: "Simple change",
      tags: ["auth"],
      acceptanceCriteria: ["Token issued", "Expiry set", "Refresh works"],
    });

    expect(keywordRoute(simple, routeCtxConfig).complexity).toBe("simple");
    expect(keywordRoute(complex, routeCtxConfig).testStrategy).toBe("three-session-tdd");
  });
});
