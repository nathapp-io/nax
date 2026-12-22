import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createClassifier, type PiClassify } from "../../src/classify/pi-classifier.ts";
import type { ClassifyQuestion, ClassifyRequest } from "../../src/classify/types.ts";
import { createMemoryCredentialStore } from "../../src/credentials/memory-store.ts";
import { clientUserAgent } from "../../src/protocols/client-app.ts";

const Q: ClassifyQuestion = {
  type: "bool",
  instructions: "Is it safe?",
  criteria: { true: "yes", false: "no" },
};
const request: ClassifyRequest = { state: { command: "ls" }, questions: { q: Q } };

type Result = Awaited<ReturnType<PiClassify>>;
const base = {
  api: "typesafe-system-one",
  provider: "openrouter",
  model: "typesafe/jev-1.14",
  answers: {},
  timestamp: 0,
} as const;

function stub(result: Partial<Result> | Error) {
  const calls: Parameters<PiClassify>[] = [];
  const fn: PiClassify = async (m, c, o) => {
    calls.push([m, c, o]);
    if (result instanceof Error) throw result;
    return { ...base, stopReason: "stop", ...result } as Result;
  };
  return { fn, calls };
}

const MODEL = await createClassifier().model("openrouter", "typesafe/jev-1.14");

describe("classify with a stubbed pi-ai", () => {
  test("AC-1..5 answered result and recorded call", async () => {
    const s = stub({ answers: { q: { type: "bool", probability: 0.8 } } });
    const r = await createClassifier({}, s.fn).classify(MODEL, request);
    expect(r).toEqual({ status: "answered", answers: { q: { type: "bool", probability: 0.8 } } });
    const [m, c, o] = s.calls[0] ?? [];
    expect(c?.state).toEqual({ command: "ls" });
    expect(c?.questions).toEqual({ q: Q });
    expect(m?.id).toBe("typesafe/jev-1.14");
    expect(o?.maxRetries).toBe(0);
  });

  test("AC-6 usage is mapped", async () => {
    const usage = { input: 21, output: 0, cacheRead: 0, cacheWrite: 0 } as NonNullable<Result["usage"]>;
    const r = await createClassifier({}, stub({ usage }).fn).classify(MODEL, request);
    expect(r.status === "answered" && r.usage).toEqual({
      inputTokens: 21,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  test("AC-7 no usage property when absent", async () => {
    const r = await createClassifier({}, stub({}).fn).classify(MODEL, request);
    expect(r.status).toBe("answered");
    expect("usage" in r).toBe(false);
  });

  test("AC-8 error with message", async () => {
    const r = await createClassifier({}, stub({ stopReason: "error", errorMessage: "No API key" }).fn).classify(
      MODEL,
      request,
    );
    expect(r).toEqual({ status: "error", message: "No API key" });
  });

  test("AC-9 error without message", async () => {
    const r = await createClassifier({}, stub({ stopReason: "error" }).fn).classify(MODEL, request);
    expect(r).toEqual({ status: "error", message: "Classification failed." });
  });

  test("AC-10 aborted", async () => {
    const r = await createClassifier({}, stub({ stopReason: "aborted" }).fn).classify(MODEL, request);
    expect(r).toEqual({ status: "aborted" });
  });

  test("AC-11 a throwing pi-ai resolves to error", async () => {
    const r = await createClassifier({}, stub(new Error("boom")).fn).classify(MODEL, request);
    expect(r).toEqual({ status: "error", message: "boom" });
  });

  test("US-005 AC-16 a default classifier throw while the signal is aborted resolves to aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const r = await createClassifier({}, stub(new Error("boom")).fn).classify(MODEL, {
      ...request,
      signal: controller.signal,
    });
    expect(r).toEqual({ status: "aborted" });
  });

  test("US-005 AC-17 a default classifier throw while the signal is not aborted resolves to error", async () => {
    const signal = new AbortController().signal;
    const r = await createClassifier({}, stub(new Error("boom")).fn).classify(MODEL, { ...request, signal });
    expect(r).toEqual({ status: "error", message: "boom" });
  });

  test("AC-12 signal is forwarded", async () => {
    const s = stub({});
    const signal = new AbortController().signal;
    await createClassifier({}, s.fn).classify(MODEL, { ...request, signal });
    expect(s.calls[0]?.[2].signal).toBe(signal);
  });

  test("AC-13 images are mapped", async () => {
    const s = stub({});
    await createClassifier({}, s.fn).classify(MODEL, {
      ...request,
      images: [
        { data: "AAAA", mimeType: "image/png" },
        { data: "BBBB", mimeType: "image/jpeg" },
      ],
    });
    expect(s.calls[0]?.[1].images).toEqual([
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "image", data: "BBBB", mimeType: "image/jpeg" },
    ]);
  });

  test("AC-14 no images property when absent", async () => {
    const s = stub({});
    await createClassifier({}, s.fn).classify(MODEL, request);
    expect(s.calls[0] && "images" in s.calls[0][1]).toBe(false);
  });

  test("AC-15 identity carries the user agent", async () => {
    const s = stub({});
    const app = { name: "nax", version: "0.95.3" };
    await createClassifier({ clientApp: app }, s.fn).classify(MODEL, request);
    expect(s.calls[0]?.[2].identity).toEqual({ userAgent: { custom: clientUserAgent(app) } });
  });

  test("AC-16 no identity without clientApp", async () => {
    const s = stub({});
    await createClassifier({}, s.fn).classify(MODEL, request);
    expect(s.calls[0] && "identity" in s.calls[0][2]).toBe(false);
  });

  test("AC-23 unknown model resolves to error without calling pi-ai", async () => {
    const s = stub({});
    const r = await createClassifier({}, s.fn).classify({ ...MODEL, id: "no-such-model" }, request);
    expect(r).toEqual({
      status: "error",
      message: 'Unknown classifier model "no-such-model" for provider "openrouter".',
    });
    expect(s.calls).toHaveLength(0);
  });
});

describe("classify through pi-ai with intercepted fetch", () => {
  const realFetch = globalThis.fetch;
  const saved = process.env.OPENROUTER_API_KEY;
  let requests: Request[];
  beforeEach(() => {
    requests = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return new Response("boom", { status: 500 });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (saved === undefined) {
      Reflect.deleteProperty(process.env, "OPENROUTER_API_KEY");
    } else process.env.OPENROUTER_API_KEY = saved;
  });
  const keyed = () =>
    createClassifier({
      credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: "sk-test" } }),
      clientApp: { name: "nax" },
    });

  test("AC-17..20 one unretried request with auth and user agent", async () => {
    const r = await keyed().classify(MODEL, request);
    expect(r.status).toBe("error");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer sk-test");
    expect(requests[0]?.headers.get("user-agent")).toBe(clientUserAgent({ name: "nax" }));
  });

  test("AC-21 no credential means no request", async () => {
    Reflect.deleteProperty(process.env, "OPENROUTER_API_KEY");
    const r = await createClassifier({ credentials: createMemoryCredentialStore() }).classify(MODEL, request);
    expect(r.status).toBe("error");
    expect(r.status === "error" && r.message).not.toBe("classify is not implemented.");
    expect(r.status === "error" && r.message).toMatch(/not configured/i);
    expect(requests).toHaveLength(0);
  });

  test("AC-22 image to a text-only model sends nothing", async () => {
    const c = keyed();
    // A text-only classifier on the keyed provider, so the request is withheld
    // for the image alone. pi-ai 1.10.0 gave opencode/jev-1.13 image input.
    const text = await c.model("openrouter", "respan/span-01");
    expect(text.input).toEqual(["text"]);
    const r = await c.classify(text, { ...request, images: [{ data: "AAAA", mimeType: "image/png" }] });
    expect(r.status).toBe("error");
    expect(r.status === "error" && r.message).toMatch(/image/i);
    expect(requests).toHaveLength(0);
  });
});
