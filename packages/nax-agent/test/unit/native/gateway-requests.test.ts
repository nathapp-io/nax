/**
 * The gateway on native completions and sessions, and the opt-in tag header (US-006).
 * A fetch double stands in for the network; every request answers 401 (non-retryable).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _clientDeps,
  _resetCredentialStore,
  _resetNativeClient,
  type BuildNativeClientOptions,
  buildNativeClient,
  type NativeGatewayOptions,
  naxCredentialStore,
} from "@nathapp/nax-agent/internal";
import { defaultProviders } from "@nathapp/nax-ai";
import { createAgentSession, nativeBackend } from "#src/index";
import { setAgentLogger } from "#src/infra/agent-logger";
import { nativeComplete } from "#src/native/complete";
import type { TranscriptDoc, TranscriptStore } from "#src/native/session/transcript-types";
import { NativeSessionAdapter, nativeSessionStateOf } from "#src/native/session-adapter";
import { AgentSessionError } from "#src/session/agent-session-errors";
import { cleanupTempDir, makeTempDir, mockFetch } from "#test/helpers/index";

const GW = "http://127.0.0.1:8060";
const TAG_HEADER = "x-request-tag";
const gateway: NativeGatewayOptions = { url: GW };
const tagged: NativeGatewayOptions = { url: GW, tagHeader: TAG_HEADER };
const REAL_BUILD = _clientDeps.build;
const anthropicModel = (await defaultProviders()).find((p) => p.id === "anthropic")?.models[0]?.id ?? "missing";
const MODEL = `anthropic/${anthropicModel}`;
const CONTEXT = { catalogOverrides: [], sessionKey: "k1" };

interface Seen {
  url: string;
  headers: Headers;
  body: string;
}
const realFetch = globalThis.fetch;
const envBackup = { ...process.env };
let seen: Seen[];
let dir: string;
const roots: string[] = [];

beforeEach(() => {
  seen = [];
  dir = makeTempDir("nax-gw-req-");
  process.env.NAX_GLOBAL_CONFIG_DIR = dir;
  process.env.NAX_GATEWAY_KEY = "gw-key-env";
  process.env.ANTHROPIC_API_KEY = "direct-anthropic-key";
  _resetCredentialStore();
  _clientDeps.build = (overrides, options?: BuildNativeClientOptions) =>
    buildNativeClient(overrides, { ...options, transportRetries: 0 });
  globalThis.fetch = mockFetch(async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    seen.push({
      url: req !== undefined ? req.url : String(input instanceof URL ? input.href : input),
      headers: new Headers(init?.headers ?? req?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    });
    return new Response("{}", { status: 401, headers: { "content-type": "application/json" } });
  });
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  process.env = { ...envBackup };
  _clientDeps.build = REAL_BUILD;
  _resetNativeClient();
  _resetCredentialStore();
  setAgentLogger(null);
  cleanupTempDir(dir);
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

const tagOf = (i = 0) => seen[i]?.headers.get(TAG_HEADER);
const sentKey = (key: string) =>
  seen.some((s) =>
    [s.headers.get("authorization") ?? "", s.headers.get("x-api-key") ?? ""].some((v) => v.includes(key)),
  );

async function complete(setting: NativeGatewayOptions | undefined, requestTag?: string): Promise<void> {
  await nativeComplete(
    "hi",
    { model: { provider: "anthropic", model: MODEL }, ...(requestTag !== undefined ? { requestTag } : {}) },
    { ...CONTEXT, ...(setting !== undefined ? { gateway: setting } : {}) },
  ).catch(() => undefined);
}

function sessionOpts(root: string) {
  return {
    agentName: "native",
    workdir: root,
    transcriptDir: root,
    timeoutSeconds: 60,
    modelDef: { provider: "anthropic", model: MODEL },
    resolvedPermissions: { mode: "default" as const, toolGrants: [], bashApproval: "gated" as const },
  };
}

async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "nax-gw-sess-"));
  roots.push(root);
  return root;
}

function memoryStore(): TranscriptStore {
  const docs = new Map<string, TranscriptDoc>();
  return {
    load: async (id) => docs.get(id) ?? null,
    save: async (id, doc) => {
      docs.set(id, doc);
    },
    delete: async (id) => {
      docs.delete(id);
    },
    retainFailed: async () => {},
    markTurn: async () => {},
  };
}

const turnOpts = { interactionHandler: { onInteraction: async () => null } };

describe("gateway on completions and sessions", () => {
  test("AC-1: nativeComplete with context.gateway sends a routed model's request to the gateway", async () => {
    await complete(gateway);
    expect(seen[0]?.url.startsWith(`${GW}/p/anthropic/`)).toBe(true);
    expect(sentKey("gw-key-env")).toBe(true);
  });

  test("AC-2: a createAgentSession turn with nativeBackend({ model, gateway }) goes to the gateway", async () => {
    const root = await newRoot();
    const session = await createAgentSession({
      backend: nativeBackend({ model: MODEL, gateway }),
      sessionId: "gw-facade",
      profile: "read",
      workdir: root,
      transcriptStore: memoryStore(),
    });
    for await (const _ of session.send("go")) {
      // drain
    }
    await session.close();
    expect(seen[0]?.url.startsWith(`${GW}/p/anthropic/`)).toBe(true);
  });

  test("AC-3: a NativeSessionAdapter with options.gateway and no owned credentials goes to the gateway", async () => {
    const root = await newRoot();
    const adapter = new NativeSessionAdapter([], { gateway });
    const handle = await adapter.openSession("gw-a3", sessionOpts(root));
    await adapter.sendTurn(handle, "hi", turnOpts).catch(() => undefined);
    expect(seen[0]?.url.startsWith(`${GW}/p/anthropic/`)).toBe(true);
  });

  test("AC-4: an invalid gateway url throws AGENT_SESSION_INVALID_OPTIONS naming backend.gateway", () => {
    let thrown: unknown;
    try {
      nativeBackend({ model: MODEL, gateway: { url: "ftp://x" } });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AgentSessionError);
    if (!(thrown instanceof AgentSessionError)) return;
    expect(thrown.code).toBe("AGENT_SESSION_INVALID_OPTIONS");
    expect(thrown.message).toContain("backend.gateway");
  });

  test("AC-5/6: an owned credential source's gateway key is sent, and the process store is never read", async () => {
    const reads: string[] = [];
    const store = naxCredentialStore();
    const origRead = store.read.bind(store);
    store.read = async (id: string) => {
      reads.push(id);
      return origRead(id);
    };
    const root = await newRoot();
    const adapter = new NativeSessionAdapter([], {
      gateway,
      credentials: { kind: "memory", credentials: { gateway: { kind: "api-key", key: "own-gw-key" } } },
    });
    const handle = await adapter.openSession("gw-a5", sessionOpts(root));
    await adapter.sendTurn(handle, "hi", turnOpts).catch(() => undefined);
    store.read = origRead;
    expect(seen[0]?.url.startsWith(`${GW}/p/anthropic/`)).toBe(true);
    expect(sentKey("own-gw-key")).toBe(true);
    expect(sentKey("gw-key-env")).toBe(false);
    expect(reads).toEqual([]);
  });
});

describe("the tag header", () => {
  test("AC-7: a session opened with requestTag sends the header on its turn request", async () => {
    const root = await newRoot();
    const adapter = new NativeSessionAdapter([], { gateway: tagged });
    const handle = await adapter.openSession("gw-a7", { ...sessionOpts(root), requestTag: "demo/US-001" });
    await adapter.sendTurn(handle, "hi", turnOpts).catch(() => undefined);
    expect(seen.length).toBeGreaterThan(0);
    expect(tagOf()).toBe("demo/US-001");
  });

  test("AC-8: the compaction summary request carries the same header", async () => {
    const root = await newRoot();
    const adapter = new NativeSessionAdapter([], { gateway: tagged });
    const handle = await adapter.openSession("gw-a8", {
      ...sessionOpts(root),
      requestTag: "demo/US-001",
      modelDef: { provider: "anthropic", model: MODEL, contextWindow: 8000 },
      compaction: { enabled: true, compactAtPercent: 90, keepRecentPercent: 30 },
    });
    await nativeSessionStateOf(adapter)
      .transcripts.get("gw-a8")
      ?.store.save("gw-a8", {
        savedAt: "now",
        messages: [
          { role: "user", content: "first" },
          { role: "assistant", content: "a".repeat(20000) },
          { role: "user", content: "next" },
          { role: "assistant", content: "b".repeat(20000) },
        ],
      });
    await adapter.sendTurn(handle, "continue", turnOpts).catch(() => undefined);
    const summaries = seen.filter((s) => s.body.includes("Summarize the conversation above"));
    expect(summaries.length).toBeGreaterThan(0);
    for (const summary of summaries) expect(summary.headers.get(TAG_HEADER)).toBe("demo/US-001");
  });

  test("manual compactHistory forwards the session tag to its summary request", async () => {
    const root = await newRoot();
    const adapter = new NativeSessionAdapter([], { gateway: tagged });
    const handle = await adapter.openSession("gw-manual", {
      ...sessionOpts(root),
      requestTag: "demo/manual",
    });
    await nativeSessionStateOf(adapter)
      .transcripts.get(handle.id)
      ?.store.save(handle.id, {
        savedAt: "now",
        messages: [
          { role: "user", content: "first exploration" },
          { role: "assistant", content: "a".repeat(20000) },
          { role: "user", content: "last turn" },
          { role: "assistant", content: "kept" },
        ],
      });
    await adapter.compactHistory(handle, { signal: new AbortController().signal }).catch(() => undefined);
    const summaries = seen.filter((s) => s.body.includes("Summarize the conversation above"));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.headers.get(TAG_HEADER)).toBe("demo/manual");
  });

  test("AC-9: nativeComplete with requestTag sends the header on a routed request", async () => {
    await complete(tagged, "demo/US-001");
    expect(tagOf()).toBe("demo/US-001");
  });

  test("AC-10: with tagHeader set and no requestTag, a routed request has no tag header", async () => {
    await complete(tagged);
    expect(seen.length).toBeGreaterThan(0);
    expect(tagOf()).toBeNull();
  });

  test("AC-11: a request for a provider that is not routed has no tag header", async () => {
    await complete({ ...tagged, providers: ["openai"] }, "demo/US-001");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.url.startsWith(GW)).toBe(false);
    expect(tagOf()).toBeNull();
  });

  test("AC-12: a requestTag with a non-ASCII character sends no tag header", async () => {
    await complete(tagged, "demo/US-001-é");
    expect(seen.length).toBeGreaterThan(0);
    expect(tagOf()).toBeNull();
  });
});

test("AC-13: a routed nativeComplete makes no logger call whose JSON includes the gateway key", async () => {
  const calls: unknown[] = [];
  const record = (stage: string, message: string, data?: Record<string, unknown>) => {
    calls.push({ stage, message, data });
  };
  setAgentLogger({ error: record, warn: record, info: record, debug: record });
  await complete(gateway);
  expect(seen.length).toBeGreaterThan(0);
  expect(JSON.stringify(calls)).not.toContain("gw-key-env");
});
