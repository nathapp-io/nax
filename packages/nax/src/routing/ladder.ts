/**
 * Merged rung ladder: one ordered list of (agent, tier) rungs built from the
 * escalation tierOrder (or complexityRouting when tierOrder is empty), with
 * routing.agents profiles attached as traits. Pure; no I/O.
 */

import { resolveDefaultAgent } from "@/agents";
import type { AgentRoutingProfile, ModelTier, NaxConfig } from "@/config";

export type Level = 1 | 2 | 3;

export interface Rung {
  tier: ModelTier;
  /** undefined means the default agent */
  agent?: string;
  /** fast=1, balanced=2, powerful=3 */
  level: Level;
  /** 0-based position; lower = cheaper/earlier */
  order: number;
  /** matched routing.agents profile */
  profileId?: string;
  /** profile affinity.taskTypes union affinity.domains */
  traits: readonly string[];
}

const TIER_LEVEL: Readonly<Record<string, Level>> = { fast: 1, balanced: 2, powerful: 3 };
const TIER_SEQUENCE = ["fast", "balanced", "powerful"] as const;

interface RungSeed {
  tier: string;
  agent?: string;
}

function seedsFromTierOrder(config: NaxConfig): RungSeed[] {
  const tierOrder = config.autoMode?.escalation?.tierOrder ?? [];
  return tierOrder.map((r) => ({ tier: r.tier, agent: r.agent }));
}

function seedsFromComplexity(config: NaxConfig): RungSeed[] {
  const routing = Object.values(config.autoMode?.complexityRouting ?? {});
  const seeds: RungSeed[] = [];
  for (const tier of TIER_SEQUENCE) {
    for (const entry of routing) {
      const rung = typeof entry === "string" ? { tier: entry, agent: undefined } : entry;
      if (rung.tier !== tier) continue;
      if (seeds.some((s) => s.tier === tier && s.agent === rung.agent)) continue;
      seeds.push({ tier, agent: rung.agent });
    }
  }
  return seeds;
}

/** The tier a profile target names, or undefined for a model pin (US-003: `model` is always a model id). */
function profileTargetTier(target: AgentRoutingProfile["target"]): string | undefined {
  return "tier" in target ? target.tier : undefined;
}

/** Rung index -> owning profile index, for every profile that names a ladder rung. */
function matchedProfileIndices(
  profiles: readonly AgentRoutingProfile[],
  seeds: readonly RungSeed[],
  rungAgent: (s: RungSeed) => string,
  warn: (msg: string) => void,
): Map<number, number> {
  const matched = new Map<number, number>();
  for (const [index, p] of profiles.entries()) {
    const tier = profileTargetTier(p.target);
    const rungIndex =
      tier === undefined
        ? -1
        : seeds.findIndex(
            (s) => s.tier === tier && rungAgent(s) === p.target.agent && TIER_LEVEL[s.tier] !== undefined,
          );
    if (rungIndex < 0) {
      warn(`routing profile ${p.id} matches no ladder rung`);
      continue;
    }
    if (!matched.has(rungIndex)) matched.set(rungIndex, index);
  }
  return matched;
}

export function buildLadder(config: NaxConfig, warn: (msg: string) => void = () => {}): readonly Rung[] {
  const fromOrder = seedsFromTierOrder(config);
  const seeds = fromOrder.length > 0 ? fromOrder : seedsFromComplexity(config);
  const defaultAgent = resolveDefaultAgent(config);
  const profiles = config.routing?.agents?.profiles ?? [];

  const rungAgent = (s: RungSeed) => s.agent ?? defaultAgent;
  const matchedIndex = matchedProfileIndices(profiles, seeds, rungAgent, warn);

  const rungs: Rung[] = [];
  for (const [order, seed] of seeds.entries()) {
    const level = TIER_LEVEL[seed.tier];
    if (level === undefined) continue;
    const profile = profiles[matchedIndex.get(order) ?? -1];
    const traits = profile
      ? [...new Set([...(profile.affinity?.taskTypes ?? []), ...(profile.affinity?.domains ?? [])])]
      : [];
    rungs.push({
      tier: seed.tier,
      ...(seed.agent !== undefined ? { agent: seed.agent } : {}),
      level,
      order,
      ...(profile ? { profileId: profile.id } : {}),
      traits,
    });
  }
  return rungs;
}

export function pickRung(ladder: readonly Rung[], level: Level, preferTrait?: string): Rung | undefined {
  const eligible = ladder.filter((r) => r.level >= level);
  if (eligible.length === 0) return undefined;
  const lowest = Math.min(...eligible.map((r) => r.level));
  const atLevel = eligible.filter((r) => r.level === lowest).sort((a, b) => a.order - b.order);
  if (preferTrait !== undefined) {
    const withTrait = atLevel.find((r) => r.traits.includes(preferTrait));
    if (withTrait) return withTrait;
  }
  return atLevel[0];
}
