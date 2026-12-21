import { describe, expect, test } from "bun:test";
import { makeStory } from "@test/helpers";
import { _storyClassifierDeps, createStoryClassify } from "@/routing/classifier/client";
import { STORY_QUESTIONS } from "@/routing/classifier/questions";

type Result = { status: string; answers?: Record<string, unknown>; usage?: Record<string, number> };

function install(opts: { result: Result; unavailable?: "unknown_model" | "provider" }) {
  const calls: { create: number; models: string[]; requests: Array<Record<string, unknown>> } = {
    create: 0,
    models: [],
    requests: [],
  };
  const orig = { ..._storyClassifierDeps };
  _storyClassifierDeps.createClassify = (o) => {
    calls.create++;
    calls.models.push(o.model);
    return async (req) => {
      calls.requests.push({ ...req });
      if (opts.unavailable) return { status: "unavailable", error: opts.unavailable };
      // Result is a loose fixture shape; Object.assign on `any` avoids a cast.
      return Object.assign(Object.create(null), opts.result);
    };
  };
  return { calls, restore: () => Object.assign(_storyClassifierDeps, orig) };
}

/** Per-model fakes: each model name maps to the result its classifier returns ("throw" = createClassify throws). */
type Fake = Result | { unavailable: "unknown_model" | "provider" } | "throw";
function installByModel(results: Record<string, Fake>) {
  const created: string[] = [];
  const called: string[] = [];
  const orig = { ..._storyClassifierDeps };
  _storyClassifierDeps.createClassify = (o) => {
    const r = results[o.model];
    if (r === undefined) throw new Error(`no fake for ${o.model}`);
    if (r === "throw") throw new Error("init failed");
    created.push(o.model);
    return async () => {
      called.push(o.model);
      if ("unavailable" in r) return { status: "unavailable", error: r.unavailable };
      return Object.assign(Object.create(null), r);
    };
  };
  return { created, called, restore: () => Object.assign(_storyClassifierDeps, orig) };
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
    const h = install({ result: { status: "answered", answers: full } });
    const out = await createStoryClassify({ model: "openrouter/a/b", timeoutMs: 1000 })(story);
    h.restore();
    expect(out).toMatchObject({
      status: "answered",
      confidence: 0.7,
      answers: { difficulty: 2, config_or_rename: 0.1, convention_heavy: 0.5 },
    });
    expect(h.calls.models).toEqual(["openrouter/a/b"]);
  });
  test("undefined model is no-model and never creates", async () => {
    const h = install({ result: { status: "answered", answers: full } });
    const out = await createStoryClassify({ timeoutMs: 1000 })(story);
    h.restore();
    expect(out).toMatchObject({ status: "unavailable", error: "no-model" });
    expect(h.calls.create).toBe(0);
  });
  test("model rejection is unknown_model", async () => {
    const h = install({ result: { status: "answered" }, unavailable: "unknown_model" });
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
    const h = install({ result: { status: "answered", answers: noDiff } });
    const a = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
    h.restore();
    expect(a).toMatchObject({ error: "malformed" });
    const h2 = install({ result: { status: "answered", answers: { ...full, difficulty: bool(0.5) } } });
    const b = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
    h2.restore();
    expect(b).toMatchObject({ error: "malformed" });
  });
  test("an unknown status is malformed", async () => {
    const h = install({ result: { status: "ok", answers: full } });
    const out = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
    h.restore();
    expect(out).toMatchObject({ status: "unavailable", error: "malformed" });
  });
  test("a missing bool answer defaults to 0", async () => {
    const { security_critical: _s, ...rest } = full;
    const h = install({ result: { status: "answered", answers: rest } });
    const out = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
    h.restore();
    expect(out).toMatchObject({ status: "answered", answers: { security_critical: 0, difficulty: 2 } });
  });
  test("creates the classifier once and sends state and questions", async () => {
    const h = install({ result: { status: "answered", answers: full } });
    const fn = createStoryClassify({ model: "p/m", timeoutMs: 1 });
    await fn(story);
    await fn(story);
    h.restore();
    expect(h.calls.create).toBe(1);
    expect(h.calls.requests[0]).toMatchObject({ state: { story: { title: "t", description: "d" } } });
    expect(h.calls.requests[0]?.questions).toBe(STORY_QUESTIONS);
  });

  describe("token usage", () => {
    const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5 };

    test("an answered result carries the reported usage", async () => {
      const h = install({ result: { status: "answered", answers: full, usage } });
      const out = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
      h.restore();
      expect(out).toMatchObject({ status: "answered", usage });
    });

    test("no reported usage means no usage field", async () => {
      const h = install({ result: { status: "answered", answers: full } });
      const out = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
      h.restore();
      expect(out).not.toHaveProperty("usage");
    });

    test("usage of a malformed first attempt is added to the answering model's usage", async () => {
      const h = installByModel({
        "p/one": { status: "answered", answers: {}, usage },
        "p/two": { status: "answered", answers: full, usage: { inputTokens: 50, outputTokens: 2 } },
      });
      const out = await createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 })(story);
      h.restore();
      expect(out).toMatchObject({
        status: "answered",
        model: "p/two",
        usage: { inputTokens: 150, outputTokens: 12, cacheReadTokens: 5 },
      });
    });

    test("an unavailable result still carries the usage of a malformed attempt", async () => {
      const h = install({ result: { status: "answered", answers: {}, usage } });
      const out = await createStoryClassify({ model: "p/m", timeoutMs: 1 })(story);
      h.restore();
      expect(out).toMatchObject({ status: "unavailable", error: "malformed", usage });
    });
  });

  describe("model fallback list", () => {
    test("the first model that answers wins and records which model answered", async () => {
      const h = installByModel({
        "p/one": { status: "answered", answers: full },
        "p/two": { status: "answered", answers: full },
      });
      const out = await createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 })(story);
      h.restore();
      expect(out).toMatchObject({ status: "answered", model: "p/one" });
      expect(h.created).toEqual(["p/one"]);
    });

    test("an unavailable model falls through to the next", async () => {
      const h = installByModel({
        "p/one": { unavailable: "provider" },
        "p/two": { status: "answered", answers: full },
      });
      const out = await createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 })(story);
      h.restore();
      expect(out).toMatchObject({ status: "answered", model: "p/two" });
    });

    test("a timeout, an error or a malformed answer also falls through", async () => {
      for (const first of [{ status: "aborted" }, { status: "error" }, { status: "answered", answers: {} }]) {
        const h = installByModel({ "p/one": first, "p/two": { status: "answered", answers: full } });
        const out = await createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 })(story);
        h.restore();
        expect(out).toMatchObject({ status: "answered", model: "p/two" });
      }
    });

    test("when every model is unavailable the primary model's error is reported, with every failure", async () => {
      const h = installByModel({ "p/one": { unavailable: "unknown_model" }, "p/two": { status: "aborted" } });
      const out = await createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 })(story);
      h.restore();
      expect(out).toMatchObject({
        status: "unavailable",
        error: "unknown_model",
        failed: [
          { model: "p/one", error: "unknown_model" },
          { model: "p/two", error: "timeout" },
        ],
      });
    });

    test("an answer from a fallback lists the models that failed before it", async () => {
      const h = installByModel({
        "p/one": { unavailable: "provider" },
        "p/two": { status: "answered", answers: full },
      });
      const out = await createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 })(story);
      h.restore();
      expect(out).toMatchObject({
        status: "answered",
        model: "p/two",
        failed: [{ model: "p/one", error: "provider" }],
      });
    });

    test("a low-confidence answer does not fall through", async () => {
      const low = { ...full, difficulty: score(2.0, 0.1) };
      const h = installByModel({
        "p/one": { status: "answered", answers: low },
        "p/two": { status: "answered", answers: full },
      });
      const out = await createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 })(story);
      h.restore();
      expect(out).toMatchObject({ status: "answered", model: "p/one", confidence: 0.1 });
      expect(h.called).toEqual(["p/one"]);
    });

    test("each model's classifier is created once across stories", async () => {
      const h = installByModel({
        "p/one": { unavailable: "provider" },
        "p/two": { status: "answered", answers: full },
      });
      const fn = createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 });
      await fn(story);
      await fn(story);
      h.restore();
      expect(h.created).toEqual(["p/one", "p/two"]);
    });

    test("a classifier that cannot be created counts as a provider failure and falls through", async () => {
      const h = installByModel({ "p/one": "throw", "p/two": { status: "answered", answers: full } });
      const out = await createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 })(story);
      h.restore();
      expect(out).toMatchObject({
        status: "answered",
        model: "p/two",
        failed: [{ model: "p/one", error: "provider" }],
      });
    });

    test("a model that timed out or is unknown is skipped for later stories", async () => {
      for (const first of [{ status: "aborted" }, { unavailable: "unknown_model" }] as const) {
        const h = installByModel({ "p/one": first, "p/two": { status: "answered", answers: full } });
        const fn = createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 });
        await fn(story);
        const second = await fn(story);
        h.restore();
        expect(h.called).toEqual(["p/one", "p/two", "p/two"]);
        expect(second).toMatchObject({ status: "answered", model: "p/two" });
      }
    });

    test("a provider or malformed failure is not skipped for later stories", async () => {
      const h = installByModel({
        "p/one": { unavailable: "provider" },
        "p/two": { status: "answered", answers: full },
      });
      const fn = createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 });
      await fn(story);
      await fn(story);
      h.restore();
      expect(h.called).toEqual(["p/one", "p/two", "p/one", "p/two"]);
    });

    test("when every model is skipped, all are tried again", async () => {
      const h = installByModel({ "p/one": { status: "aborted" }, "p/two": { status: "aborted" } });
      const fn = createStoryClassify({ model: ["p/one", "p/two"], timeoutMs: 1 });
      await fn(story);
      await fn(story);
      h.restore();
      expect(h.called).toEqual(["p/one", "p/two", "p/one", "p/two"]);
    });

    test("a single model string still answers with that model recorded", async () => {
      const h = installByModel({ "p/one": { status: "answered", answers: full } });
      const out = await createStoryClassify({ model: "p/one", timeoutMs: 1 })(story);
      h.restore();
      expect(out).toMatchObject({ status: "answered", model: "p/one" });
    });
  });
});
