import type { AgentRoutingConfig, AgentRoutingProfile, ModelTier } from "@/config";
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
): ResolvedAgentAssignment | null {
  if (agentRouting?.enabled !== true) return null;

  const profiles = agentRouting.profiles ?? [];
  if (profiles.length === 0) return null;

  const defaultProfile = agentRouting.default ? profiles.find((p) => p.id === agentRouting.default) : undefined;

  if (selectedProfileId) {
    const profile = profiles.find((p) => p.id === selectedProfileId);
    if (profile) return toAssignment(profile);

    getSafeLogger()?.warn(
      "routing",
      `Story ${storyId} selected unknown agent profile "${selectedProfileId}" — falling back to ${
        defaultProfile ? `default profile "${defaultProfile.id}"` : "no profile"
      }`,
      { storyId, agentProfileId: selectedProfileId },
    );
  }

  return defaultProfile ? toAssignment(defaultProfile) : null;
}

function toAssignment({ id, target }: AgentRoutingProfile): ResolvedAgentAssignment {
  // The shape says which one it is; config load refused a tier the agent does not declare.
  return "tier" in target
    ? { agent: target.agent, agentProfileId: id, profileModelTier: target.tier }
    : { agent: target.agent, agentProfileId: id, profileModelPin: target.model };
}
