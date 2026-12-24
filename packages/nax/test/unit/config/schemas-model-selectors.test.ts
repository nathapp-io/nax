/**
 * The explicit `{ agent, tier, effort? }` selector at NaxConfigSchema level:
 * the refusals that name the config path and the offending keys, and the
 * declared-tier rule at every selector site.
 */
import { describe, expect, test } from "bun:test";
import { makeNaxConfig } from "@test/helpers";
import { NaxConfigSchema } from "@/config";

function messagesOf(input: unknown): readonly string[] {
  const result = NaxConfigSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

function pathsOf(input: unknown): readonly string[] {
  const result = NaxConfigSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
}

describe("NaxConfigSchema — explicit tier selector refusals", () => {
  test("AC-5: refuses plan.model whose tier carries an [effort] suffix, naming effort", () => {
    const messages = messagesOf({ plan: { model: { agent: "native", tier: "powerful[high]" } } });
    expect(messages.join("\n")).toContain("effort");
  });

  test("AC-6: refuses advisor.model naming a tier no agent declares, at path advisor.model", () => {
    const result = NaxConfigSchema.safeParse({ advisor: { model: { agent: "native", tier: "missing" } } });
    expect(result.success).toBe(false);
    if (result.success) return;
    const issue = result.error.issues.find((candidate) => candidate.path.join(".") === "advisor.model");
    expect(issue).toBeDefined();
    expect(issue?.message).toContain("missing");
  });

  test("refuses advisor.model naming a tier only the default agent declares", () => {
    const input = {
      models: { native: { cheap: "anthropic/claude-haiku-4-5" }, pi: { fast: "pi/fast-1" } },
      advisor: { model: { agent: "pi", tier: "cheap" } },
    };
    expect(pathsOf(input)).toEqual(["advisor.model"]);
    expect(messagesOf(input)[0]).toContain('tier "cheap" is not declared for agent "pi"');
  });

  test("refuses an agent.fallback.map rung whose tier its agent does not declare", () => {
    const input = { agent: { fallback: { map: { claude: [{ agent: "native", tier: "missing" }] } } } };
    expect(pathsOf(input)).toEqual(["agent.fallback.map.claude.0"]);
  });

  test("AC-9: refuses an agent.fallback.map rung carrying effort, naming effort", () => {
    const messages = messagesOf({
      agent: { fallback: { map: { claude: [{ agent: "native", tier: "fast", effort: "high" }] } } },
    });
    expect(messages.join("\n")).toContain("effort");
  });

  test("AC-10: refuses a routing profile target carrying effort, naming effort", () => {
    const messages = messagesOf({
      routing: {
        strategy: "keyword",
        agents: {
          enabled: true,
          profiles: [{ id: "p1", target: { agent: "claude", tier: "fast", effort: "high" }, strengths: ["x"] }],
        },
      },
    });
    expect(messages.join("\n")).toContain("effort");
  });

  const routing = (target: unknown) => ({
    routing: { strategy: "keyword", agents: { profiles: [{ id: "p1", target, strengths: ["x"] }] } },
  });
  const fallback = (target: unknown) => ({ agent: { fallback: { map: { claude: [target] } } } });

  test.each([
    ["routing.agents.profiles.0.target", routing],
    ["agent.fallback.map.claude.0", fallback],
  ] as const)("rejects both selector keys at %s even with a malformed value", (path, input) => {
    for (const model of ["x/y", 42]) {
      const result = NaxConfigSchema.safeParse(input({ agent: "native", tier: "fast", model }));
      expect(result.success).toBe(false);
      if (result.success) return;
      const issue = result.error.issues.find((item) => item.path.join(".") === `${path}.tier`);
      expect(issue?.message).toMatch(/both.*tier.*model/);
    }
  });

  test("a suffixed routing tier tells the user to remove the suffix", () => {
    expect(messagesOf(routing({ agent: "native", tier: "fast[low]" })).join("\n")).toContain("remove the suffix");
  });

  test("a suffixed fallback tier is refused: no agent declares a tier with that name", () => {
    expect(pathsOf(fallback({ agent: "native", tier: "fast[low]" }))).toEqual(["agent.fallback.map.claude.0"]);
  });

  test("AC-11: accepts plan.model { agent, model } with an unknown key and drops it", () => {
    const result = NaxConfigSchema.safeParse({
      plan: { model: { agent: "native", model: "anthropic/claude-opus-5-5", note: "x" } },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.plan.model).toEqual({ agent: "native", model: "anthropic/claude-opus-5-5" });
    expect(result.data.plan.model).not.toHaveProperty("note");
  });

  test("AC-15: refuses a profile target naming a tier with no matching rung in tierOrder", () => {
    const config = makeNaxConfig({
      autoMode: { escalation: { tierOrder: [{ tier: "fast", agent: "claude", attempts: 2 }] } },
      routing: {
        agents: {
          enabled: true,
          default: "p1",
          profiles: [{ id: "p1", target: { agent: "claude", tier: "balanced" }, strengths: ["x"] }],
        },
      },
    });
    const paths = pathsOf(config);
    expect(paths).toContain("routing.agents.profiles.0.target");
  });
});

describe("NaxConfigSchema — a model that names a tier (#3228)", () => {
  const models = {
    native: { fast: "anthropic/claude-haiku-4-5", cheap: "anthropic/claude-haiku-4-5" },
    claude: { fast: "haiku", opus: "sonnet" },
    pi: { fast: "pi/fast-1" },
  };
  const plan = (model: string, agent = "native") => ({
    agent: { default: "native" },
    models,
    plan: { model: { agent, model } },
  });

  test("is refused at its path, with the tier spelling and the migrate command", () => {
    expect(pathsOf(plan("fast"))).toEqual(["plan.model"]);
    const [message] = messagesOf(plan("fast"));
    expect(message).toContain('{ "agent": "native", "tier": "fast" }');
    expect(message).toContain("nax config migrate");
  });

  test("moves an [effort] suffix to the effort key in the suggested spelling", () => {
    expect(messagesOf(plan("fast[high]"))[0]).toContain('{ "agent": "native", "tier": "fast", "effort": "high" }');
  });

  test("is refused even when the name is also a model id, because the two would dispatch differently", () => {
    expect(pathsOf(plan("opus", "claude"))).toEqual(["plan.model"]);
  });

  test("is refused when only the default agent declares the tier, without pointing at migrate", () => {
    const [message] = messagesOf(plan("cheap", "pi"));
    expect(message).toContain('only the default agent "native" declares');
    expect(message).toContain("models.pi.cheap");
    expect(message).not.toContain("nax config migrate");
  });

  test("a model id the agent knows is accepted when only the default agent has a tier of that name", () => {
    const input = {
      agent: { default: "native" },
      models: { native: { opus: "anthropic/claude-opus-5-5" }, claude: { fast: "haiku" } },
      plan: { model: { agent: "claude", model: "opus" } },
    };
    expect(messagesOf(input)).toEqual([]);
  });

  test.each(["openai/gpt-5.4-mini", "anthropic/fast", "nax-unknown-model-id", "constructor"])(
    "a model that names no tier is accepted: %s",
    (model) => {
      expect(messagesOf(plan(model))).toEqual([]);
    },
  );

  test.each([
    [
      "agent.fallback.map.claude.0",
      { agent: { fallback: { map: { claude: [{ agent: "native", model: "fast[low]" }] } } } },
    ],
    ["advisor.fallbackModels.1", { advisor: { fallbackModels: ["fast", { agent: "native", model: "fast" }] } }],
  ] as const)("is refused at %s", (path, input) => {
    expect(pathsOf(input)).toEqual([path]);
  });

  test("a rung's suggested spelling carries no effort, because the rung accepts none", () => {
    const input = { agent: { fallback: { map: { claude: [{ agent: "native", model: "fast[low]" }] } } } };
    const [message] = messagesOf(input);
    expect(message).toContain('{ "agent": "native", "tier": "fast" }');
    expect(message).not.toContain('"effort"');
    expect(message).toContain("a fallback rung carries no effort, so [low] is lost");
    expect(message).not.toContain("nax config migrate");
  });

  test("a tier declared through a legacy flat models map is recognised", () => {
    const input = {
      agent: { default: "claude" },
      models: { fast: "haiku", balanced: "sonnet", powerful: "opus", cheap: "claude-cheap-1" },
      plan: { model: { agent: "claude", model: "cheap" } },
    };
    expect(pathsOf(input)).toEqual(["plan.model"]);
  });
});
