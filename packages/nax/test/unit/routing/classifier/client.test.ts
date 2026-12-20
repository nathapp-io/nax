import { describe, expect, test } from "bun:test";
import type { Classifier } from "@nathapp/nax-ai";
import { makeStory } from "@test/helpers";
import { _storyClassifierDeps, createStoryClassify } from "@/routing/classifier/client";
import { STORY_QUESTIONS } from "@/routing/classifier/questions";

type Result = { status: string; answers?: Record<string, unknown> };

function install(opts: { result: Result; modelError?: boolean }) {
  const calls = { create: 0, model: [] as string[], requests: [] as Array<Record<string, unknown>> };
  const orig = { ..._storyClassifierDeps };
  const fake = {
    model: async (provider: string, id: string) => {
      calls.model.push(`${provider}|${id}`);
      if (opts.modelError) throw new Error("nope");
      return { id };
    },
    classify: async (_m: unknown, req: Record<string, unknown>) => {
      calls.requests.push(req);
      return opts.result;
    },
  };
  _storyClassifierDeps.createClassifier = () => {
    calls.create++;
    return fake as unknown as Classifier;
  };
  _storyClassifierDeps.timeoutSignal = () => new AbortController().signal;
  return { calls, restore: () => Object.assign(_storyClassifierDeps, orig) };
}

const score = (s: number, c = 0.8) => ({ type: "score", score: s, confidence: c });
const bool = (p: number) => ({ type: "bool", probability: p });
const full = {
  difficulty: score(2.0, 0.7),
  config_or_rename: bool(0.1),
  new_subsystem: bool(0.2),
  security_critical: bool(0.3),
  novel_algorithm: bool(0.4),
  convention_heavy: bool(0.5),
};
const story = makeStory({ title: "t", description: "d" });

describe("createStoryClassify", () => {
  test("maps an answered result", async () => {
    const h = install({ result: { status: "ok", answers: full } });
    const out = await createStoryClassify({ model: "openrouter/a/b", timeoutMs: 1000 })(story);
    h.restore();
    expect(out).toMatchObject({
      status: "answered",
      confidence: 0.7,
      answers: { difficulty: 2, config_or_rename: 0.1, convention_heavy: 0.5 },
    });
    expect(h.calls.model).toEqual(["openrouter|a/b"]);
  });
  test("undefined model is no-model and never creates", async () => {
    const h = install({ result: { status: "ok", answers: full } });
    const out = await createStoryClassify({ timeoutMs: 1000 })(story);
    h.restore();
    expect(out).toMatchObject({ status: "unavailable", error: "no-model" });
    expect(h.calls.create).toBe(0);
  });
  test("model rejection is unknown_model", async () => {
    const h = install({ result: { status: "ok" }, modelError: true });
    const out = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
    h.restore();
    expect(out).toMatchObject({ status: "unavailable", error: "unknown_model" });
  });
  test("aborted is timeout, error is error", async () => {
    const h = install({ result: { status: "aborted" } });
    const t = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
    h.restore();
    expect(t).toMatchObject({ error: "timeout" });
    const h2 = install({ result: { status: "error" } });
    const e = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
    h2.restore();
    expect(e).toMatchObject({ error: "error" });
  });
  test("missing or non-score difficulty is malformed", async () => {
    const { difficulty: _d, ...noDiff } = full;
    const h = install({ result: { status: "ok", answers: noDiff } });
    const a = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
    h.restore();
    expect(a).toMatchObject({ error: "malformed" });
    const h2 = install({ result: { status: "ok", answers: { ...full, difficulty: bool(0.5) } } });
    const b = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
    h2.restore();
    expect(b).toMatchObject({ error: "malformed" });
  });
  test("a missing bool answer defaults to 0", async () => {
    const { security_critical: _s, ...rest } = full;
    const h = install({ result: { status: "ok", answers: rest } });
    const out = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
    h.restore();
    expect(out).toMatchObject({ status: "answered", answers: { security_critical: 0, difficulty: 2 } });
  });
  test("creates the classifier once and sends state and questions", async () => {
    const h = install({ result: { status: "ok", answers: full } });
    const fn = createStoryClassify({ model: "p/m", timeoutMs: 1 });
    await fn(story);
    await fn(story);
    h.restore();
    expect(h.calls.create).toBe(1);
    expect(h.calls.requests[0]).toMatchObject({ state: { story: { title: "t", description: "d" } } });
    expect(h.calls.requests[0]?.questions).toBe(STORY_QUESTIONS);
  });
});
