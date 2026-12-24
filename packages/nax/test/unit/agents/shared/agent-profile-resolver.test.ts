import { describe, expect, test } from "bun:test";
import { resolveAgentAssignment } from "@/agents";
import type { AgentRoutingConfig, AgentRoutingProfile, ModelsConfig } from "@/config";
import { addSink, initLogger, resetLogger } from "@/logger";

const models: ModelsConfig = {
  native: { cheap: "nax-ai-cheap" },
  opencode: { fast: "oc-fast" },
  claude: {
    fast: "claude-haiku-4-5",
    balanced: "claude-sonnet-4-5",
    powerful: "claude-opus-4-5",
  },
};

const routing: AgentRoutingConfig = {
  enabled: true,
  default: "opencode-structural",
  profiles: [
    { id: "opencode-structural", target: { agent: "opencode", tier: "fast" }, strengths: ["mechanical"] },
    { id: "claude-final", target: { agent: "claude", tier: "balanced" }, strengths: ["design"] },
  ],
};

describe("resolveAgentAssignment", () => {
  test("resolves a known profile id to its target agent + tier", () => {
    expect(resolveAgentAssignment("claude-final", routing, "US-001", models, "claude")).toEqual({
      agent: "claude",
      agentProfileId: "claude-final",
      profileModelTier: "balanced",
    });
  });

  test("falls back to the default profile for an unknown id (never invents an agent)", () => {
    expect(resolveAgentAssignment("does-not-exist", routing, "US-001", models, "claude")).toEqual({
      agent: "opencode",
      agentProfileId: "opencode-structural",
      profileModelTier: "fast",
    });
  });

  test("falls back to the default profile when no id is selected", () => {
    expect(resolveAgentAssignment(undefined, routing, "US-001", models, "claude")).toEqual({
      agent: "opencode",
      agentProfileId: "opencode-structural",
      profileModelTier: "fast",
    });
  });

  test("returns null when routing is disabled", () => {
    expect(
      resolveAgentAssignment("claude-final", { ...routing, enabled: false }, "US-001", models, "claude"),
    ).toBeNull();
  });

  test("returns null when no profiles exist", () => {
    expect(
      resolveAgentAssignment("x", { ...routing, profiles: [], default: undefined }, "US-001", models, "claude"),
    ).toBeNull();
  });

  test("returns null for unknown id when no default is configured", () => {
    expect(resolveAgentAssignment("x", { ...routing, default: undefined }, "US-001", models, "claude")).toBeNull();
  });

  test("returns null for undefined agentRouting", () => {
    expect(resolveAgentAssignment("claude-final", undefined, "US-001", models, "claude")).toBeNull();
  });

  test("tier target sets profileModelTier, no pin (spec §4)", () => {
    const pinRouting: AgentRoutingConfig = {
      enabled: true,
      default: undefined,
      profiles: [{ id: "p1", target: { agent: "native", tier: "cheap" }, strengths: ["speed"] }],
    };
    const a = resolveAgentAssignment("p1", pinRouting, "US-001", models, "claude");
    expect(a).toEqual({ agent: "native", agentProfileId: "p1", profileModelTier: "cheap" });
  });

  test("AC-15: a { agent, model } target is a model pin, even when the agent declares that tier", () => {
    const tieredModels: ModelsConfig = { native: { powerful: "anthropic/claude-opus-5-5" } };
    const pinRouting: AgentRoutingConfig = {
      enabled: true,
      default: undefined,
      profiles: [{ id: "p1", target: { agent: "native", model: "powerful" }, strengths: ["quality"] }],
    };

    const assignment = resolveAgentAssignment("p1", pinRouting, "US-001", tieredModels, "native");

    expect(assignment).toEqual({ agent: "native", agentProfileId: "p1", profileModelPin: "powerful" });
    expect(assignment).not.toHaveProperty("profileModelTier");
  });

  test("a shorthand target is a model pin, not a tier (nax#2571)", () => {
    const shorthandRouting: AgentRoutingConfig = {
      enabled: true,
      default: undefined,
      profiles: [{ id: "p1", target: { agent: "claude", model: "sonnet" }, strengths: ["quality"] }],
    };

    expect(resolveAgentAssignment("p1", shorthandRouting, "US-001", models, "claude")).toEqual({
      agent: "claude",
      agentProfileId: "p1",
      profileModelPin: "sonnet",
    });
  });

  test("literal target sets profileModelPin, no tier (spec §4)", () => {
    const pinRouting: AgentRoutingConfig = {
      enabled: true,
      default: undefined,
      profiles: [{ id: "p1", target: { agent: "claude", model: "claude-opus-5-1" }, strengths: ["quality"] }],
    };
    const a = resolveAgentAssignment("p1", pinRouting, "US-001", models, "claude");
    expect(a).toEqual({ agent: "claude", agentProfileId: "p1", profileModelPin: "claude-opus-5-1" });
  });
});

describe("resolveAgentAssignment: shorthand names and effort suffixes (nax#2571)", () => {
  const shorthandModels: ModelsConfig = {
    claude: { fast: "haiku", balanced: "sonnet[medium]", powerful: "sonnet[medium]" },
    opencode: { fast: "oc-fast", powerful: "oc-powerful" },
  };
  const routingTo = (target: AgentRoutingProfile["target"]): AgentRoutingConfig => ({
    enabled: true,
    default: "p",
    profiles: [{ id: "p", target, strengths: ["impl"] }],
  });

  test("a claude opus target is a model pin, not the powerful tier", () => {
    expect(
      resolveAgentAssignment("p", routingTo({ agent: "claude", model: "opus" }), "US-001", shorthandModels, "claude"),
    ).toEqual({ agent: "claude", agentProfileId: "p", profileModelPin: "opus" });
  });

  test("an opencode opus target is a model pin, not the opencode powerful tier", () => {
    expect(
      resolveAgentAssignment("p", routingTo({ agent: "opencode", model: "opus" }), "US-001", shorthandModels, "claude"),
    ).toEqual({ agent: "opencode", agentProfileId: "p", profileModelPin: "opus" });
  });

  test("AC-17: a tier borrowed from the default agent warns, naming the profile in its data", () => {
    const borrowedModels: ModelsConfig = { opencode: { cheap: "oc-cheap" } };
    const entries: { message: string; data?: Record<string, unknown> }[] = [];
    resetLogger();
    initLogger({ level: "warn" });
    const removeSink = addSink((entry) => entries.push(entry));
    try {
      expect(
        resolveAgentAssignment("p", routingTo({ agent: "pi", tier: "cheap" }), "US-001", borrowedModels, "opencode"),
      ).toEqual({ agent: "pi", agentProfileId: "p", profileModelTier: "cheap" });
    } finally {
      removeSink();
      resetLogger();
    }

    const borrowWarnings = entries.filter((entry) => entry.message.startsWith("Profile tier resolves"));
    expect(borrowWarnings).toHaveLength(1);
    expect(borrowWarnings[0]?.data).toMatchObject({ profileId: "p" });
  });
});

describe("resolveAgentAssignment — explicit tier target (US-001)", () => {
  test("AC-14: a { agent, tier } target sets profileModelTier and no profileModelPin", () => {
    const tierRouting: AgentRoutingConfig = {
      enabled: true,
      default: undefined,
      profiles: [{ id: "p1", target: { agent: "claude", tier: "balanced" }, strengths: ["design"] }],
    };

    const assignment = resolveAgentAssignment("p1", tierRouting, "US-001", models, "claude");
    expect(assignment).toEqual({ agent: "claude", agentProfileId: "p1", profileModelTier: "balanced" });
    expect(assignment).not.toHaveProperty("profileModelPin");
  });
});
