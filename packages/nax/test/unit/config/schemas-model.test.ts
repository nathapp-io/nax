import { describe, expect, test } from "bun:test";
import { ConfiguredModelSchema, TierConfigSchema } from "@/config";

describe("ConfiguredModelSchema — explicit tier selector", () => {
  test("AC-1: accepts { agent, tier } and returns it with both keys", () => {
    const result = ConfiguredModelSchema.parse({ agent: "native", tier: "powerful" });
    expect(result).toEqual({ agent: "native", tier: "powerful" });
  });

  test("AC-2: accepts { agent, tier, effort } and keeps effort", () => {
    const result = ConfiguredModelSchema.parse({ agent: "native", tier: "powerful", effort: "high" });
    expect(result).toEqual({ agent: "native", tier: "powerful", effort: "high" });
  });
});

describe("TierConfigSchema", () => {
  test("parses valid tier without agent", () => {
    const result = TierConfigSchema.parse({ tier: "balanced", attempts: 3 });
    expect(result).toEqual({ tier: "balanced", attempts: 3 });
    expect(result.agent).toBeUndefined();
  });

  test("parses valid tier with agent", () => {
    const result = TierConfigSchema.parse({ tier: "balanced", attempts: 3, agent: "opencode" });
    expect(result).toEqual({ tier: "balanced", attempts: 3, agent: "opencode" });
  });

  test("rejects empty agent string", () => {
    expect(() => TierConfigSchema.parse({ tier: "balanced", attempts: 3, agent: "" })).toThrow();
  });

  test("strips unknown keys (default Zod behaviour)", () => {
    const result = TierConfigSchema.parse({ tier: "fast", attempts: 5, agent: "claude", extra: "ignored" });
    expect((result as Record<string, unknown>).extra).toBeUndefined();
  });
});
