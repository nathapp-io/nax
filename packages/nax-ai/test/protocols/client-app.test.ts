/**
 * Naming the calling application to a provider that reports on it.
 *
 * Same split as the session id: the consumer owns the identity (nax decides it
 * is called "nax", and where it lives), and this package owns which vendor
 * spells that in which header. OpenRouter is the one that documents a pair —
 * `HTTP-Referer` for the app's URL, `X-Title` for its display name — and reads
 * them into the `app_id`, `origin` and `http_referer` fields of every
 * generation record. Nothing in pi-ai touches either header at any version, so
 * without this every request from every pi-ai consumer is indistinguishable on
 * a provider's dashboard: the only identifying header on the wire is pi-ai's
 * own `User-Agent`, which reads "pi (<platform> <release>; <arch>)" for all of
 * them.
 */
import type { AssistantMessageEvent, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clientUserAgent, vendorAppHeaders } from "../../src/protocols/client-app.ts";
import { createPiDeps } from "../../src/protocols/pi-client.ts";

async function* emptyStream(): AsyncGenerator<AssistantMessageEvent> {}

describe("vendorAppHeaders", () => {
  it("spells both fields for openrouter, which reports on them per generation", () => {
    expect(vendorAppHeaders("openrouter", { name: "nax", url: "https://example.invalid/nax" })).toEqual({
      "HTTP-Referer": "https://example.invalid/nax",
      "X-Title": "nax",
    });
  });

  it("sends only the field the caller supplied", () => {
    expect(vendorAppHeaders("openrouter", { name: "nax" })).toEqual({ "X-Title": "nax" });
    expect(vendorAppHeaders("openrouter", { url: "https://example.invalid/nax" })).toEqual({
      "HTTP-Referer": "https://example.invalid/nax",
    });
  });

  it.each(["openai", "anthropic", "deepseek", "opencode-go"])(
    "adds nothing for %s, which documents no such header",
    (provider) => {
      expect(vendorAppHeaders(provider, { name: "nax", url: "https://example.invalid/nax" })).toBeUndefined();
    },
  );

  it("adds nothing when the caller named no app", () => {
    expect(vendorAppHeaders("openrouter", undefined)).toBeUndefined();
  });

  it("treats empty strings as absent, so a blank value never reaches the wire", () => {
    expect(vendorAppHeaders("openrouter", { name: "", url: "" })).toBeUndefined();
  });

  it.each(["constructor", "__proto__", "toString"])("does not resolve %s off the prototype", (provider) => {
    // Same trap vendorSessionHeaders guards: indexing an object literal with
    // one of these names yields a function, and its body would become a header.
    expect(vendorAppHeaders(provider, { name: "nax" })).toBeUndefined();
  });
});

describe("createPiDeps app wiring", () => {
  async function headersFor(
    clientApp: { name?: string; url?: string } | undefined,
    provider: string,
    model: string,
    requestHeaders?: Readonly<Record<string, string>>,
  ): Promise<SimpleStreamOptions["headers"]> {
    let seen: SimpleStreamOptions | undefined;
    const deps = createPiDeps({ ...(clientApp !== undefined ? { clientApp } : {}) }, (_m, _c, options) => {
      seen = options;
      return emptyStream();
    });
    const resolved = await deps.resolveModel(model, provider);
    for await (const _ of deps.stream(
      resolved,
      { messages: [] },
      { ...(requestHeaders !== undefined ? { headers: requestHeaders } : {}) },
      () => {},
    )) {
      // drain
    }
    return seen?.headers;
  }

  it("puts both headers on an openrouter request", async () => {
    const headers = await headersFor({ name: "nax", url: "https://example.invalid/nax" }, "openrouter", "z-ai/glm-5.3");
    expect(headers).toMatchObject({ "HTTP-Referer": "https://example.invalid/nax", "X-Title": "nax" });
  });

  it("leaves a provider that documents no such header alone", async () => {
    const headers = await headersFor(
      { name: "nax", url: "https://example.invalid/nax" },
      "openai-codex",
      "gpt-6-astra",
    );
    expect(headers?.["X-Title"]).toBeUndefined();
    expect(headers?.["HTTP-Referer"]).toBeUndefined();
  });

  it("sends nothing extra when no app was named", async () => {
    const headers = await headersFor(undefined, "openrouter", "z-ai/glm-5.3");
    expect(headers?.["X-Title"]).toBeUndefined();
    expect(headers?.["HTTP-Referer"]).toBeUndefined();
  });

  it("lets an explicit request header override the vendor spelling", async () => {
    const headers = await headersFor({ name: "nax" }, "openrouter", "z-ai/glm-5.3", { "X-Title": "explicit" });
    expect(headers?.["X-Title"]).toBe("explicit");
  });

  it("rejects a spliceable app name where the header reaches the wire", async () => {
    await expect(headersFor({ name: "nax\r\nx-injected: 1" }, "openrouter", "z-ai/glm-5.3")).rejects.toThrow();
  });
});

/**
 * The `User-Agent` is the one identifying header every provider records, and
 * pi-ai fills it with its own name unless told otherwise: an opencode-go
 * dashboard showed nax traffic as "pi/1.5.0 (darwin; bun/1.4.5; arm64)". pi-ai
 * takes a replacement through `identity.userAgent`, so the name the consumer
 * already supplies for the vendor headers above is enough to build one.
 */
describe("clientUserAgent", () => {
  it("names the app and its version ahead of the platform detail", () => {
    const userAgent = clientUserAgent({ name: "nax", version: "0.95.3" });
    expect(userAgent).toMatch(/^nax\/0\.95\.3 \(.+\)$/);
    expect(userAgent).toContain(process.platform);
    expect(userAgent).toContain(process.arch);
  });

  it("leaves the version out when the caller supplied none", () => {
    expect(clientUserAgent({ name: "nax" })).toMatch(/^nax \(.+\)$/);
    expect(clientUserAgent({ name: "nax", version: "" })).toMatch(/^nax \(.+\)$/);
  });

  it.each([undefined, {}, { name: "" }, { url: "https://example.invalid/nax" }, { version: "1.0.0" }])(
    "returns undefined for %o, so pi-ai's own value stays in place",
    (app) => {
      expect(clientUserAgent(app)).toBeUndefined();
    },
  );
});

describe("createPiDeps user-agent wiring", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function optionsFor(clientApp: { name?: string; version?: string } | undefined) {
    let seen: SimpleStreamOptions | undefined;
    const deps = createPiDeps({ ...(clientApp !== undefined ? { clientApp } : {}) }, (_m, _c, options) => {
      seen = options;
      return emptyStream();
    });
    const resolved = await deps.resolveModel("kimi-k3", "opencode-go");
    for await (const _ of deps.stream(resolved, { messages: [] }, {}, () => {})) {
      // drain
    }
    return seen;
  }

  it("hands pi-ai the app's own user agent in place of its default", async () => {
    const seen = await optionsFor({ name: "nax", version: "0.95.3" });
    expect(seen?.identity).toEqual({ userAgent: { custom: clientUserAgent({ name: "nax", version: "0.95.3" }) } });
  });

  it("sets no identity when no app was named", async () => {
    expect((await optionsFor(undefined))?.identity).toBeUndefined();
  });

  // The second name is legal as a header value in general, and would only fail
  // later, as a ByteString TypeError from inside a provider SDK.
  it.each(["nax\r\nx-injected: 1", "nax\u2014agent"])(
    "rejects the app name %j before it becomes a header",
    async (name) => {
      await expect(optionsFor({ name })).rejects.toThrow(/Invalid User-Agent/);
    },
  );

  // The wire, not the option: pi-ai's header tables are gated by flags that
  // live elsewhere, so only a captured request shows what a provider receives.
  // One model per wire format opencode-go serves: each builds its own client.
  it.each([
    ["openai-completions", "kimi-k3"],
    ["anthropic-messages", "minimax-m3"],
  ])("reaches the socket as the request's User-Agent on opencode-go over %s", async (api, modelId) => {
    let userAgent: string | null = null;
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      userAgent = new Headers(init?.headers).get("user-agent");
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const deps = createPiDeps({ clientApp: { name: "nax", version: "0.95.3" } }, undefined, {
      resolve: async () => ({ apiKey: "sk-test" }),
    });
    const resolved = await deps.resolveModel(modelId, "opencode-go");
    expect(resolved.api).toBe(api);
    for await (const _ of deps.stream(resolved, { messages: [] }, {}, () => {})) {
      // drain
    }
    expect(userAgent).toBe(clientUserAgent({ name: "nax", version: "0.95.3" }));
  });
});
