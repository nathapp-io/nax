import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  _clientDeps,
  _resetCredentialStore,
  _resetNativeClient,
  type BuildNativeClientOptions,
  buildNativeClient,
  type NativeGatewayOptions,
  naxCredentialStore,
  servedAuth,
} from "@nathapp/nax-agent/internal";
import { defaultProviders } from "@nathapp/nax-ai";
import { providersWithoutCredentials } from "#src/native/auth";
import { nativeComplete } from "#src/native/complete";
import { gatewayRouting, gatewayTagHeaders } from "#src/native/gateway";
import { NativeSessionAdapter } from "#src/native/session-adapter";
import { cleanupTempDir, makeTempDir, mockFetch } from "#test/helpers/index";

const GW = "http://127.0.0.1:8060";
const gateway: NativeGatewayOptions = { url: GW, providers: ["openai-codex"], tagHeader: "x-request-tag" };
const providers = await defaultProviders();
const codex = providers.find((provider) => provider.id === "openai-codex");
if (codex === undefined) throw new Error("bundled openai-codex provider is missing");
const codexModel = codex.models[0];
if (codexModel === undefined) throw new Error("bundled openai-codex model is missing");
const model = { provider: "openai-codex", model: `openai-codex/${codexModel.id}` };
const context = { catalogOverrides: [], sessionKey: "codex-gateway-test", gateway };
const realFetch = globalThis.fetch;
const realBuild = _clientDeps.build;
const envBackup = { ...process.env };
let dir: string;
let status = 200;
let requests: Array<{ url: string; headers: Headers }>;

beforeEach(() => {
  dir = makeTempDir("nax-codex-gateway-");
  process.env.NAX_GLOBAL_CONFIG_DIR = dir;
  delete process.env.NAX_GATEWAY_KEY;
  _resetCredentialStore();
  _resetNativeClient();
  _clientDeps.build = (overrides, options?: BuildNativeClientOptions) =>
    buildNativeClient(overrides, { ...options, transportRetries: 0 });
  status = 200;
  requests = [];
  globalThis.fetch = mockFetch(async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    requests.push({
      url: req?.url ?? String(input instanceof URL ? input.href : input),
      headers: new Headers(init?.headers ?? req?.headers),
    });
    if (status !== 200) return new Response("{}", { status, headers: { "content-type": "application/json" } });
    const completed = {
      type: "response.completed",
      response: {
        id: "codex-result",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    };
    return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...envBackup };
  _clientDeps.build = realBuild;
  _resetNativeClient();
  _resetCredentialStore();
  cleanupTempDir(dir);
});

async function storeKey(id: string, key: string): Promise<void> {
  await naxCredentialStore().modify(id, async () => ({ kind: "api-key", key }));
}

const expectedUrl = `${GW}/p/openai-codex/backend-api/codex/responses`;

describe("Codex gateway routing", () => {
  test("AC-1: listed Codex model uses the gateway credential", () => {
    expect(gatewayRouting(gateway, { provider: "openai-codex", protocol: "openai-codex-responses" })).toMatchObject({
      credentialId: "gateway",
    });
  });

  test("AC-2: listed Codex model receives a printable gateway tag header", () => {
    expect(
      gatewayTagHeaders(gateway, { provider: "openai-codex", protocol: "openai-codex-responses" }, "story-2"),
    ).toEqual({ headers: { "x-request-tag": "story-2" } });
  });

  test("AC-3: a successful nativeComplete stamps gateway auth rather than the Codex sign-in", async () => {
    await storeKey("gateway", "gateway-key");
    await storeKey("openai-codex", "codex-sign-in");
    const result = await nativeComplete("hi", { model }, context);
    expect(result.auth).toBeDefined();
    expect(result.auth).toEqual(servedAuth("gateway"));
  });

  test("AC-4: a 401 fail-auth message names the gateway credential", async () => {
    status = 401;
    await storeKey("gateway", "gateway-key");
    const result = await nativeComplete("hi", { model }, context);
    expect(result.adapterFailure?.outcome).toBe("fail-auth");
    expect(result.adapterFailure?.message).toContain("gateway");
  });

  test("AC-5: NativeSessionAdapter sends the Codex endpoint and request tag", async () => {
    status = 401;
    await storeKey("gateway", "gateway-key");
    const adapter = new NativeSessionAdapter([], { gateway });
    const handle = await adapter.openSession("codex-tag", {
      agentName: "native",
      workdir: dir,
      transcriptDir: dir,
      timeoutSeconds: 60,
      modelDef: { ...model },
      requestTag: "story-2",
      resolvedPermissions: { mode: "default", toolGrants: [], bashApproval: "gated" },
    });
    await adapter
      .sendTurn(handle, "hi", { interactionHandler: { onInteraction: async () => null } })
      .catch(() => undefined);
    expect(requests[0]?.url).toBe(expectedUrl);
    expect(requests[0]?.headers.get("x-request-tag")).toBe("story-2");
    await adapter.closeSession(handle);
  });

  test("AC-6: a gateway without providers routes Codex; a list without it does not", () => {
    const codexRequest = { provider: "openai-codex", protocol: "openai-codex-responses" };
    expect(gatewayRouting({ url: GW }, codexRequest)).toBeDefined();
    expect(gatewayRouting({ url: GW, providers: ["anthropic"] }, codexRequest)).toBeUndefined();
  });

  test("AC-7: nativeComplete sends Codex requests to the gateway endpoint", async () => {
    await storeKey("gateway", "gateway-key");
    await nativeComplete("hi", { model }, context);
    expect(requests.map((request) => request.url)).toEqual([expectedUrl]);
  });

  test("AC-8: a gateway key satisfies the listed Codex credential requirement", async () => {
    await storeKey("gateway", "gateway-key");
    expect(await providersWithoutCredentials(["openai-codex"], gateway)).toEqual([]);
  });

  test("AC-9: without a gateway key, a Codex sign-in remains the reported credential", async () => {
    await storeKey("openai-codex", "codex-sign-in");
    expect(await providersWithoutCredentials(["openai-codex"], gateway)).toEqual(["openai-codex"]);
  });
});
