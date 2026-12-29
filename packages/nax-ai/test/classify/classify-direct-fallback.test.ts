import { afterEach, describe, expect, it, vi } from "vitest";
import { createClassifier, type PiClassify } from "../../src/classify/pi-classifier.ts";
import type { ClassifyQuestion, ClassifyRequest } from "../../src/classify/types.ts";
import { createClient } from "../../src/client.ts";
import { createMemoryCredentialStore } from "../../src/credentials/memory-store.ts";
import { createGatewayOutage, type DirectFallback } from "../../src/protocols/direct-fallback.ts";
import type { GatewayOptions } from "../../src/protocols/gateway.ts";
import { defaultProtocols } from "../../src/protocols/pi-protocols.ts";
import { defaultProviders } from "../../src/providers/pi-catalog.ts";
import type { CredentialStore } from "../../src/types.ts";

const GW = "http://127.0.0.1:8060";
const KEY = "gateway-secret";
const PROVIDER_KEY = "provider-secret";
const PROVIDER_URL = "https://openrouter.ai/api/v1/chat/completions";
const Q: ClassifyQuestion = { type: "bool", instructions: "Is it safe?", criteria: { true: "yes", false: "no" } };
const request: ClassifyRequest = { state: { command: "ls" }, questions: { q: Q } };
const reply = {
  api: "typesafe-system-one",
  provider: "openrouter",
  model: "typesafe/jev-1.14",
  answers: { q: { type: "bool" as const, probability: 0.8 } },
  timestamp: 0,
  stopReason: "stop" as const,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function setup(
  options: {
    fallback?: DirectFallback;
    key?: () => Promise<string | undefined>;
    providerKey?: string;
    answer?: (url: string) => Response;
  } = {},
) {
  const seen: { url: string; authorization: string | null; headers: Headers }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    seen.push({ url, authorization: headers.get("authorization"), headers });
    if (options.answer) return options.answer(url);
    if (url.startsWith(GW)) throw Object.assign(new TypeError("refused"), { code: "ECONNREFUSED" });
    return new Response("provider response", { status: 200 });
  });
  const credentials = createMemoryCredentialStore({
    openrouter: { kind: "api-key", key: options.providerKey ?? PROVIDER_KEY },
  });
  const gateway: GatewayOptions = {
    url: GW,
    key: options.key ?? (async () => KEY),
    ...(options.fallback ? { directFallback: options.fallback } : {}),
  };
  const classifier = createClassifier({ credentials, gateway });
  return { seen, classifier };
}

function fallback(outage = createGatewayOutage()): DirectFallback {
  return { outage };
}

// Calls the actual fetch supplied to pi, retaining pi's classifier result mapping.
function fetchClassify(): PiClassify {
  return async (_model, _context, options) => {
    const fetcher = options.fetch ?? globalThis.fetch;
    const response = await fetcher(PROVIDER_URL, { headers: { authorization: `Bearer ${options.apiKey ?? ""}` } });
    if (!response.ok) throw new Error(await response.text());
    return reply;
  };
}

// A pi release may carry its key in any header; this one sends the headers a test names.
function headerClassify(headersFor: (key: string) => Record<string, string>): PiClassify {
  return async (_model, _context, options) => {
    const fetcher = options.fetch ?? globalThis.fetch;
    const response = await fetcher(PROVIDER_URL, { headers: headersFor(options.apiKey ?? "") });
    if (!response.ok) throw new Error(await response.text());
    return reply;
  };
}

const MODEL = await createClassifier().model("openrouter", "typesafe/jev-1.14");

describe("classify direct gateway fallback", () => {
  it("AC-1 tries gateway then provider with stored key and answers", async () => {
    const { classifier, seen } = setup({ fallback: fallback() });
    const result = await createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
      },
      fetchClassify(),
    ).classify(MODEL, request);
    expect(result.status).toBe("answered");
    expect(seen.map((x) => x.url)).toEqual([`${GW}/p/openrouter/api/v1/chat/completions`, PROVIDER_URL]);
    expect(seen[1]?.authorization).toBe(`Bearer ${PROVIDER_KEY}`);
    void classifier;
  });

  it("AC-2 sends direct immediately during a shared outage", async () => {
    const outage = createGatewayOutage();
    outage.unreachable("openrouter");
    const { classifier, seen } = setup({ fallback: fallback(outage) });
    // Rebuild with the fetch seam while retaining the same outage.
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback(outage) },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
      },
      fetchClassify(),
    );
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("answered");
    expect(seen.map((x) => x.url)).toEqual([PROVIDER_URL]);
    void classifier;
  });

  it("AC-3 shares a classify connect failure with a following complete", async () => {
    const outage = createGatewayOutage();
    const { seen } = setup({ fallback: fallback(outage) });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback(outage) },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
      },
      fetchClassify(),
    );
    await c.classify(MODEL, request);
    const providers = await defaultProviders();
    const client = createClient({
      providers,
      protocols: defaultProtocols({
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
        gateway: { url: GW, key: async () => KEY, directFallback: fallback(outage) },
      }),
    });
    const chatModel = await client.model("openrouter", "openai/gpt-4o-mini");
    try {
      await client.complete(chatModel, { messages: [{ role: "user", content: "hi" }] });
    } catch {
      /* fixture is intentionally not a chat stream */
    }
    expect(seen.filter((x) => x.url.startsWith(GW))).toHaveLength(1);
    expect(seen.at(-1)?.url).toBe(PROVIDER_URL);
  });

  it("AC-4 refuses a provider key identical to the gateway key", async () => {
    const { seen } = setup({ fallback: fallback(), providerKey: KEY });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: KEY } }),
      },
      fetchClassify(),
    );
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("error");
    expect(result.status === "error" && result.message).toContain("gateway could not be reached");
    expect(seen.filter((x) => x.url === PROVIDER_URL)).toHaveLength(0);
  });

  it("AC-5 treats a gateway 429 as final", async () => {
    const { seen } = setup({ fallback: fallback(), answer: () => new Response("limited", { status: 429 }) });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
      },
      fetchClassify(),
    );
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("error");
    expect(seen).toHaveLength(1);
  });

  it("AC-6 includes the direct provider failure message", async () => {
    const { seen } = setup({
      fallback: fallback(),
      answer: (url) => {
        if (url.startsWith(GW)) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
        return new Response("bad key", { status: 401 });
      },
    });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
      },
      fetchClassify(),
    );
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("error");
    expect(result.status === "error" && result.message).toContain("gateway could not be reached");
    expect(result.status === "error" && result.message).toContain("bad key");
    expect(seen).toHaveLength(2);
  });

  it("AC-7 reads the gateway key even during outage", async () => {
    const outage = createGatewayOutage();
    outage.unreachable("openrouter");
    const { seen } = setup({ fallback: fallback(outage), key: async () => undefined });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => undefined, directFallback: fallback(outage) },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
      },
      fetchClassify(),
    );
    expect((await c.classify(MODEL, request)).status).toBe("error");
    expect(seen).toHaveLength(0);
  });

  it("AC-8 preserves caller abort after connect failure", async () => {
    const controller = new AbortController();
    const { seen } = setup({
      fallback: fallback(),
      answer: () => {
        controller.abort();
        throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      },
    });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
      },
      fetchClassify(),
    );
    expect(await c.classify(MODEL, { ...request, signal: controller.signal })).toEqual({ status: "aborted" });
    expect(seen).toHaveLength(1);
  });

  it("uses the ambient provider key for direct fallback when the store has no key", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "ambient-provider-key");
    const { seen } = setup({ fallback: fallback(), providerKey: "" });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
        credentials: createMemoryCredentialStore(),
      },
      fetchClassify(),
    );
    await c.classify(MODEL, request);
    expect(seen[1]?.authorization).toBe("Bearer ambient-provider-key");
  });

  it("does not send a direct request or gateway key when no provider credential exists", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    const { seen } = setup({ fallback: fallback(), providerKey: "" });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
        credentials: createMemoryCredentialStore(),
      },
      fetchClassify(),
    );
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("error");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toContain(GW);
    expect(seen[0]?.authorization).toBe(`Bearer ${KEY}`);
  });

  it("adds gateway-unreachable context when active-outage direct fallback has no credential", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    const outage = createGatewayOutage();
    outage.unreachable("openrouter");
    const { seen } = setup({ fallback: fallback(outage), providerKey: "" });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback(outage) },
        credentials: createMemoryCredentialStore(),
      },
      fetchClassify(),
    );
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("error");
    expect(result.status === "error" && result.message).toContain("gateway could not be reached");
    expect(seen).toHaveLength(0);
  });

  it("AC-9 does not fall back unless opted in", async () => {
    const { seen } = setup();
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
      },
      fetchClassify(),
    );
    expect((await c.classify(MODEL, request)).status).toBe("error");
    expect(seen).toHaveLength(1);
  });

  it("B1 sends no header copied from the credential's scoped environment", async () => {
    const { seen } = setup({ fallback: fallback() });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
        credentials: createMemoryCredentialStore({
          openrouter: {
            kind: "api-key",
            key: PROVIDER_KEY,
            env: { UNRELATED_SECRET: "leak-me", OPENROUTER_API_KEY: "also-not-a-header" },
          },
        }),
      },
      fetchClassify(),
    );
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("answered");
    const providerCall = seen.find((call) => call.url === PROVIDER_URL);
    expect(providerCall?.authorization).toBe(`Bearer ${PROVIDER_KEY}`);
    expect(providerCall?.headers.has("unrelated_secret")).toBe(false);
    for (const [, value] of providerCall?.headers ?? []) {
      expect(value).not.toContain("leak-me");
      expect(value).not.toContain("also-not-a-header");
    }
  });

  it("B3 tries the gateway before touching a throwing provider credential store", async () => {
    const { seen } = setup({ fallback: fallback(), answer: () => new Response("gateway ok", { status: 200 }) });
    const base = createMemoryCredentialStore();
    const credentials: CredentialStore = {
      read: async () => {
        throw new Error("store unavailable");
      },
      modify: (provider, fn) => base.modify(provider, fn),
      delete: (provider) => base.delete(provider),
    };
    const c = createClassifier(
      { gateway: { url: GW, key: async () => KEY, directFallback: fallback() }, credentials },
      fetchClassify(),
    );
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("answered");
    expect(seen.map((call) => call.url)).toEqual([`${GW}/p/openrouter/api/v1/chat/completions`]);
  });

  it("B3 lets a healthy gateway answer even when the provider key is the gateway key", async () => {
    const { seen } = setup({ fallback: fallback(), answer: () => new Response("gateway ok", { status: 200 }) });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: KEY } }),
      },
      fetchClassify(),
    );
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("answered");
    expect(seen.map((call) => call.url)).toEqual([`${GW}/p/openrouter/api/v1/chat/completions`]);
  });

  it("B4 adds gateway context when a direct response fails validation after a 200", async () => {
    const { seen } = setup({
      fallback: fallback(),
      answer: (url) => {
        if (url.startsWith(GW)) throw Object.assign(new TypeError("refused"), { code: "ECONNREFUSED" });
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    // No stubbed pi classify: this runs the real classifier transport, whose
    // parsing failure happens after the provider answered, outside the wrapper.
    const c = createClassifier({
      gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
      credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
    });
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("error");
    expect(result.status === "error" && result.message).toContain("gateway could not be reached");
    expect(result.status === "error" && result.message).toContain("System One API returned an unexpected response");
    expect(seen).toHaveLength(2);
    expect(seen[0]?.url).toContain(GW);
    expect(seen[1]?.url).toBe("https://openrouter.ai/api/v1/systemone");
  });

  it.each(["x-api-key", "api-key", "x-goog-api-key", "cf-aig-authorization", "proxy-authorization", "cookie"])(
    "keeps a gateway key pi placed in %s away from the provider",
    async (name) => {
      const { seen } = setup({ fallback: fallback() });
      const c = createClassifier(
        {
          gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
          credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
        },
        headerClassify((key) => ({ [name]: key, "x-kept": "yes" })),
      );
      expect((await c.classify(MODEL, request)).status).toBe("answered");
      expect(seen[1]?.url).toBe(PROVIDER_URL);
      expect(seen[1]?.headers.get(name)).toBeNull();
      expect(seen[1]?.authorization).toBe(`Bearer ${PROVIDER_KEY}`);
      expect(seen[1]?.headers.get("x-kept")).toBe("yes");
    },
  );

  it("refuses the direct request when an unlisted header carries the gateway key", async () => {
    const { seen } = setup({ fallback: fallback() });
    const c = createClassifier(
      {
        gateway: { url: GW, key: async () => KEY, directFallback: fallback() },
        credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: PROVIDER_KEY } }),
      },
      headerClassify((key) => ({ "x-vendor-token": `Token ${key}` })),
    );
    const result = await c.classify(MODEL, request);
    expect(result.status).toBe("error");
    expect(result.status === "error" && result.message).toContain("x-vendor-token");
    expect(result.status === "error" && result.message).not.toContain(KEY);
    expect(seen.map((call) => call.url)).toEqual([`${GW}/p/openrouter/api/v1/chat/completions`]);
  });
});
