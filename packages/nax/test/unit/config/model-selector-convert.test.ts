/**
 * US-003 — the old `{ agent, model }` spelling is converted at config load.
 *
 * What is pinned here is the converter's own contract: a tier-naming selector
 * becomes the explicit `{ agent, tier, effort? }` shape with one warning, a
 * model id and an already-explicit selector are left alone, a config whose
 * `models` does not parse is converted not at all, and the input is never
 * mutated. The site list is pinned against the schema itself, so a new
 * `ConfiguredModelSchema` position cannot be forgotten here.
 */
import { describe, expect, test } from "bun:test";
import {
  ConfiguredModelSchema,
  convertConfigModelSelectors,
  MODEL_SELECTOR_SITES,
  NaxConfigSchema,
  toExplicitModelSelector,
} from "@/config";

const MODELS = {
  native: {
    fast: "anthropic/claude-haiku-4-5",
    balanced: "anthropic/claude-sonnet-5",
    powerful: "anthropic/claude-opus-5-5",
  },
  claude: { fast: "haiku", balanced: "sonnet", powerful: "opus" },
};

/** A raw merged config with the default agent and the built-in model maps. */
function raw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { agent: { default: "native" }, models: structuredClone(MODELS), ...overrides };
}

/** The value at a dot path of a raw config (`advisor.fallbackModels.1`, `plan.model`). */
function at(config: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, key) => {
    if (Array.isArray(node)) return node[Number(key)];
    if (node === null || typeof node !== "object") return undefined;
    return Object.entries(node).find(([k]) => k === key)?.[1];
  }, config);
}

/** Run the converter with a warning sink that records every message. */
function convert(config: Record<string, unknown>): { out: Record<string, unknown>; warnings: string[] } {
  const warnings: string[] = [];
  const out = convertConfigModelSelectors(config, (message) => warnings.push(message));
  return { out, warnings };
}

describe("convertConfigModelSelectors — a tier-naming selector", () => {
  test("AC-2: a suffixed tier at plan.model becomes the explicit tier with its effort", () => {
    const { out, warnings } = convert(raw({ plan: { model: { agent: "native", model: "powerful[high]" } } }));

    expect(at(out, "plan.model")).toEqual({ agent: "native", tier: "powerful", effort: "high" });
    expect(warnings).toHaveLength(1);
  });

  test("AC-3: a model id is left exactly as it was, and nothing is warned", () => {
    const model = { agent: "native", model: "openai/gpt-5.4-mini" };
    const { out, warnings } = convert(raw({ plan: { model } }));

    expect(at(out, "plan.model")).toEqual(model);
    expect(warnings).toEqual([]);
  });

  test("AC-4: one tier-naming selector at advisor.fallbackModels[1] warns exactly once, naming path and spelling", () => {
    const { out, warnings } = convert(
      raw({
        advisor: {
          model: "powerful",
          fallbackModels: [
            { agent: "native", model: "openai/gpt-5.4-mini" },
            { agent: "native", model: "powerful" },
          ],
        },
      }),
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("advisor.fallbackModels[1]");
    expect(warnings[0]).toContain('"tier": "powerful"');
    expect(at(out, "advisor.fallbackModels.1")).toEqual({ agent: "native", tier: "powerful" });
  });

  test("a plain tier string stays a tier string", () => {
    const { out, warnings } = convert(raw({ plan: { model: "fast" } }));

    expect(at(out, "plan.model")).toBe("fast");
    expect(warnings).toEqual([]);
  });

  test("an explicit tier selector is left alone", () => {
    const { out, warnings } = convert(raw({ plan: { model: { agent: "native", tier: "fast" } } }));

    expect(at(out, "plan.model")).toEqual({ agent: "native", tier: "fast" });
    expect(warnings).toEqual([]);
  });

  test("an unknown key inside a selector is dropped, as the schema drops it", () => {
    const { out } = convert(raw({ plan: { model: { agent: "native", model: "fast", note: "kept?" } } }));

    expect(at(out, "plan.model")).toEqual({ agent: "native", tier: "fast" });
  });

  test("a selector holding a tier or an effort key is left for the schema to refuse", () => {
    const withEffort = raw({ plan: { model: { agent: "native", model: "fast", effort: "high" } } });
    const withTier = raw({ plan: { model: { agent: "native", model: "fast", tier: "balanced" } } });

    expect(convert(withEffort).warnings).toEqual([]);
    expect(at(convert(withEffort).out, "plan.model")).toEqual({ agent: "native", model: "fast", effort: "high" });
    expect(convert(withTier).warnings).toEqual([]);
    expect(at(convert(withTier).out, "plan.model")).toEqual({ agent: "native", model: "fast", tier: "balanced" });
  });

  test("a nullable site holding null, and a missing block, are skipped without a word", () => {
    const { out, warnings } = convert(raw({ finish: { reviewers: { spec: null } }, bot: {} }));

    expect(at(out, "finish.reviewers.spec")).toBeNull();
    expect(warnings).toEqual([]);
  });
});

describe("convertConfigModelSelectors — the rung sites", () => {
  test("AC-5: a profile target drops its effort suffix and says so", () => {
    const { out, warnings } = convert(
      raw({
        routing: {
          agents: { profiles: [{ id: "cheap", target: { agent: "native", model: "fast[high]" }, strengths: ["x"] }] },
        },
      }),
    );

    expect(at(out, "routing.agents.profiles.0.target")).toEqual({ agent: "native", tier: "fast" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("high");
    expect(warnings[0]).toContain("routing.agents.profiles[0].target");
  });

  test("AC-6: a fallback rung naming a tier becomes the explicit tier target", () => {
    const { out, warnings } = convert(
      raw({ agent: { default: "native", fallback: { map: { native: [{ agent: "native", model: "powerful" }] } } } }),
    );

    expect(at(out, "agent.fallback.map.native.0")).toEqual({ agent: "native", tier: "powerful" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("agent.fallback.map.native[0]");
  });

  test("a fallback rung with a suffixed tier drops the suffix and reports it", () => {
    const { out, warnings } = convert(
      raw({ agent: { default: "native", fallback: { map: { native: [{ agent: "native", model: "fast[low]" }] } } } }),
    );

    expect(at(out, "agent.fallback.map.native.0")).toEqual({ agent: "native", tier: "fast" });
    expect(warnings[0]).toContain("[low]");
  });

  test("a fallback rung holding a bare agent name is left alone", () => {
    const { out, warnings } = convert(raw({ agent: { default: "native", fallback: { map: { native: ["codex"] } } } }));

    expect(at(out, "agent.fallback.map.native.0")).toBe("codex");
    expect(warnings).toEqual([]);
  });

  test("a record key that looks like a prototype member is converted safely", () => {
    const { out } = convert(
      raw({
        agent: {
          default: "native",
          fallback: { map: { constructor: [{ agent: "native", model: "powerful" }] } },
        },
      }),
    );

    expect(at(out, "agent.fallback.map.constructor.0")).toEqual({ agent: "native", tier: "powerful" });
  });
});

describe("convertConfigModelSelectors — the models map", () => {
  test("AC-7: the raw config handed in is never mutated", () => {
    const config = raw({
      plan: { model: { agent: "native", model: "powerful" } },
      advisor: { model: "balanced", fallbackModels: [{ agent: "native", model: "fast[high]" }] },
      agent: { default: "native", fallback: { map: { native: [{ agent: "native", model: "powerful" }] } } },
    });
    const before = structuredClone(config);

    const { out } = convert(config);

    expect(config).toEqual(before);
    expect(out).not.toBe(config);
  });

  test("AC-8: a tier declared through a legacy flat models map is recognised", () => {
    const { out, warnings } = convert({
      agent: { default: "claude" },
      models: { fast: "haiku", balanced: "sonnet", powerful: "opus", cheap: "claude-cheap-1" },
      plan: { model: { agent: "claude", model: "cheap" } },
    });

    expect(at(out, "plan.model")).toEqual({ agent: "claude", tier: "cheap" });
    expect(warnings).toHaveLength(1);
  });

  test("AC-9: a `models` map that does not parse converts nothing", () => {
    const config = {
      agent: { default: "native" },
      models: { native: { powerful: 42 } },
      plan: { model: { agent: "native", model: "powerful" } },
    };
    const { out, warnings } = convert(config);

    expect(at(out, "plan.model")).toEqual({ agent: "native", model: "powerful" });
    expect(out).toEqual(config);
    expect(warnings).toEqual([]);
  });

  test("a config with no models key converts nothing", () => {
    const config = { agent: { default: "native" }, plan: { model: { agent: "native", model: "powerful" } } };
    const { out, warnings } = convert(config);

    expect(at(out, "plan.model")).toEqual({ agent: "native", model: "powerful" });
    expect(warnings).toEqual([]);
  });

  test("a tier of the default agent is recognised for another agent", () => {
    const { out } = convert(raw({ plan: { model: { agent: "codex", model: "powerful" } } }));

    expect(at(out, "plan.model")).toEqual({ agent: "codex", tier: "powerful" });
  });

  test("the config's default agent is read from agent.default, not the built-in one", () => {
    const { out } = convert({
      agent: { default: "pi" },
      models: { pi: { cheap: "pi/cheap-1" }, native: { fast: "anthropic/claude-haiku-4-5" } },
      plan: { model: { agent: "native", model: "cheap" } },
    });

    expect(at(out, "plan.model")).toEqual({ agent: "native", tier: "cheap" });
  });

  test("a config naming no agent borrows the built-in default agent", () => {
    const { out } = convert({
      models: { native: { fast: "anthropic/claude-haiku-4-5" } },
      plan: { model: { agent: "claude", model: "fast" } },
    });

    expect(at(out, "plan.model")).toEqual({ agent: "claude", tier: "fast" });
  });

  test("a config that is not an object comes back untouched", () => {
    const config = "not a config";

    expect(convertConfigModelSelectors(config, () => {})).toBe(config);
  });

  test("a site holding something other than a selector object is skipped", () => {
    const { out, warnings } = convert(
      raw({ plan: "not-an-object", routing: { llm: { model: 42 } }, advisor: { fallbackModels: "nope" } }),
    );

    expect(at(out, "plan")).toBe("not-an-object");
    expect(at(out, "routing.llm.model")).toBe(42);
    expect(at(out, "advisor.fallbackModels")).toBe("nope");
    expect(warnings).toEqual([]);
  });

  test("a selector object whose agent or model is not a string is left for the schema", () => {
    const { out, warnings } = convert(raw({ plan: { model: { agent: "native", model: 7 } } }));

    expect(at(out, "plan.model")).toEqual({ agent: "native", model: 7 });
    expect(warnings).toEqual([]);
  });
});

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

  test("the default agent's tier is borrowed the same way dispatch borrows it", () => {
    expect(toExplicitModelSelector(MODELS, "native", { agent: "codex", model: "balanced" })).toEqual({
      agent: "codex",
      tier: "balanced",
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
