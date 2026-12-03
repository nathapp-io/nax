import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  ClassifierModel,
  ClassifierOptions,
  ClassifyAnswer,
  ClassifyRequest,
  ClassifyResult,
} from "@nathapp/nax-ai";
import { buildRequest, CLASSIFY_QUESTIONS, HARM_OPTIONS, QUESTION_IDS } from "#src/command-safety/index";
import { _commandClassifierDeps, createModelClassify } from "#src/native/command-classifier";
import { naxCredentialStore } from "#src/native/credentials/index";

const MODEL = "openrouter/typesafe/jev-1.14";

function answers(none: number, p: number): Extract<ClassifyResult, { status: "answered" }> {
  const probabilities: Record<string, number> = {};
  for (const o of HARM_OPTIONS) probabilities[o] = o === "none" ? none : (1 - none) / 6;
  const out: Record<string, ClassifyAnswer> = {
    harm: { type: "choice", choice: "none", confidence: 1, probabilities },
  };
  for (const id of QUESTION_IDS) out[id] = { type: "bool", probability: p };
  return { status: "answered", answers: out };
}

const original = { ..._commandClassifierDeps };
let modelCalls: [string, string][];
let classifyCalls: ClassifyRequest[];
let created: ClassifierOptions[];
let result: ClassifyResult | Error;

beforeEach(() => {
  modelCalls = [];
  classifyCalls = [];
  created = [];
  result = answers(0.9, 0.2);
  _commandClassifierDeps.createClassifier = (options) => {
    created.push(options);
    return {
      model: async (provider, id): Promise<ClassifierModel> => {
        modelCalls.push([provider, id]);
        return {
          id,
          provider,
          protocol: "typesafe-system-one",
          contextWindow: 262144,
          input: ["text"],
          pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      },
      listModels: async () => [],
      classify: async (_m, request) => {
        classifyCalls.push(request);
        if (result instanceof Error) throw result;
        return result;
      },
    };
  };
});

afterEach(() => {
  Object.assign(_commandClassifierDeps, original);
});

const classifyCommand = () => createModelClassify({ model: MODEL, timeoutMs: 3000 });

describe("CLASSIFY_QUESTIONS", () => {
  test("has exactly the seven keys", () => {
    expect(Object.keys(CLASSIFY_QUESTIONS).sort()).toEqual(["harm", ...QUESTION_IDS].sort());
  });
  test("harm matches the legacy choice question", () => {
    const legacy = buildRequest("ls").questions.harm;
    expect(CLASSIFY_QUESTIONS.harm).toEqual({
      type: "choice",
      instructions: legacy?.instructions,
      criteria: legacy?.criteria,
    });
  });
  test("each yes/no question is a bool with the legacy text", () => {
    const legacy = buildRequest("ls").questions;
    for (const id of QUESTION_IDS) {
      expect(CLASSIFY_QUESTIONS[id]).toEqual({
        type: "bool",
        instructions: legacy[id]?.instructions,
        criteria: { true: legacy[id]?.criteria.true, false: legacy[id]?.criteria.false },
      });
    }
  });
});

describe("createModelClassify", () => {
  test("maps an answered result and sends the request", async () => {
    const signal = new AbortController().signal;
    const timeouts: number[] = [];
    _commandClassifierDeps.timeoutSignal = (ms) => {
      timeouts.push(ms);
      return signal;
    };
    const r = await classifyCommand()("git status");
    expect(r).toMatchObject({
      status: "answered",
      model: MODEL,
      answers: { harm: { none: 0.9 }, noul: { discards_work: 0.2 } },
    });
    expect(classifyCalls).toHaveLength(1);
    expect(classifyCalls[0]?.state).toEqual({ command: "git status" });
    expect(classifyCalls[0]?.questions).toEqual(CLASSIFY_QUESTIONS);
    expect(modelCalls).toEqual([["openrouter", "typesafe/jev-1.14"]]);
    expect(classifyCalls[0]?.signal).toBe(signal);
    expect(timeouts).toEqual([3000]);
    expect(created[0]?.clientApp).toEqual({ name: "nax" });
    expect(created[0]?.credentials).toBe(naxCredentialStore());
  });

  test("aborted is a timeout with a numeric latency", async () => {
    result = { status: "aborted" };
    const r = await classifyCommand()("ls");
    expect(r).toMatchObject({ status: "unavailable", error: "timeout" });
    expect(typeof ("latencyMs" in r ? r.latencyMs : undefined)).toBe("number");
  });

  test("an error result is provider", async () => {
    result = { status: "error", message: "No API key" };
    expect(await classifyCommand()("ls")).toMatchObject({ status: "unavailable", error: "provider" });
  });

  test("a missing answer is malformed", async () => {
    const a = answers(0.9, 0.2);
    const rest = Object.fromEntries(Object.entries(a.answers).filter(([k]) => k !== "privilege"));
    result = { status: "answered", answers: rest };
    expect(await classifyCommand()("ls")).toMatchObject({ status: "unavailable", error: "malformed" });
  });

  test("a probability above 1 is malformed", async () => {
    result = answers(0.9, 1.5);
    expect(await classifyCommand()("ls")).toMatchObject({ status: "unavailable", error: "malformed" });
  });

  test("a harm answer of the wrong type is malformed", async () => {
    const a = answers(0.9, 0.2);
    result = { status: "answered", answers: { ...a.answers, harm: { type: "bool", probability: 0.5 } } };
    expect(await classifyCommand()("ls")).toMatchObject({ status: "unavailable", error: "malformed" });
  });

  test("a null harm or bool entry is malformed, not provider", async () => {
    const a = answers(0.9, 0.2);
    for (const key of ["harm", "privilege"]) {
      const nulled = Object.defineProperty({ ...a.answers }, key, { value: null, enumerable: true });
      result = { status: "answered", answers: nulled };
      expect(await classifyCommand()("ls")).toMatchObject({ status: "unavailable", error: "malformed" });
    }
  });

  test("a harm answer with missing or non-object probabilities is malformed", async () => {
    const a = answers(0.9, 0.2);
    for (const probabilities of [undefined, null, "x", 5]) {
      const harm = { type: "choice" as const, choice: "none", confidence: 1, probabilities: {} };
      Object.defineProperty(harm, "probabilities", { value: probabilities });
      result = { status: "answered", answers: { ...a.answers, harm } };
      expect(await classifyCommand()("ls")).toMatchObject({ status: "unavailable", error: "malformed" });
    }
  });

  test("a rejecting classify is provider", async () => {
    result = new Error("boom");
    expect(await classifyCommand()("ls")).toMatchObject({ status: "unavailable", error: "provider" });
  });

  test("a model reference without a slash throws at construction", () => {
    expect(() => createModelClassify({ model: "jev", timeoutMs: 3000 })).toThrow();
  });
});

describe("createModelClassify initialisation", () => {
  test("sequential commands build the classifier and resolve the model once", async () => {
    const classify = classifyCommand();
    await classify("ls");
    await classify("pwd");
    await classify("git status");
    expect(created).toHaveLength(1);
    expect(modelCalls).toHaveLength(1);
  });

  test("concurrent first commands share one initialisation", async () => {
    const base = _commandClassifierDeps.createClassifier;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    _commandClassifierDeps.createClassifier = (options) => {
      const inner = base(options);
      return {
        ...inner,
        model: async (provider, id) => {
          await gate;
          return inner.model(provider, id);
        },
      };
    };
    const classify = classifyCommand();
    const first = classify("ls");
    const second = classify("pwd");
    release();
    await Promise.all([first, second]);
    expect(created).toHaveLength(1);
    expect(modelCalls).toHaveLength(1);
  });

  test("a rejecting model is unknown_model for each command and resolved once", async () => {
    let calls = 0;
    _commandClassifierDeps.createClassifier = () => ({
      model: async () => {
        calls++;
        throw new Error("unknown");
      },
      listModels: async () => [],
      classify: async () => answers(0.9, 0.2),
    });
    const classify = classifyCommand();
    expect(await classify("ls")).toMatchObject({ status: "unavailable", error: "unknown_model" });
    expect(await classify("pwd")).toMatchObject({ status: "unavailable", error: "unknown_model" });
    expect(calls).toBe(1);
  });

  test("a throwing builder is provider for each command and built once", async () => {
    let calls = 0;
    _commandClassifierDeps.createClassifier = () => {
      calls++;
      throw new Error("build failed");
    };
    const classify = classifyCommand();
    expect(await classify("ls")).toMatchObject({ status: "unavailable", error: "provider" });
    expect(await classify("pwd")).toMatchObject({ status: "unavailable", error: "provider" });
    expect(calls).toBe(1);
  });

  test("reused initialisation does not reuse one command's answer", async () => {
    const classify = classifyCommand();
    result = answers(0.9, 0.2);
    const a = await classify("git status");
    result = answers(0.1, 0.8);
    const b = await classify("rm data");
    expect(a).toMatchObject({ status: "answered", answers: { harm: { none: 0.9 } } });
    expect(b).toMatchObject({ status: "answered", answers: { harm: { none: 0.1 } } });
  });
});
