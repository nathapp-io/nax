/**
 * Task Router
 *
 * Core routing logic: classifyComplexity, determineTestStrategy, complexityToModelTier.
 * resolveRouting() is the single entry point for all routing decisions:
 *   PRD value > plugin routers > keyword fallback
 */

import type { RoutingConfig } from "@/config/selectors";
import type { Complexity, ModelTier, NaxConfig, TddStrategy } from "../config";
import { getSafeLogger } from "../logger";
import type { PluginRegistry } from "../plugins/registry";
import type { UserStory } from "../prd/types";
import type { DispatchContext } from "../runtime/dispatch-context";
import type { RoutingDecision } from "./decision";

// Pure classification logic lives in classify.ts (no agent-registry dep) — re-exported here for back-compat.
export { classifyComplexity, determineTestStrategy, isSecurityCriticalStory } from "./classify";
export type { RoutingDecision } from "./decision";

import { classifyComplexity, determineTestStrategy } from "./classify";

// ---------------------------------------------------------------------------
// Interfaces (moved here from deleted strategy.ts)
// ---------------------------------------------------------------------------

/** Context passed to plugin routing strategies */
export interface RoutingContext extends DispatchContext {
  /**
   * Full NaxConfig — intentionally not narrowed. RoutingContext is a public plugin
   * boundary (IRoutingStrategy receives it); narrowing would break plugin authors
   * that read keys outside "routing"|"autoMode"|"tdd". The router itself uses
   * the narrowed RoutingConfig internally.
   */
  config: NaxConfig;
  /** Optional codebase context summary */
  codebaseContext?: string;
}

/**
 * Routing strategy interface for plugins.
 *
 * Return a RoutingDecision to claim the story, or null to delegate.
 */
export interface RoutingStrategy {
  readonly name: string;
  route(story: UserStory, context: RoutingContext): RoutingDecision | null | Promise<RoutingDecision | null>;
}

// ---------------------------------------------------------------------------
// Routing decision
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Keyword lists (COMPLEX_KEYWORDS and EXPERT_KEYWORDS live in classify.ts)
// ---------------------------------------------------------------------------

const SECURITY_KEYWORDS = [
  "auth",
  "security",
  "permission",
  "jwt",
  "oauth",
  "token",
  "encryption",
  "secret",
  "credential",
  "password",
  "rbac",
  "casl",
];

const PUBLIC_API_KEYWORDS = [
  "public api",
  "breaking change",
  "external",
  "consumer",
  "sdk",
  "npm publish",
  "release",
  "endpoint",
];

// ---------------------------------------------------------------------------
// Core classification functions (implementations in classify.ts — re-exported above)
// ---------------------------------------------------------------------------

/** Map complexity to model tier */
export function complexityToModelTier(complexity: Complexity, config: RoutingConfig): ModelTier {
  const entry = config.autoMode.complexityRouting[complexity];
  if (entry === undefined) return "balanced"; // degrade-don't-throw display default (spec §7)
  return typeof entry === "string" ? entry : entry.tier;
}

/** Agent named by a rung-qualified complexityRouting entry; undefined for the string form. */
export function complexityToRungAgent(complexity: Complexity, config: RoutingConfig): string | undefined {
  const entry = config.autoMode.complexityRouting[complexity];
  return typeof entry === "object" ? entry.agent : undefined;
}

// ---------------------------------------------------------------------------
// Keyword fallback (internal)
// ---------------------------------------------------------------------------

/** Routes a story by keywords alone: the last step of `resolveRouting`. */
export function keywordRoute(story: UserStory, config: RoutingConfig): RoutingDecision {
  const { title, description, acceptanceCriteria, tags } = story;
  const tddStrategy: TddStrategy = config.tdd?.strategy ?? "auto";
  const complexity = classifyComplexity(title, description, acceptanceCriteria, tags);
  const modelTier = complexityToModelTier(complexity, config);
  const testStrategy = determineTestStrategy(complexity, title, description, tags, tddStrategy);

  const reasons: string[] = [];
  const text = [title, ...(tags ?? [])].join(" ").toLowerCase();
  if (SECURITY_KEYWORDS.some((kw) => text.includes(kw))) reasons.push("security-critical");
  if (PUBLIC_API_KEYWORDS.some((kw) => text.includes(kw))) reasons.push("public-api");
  if ((complexity === "complex" || complexity === "expert") && reasons.length === 0) {
    reasons.push(`complexity:${complexity}`);
  }

  const prefix = testStrategy;
  const reasoning = reasons.length > 0 ? `${prefix}: ${reasons.join(", ")}` : `${prefix}: ${complexity} task`;

  return { complexity, modelTier, testStrategy, reasoning };
}

// ---------------------------------------------------------------------------
// resolveRouting — main entry point
// ---------------------------------------------------------------------------

/**
 * Route a story using the simplified priority chain:
 *   1. Plugin routers (plugins.getRouters()) — first win
 *   2. Keyword fallback (always available)
 *
 * Greenfield detection and escalation overrides are handled by the caller
 * (pipeline routing stage), not here.
 *
 * @param story - User story to route
 * @param config - nax configuration
 * @param plugins - Optional plugin registry for plugin-provided routers
 * @returns Routing decision
 */
export async function resolveRouting(
  story: UserStory,
  config: NaxConfig,
  plugins: PluginRegistry | undefined,
  dispatchContext: DispatchContext,
  options?: { skipPluginRouters?: boolean },
): Promise<RoutingDecision> {
  const logger = getSafeLogger();
  const runtimeContext = dispatchContext as DispatchContext | undefined;

  // 0. PRD wins — if story already has routing values set (either manually by the user
  //    or persisted from a previous run), use them directly. This ensures retries use
  //    the same routing as the original run, and manual PRD overrides are respected.
  //    modelTier is always re-derived from complexity + config (never persisted).
  if (story.routing?.complexity && story.routing?.testStrategy) {
    const modelTier = complexityToModelTier(story.routing.complexity, config);
    return {
      complexity: story.routing.complexity,
      modelTier,
      testStrategy: story.routing.testStrategy,
      reasoning: story.routing.reasoning ?? "(from PRD)",
    };
  }

  // 1. Plugin routers — highest priority (unless already consulted by the caller)
  const pluginRouters = options?.skipPluginRouters ? [] : (plugins?.getRouters() ?? []);
  for (const pluginRouter of pluginRouters) {
    try {
      const decision = await pluginRouter.route(story, {
        ...runtimeContext,
        config,
      } as RoutingContext);
      if (decision !== null) return decision;
    } catch (err) {
      logger?.warn("routing", `Plugin router "${pluginRouter.name}" failed`, {
        storyId: story.id,
        error: (err as Error).message,
      });
    }
  }

  // 2. Keyword fallback — always available
  return keywordRoute(story, config);
}
