import { describe, expect, test } from "bun:test";
import { makeNaxConfig } from "@test/helpers";
import type { NaxConfig } from "@/config";
import { buildLadder, pickRung } from "@/routing/ladder";

type Rung = { tier: string; agent?: string; attempts: number };

function profile(id: string, agent: string, model: string, traits: string[] = []) {
  return {
    id,
    target: { agent, model },
    strengths: ["x"],
    affinity: { taskTypes: traits },
  };
}

function tierProfile(id: string, agent: string, tier: string, traits: string[] = []) {
  return {
    id,
    target: { agent, tier },
    strengths: ["x"],
    affinity: { taskTypes: traits },
  };
}

function cfg(opts: {
  tierOrder?: Rung[];
  complexityRouting?: Record<string, unknown>;
  profiles?: (ReturnType<typeof profile> | ReturnType<typeof tierProfile>)[];
  defaultAgent?: string;
}): NaxConfig {
  return makeNaxConfig({
    agent: { default: opts.defaultAgent ?? "claude" },
    autoMode: {
      complexityRouting: opts.complexityRouting ?? {},
      escalation: { enabled: true, tierOrder: opts.tierOrder ?? [] },
    },
    routing: { agents: { profiles: opts.profiles ?? [] } },
  });
}

const crossAgent = cfg({
  tierOrder: [
    { tier: "fast", agent: "claude", attempts: 1 },
    { tier: "fast", agent: "codex", attempts: 1 },
    { tier: "balanced", agent: "claude", attempts: 1 },
    { tier: "balanced", agent: "codex", attempts: 1 },
    { tier: "powerful", agent: "claude", attempts: 1 },
  ],
  profiles: [
    tierProfile("p1", "claude", "fast", ["a"]),
    tierProfile("p2", "codex", "fast", ["convention-touch"]),
    tierProfile("p3", "claude", "balanced", ["b"]),
    tierProfile("p4", "codex", "balanced", ["c"]),
    tierProfile("p5", "claude", "powerful", ["d"]),
  ],
});

describe("buildLadder", () => {
  test("cross-agent tierOrder keeps order with profiles and traits", () => {
    const ladder = buildLadder(crossAgent);
    expect(ladder.map((r) => `${r.agent}:${r.tier}`)).toEqual([
      "claude:fast",
      "codex:fast",
      "claude:balanced",
      "codex:balanced",
      "claude:powerful",
    ]);
    expect(ladder.map((r) => r.profileId)).toEqual(["p1", "p2", "p3", "p4", "p5"]);
    expect(ladder.map((r) => r.level)).toEqual([1, 1, 2, 2, 3]);
    expect(ladder.map((r) => r.order)).toEqual([0, 1, 2, 3, 4]);
    expect(ladder[1]?.traits).toEqual(["convention-touch"]);
  });

  test("falls back to distinct complexityRouting tiers", () => {
    const ladder = buildLadder(
      cfg({ complexityRouting: { simple: "fast", medium: "fast", complex: "balanced", expert: "powerful" } }),
    );
    expect(ladder.map((r) => r.tier)).toEqual(["fast", "balanced", "powerful"]);
    expect(ladder.map((r) => r.level)).toEqual([1, 2, 3]);
  });

  test("complexityRouting rung object carries its agent", () => {
    const ladder = buildLadder(
      cfg({ complexityRouting: { simple: { tier: "fast", agent: "codex" }, medium: "balanced" } }),
    );
    expect(ladder.map((r) => r.agent)).toEqual(["codex", undefined]);
  });

  test("unmatched profile warns once and leaves rungs unchanged", () => {
    const warnings: string[] = [];
    const base = buildLadder(crossAgent);
    const ladder = buildLadder(
      cfg({
        tierOrder: [
          { tier: "fast", agent: "claude", attempts: 1 },
          { tier: "powerful", agent: "claude", attempts: 1 },
        ],
        profiles: [tierProfile("ghost", "codex", "fast")],
      }),
      (m) => warnings.push(m),
    );
    expect(warnings).toEqual(["routing profile ghost matches no ladder rung"]);
    expect(ladder).toHaveLength(2);
    expect(ladder.every((r) => r.profileId === undefined)).toBe(true);
    expect(base).toHaveLength(5);
  });

  test("profile with a non-tier model is unmatched", () => {
    const warnings: string[] = [];
    const ladder = buildLadder(
      cfg({
        tierOrder: [{ tier: "fast", agent: "claude", attempts: 1 }],
        profiles: [profile("pin", "claude", "some-literal-model")],
      }),
      (m) => warnings.push(m),
    );
    expect(warnings).toHaveLength(1);
    expect(ladder[0]?.profileId).toBeUndefined();
  });

  test("rung without agent matches a profile on the default agent", () => {
    const ladder = buildLadder(
      cfg({ tierOrder: [{ tier: "fast", attempts: 1 }], profiles: [tierProfile("d", "claude", "fast", ["t"])] }),
    );
    expect(ladder[0]?.profileId).toBe("d");
    expect(ladder[0]?.agent).toBeUndefined();
  });

  test("AC-16: a { agent, tier } profile target attaches to that agent's rung", () => {
    const ladder = buildLadder(
      cfg({
        tierOrder: [
          { tier: "fast", agent: "native", attempts: 1 },
          { tier: "balanced", agent: "native", attempts: 1 },
        ],
        profiles: [tierProfile("native-fast", "native", "fast")],
      }),
    );
    expect(ladder[0]?.agent).toBe("native");
    expect(ladder[0]?.tier).toBe("fast");
    expect(ladder[0]?.profileId).toBe("native-fast");
  });

  test("B2: a model pin whose model equals a ladder tier label does not attach to that rung", () => {
    const warnings: string[] = [];
    const ladder = buildLadder(
      cfg({
        tierOrder: [{ tier: "fast", agent: "claude", attempts: 1 }],
        profiles: [profile("pin-fast", "claude", "fast")],
      }),
      (m) => warnings.push(m),
    );
    expect(ladder[0]?.profileId).toBeUndefined();
    expect(warnings).toEqual(["routing profile pin-fast matches no ladder rung"]);
  });
});

describe("pickRung", () => {
  const ladder = buildLadder(crossAgent);

  test("level 1 returns the first fast rung", () => {
    expect(pickRung(ladder, 1)?.order).toBe(0);
  });

  test("preferTrait chooses the matching rung at the lowest level", () => {
    const rung = pickRung(ladder, 1, "convention-touch");
    expect(rung?.agent).toBe("codex");
    expect(rung?.tier).toBe("fast");
  });

  test("trait missing at that level falls back to lowest order", () => {
    expect(pickRung(ladder, 1, "nope")?.order).toBe(0);
  });

  test("skips a missing level upward", () => {
    const noBalanced = buildLadder(
      cfg({
        tierOrder: [
          { tier: "fast", attempts: 1 },
          { tier: "powerful", attempts: 1 },
        ],
      }),
    );
    expect(pickRung(noBalanced, 2)?.tier).toBe("powerful");
  });

  test("empty ladder returns undefined", () => {
    expect(pickRung([], 2)).toBeUndefined();
  });
});
