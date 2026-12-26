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
const ENV_KEYS = ["NAX_GATEWAY_KEY", "ANTHROPIC_API_KEY"] as const;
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
