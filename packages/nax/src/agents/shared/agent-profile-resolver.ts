import type { AgentRoutingConfig, AgentRoutingProfile, ModelSelectorClass, ModelsConfig, ModelTier } from "@/config";
import { resolveTierMembership } from "@/config";
import { getSafeLogger } from "@/logger";

export interface ResolvedAgentAssignment {
  agent: string;
  agentProfileId: string;
  /** Set when the profile target names a tier for its agent. Mutually exclusive with profileModelPin. */
  profileModelTier?: ModelTier;
  /** Set when the profile target names a literal model. Mutually exclusive with profileModelTier. */
  profileModelPin?: string;
}

export function resolveAgentAssignment(
  selectedProfileId: string | undefined,
  agentRouting: AgentRoutingConfig | undefined,
  storyId: string,
  models: ModelsConfig,
  defaultAgent: string,
): ResolvedAgentAssignment | null {
  if (agentRouting?.enabled !== true) return null;

  const profiles = agentRouting.profiles ?? [];
  if (profiles.length === 0) return null;

  const defaultProfile = agentRouting.default ? profiles.find((p) => p.id === agentRouting.default) : undefined;

  if (selectedProfileId) {
    const profile = profiles.find((p) => p.id === selectedProfileId);
    if (profile) return toAssignment(profile, models, defaultAgent);

    getSafeLogger()?.warn(
      "routing",
      `Story ${storyId} selected unknown agent profile "${selectedProfileId}" — falling back to ${
        defaultProfile ? `default profile "${defaultProfile.id}"` : "no profile"
      }`,
      { storyId, agentProfileId: selectedProfileId },
    );
  }

  return defaultProfile ? toAssignment(defaultProfile, models, defaultAgent) : null;
}

function toAssignment(p: AgentRoutingProfile, models: ModelsConfig, defaultAgent: string): ResolvedAgentAssignment {
  const target = p.target;
  // `{ agent, tier }` and `{ agent, model }` name their shape outright (US-003): a
  // config's old tier-naming `model` was rewritten to the tier shape at load, so
  // `model` reaching here is a pin.
  const selected: ModelSelectorClass =
    "tier" in target
      ? {
          kind: "tier",
          tier: target.tier,
          viaDefaultAgentFallback: resolveTierMembership(models, target.agent, target.tier, defaultAgent)
            .viaDefaultAgentFallback,
        }
      : { kind: "model", model: target.model };
  if (selected.kind === "model") {
    return { agent: target.agent, agentProfileId: p.id, profileModelPin: selected.model };
  }
  const targetModel = selected.tier;
  if (selected.viaDefaultAgentFallback) {
    // Spec §2 step 2: the fallback-resolved entry may name a provider this agent's protocol cannot serve,
    // whichever side of the native/ACP line the two agents sit on.
    getSafeLogger()?.warn("routing", "Profile tier resolves only via the default agent", {
      profileId: p.id,
      agent: target.agent,
      tier: targetModel,
      defaultAgent,
    });
  }
  return { agent: target.agent, agentProfileId: p.id, profileModelTier: targetModel };
}
