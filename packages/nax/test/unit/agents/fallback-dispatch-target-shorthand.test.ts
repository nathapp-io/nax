/**
 * A fallback target `{ agent, model }` is a model pin (US-003).
 *
 * A config's tier-naming `model` is rewritten to `{ agent, tier }` at load
 * (`convertConfigModelSelectors`) and a routing profile target against a suffix
 * the same way, so what reaches `resolveFallbackDispatchTarget` under `model` is
 * a model id — including a Claude shorthand (`opus`), which is a model, never an
 * agent's tier (nax#2571). A model id this agent cannot be expected to know
 * still dispatches as written, but warns once: before nax#2571 it silently meant
 * the agent's `powerful` tier.
 */
import { describe, expect, test } from "bun:test";
import { resolveFallbackDispatchTarget } from "@/agents/fallback-model-identity";
import type { ModelsConfig } from "@/config";
import { addSink, initLogger, resetLogger } from "@/logger";

const models: ModelsConfig = {
  claude: { fast: "haiku", balanced: "sonnet[medium]", powerful: "sonnet[medium]" },
  native: {
    powerful: { provider: "openrouter", model: "deepseek/deepseek-v4[medium]", env: { KEY: "x" } },
  },
  opencode: { powerful: "minimax/MiniMax-M2.7" },
};

/** Run `fn` with a warn-level logger and collect every `warn` message it emits. */
function warnMessages(fn: () => void): string[] {
  const messages: string[] = [];
  resetLogger();
  initLogger({ level: "warn" });
  const removeSink = addSink((entry) => {
    if (entry.level === "warn") messages.push(entry.message);
  });
  try {
    fn();
  } finally {
    removeSink();
    resetLogger();
  }
  return messages;
}

const LITERAL_WARN = "Fallback target model is neither a tier nor a recognizable model id — dispatching as a literal";

describe("resolveFallbackDispatchTarget: shorthand names (nax#2571)", () => {
  test("claude opus[medium] stays a pin, without a warning", () => {
    const messages = warnMessages(() => {
      expect(resolveFallbackDispatchTarget(models, "claude", { agent: "claude", model: "opus[medium]" })).toEqual({
        agent: "claude",
        model: "opus[medium]",
      });
    });
    expect(messages).not.toContain(LITERAL_WARN);
  });

  test("claude opus (no suffix) stays a pin", () => {
    expect(resolveFallbackDispatchTarget(models, "claude", { agent: "claude", model: "opus" })).toEqual({
      agent: "claude",
      model: "opus",
    });
  });

  test("opencode opus stays a pin, not the opencode powerful tier, and warns", () => {
    const messages = warnMessages(() => {
      expect(resolveFallbackDispatchTarget(models, "claude", { agent: "opencode", model: "opus" })).toEqual({
        agent: "opencode",
        model: "opus",
      });
    });
    expect(messages).toContain(LITERAL_WARN);
  });

  test("AC-14: a model that names a declared tier is still a pin, and is left exactly as written", () => {
    expect(resolveFallbackDispatchTarget(models, "claude", { agent: "native", model: "powerful" })).toEqual({
      agent: "native",
      model: "powerful",
    });
  });

  test("a suffixed tier name is left as a pin too — nothing splits a suffix off at dispatch", () => {
    expect(resolveFallbackDispatchTarget(models, "claude", { agent: "native", model: "powerful[high]" })).toEqual({
      agent: "native",
      model: "powerful[high]",
    });
  });

  test("a target that names no model at all is returned as it came", () => {
    expect(resolveFallbackDispatchTarget(models, "claude", { agent: "native", tier: "powerful" })).toEqual({
      agent: "native",
      tier: "powerful",
    });
  });
});
