import { describe, expect, test } from "bun:test";
import { resolveAgentAssignment } from "@/agents";
import type { AgentRoutingConfig, AgentRoutingProfile } from "@/config";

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
    expect(resolveAgentAssignment("claude-final", routing, "US-001")).toEqual({
      agent: "claude",
      agentProfileId: "claude-final",
      profileModelTier: "balanced",
    });
  });

  test("falls back to the default profile for an unknown id (never invents an agent)", () => {
    expect(resolveAgentAssignment("does-not-exist", routing, "US-001")).toEqual({
      agent: "opencode",
      agentProfileId: "opencode-structural",
      profileModelTier: "fast",
    });
  });

  test("falls back to the default profile when no id is selected", () => {
    expect(resolveAgentAssignment(undefined, routing, "US-001")).toEqual({
      agent: "opencode",
      agentProfileId: "opencode-structural",
      profileModelTier: "fast",
    });
  });

  test("returns null when routing is disabled", () => {
    expect(resolveAgentAssignment("claude-final", { ...routing, enabled: false }, "US-001")).toBeNull();
  });

  test("returns null when no profiles exist", () => {
    expect(resolveAgentAssignment("x", { ...routing, profiles: [], default: undefined }, "US-001")).toBeNull();
  });

  test("returns null for unknown id when no default is configured", () => {
    expect(resolveAgentAssignment("x", { ...routing, default: undefined }, "US-001")).toBeNull();
  });

  test("returns null for undefined agentRouting", () => {
    expect(resolveAgentAssignment("claude-final", undefined, "US-001")).toBeNull();
  });

  test("tier target sets profileModelTier, no pin (spec §4)", () => {
    const pinRouting: AgentRoutingConfig = {
      enabled: true,
      default: undefined,
      profiles: [{ id: "p1", target: { agent: "native", tier: "cheap" }, strengths: ["speed"] }],
    };
    const a = resolveAgentAssignment("p1", pinRouting, "US-001");
    expect(a).toEqual({ agent: "native", agentProfileId: "p1", profileModelTier: "cheap" });
  });

  test("AC-15: a { agent, model } target is a model pin: the shape says so, no tier is looked up", () => {
    const pinRouting: AgentRoutingConfig = {
      enabled: true,
      default: undefined,
      profiles: [{ id: "p1", target: { agent: "native", model: "powerful" }, strengths: ["quality"] }],
    };

    const assignment = resolveAgentAssignment("p1", pinRouting, "US-001");

    expect(assignment).toEqual({ agent: "native", agentProfileId: "p1", profileModelPin: "powerful" });
    expect(assignment).not.toHaveProperty("profileModelTier");
  });

  test("a shorthand target is a model pin, not a tier (nax#2571)", () => {
    const shorthandRouting: AgentRoutingConfig = {
      enabled: true,
      default: undefined,
      profiles: [{ id: "p1", target: { agent: "claude", model: "sonnet" }, strengths: ["quality"] }],
    };

    expect(resolveAgentAssignment("p1", shorthandRouting, "US-001")).toEqual({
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
    const a = resolveAgentAssignment("p1", pinRouting, "US-001");
    expect(a).toEqual({ agent: "claude", agentProfileId: "p1", profileModelPin: "claude-opus-5-1" });
  });
});

describe("resolveAgentAssignment: shorthand names and effort suffixes (nax#2571)", () => {
  const routingTo = (target: AgentRoutingProfile["target"]): AgentRoutingConfig => ({
    enabled: true,
    default: "p",
    profiles: [{ id: "p", target, strengths: ["impl"] }],
  });

  test("a claude opus target is a model pin, not the powerful tier", () => {
    expect(resolveAgentAssignment("p", routingTo({ agent: "claude", model: "opus" }), "US-001")).toEqual({
      agent: "claude",
      agentProfileId: "p",
      profileModelPin: "opus",
    });
  });

  test("an opencode opus target is a model pin, not the opencode powerful tier", () => {
    expect(resolveAgentAssignment("p", routingTo({ agent: "opencode", model: "opus" }), "US-001")).toEqual({
      agent: "opencode",
      agentProfileId: "p",
      profileModelPin: "opus",
    });
  });
});

describe("resolveAgentAssignment — explicit tier target (US-001)", () => {
  test("AC-14: a { agent, tier } target sets profileModelTier and no profileModelPin", () => {
    const tierRouting: AgentRoutingConfig = {
      enabled: true,
      default: undefined,
      profiles: [{ id: "p1", target: { agent: "claude", tier: "balanced" }, strengths: ["design"] }],
    };

    const assignment = resolveAgentAssignment("p1", tierRouting, "US-001");
    expect(assignment).toEqual({ agent: "claude", agentProfileId: "p1", profileModelTier: "balanced" });
    expect(assignment).not.toHaveProperty("profileModelPin");
  });
});
