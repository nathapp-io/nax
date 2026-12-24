/**
 * Selectors from outside a config file, and the site list the load-time refusal and
 * `nax config migrate` share. The list is pinned against the schema itself, so a new
 * `ConfiguredModelSchema` position cannot be forgotten.
 */
import { describe, expect, test } from "bun:test";
import { ConfiguredModelSchema, MODEL_SELECTOR_SITES, NaxConfigSchema, toExplicitModelSelector } from "@/config";

const MODELS = {
  native: {
    fast: "anthropic/claude-haiku-4-5",
    balanced: "anthropic/claude-sonnet-5",
    powerful: "anthropic/claude-opus-5-5",
  },
  claude: { fast: "haiku", balanced: "sonnet", powerful: "opus" },
};

describe("toExplicitModelSelector — a selector from outside a config file", () => {
  test("a tier-naming selector becomes the explicit tier shape", () => {
    expect(toExplicitModelSelector(MODELS, "native", { agent: "native", model: "powerful" })).toEqual({
      agent: "native",
      tier: "powerful",
    });
  });

  test("a suffixed tier keeps its effort", () => {
    expect(toExplicitModelSelector(MODELS, "native", { agent: "native", model: "fast[high]" })).toEqual({
      agent: "native",
      tier: "fast",
      effort: "high",
    });
  });

  test("a model id is returned as the same object", () => {
    const selection = { agent: "native", model: "openai/gpt-5.4-mini" };

    expect(toExplicitModelSelector(MODELS, "native", selection)).toBe(selection);
  });

  test("a tier string and an explicit tier selector are returned as they are", () => {
    const explicit = { agent: "native", tier: "fast" };

    expect(toExplicitModelSelector(MODELS, "native", "powerful")).toBe("powerful");
    expect(toExplicitModelSelector(MODELS, "native", explicit)).toBe(explicit);
  });

  test("a name only the default agent has as a tier is still read as a tier, which the resolver then refuses", () => {
    expect(toExplicitModelSelector(MODELS, "native", { agent: "codex", model: "balanced" })).toEqual({
      agent: "codex",
      tier: "balanced",
    });
  });
});

describe("toExplicitModelSelector — a name that is a model id and the default agent's tier", () => {
  const models = { native: { opus: "anthropic/claude-opus-5-5" }, claude: { fast: "haiku" } };

  test("is the model id its own agent knows, as config load reads it", () => {
    const selection = { agent: "claude", model: "opus" };
    expect(toExplicitModelSelector(models, "native", selection)).toBe(selection);
  });

  test("is a tier when the agent itself declares it", () => {
    const own = { ...models, claude: { opus: "sonnet" } };
    expect(toExplicitModelSelector(own, "native", { agent: "claude", model: "opus" })).toEqual({
      agent: "claude",
      tier: "opus",
    });
  });
});

describe("MODEL_SELECTOR_SITES", () => {
  /** Paths sort as text, so the two lists compare in one order. */
  const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

  interface ZodDef {
    readonly type: string;
    readonly [key: string]: unknown;
  }
  interface ZodNode {
    readonly _zod: { readonly def: ZodDef };
  }

  function isSchemaNode(value: unknown): value is ZodNode {
    return typeof value === "object" && value !== null && "_zod" in value;
  }

  /** The child schemas of one schema node, keyed by the path segment they sit at. */
  function childrenOf(node: ZodNode): [string, unknown][] {
    const def = node._zod.def;
    const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
    switch (def.type) {
      case "object": {
        const shape = def.shape;
        return shape !== null && typeof shape === "object" ? Object.entries(shape) : [];
      }
      case "array":
        return [["*", def.element]];
      case "record":
        return [["*", def.valueType]];
      case "optional":
      case "nullable":
      case "default":
      case "prefault":
      case "readonly":
      case "catch":
        return [["", def.innerType]];
      case "union":
        return list(def.options).map((option): [string, unknown] => ["", option]);
      case "pipe":
        return [
          ["", def.in],
          ["", def.out],
        ];
      case "tuple":
        return list(def.items).map((item, i): [string, unknown] => [`${i}`, item]);
      default:
        return [];
    }
  }

  /** Every path at which `NaxConfigSchema` uses `ConfiguredModelSchema`, walked from the schema. */
  function configuredModelSchemaPaths(): string[] {
    const found: string[] = [];
    const onStack = new Set<unknown>();
    const walk = (node: unknown, path: string[]): void => {
      if (node === ConfiguredModelSchema) {
        found.push(path.join("."));
        return;
      }
      if (!isSchemaNode(node) || onStack.has(node)) return;
      onStack.add(node);
      for (const [segment, child] of childrenOf(node)) {
        walk(child, segment === "" ? path : [...path, segment]);
      }
      onStack.delete(node);
    };
    walk(NaxConfigSchema, []);
    return found.sort(byPath);
  }

  test("AC-12: the site list is every ConfiguredModelSchema path plus the profile target and the fallback rung", () => {
    const expected = [
      ...configuredModelSchemaPaths(),
      "routing.agents.profiles.*.target",
      "agent.fallback.map.*.*",
    ].sort(byPath);

    expect(MODEL_SELECTOR_SITES.map((segments) => segments.join(".")).sort(byPath)).toEqual(expected);
  });

  test("the schema walk finds the selector sites it is meant to compare against", () => {
    const found = configuredModelSchemaPaths();

    expect(found).toContain("plan.model");
    expect(found).toContain("memory.compact.model");
    expect(found).toContain("advisor.fallbackModels.*");
    expect(found.length).toBeGreaterThanOrEqual(19);
  });
});
