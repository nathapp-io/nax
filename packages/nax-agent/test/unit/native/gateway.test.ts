/**
 * Gateway key lookup, one client per gateway setting, and the gateway on both
 * classifier factories and the command shadow builder (US-005).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  _clientDeps,
  _resetCredentialStore,
  _resetNativeClient,
  type BuildNativeClientOptions,
  buildNativeClient,
  getNativeClient,
  type NativeGatewayOptions,
  naxCredentialStore,
} from "@nathapp/nax-agent/internal";
import {
  type Client,
  type CredentialStore,
  createClient,
  createMemoryCredentialStore,
  defaultProviders,
  type StoredCredential,
} from "@nathapp/nax-ai";
import { buildCommandShadow } from "#src/command-safety/index";
import { createModelClassify } from "#src/native/command-classifier";
import { createNativeClassify } from "#src/native/model-classify";
import { cleanupTempDir, makeTempDir, mockFetch, waitForCondition } from "#test/helpers/index";

const GW = "http://127.0.0.1:8060";
const gateway: NativeGatewayOptions = { url: GW };
const REAL_BUILD = _clientDeps.build;
const FAKE_CLIENT = createClient({ providers: [], protocols: {} });
const anthropicModel = (await defaultProviders()).find((p) => p.id === "anthropic")?.models[0]?.id ?? "missing";

interface Seen {
  url: string;
  auth: string[];
}
const CLASSIFIER = "openrouter/typesafe/jev-1.14";
const realFetch = globalThis.fetch;
const envBackup = { ...process.env };
let seen: Seen[];
let dir: string;

function stubFetch(): void {
  globalThis.fetch = mockFetch(async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    const headers = new Headers(init?.headers ?? req?.headers);
    seen.push({
      url: req !== undefined ? req.url : String(input instanceof URL ? input.href : input),
      auth: [headers.get("authorization") ?? "", headers.get("x-api-key") ?? ""],
    });
    return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });
  });
}

beforeEach(() => {
  seen = [];
  dir = makeTempDir("nax-gw-key-");
  process.env.NAX_GLOBAL_CONFIG_DIR = dir;
  delete process.env.NAX_GATEWAY_KEY;
  delete process.env.EXAMPLE_GATEWAY_KEY;
  _resetCredentialStore();
  stubFetch();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...envBackup };
  _clientDeps.build = REAL_BUILD;
  _resetNativeClient();
  _resetCredentialStore();
  cleanupTempDir(dir);
});

async function routedComplete(
  setting: NativeGatewayOptions,
  credentials: CredentialStore,
): Promise<{ kind?: string } | undefined> {
  _clientDeps.build = (overrides, options?: BuildNativeClientOptions) =>
    buildNativeClient(overrides, { ...options, transportRetries: 0, credentials });
  const client = await getNativeClient([], setting);
  const model = await client.model("anthropic", anthropicModel);
  let error: { kind?: string } | undefined;
  for await (const ev of client.stream(model, { messages: [{ role: "user", content: "hi" }] })) {
    if (ev.type === "error") error = ev.error;
  }
  return error;
}

const hasKey = (key: string) => seen.some((s) => s.auth.some((a) => a.includes(key)));
const entry = (key: string): StoredCredential => ({ kind: "api-key", key });

describe("gateway key lookup", () => {
  test("AC-1: an api-key store entry is the key, even with NAX_GATEWAY_KEY set", async () => {
    process.env.NAX_GATEWAY_KEY = "env-key-1";
    await routedComplete(gateway, createMemoryCredentialStore({ gateway: entry("store-key-1") }));
    expect(seen[0]?.url.startsWith(`${GW}/p/anthropic/`)).toBe(true);
    expect(hasKey("store-key-1")).toBe(true);
    expect(hasKey("env-key-1")).toBe(false);
  });

  test("AC-2: with no store entry the NAX_GATEWAY_KEY value is sent", async () => {
    process.env.NAX_GATEWAY_KEY = "env-key-2";
    await routedComplete(gateway, createMemoryCredentialStore({}));
    expect(hasKey("env-key-2")).toBe(true);
  });

  test("AC-3: keyEnv names the variable read", async () => {
    process.env.EXAMPLE_GATEWAY_KEY = "example-key-3";
    process.env.NAX_GATEWAY_KEY = "default-key-3";
    await routedComplete({ ...gateway, keyEnv: "EXAMPLE_GATEWAY_KEY" }, createMemoryCredentialStore({}));
    expect(hasKey("example-key-3")).toBe(true);
    expect(hasKey("default-key-3")).toBe(false);
  });

  test("AC-4/5: an oauth entry means no key: auth error, no fetch", async () => {
    process.env.NAX_GATEWAY_KEY = "env-key-4";
    const err = await routedComplete(
      gateway,
      createMemoryCredentialStore({ gateway: { kind: "oauth", access: "a", refresh: "r", expires: 1 } }),
    );
    expect(err?.kind).toBe("auth");
    expect(seen).toHaveLength(0);
  });

  test("AC-6/7: a failing helper is an auth error, the variable is not consulted, no fetch", async () => {
    process.env.NAX_GATEWAY_KEY = "env-key-6";
    const failing: CredentialStore = {
      read: async () => {
        throw new Error("helper failed");
      },
      modify: async () => undefined,
      delete: async () => undefined,
    };
    const err = await routedComplete(gateway, failing);
    expect(err?.kind).toBe("auth");
    expect(seen).toHaveLength(0);
  });
});

describe("one client per gateway setting", () => {
  let built: number;
  beforeEach(() => {
    built = 0;
    _clientDeps.build = async (): Promise<Client> => {
      built += 1;
      return FAKE_CLIENT;
    };
  });

  test("AC-8: different gateway URLs build two clients", async () => {
    await getNativeClient([], { url: "http://127.0.0.1:8060" });
    await getNativeClient([], { url: "http://127.0.0.1:8061" });
    expect(built).toBe(2);
  });

  test("AC-9: equal gateway settings share one build", async () => {
    await getNativeClient([], { url: GW, providers: ["anthropic"] });
    await getNativeClient([], { url: GW, providers: ["anthropic"] });
    expect(built).toBe(1);
  });
});

describe("client cache snapshot", () => {
  test("mutating the options after the first lookup does not change the cached client's setting", async () => {
    const seen: (NativeGatewayOptions | undefined)[] = [];
    _clientDeps.build = async (_o, options?: BuildNativeClientOptions) => {
      seen.push(options?.gateway);
      return FAKE_CLIENT;
    };
    const providers = ["anthropic"];
    const mutable: { url: string; providers: string[]; keyEnv?: string } = { url: GW, providers, keyEnv: "A_KEY" };
    await getNativeClient([], mutable);
    providers.push("openai");
    mutable.keyEnv = "B_KEY";
    await getNativeClient([], { url: GW, providers: ["anthropic"], keyEnv: "A_KEY" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.providers).toEqual(["anthropic"]);
    expect(seen[0]?.keyEnv).toBe("A_KEY");
  });
});

describe("classifier factories and the shadow builder", () => {
  beforeEach(async () => {
    process.env.NAX_GATEWAY_KEY = "env-key-cls";
    await naxCredentialStore().read("gateway");
  });

  test("AC-10: createNativeClassify sends a routed model's request to the gateway", async () => {
    const classify = createNativeClassify({ model: CLASSIFIER, timeoutMs: 5000, gateway });
    await classify({
      state: { a: 1 },
      questions: { q: { type: "bool", instructions: "?", criteria: { true: "t", false: "f" } } },
    });
    expect(seen[0]?.url.startsWith(`${GW}/p/openrouter/`)).toBe(true);
    expect(hasKey("env-key-cls")).toBe(true);
  });

  test("createModelClassify sends a routed model's request to the gateway", async () => {
    const classify = createModelClassify({ model: CLASSIFIER, timeoutMs: 5000, gateway });
    await classify("ls");
    expect(seen[0]?.url.startsWith(`${GW}/p/openrouter/`)).toBe(true);
  });

  test("AC-11: buildCommandShadow with shadow.model and gateway sends the classifier request to the gateway", async () => {
    const shadow = buildCommandShadow({
      config: { shadow: { model: CLASSIFIER, timeoutMs: 5000, authEnv: "X" } },
      outputDir: dir,
      runId: "r",
      env: {},
      gateway,
    });
    shadow?.observe("k", {
      command: "ls",
      identity: "Bash",
      stage: "run",
      mechanical: { verdict: "allow", breach: false },
      cwd: dir,
    });
    await waitForCondition(() => seen.length > 0, 5000);
    expect(seen[0]?.url.startsWith(`${GW}/p/openrouter/`)).toBe(true);
  });
});
