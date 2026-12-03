import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _buildCommandShadowDeps, buildCommandShadow, type Classify } from "#src/command-safety/index";

const MODEL_SHADOW = { model: "openrouter/typesafe/jev-1.14", timeoutMs: 3000, authEnv: "NAX_COMMAND_SAFETY_AUTH" };
const base = { outputDir: "/tmp/nax-build-model-unused", runId: "r", env: {} };
const INPUT = { command: "ls", cwd: "/repo/proj", tempConfined: false };

const original = { ..._buildCommandShadowDeps };
let calls: { model: string; timeoutMs: number }[];
let classified: string[];
beforeEach(() => {
  calls = [];
  classified = [];
  _buildCommandShadowDeps.createModelClassify = (options): Classify => {
    calls.push(options);
    return async (command) => {
      classified.push(command);
      return { status: "unavailable", error: "stub", latencyMs: 0 };
    };
  };
});
afterEach(() => Object.assign(_buildCommandShadowDeps, original));

describe("buildCommandShadow — classifier selection (US-005)", () => {
  test("AC-1: shadow.model calls createModelClassify once with model and timeout", () => {
    buildCommandShadow({ ...base, config: { shadow: MODEL_SHADOW } });
    expect(calls).toEqual([{ model: "openrouter/typesafe/jev-1.14", timeoutMs: 3000 }]);
  });

  test("AC-2: the guard classifies through the model stub", async () => {
    const shadow = buildCommandShadow({ ...base, config: { shadow: MODEL_SHADOW, guard: { threshold: 0.75 } } });
    await shadow?.guard?.assess(INPUT);
    expect(classified).toEqual(["ls"]);
  });

  test("AC-3: a url-only shadow does not call createModelClassify", () => {
    const shadow = buildCommandShadow({
      ...base,
      config: { shadow: { url: "http://127.0.0.1:8020/x", timeoutMs: 3000, authEnv: "NAX_COMMAND_SAFETY_AUTH" } },
    });
    expect(shadow).toBeDefined();
    expect(calls).toEqual([]);
  });

  test("AC-4: neither url nor model -> undefined", () => {
    const shadow = buildCommandShadow({
      ...base,
      config: { shadow: { timeoutMs: 3000, authEnv: "NAX_COMMAND_SAFETY_AUTH" } },
    });
    expect(shadow).toBeUndefined();
  });

  test("AC-5: model wins when url is also present", () => {
    buildCommandShadow({ ...base, config: { shadow: { ...MODEL_SHADOW, url: "http://127.0.0.1:8020/x" } } });
    expect(calls).toHaveLength(1);
  });

  test("AC-8: the barrel exposes _buildCommandShadowDeps.createModelClassify", () => {
    expect(typeof _buildCommandShadowDeps.createModelClassify).toBe("function");
  });
});
