import { describe, expect, test } from "vitest";
import { createClassifier } from "../../src/classify/pi-classifier.ts";
import { createClassifier as createFromRoot } from "../../src/index.ts";

const find = async (provider: string, id: string) =>
  (await createClassifier().listModels(provider)).find((m) => m.id === id);

describe("classifier catalog", () => {
  test("AC-1..3 openrouter lists typesafe/jev-1.14 with protocol and image input", async () => {
    const m = await find("openrouter", "typesafe/jev-1.14");
    expect(m).toBeDefined();
    expect(m?.protocol).toBe("typesafe-system-one");
    expect(m?.input).toContain("image");
  });

  test("AC-4/5 openai lists gpt-6-luna and not chat gpt-5.5", async () => {
    const list = await createClassifier().listModels("openai");
    expect(list.some((m) => m.id === "gpt-6-luna")).toBe(true);
    expect(list.some((m) => m.id === "gpt-5.5")).toBe(false);
  });

  test("AC-6 unfiltered list holds both providers", async () => {
    const providers = new Set((await createClassifier().listModels()).map((m) => m.provider));
    expect(providers.has("openrouter")).toBe(true);
    expect(providers.has("openai")).toBe(true);
  });

  test("AC-7/8 model() carries a positive window and non-negative input price", async () => {
    const m = await createClassifier().model("openrouter", "typesafe/jev-1.14");
    expect(m.contextWindow).toBeGreaterThan(0);
    expect(m.pricing.input).toBeGreaterThanOrEqual(0);
  });

  test("AC-9/10 unknown and chat models reject", async () => {
    await expect(createClassifier().model("openrouter", "no-such-model")).rejects.toThrow(
      'Unknown classifier model "no-such-model" for provider "openrouter".',
    );
    await expect(createClassifier().model("openai", "gpt-5.5")).rejects.toThrow(
      'Unknown classifier model "gpt-5.5" for provider "openai".',
    );
  });

  test("AC-11 a non-ASCII application name throws at construction", () => {
    expect(() => createClassifier({ clientApp: { name: "nax—agent" } })).toThrow("Invalid User-Agent");
  });

  test("AC-12 gpt-6-luna has pricing tiers", async () => {
    const m = await createClassifier().model("openai", "gpt-6-luna");
    expect(m.pricing.tiers?.length).toBeGreaterThan(0);
  });

  test("AC-13 package root exposes createClassifier", () => {
    const c = createFromRoot();
    expect(typeof c.model).toBe("function");
    expect(typeof c.listModels).toBe("function");
    expect(typeof c.classify).toBe("function");
  });
});
