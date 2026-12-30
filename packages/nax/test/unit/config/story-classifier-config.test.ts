import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, type FloorFlag } from "@/config";
import { RoutingConfigSchema } from "@/config/schemas-infra";
import { StoryClassifierConfigSchema } from "@/config/schemas-router";

describe("story classifier configuration", () => {
  test("parsing {} yields the documented defaults", () => {
    expect(StoryClassifierConfigSchema.parse({})).toEqual({
      mode: "off",
      precedence: "classifier",
      timeoutMs: 5000,
      minConfidence: 0.5,
      fallbackLevel: 2,
      floorFlags: ["novel_algorithm"],
      thresholds: { level2At: 1, level3At: 2 },
    });
  });

  test("floorFlags accepts the floor flags, an empty list, and rejects anything else", () => {
    expect(StoryClassifierConfigSchema.parse({ floorFlags: [] }).floorFlags).toEqual([]);
    const both: FloorFlag[] = ["security_critical", "novel_algorithm"];
    expect(StoryClassifierConfigSchema.parse({ floorFlags: both }).floorFlags).toEqual(both);
    expect(StoryClassifierConfigSchema.safeParse({ floorFlags: ["new_subsystem"] }).success).toBe(false);
    expect(StoryClassifierConfigSchema.safeParse({ floorFlags: ["novel_algorithm", "novel_algorithm"] }).success).toBe(
      false,
    );
  });

  test("floorAcCount is off unless set, and accepts only a positive whole number", () => {
    expect(StoryClassifierConfigSchema.parse({}).floorAcCount).toBeUndefined();
    expect(StoryClassifierConfigSchema.parse({ floorAcCount: 10 }).floorAcCount).toBe(10);
    expect(StoryClassifierConfigSchema.safeParse({ floorAcCount: 0 }).success).toBe(false);
    expect(StoryClassifierConfigSchema.safeParse({ floorAcCount: -3 }).success).toBe(false);
    expect(StoryClassifierConfigSchema.safeParse({ floorAcCount: 2.5 }).success).toBe(false);
  });

  test("root default config uses the novel_algorithm floor", () => {
    expect(DEFAULT_CONFIG.routing.classifier?.floorFlags).toEqual(["novel_algorithm"]);
  });

  test("precedence accepts classifier and plan, rejects anything else", () => {
    expect(StoryClassifierConfigSchema.parse({ precedence: "plan" }).precedence).toBe("plan");
    expect(StoryClassifierConfigSchema.parse({ precedence: "classifier" }).precedence).toBe("classifier");
    expect(StoryClassifierConfigSchema.safeParse({ precedence: "router" }).success).toBe(false);
  });

  test('mode "apply" parses', () => {
    expect(StoryClassifierConfigSchema.parse({ mode: "apply" }).mode).toBe("apply");
  });

  test("model is optional and accepted", () => {
    expect(StoryClassifierConfigSchema.parse({ model: "provider/model" }).model).toBe("provider/model");
  });

  test("model accepts an ordered fallback list", () => {
    const list = ["openrouter/perplexity/pplx-decider-flash-v1.2", "openai/gpt-6-luna"];
    expect(StoryClassifierConfigSchema.parse({ model: list }).model).toEqual(list);
  });

  test("an empty model list or an empty model name is rejected", () => {
    expect(StoryClassifierConfigSchema.safeParse({ model: [] }).success).toBe(false);
    expect(StoryClassifierConfigSchema.safeParse({ model: "" }).success).toBe(false);
    expect(StoryClassifierConfigSchema.safeParse({ model: ["p/m", ""] }).success).toBe(false);
  });

  test("whitespace-only names and duplicate models are rejected", () => {
    expect(StoryClassifierConfigSchema.safeParse({ model: "  " }).success).toBe(false);
    expect(StoryClassifierConfigSchema.safeParse({ model: ["p/m", " "] }).success).toBe(false);
    expect(StoryClassifierConfigSchema.safeParse({ model: ["p/m", "p/m"] }).success).toBe(false);
  });

  test("minConfidence 1.5 is rejected", () => {
    expect(StoryClassifierConfigSchema.safeParse({ minConfidence: 1.5 }).success).toBe(false);
  });

  test("fallbackLevel 4 is rejected", () => {
    expect(StoryClassifierConfigSchema.safeParse({ fallbackLevel: 4 }).success).toBe(false);
  });

  test("thresholds with level3At < level2At is rejected", () => {
    const result = StoryClassifierConfigSchema.safeParse({ thresholds: { level2At: 2, level3At: 1 } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe("thresholds.level3At must be >= level2At");
    }
  });

  test("RoutingConfigSchema defaults classifier mode to off", () => {
    expect(RoutingConfigSchema.parse({ strategy: "keyword" }).classifier.mode).toBe("off");
  });

  test("root default config includes the classifier", () => {
    expect(DEFAULT_CONFIG.routing.classifier?.mode).toBe("off");
    expect(DEFAULT_CONFIG.routing.classifier?.precedence).toBe("classifier");
  });
});
