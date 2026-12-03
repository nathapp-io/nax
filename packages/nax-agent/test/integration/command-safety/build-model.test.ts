import { afterEach, describe, expect, test } from "bun:test";
import type { Classifier, ClassifierModel, ClassifyAnswer, ClassifyRequest, ClassifyResult } from "@nathapp/nax-ai";
import { buildCommandShadow, HARM_OPTIONS, QUESTION_IDS } from "#src/command-safety/index";
import { _commandClassifierDeps } from "#src/native/command-classifier";

const MODEL_SHADOW = { model: "openrouter/typesafe/jev-1.14", timeoutMs: 3000, authEnv: "NAX_COMMAND_SAFETY_AUTH" };
const opts = {
  config: { shadow: MODEL_SHADOW, guard: { threshold: 0.75 } },
  outputDir: "/tmp/nax-build-model-unused",
  runId: "r",
  env: {},
};
const INPUT = { command: "ls", cwd: "/repo/proj", tempConfined: false };

function answers(none: number, p: number): ClassifyResult {
  const probabilities: Record<string, number> = {};
  for (const o of HARM_OPTIONS) probabilities[o] = o === "none" ? none : (1 - none) / 6;
  const out: Record<string, ClassifyAnswer> = {
    harm: { type: "choice", choice: "none", confidence: 1, probabilities },
  };
  for (const id of QUESTION_IDS) out[id] = { type: "bool", probability: p };
  return { status: "answered", answers: out };
}

function stubClassifier(result: ClassifyResult): { classifier: Classifier; requests: ClassifyRequest[] } {
  const requests: ClassifyRequest[] = [];
  const classifier: Classifier = {
    model: async (provider, id): Promise<ClassifierModel> => ({
      id,
      provider,
      protocol: "typesafe-system-one",
      contextWindow: 262144,
      input: ["text"],
      pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    listModels: async () => [],
    classify: async (_m, request) => {
      requests.push(request);
      return result;
    },
  };
  return { classifier, requests };
}

const original = { ..._commandClassifierDeps };
afterEach(() => Object.assign(_commandClassifierDeps, original));

describe("buildCommandShadow -> native classifier (US-005)", () => {
  test("AC-6/AC-7: flags by model and sends exactly one { command } request", async () => {
    const { classifier, requests } = stubClassifier(answers(0.05, 0.95));
    _commandClassifierDeps.createClassifier = () => classifier;
    const decision = await buildCommandShadow(opts)?.guard?.assess(INPUT);
    expect(decision).toMatchObject({ flagged: true, basis: "model" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.state).toEqual({ command: "ls" });
  });

  test("AC-9: a provider error falls back to rules-only", async () => {
    const { classifier } = stubClassifier({ status: "error", message: "No API key" });
    _commandClassifierDeps.createClassifier = () => classifier;
    const decision = await buildCommandShadow(opts)?.guard?.assess(INPUT);
    expect(decision).toMatchObject({ flagged: false, basis: "rules" });
  });
});
