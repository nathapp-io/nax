import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../../src/client.ts";
import { createMemoryCredentialStore } from "../../src/credentials/memory-store.ts";
import type { GatewayOptions } from "../../src/protocols/gateway.ts";
import { defaultProtocols } from "../../src/protocols/pi-protocols.ts";
import { defaultProviders } from "../../src/providers/pi-catalog.ts";
import type { CredentialStore } from "../../src/types.ts";

const GW = "https://gateway.example";
const KEY = "gateway-secret";
const token = `header.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "placeholder-account" } }))}.signature`;
const oauth = (expires: number) => ({ kind: "oauth" as const, access: token, refresh: "refresh", expires });
afterEach(() => vi.unstubAllGlobals());

async function request(
  gateway: GatewayOptions,
  credentials: CredentialStore = createMemoryCredentialStore(),
  options: {
    readonly transport?: "auto" | "sse";
    readonly sessionId?: string;
    readonly systemPrompt?: string;
    readonly tools?: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[];
    readonly response?: Response;
  } = {},
) {
  const seen: Request[] = [];
  vi.stubGlobal("fetch", async (input: Request | URL | string, init?: RequestInit) => {
    seen.push(input instanceof Request ? input : new Request(input, init));
    return options.response ?? new Response("unauthorized", { status: 401 });
  });
  const providers = await defaultProviders();
  const client = createClient({
    providers,
    protocols: defaultProtocols({
      gateway,
      credentials,
      ...(options.transport ? { transport: options.transport } : {}),
    }),
    transportRetries: 0,
  });
  const codex = providers.find((provider) => provider.id === "openai-codex");
  const model = await client.model("openai-codex", codex?.models[0]?.id ?? "missing");
  let completion: unknown;
  try {
    completion = await client.complete(model, {
      ...(options.systemPrompt ? { system: options.systemPrompt } : {}),
      messages: [{ role: "user", content: "hello" }],
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.tools ? { tools: options.tools } : {}),
    });
  } catch (error) {
    completion = error;
  }
  return { seen, completion };
}

function directCredentials() {
  return createMemoryCredentialStore({ "openai-codex": oauth(Date.now() + 3_600_000) });
}

function sseResponse(text: string) {
  const frame = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  const frames = [
    frame("response.output_item.added", {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", content: [] },
    }),
    frame("response.content_part.added", {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    }),
    frame("response.output_text.delta", {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      delta: text,
    }),
    frame("response.output_text.done", { type: "response.output_text.done", output_index: 0, content_index: 0, text }),
    frame("response.completed", {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      },
    }),
  ].join("");
  return new Response(frames, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("routed Codex gateway requests", () => {
  it("routes Codex when the gateway has no providers list", async () => {
    const { seen } = await request({ url: GW, key: async () => KEY });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${GW}/p/openai-codex/backend-api/codex/responses`);
    expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("AC-2/3/4/5 sends an empty-store request once with the gateway key only", async () => {
    const { seen } = await request({ url: GW, providers: ["openai-codex"], key: async () => KEY });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${GW}/p/openai-codex/backend-api/codex/responses`);
    expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.headers.has("chatgpt-account-id")).toBe(false);
  });

  it("AC-6 does not read or modify an expired local credential", async () => {
    const store = createMemoryCredentialStore({ "openai-codex": oauth(1) });
    const read = vi.spyOn(store, "read");
    const modify = vi.spyOn(store, "modify");
    const { seen } = await request({ url: GW, providers: ["openai-codex"], key: async () => KEY }, store);
    expect(seen).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
    expect(modify).not.toHaveBeenCalled();
  });

  it("AC-7 sends the same normalized prompt, message and tool body as direct Codex", async () => {
    const tools = [{ name: "lookup", description: "Find a value", inputSchema: { type: "object", properties: {} } }];
    const args = { systemPrompt: "system", tools };
    const routed = await request({ url: GW, providers: ["openai-codex"], key: async () => KEY }, undefined, args);
    const direct = await request({ url: GW, key: async () => KEY }, directCredentials(), args);
    const routedRequest = routed.seen[0];
    const directRequest = direct.seen[0];
    if (routedRequest === undefined || directRequest === undefined) throw new Error("expected both Codex requests");
    const routedBody = new Uint8Array(await routedRequest.clone().arrayBuffer());
    const directBody = new Uint8Array(await directRequest.clone().arrayBuffer());
    expect(routedBody).toEqual(directBody);
    const decodedBody =
      routedRequest.headers.get("content-encoding") === "zstd"
        ? zstdDecompressSync(routedBody).toString("utf8")
        : new TextDecoder().decode(routedBody);
    expect(JSON.parse(decodedBody)).toMatchObject({
      input: expect.arrayContaining([{ role: "developer", content: args.systemPrompt }]),
    });
  });

  it("AC-8 preserves session-related request headers compared with direct Codex", async () => {
    const args = { sessionId: "session-42" };
    const routed = await request({ url: GW, providers: ["openai-codex"], key: async () => KEY }, undefined, args);
    const direct = await request({ url: GW, key: async () => KEY }, directCredentials(), args);
    const stripAuth = (headers: Headers) => {
      headers.delete("authorization");
      headers.delete("chatgpt-account-id");
      return [...headers.entries()].sort();
    };
    expect(stripAuth(new Headers(routed.seen[0]?.headers))).toEqual(stripAuth(new Headers(direct.seen[0]?.headers)));
  });

  it("AC-9 forces fetch/SSE with auto transport and does not open WebSocket", async () => {
    const WebSocketStub = vi.fn();
    vi.stubGlobal("WebSocket", WebSocketStub);
    const { seen } = await request({ url: GW, providers: ["openai-codex"], key: async () => KEY }, undefined, {
      transport: "auto",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url.startsWith(`${GW}/p/openai-codex/`)).toBe(true);
    expect(WebSocketStub).not.toHaveBeenCalled();
  });

  it("AC-10 returns text from a successful Codex SSE response", async () => {
    const { completion } = await request({ url: GW, providers: ["openai-codex"], key: async () => KEY }, undefined, {
      response: sseResponse("gateway reply"),
    });
    expect(completion).toMatchObject({ text: "gateway reply" });
  });

  it("AC-11 fails with auth kind before fetch when the gateway key is missing", async () => {
    const { seen, completion } = await request(
      { url: GW, providers: ["openai-codex"], key: async () => undefined },
      directCredentials(),
    );
    expect(seen).toHaveLength(0);
    expect(completion).toMatchObject({ protocolError: { kind: "auth" } });
  });

  it("AC-12 classifies a routed 401 as auth after exactly one gateway request", async () => {
    const { seen, completion } = await request(
      { url: GW, providers: ["openai-codex"], key: async () => KEY },
      directCredentials(),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${GW}/p/openai-codex/backend-api/codex/responses`);
    expect(completion).toMatchObject({ protocolError: { kind: "auth" } });
  });

  it("AC-16 does not route Codex when providers does not list it", async () => {
    const { seen } = await request({ url: GW, providers: ["anthropic"], key: async () => KEY }, directCredentials());
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://chatgpt.com/backend-api/codex/responses");
  });
});
