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

  test("AC-7: accepts advisor.model naming a tier only the default agent declares", () => {
    const result = NaxConfigSchema.safeParse({
      models: { native: { cheap: "anthropic/claude-haiku-4-5" } },
      advisor: { model: { agent: "pi", tier: "cheap" } },
    });
    expect(result.success).toBe(true);
  });

  test("AC-8: accepts an agent.fallback.map rung whose tier is undeclared", () => {
    const result = NaxConfigSchema.safeParse({
      agent: { fallback: { map: { claude: [{ agent: "native", tier: "missing" }] } } },
    });
    expect(result.success).toBe(true);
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

  test("a fallback tier keeps its suffix exemption", () => {
    const rung = { agent: "native", tier: "fast[low]" };
    expect(NaxConfigSchema.parse(fallback(rung)).agent.fallback.map.claude).toEqual([rung]);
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
