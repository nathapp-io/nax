/**
 * The gateway on the nax run path (US-009): the registry hands `agent.native.gateway` to the
 * native adapter, and completions and sessions carry the `<feature>/<story>` request tag.
 * A fetch double stands in for the network; every request answers 401 (non-retryable).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _clientDeps,
  _resetCredentialStore,
  _resetNativeClient,
  type BuildNativeClientOptions,
  buildNativeClient,
} from "@nathapp/nax-agent/internal";
import { defaultProviders } from "@nathapp/nax-ai";
import { makeNaxConfig, mockFetch } from "@test/helpers";
import { createAgentRegistry } from "@/agents/registry";
import type { ResolvedCompleteOptions } from "@/agents/types";
import { SessionManager } from "@/session/manager";

const GW = "http://127.0.0.1:8060";
const PROVIDER = "gw-probe";
const PROVIDER_URL = "http://127.0.0.1:9/v1";
const PROVIDER_MODEL = "gw-probe-model";
const PROVIDER_OVERRIDE = {
  provider: PROVIDER,
  baseUrl: PROVIDER_URL,
  authEnv: "DIRECT_GATEWAY_TEST_KEY",
  models: [
    {
      id: PROVIDER_MODEL,
      protocol: "openai-completions" as const,
      contextWindow: 1000,
      maxTokens: 100,
      supportsTools: true,
      thinkingLevels: ["off" as const],
      pricing: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    },
  ],
};
const TAG_HEADER = "x-request-tag";
const anthropicModel = (await defaultProviders()).find((p) => p.id === "anthropic")?.models[0]?.id ?? "missing";
const MODEL_DEF = { provider: "anthropic", model: `anthropic/${anthropicModel}`, env: {} };
const PERMISSIONS = { mode: "approve-reads" as const, toolGrants: [], bashApproval: "gated" as const };

interface Seen {
  url: string;
  headers: Headers;
}
const REAL_BUILD = _clientDeps.build;
const realFetch = globalThis.fetch;
const ENV_KEYS = ["NAX_GATEWAY_KEY", "ANTHROPIC_API_KEY", "DIRECT_GATEWAY_TEST_KEY"] as const;
const envBackup = new Map<string, string | undefined>();
let seen: Seen[];
let dir: string;

function registry(tagHeader?: string) {
  const config = makeNaxConfig({
    agent: { native: { gateway: { url: GW, ...(tagHeader !== undefined ? { tagHeader } : {}) } } },
  });
  return createAgentRegistry(config);
}

function native(tagHeader?: string) {
  const adapter = registry(tagHeader).getAgent("native");
  if (adapter === undefined) throw new Error("native adapter missing");
  return adapter;
}

beforeEach(() => {
  seen = [];
  dir = mkdtempSync(join(tmpdir(), "nax-gw-run-"));
  for (const k of ENV_KEYS) envBackup.set(k, process.env[k]);
  process.env.NAX_GATEWAY_KEY = "gw-key-env";
  process.env.ANTHROPIC_API_KEY = "direct-anthropic-key";
  _resetCredentialStore();
  _resetNativeClient();
  _clientDeps.build = (overrides, options?: BuildNativeClientOptions) =>
    buildNativeClient(overrides, { ...options, transportRetries: 0 });
  globalThis.fetch = mockFetch(async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    seen.push({
      url: req !== undefined ? req.url : String(input instanceof URL ? input.href : input),
      headers: new Headers(init?.headers ?? req?.headers),
    });
    return new Response("{}", { status: 401, headers: { "content-type": "application/json" } });
  });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  _clientDeps.build = REAL_BUILD;
  for (const k of ENV_KEYS) {
    const v = envBackup.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  _resetNativeClient();
  _resetCredentialStore();
});

function completeOptions(extra: { featureName?: string; storyId?: string } = {}): ResolvedCompleteOptions {
  return { workdir: dir, modelDef: MODEL_DEF, resolvedPermissions: PERMISSIONS, ...extra };
}

describe("gateway on the native adapter from the registry", () => {
  test("AC-3: fallback direct completes with the provider reply when the gateway refuses", async () => {
    process.env.DIRECT_GATEWAY_TEST_KEY = "direct-provider-key";
    const modelDef = { provider: PROVIDER, model: `${PROVIDER}/${PROVIDER_MODEL}`, env: {} };
    const config = makeNaxConfig({
      agent: {
        native: {
          gateway: { url: GW, fallback: "direct" },
          catalogOverrides: [PROVIDER_OVERRIDE],
        },
      },
    });
    const adapter = createAgentRegistry(config).getAgent("native");
    if (adapter === undefined) throw new Error("native adapter missing");
    globalThis.fetch = mockFetch(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      seen.push({ url, headers: new Headers(init?.headers) });
      if (url.startsWith(GW)) throw Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED" });
      return new Response(
        [
          `data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: PROVIDER_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "provider-reply" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: PROVIDER_MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const result = await adapter.complete("hi", { ...completeOptions(), modelDef });

    expect(result.output).toContain("provider-reply");
    expect(seen).toHaveLength(2);
    expect(seen[0]?.url.startsWith(GW)).toBe(true);
    expect(seen[1]?.url.startsWith(PROVIDER_URL)).toBe(true);
  });
  test("AC-1: a routed complete request goes to the gateway", async () => {
    await native()
      .complete("hi", completeOptions())
      .catch(() => undefined);
    expect(seen[0]?.url.startsWith(`${GW}/p/anthropic/`)).toBe(true);
  });

  test("AC-2: a turn of a session opened by that adapter goes to the gateway", async () => {
    const adapter = native();
    const handle = await adapter.openSession("gw-s", {
      agentName: "native",
      workdir: dir,
      transcriptDir: dir,
      resolvedPermissions: PERMISSIONS,
      modelDef: MODEL_DEF,
      timeoutSeconds: 30,
    });
    await adapter
      .sendTurn(handle, "hi", { interactionHandler: { onInteraction: async () => null } })
      .catch(() => undefined);
    expect(seen[0]?.url.startsWith(`${GW}/p/anthropic/`)).toBe(true);
  });

  test("AC-3: complete with featureName demo and storyId US-001 sends the tag demo/US-001", async () => {
    await native(TAG_HEADER)
      .complete("hi", completeOptions({ featureName: "demo", storyId: "US-001" }))
      .catch(() => undefined);
    expect(seen[0]?.headers.get(TAG_HEADER)).toBe("demo/US-001");
  });

  test("AC-7: a prompt in a SessionManager-opened session carries the tag demo/US-001", async () => {
    const adapter = native(TAG_HEADER);
    const sm = new SessionManager({ getAdapter: () => adapter, config: makeNaxConfig() });
    const handle = await sm.openSession("gw-sm", {
      agentName: "native",
      workdir: dir,
      transcriptDir: dir,
      pipelineStage: "run",
      modelDef: MODEL_DEF,
      timeoutSeconds: 30,
      featureName: "demo",
      storyId: "US-001",
    });
    await sm.sendPrompt(handle, "hi").catch(() => undefined);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.headers.get(TAG_HEADER)).toBe("demo/US-001");
  });
});
