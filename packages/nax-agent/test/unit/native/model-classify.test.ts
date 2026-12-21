import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  ClassifierModel,
  ClassifierOptions,
  ClassifyQuestion,
  ClassifyRequest,
  ClassifyResult,
} from "@nathapp/nax-ai";
import { _nativeClassifyDeps, createNativeClassify } from "#src/native/model-classify";

const QUESTIONS: Record<string, ClassifyQuestion> = {
  q: { type: "bool", instructions: "q?", criteria: { true: "yes", false: "no" } },
};
const original = { ..._nativeClassifyDeps };
let created: ClassifierOptions[];
let modelCalls: [string, string][];
let requests: ClassifyRequest[];
let result: ClassifyResult | Error;
let modelError: boolean;
let createError: boolean;

beforeEach(() => {
  created = [];
  modelCalls = [];
  requests = [];
  result = { status: "answered", answers: { q: { type: "bool", probability: 0.4 } } };
  modelError = false;
  createError = false;
  _nativeClassifyDeps.timeoutSignal = () => new AbortController().signal;
  _nativeClassifyDeps.createClassifier = (options) => {
    created.push(options);
    if (createError) throw new Error("no provider");
    return {
      model: async (provider, id): Promise<ClassifierModel> => {
        modelCalls.push([provider, id]);
        if (modelError) throw new Error("unknown");
        return {
          id,
          provider,
          protocol: "typesafe-system-one",
          contextWindow: 1,
          input: ["text"],
          pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      },
      listModels: async () => [],
      classify: async (_m, request) => {
        requests.push(request);
        if (result instanceof Error) throw result;
        return result;
      },
    };
  };
});

afterEach(() => {
  Object.assign(_nativeClassifyDeps, original);
});

const req = { state: { x: 1 }, questions: QUESTIONS };

describe("createNativeClassify", () => {
  test("splits the model on the first slash and returns the raw result", async () => {
    const out = await createNativeClassify({ model: "openrouter/a/b", timeoutMs: 5 })(req);
    expect(out.status).toBe("answered");
    expect(modelCalls).toEqual([["openrouter", "a/b"]]);
    expect(created[0]?.clientApp).toEqual({ name: "nax" });
    expect(requests[0]?.state).toEqual({ x: 1 });
    expect(requests[0]?.questions).toBe(QUESTIONS);
  });
  test("initialises once across calls", async () => {
    const fn = createNativeClassify({ model: "p/m", timeoutMs: 5 });
    await fn(req);
    await fn(req);
    expect(created).toHaveLength(1);
    expect(modelCalls).toHaveLength(1);
  });
  test("model rejection is unknown_model; a malformed ref never creates", async () => {
    modelError = true;
    expect(await createNativeClassify({ model: "p/m", timeoutMs: 5 })(req)).toEqual({
      status: "unavailable",
      error: "unknown_model",
    });
    created = [];
    expect(await createNativeClassify({ model: "nomodel", timeoutMs: 5 })(req)).toEqual({
      status: "unavailable",
      error: "unknown_model",
    });
    expect(created).toHaveLength(0);
  });
  test("createClassifier throwing is provider", async () => {
    createError = true;
    expect(await createNativeClassify({ model: "p/m", timeoutMs: 5 })(req)).toEqual({
      status: "unavailable",
      error: "provider",
    });
  });
  test("passes aborted and error through; a throwing classify becomes error", async () => {
    result = { status: "aborted" };
    expect((await createNativeClassify({ model: "p/m", timeoutMs: 5 })(req)).status).toBe("aborted");
    result = new Error("boom");
    expect((await createNativeClassify({ model: "p/m", timeoutMs: 5 })(req)).status).toBe("error");
  });
});
