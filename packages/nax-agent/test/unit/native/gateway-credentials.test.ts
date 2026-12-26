/**
 * Credential presence and auth failures for routed providers (US-007).
 * Real credential store under an isolated global dir; a fetch double stands in for the network.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { hasGatewayKey } from "#src/index";
import {
  _resetCredentialsConfig,
  type CredentialAuthConfig,
  type CredentialsConfig,
  configureCredentials,
  credentialsConfig,
} from "#src/infra/credentials-config";
import { providersWithoutCredentials } from "#src/native/auth";
import { nativeComplete } from "#src/native/complete";
import { NativeSessionAdapter } from "#src/native/session-adapter";
import { nativeTierProviders } from "#src/native/tier-providers";
import { SessionTurnError } from "#src/session/session-types";
import { cleanupTempDir, makeTempDir, mockFetch } from "#test/helpers/index";

const GW = "http://127.0.0.1:8060";
const gateway: NativeGatewayOptions = { url: GW };
const REAL_BUILD = _clientDeps.build;
const anthropicModel = (await defaultProviders()).find((p) => p.id === "anthropic")?.models[0]?.id ?? "missing";
const MODEL = `anthropic/${anthropicModel}`;
const OVERRIDE_MODEL = "gw-probe";
const realFetch = globalThis.fetch;
const envBackup = { ...process.env };
let dir: string;
let status: number;
let savedCredentials: CredentialsConfig | undefined;
let urls: string[];

async function readAuthConfigFromDir(): Promise<CredentialAuthConfig> {
  const file = Bun.file(join(process.env.NAX_GLOBAL_CONFIG_DIR ?? dir, "config.json"));
  const config: { auth?: Partial<CredentialAuthConfig> } = (await file.exists()) ? await file.json() : {};
  const auth = config.auth ?? {};
  const exec = auth.exec === undefined ? undefined : { ...auth.exec, timeoutMs: auth.exec.timeoutMs ?? 10_000 };
  return { source: auth.source ?? "file", onChange: auth.onChange ?? "warn", ...(exec === undefined ? {} : { exec }) };
}

beforeEach(() => {
  try {
    savedCredentials = credentialsConfig();
  } catch {
    savedCredentials = undefined;
  }
  dir = makeTempDir("nax-gw-cred-");
  process.env.NAX_GLOBAL_CONFIG_DIR = dir;
  configureCredentials({
    configDir: () => process.env.NAX_GLOBAL_CONFIG_DIR ?? dir,
    readAuthConfig: readAuthConfigFromDir,
  });
  delete process.env.NAX_GATEWAY_KEY;
  delete process.env.OTHER_GW_KEY;
  _resetCredentialStore();
  status = 401;
  urls = [];
  _clientDeps.build = (overrides, options?: BuildNativeClientOptions) =>
    buildNativeClient(overrides, { ...options, transportRetries: 0 });
  globalThis.fetch = mockFetch(async (input) => {
    const url = input instanceof Request ? input.url : String(input instanceof URL ? input.href : input);
    urls.push(url);
    if (status !== 200) return new Response("{}", { status, headers: { "content-type": "application/json" } });
    const frame = (delta: object, finish: string | null, usage?: object) => ({
      id: "x",
      object: "chat.completion.chunk",
      created: 0,
      model: OVERRIDE_MODEL,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage !== undefined ? { usage } : {}),
    });
    const frames = [
      frame({ role: "assistant", content: "ok" }, null),
      frame({}, "stop", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }),
    ];
    const body = `${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")}data: [DONE]\n\n`;
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...envBackup };
  _clientDeps.build = REAL_BUILD;
  _resetNativeClient();
  _resetCredentialStore();
  if (savedCredentials !== undefined) configureCredentials(savedCredentials);
  else _resetCredentialsConfig();
  cleanupTempDir(dir);
});

const storeKey = (id: string, key: string) => naxCredentialStore().modify(id, async () => ({ kind: "api-key", key }));
const override = {
  provider: "gw-prov",
  baseUrl: "http://127.0.0.1:9/v1",
  models: [
    {
      id: OVERRIDE_MODEL,
      protocol: "openai-completions" as const,
      contextWindow: 1000,
      maxTokens: 100,
      supportsTools: false,
      thinkingLevels: ["off" as const],
      pricing: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    },
  ],
};

describe("hasCredentials with a gateway", () => {
  test("AC-1: a gateway store entry makes it true", async () => {
    await storeKey("gateway", "gw");
    expect(await new NativeSessionAdapter([], { gateway }).hasCredentials()).toBe(true);
  });

  test("AC-2: no gateway key, a stored anthropic key and an ambient anthropic variable is false", async () => {
    await storeKey("anthropic", "direct");
    process.env.ANTHROPIC_API_KEY = "ambient";
    expect(await new NativeSessionAdapter([], { gateway }).hasCredentials()).toBe(false);
  });

  test("AC-3: providers [anthropic], no gateway key and a stored openai key is true", async () => {
    await storeKey("openai", "direct");
    expect(
      await new NativeSessionAdapter([], { gateway: { ...gateway, providers: ["anthropic"] } }).hasCredentials(),
    ).toBe(true);
  });
});

describe("providersWithoutCredentials with a gateway", () => {
  test("AC-4: a gateway key available returns []", async () => {
    process.env.NAX_GATEWAY_KEY = "k";
    expect(await providersWithoutCredentials(["anthropic"], gateway)).toEqual([]);
  });

  test("AC-5: no gateway key and a stored anthropic key reports anthropic", async () => {
    await storeKey("anthropic", "direct");
    expect(await providersWithoutCredentials(["anthropic"], gateway)).toEqual(["anthropic"]);
  });

  test("AC-6: that call makes no store read for anthropic", async () => {
    await storeKey("anthropic", "direct");
    const reads: string[] = [];
    const store = naxCredentialStore();
    const orig = store.read.bind(store);
    store.read = async (id: string) => {
      reads.push(id);
      return orig(id);
    };
    await providersWithoutCredentials(["anthropic"], gateway);
    store.read = orig;
    expect(reads).not.toContain("anthropic");
  });

  test("AC-7: with providers [anthropic], openai with a stored key is []", async () => {
    await storeKey("openai", "direct");
    expect(await providersWithoutCredentials(["openai"], { ...gateway, providers: ["anthropic"] })).toEqual([]);
  });

  test("AC-8: rejects with the helper's error when the helper fails for gateway", async () => {
    failingHelper();
    await expect(providersWithoutCredentials(["anthropic"], gateway)).rejects.toMatchObject({
      code: "CREDENTIAL_HELPER_FAILED",
    });
  });
});

describe("hasGatewayKey", () => {
  test("AC-9: true with only the keyEnv variable set", async () => {
    process.env.OTHER_GW_KEY = "k";
    expect(await hasGatewayKey({ url: GW, keyEnv: "OTHER_GW_KEY" })).toBe(true);
  });

  test("AC-10: false with no entry and the variable empty", async () => {
    process.env.NAX_GATEWAY_KEY = "";
    expect(await hasGatewayKey(gateway)).toBe(false);
  });
});

describe("nativeTierProviders with a gateway", () => {
  const models = { native: { fast: "gw-prov/m", balanced: "anthropic/m" } };
  const overrides = [{ provider: "gw-prov" }];

  test("AC-11: an override provider the gateway routes is included", () => {
    const result = nativeTierProviders({ agent: { native: { catalogOverrides: overrides, gateway } }, models });
    expect([...result.keys()].sort()).toEqual(["anthropic", "gw-prov"]);
  });

  test("AC-12: an override provider the gateway does not route stays left out", () => {
    const result = nativeTierProviders({
      agent: { native: { catalogOverrides: overrides, gateway: { providers: ["anthropic"] } } },
      models,
    });
    expect([...result.keys()]).toEqual(["anthropic"]);
  });
});

const turnOpts = { interactionHandler: { onInteraction: async () => null } };
const completeOpts = { model: { provider: "anthropic", model: MODEL } };
const sessionOpts = () => ({
  agentName: "native",
  workdir: dir,
  transcriptDir: dir,
  timeoutSeconds: 60,
  modelDef: { provider: "anthropic", model: MODEL },
  resolvedPermissions: { mode: "default" as const, toolGrants: [], bashApproval: "gated" as const },
});

const routedOpts = { model: { provider: "gw-prov", model: `gw-prov/${OVERRIDE_MODEL}` } };
const routedCtx = { catalogOverrides: [override], sessionKey: "a", gateway };

function failingHelper(): void {
  const script = join(dir, "helper.sh");
  writeFileSync(script, "#!/bin/sh\ncat > /dev/null\nexit 1\n");
  chmodSync(script, 0o755);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ auth: { source: "exec", exec: { command: [script] } } }));
  _resetCredentialStore();
}

async function requestFailure(session: boolean, routed: boolean) {
  const { gateway: _gateway, ...directCtx } = routedCtx;
  if (!session) return (await nativeComplete("first", routedOpts, routed ? routedCtx : directCtx)).adapterFailure;
  const adapter = new NativeSessionAdapter([override], routed ? { gateway } : undefined);
  const handle = await adapter.openSession("failing", { ...sessionOpts(), modelDef: routedOpts.model });
  try {
    return await adapter.sendTurn(handle, "first", turnOpts).then(
      () => undefined,
      (error: unknown) => (error instanceof SessionTurnError ? error.adapterFailure : undefined),
    );
  } finally {
    await adapter.closeSession(handle);
  }
}

async function checkInterleavedRequest({
  session,
  storedFirst,
  responseStatus,
}: {
  session: boolean;
  storedFirst: boolean;
  responseStatus: number;
}): Promise<void> {
  status = responseStatus;
  process.env.NAX_GATEWAY_KEY = "gw-env";
  if (storedFirst) await storeKey("gateway", "gw-first");
  await naxCredentialStore().read("gateway");
  const expected = storedFirst ? servedAuth("gateway") : undefined;
  const respond = globalThis.fetch;
  let interleaved = false;
  globalThis.fetch = mockFetch(async (input, init) => {
    if (!interleaved) {
      interleaved = true;
      if (storedFirst) await naxCredentialStore().delete("gateway");
      else await storeKey("gateway", "gw-second");
      await nativeComplete("second", routedOpts, routedCtx);
    }
    return respond(input, init);
  });
  const adapter = new NativeSessionAdapter([override], { gateway });
  const handle = await adapter.openSession("interleaved", { ...sessionOpts(), modelDef: routedOpts.model });
  try {
    if (responseStatus === 200) {
      const result = session
        ? await adapter.sendTurn(handle, "first", turnOpts)
        : await nativeComplete("first", routedOpts, routedCtx);
      expect(result.auth).toEqual(expected);
    } else {
      const failure = session
        ? await adapter.sendTurn(handle, "first", turnOpts).then(
            () => undefined,
            (error: unknown) => (error instanceof SessionTurnError ? error.adapterFailure : undefined),
          )
        : (await nativeComplete("first", routedOpts, routedCtx)).adapterFailure;
      expect(failure).toMatchObject({ outcome: "fail-auth", auth: expected ?? null });
    }
    expect(interleaved).toBe(true);
  } finally {
    await adapter.closeSession(handle);
  }
}

describe("auth failures and the auth stamp", () => {
  test("AC-13/14: a routed 401 is fail-auth and the message names the gateway", async () => {
    process.env.NAX_GATEWAY_KEY = "k";
    const r = await nativeComplete("hi", completeOpts, { catalogOverrides: [], sessionKey: "a", gateway });
    expect(r.adapterFailure?.outcome).toBe("fail-auth");
    expect(r.adapterFailure?.message).toContain("gateway");
  });

  test("AC-15: a routed sendTurn 401 rejects with a message naming the keyEnv", async () => {
    process.env.OTHER_GW_KEY = "k";
    const adapter = new NativeSessionAdapter([], { gateway: { url: GW, keyEnv: "OTHER_GW_KEY" } });
    const handle = await adapter.openSession("gw-a15", sessionOpts());
    const err = await adapter.sendTurn(handle, "hi", turnOpts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionTurnError);
    expect(err).toMatchObject({ adapterFailure: { message: expect.stringContaining("OTHER_GW_KEY") } });
  });

  test("AC-16: a request not routed keeps the plain authentication message", async () => {
    process.env.ANTHROPIC_API_KEY = "direct";
    const r = await nativeComplete("hi", completeOpts, {
      catalogOverrides: [],
      sessionKey: "a",
      gateway: { url: GW, providers: ["openai"] },
    });
    expect(r.adapterFailure?.message).toBe("nax-ai authentication failed");
    expect(urls[0]?.startsWith(GW)).toBe(false);
  });

  test("AC-17: a routed nativeComplete with a stored gateway key stamps servedAuth('gateway')", async () => {
    status = 200;
    await storeKey("gateway", "gw-stored");
    const r = await nativeComplete("hi", routedOpts, routedCtx);
    expect(urls[0]?.startsWith(`${GW}/p/gw-prov/`)).toBe(true);
    expect(r.auth).toBeDefined();
    expect(r.auth).toEqual(servedAuth("gateway"));
  });

  test("AC-18: a routed sendTurn with a stored gateway key stamps servedAuth('gateway')", async () => {
    status = 200;
    await storeKey("gateway", "gw-stored");
    const adapter = new NativeSessionAdapter([override], { gateway });
    const handle = await adapter.openSession("gw-a18", {
      ...sessionOpts(),
      modelDef: { provider: "gw-prov", model: `gw-prov/${OVERRIDE_MODEL}` },
    });
    const turn = await adapter.sendTurn(handle, "hi", turnOpts);
    expect(urls[0]?.startsWith(`${GW}/p/gw-prov/`)).toBe(true);
    expect(turn.auth).toBeDefined();
    expect(turn.auth).toEqual(servedAuth("gateway"));
  });

  for (const session of [false, true]) {
    for (const storedFirst of [false, true]) {
      test.each([200, 401])(
        `interleaved ${session ? "session" : "completion"}, ${storedFirst ? "stored" : "environment"} first, status %i retains request attribution`,
        async (responseStatus) => {
          await checkInterleavedRequest({ session, storedFirst, responseStatus });
        },
      );
    }
  }

  test.each([false, true])(
    "a direct provider's failed credential read is reported as one (session: %s)",
    async (session) => {
      failingHelper();
      const failure = await requestFailure(session, false);
      expect(failure).toMatchObject({ outcome: "fail-auth", authReadFailed: true });
      expect(urls).toEqual([]);
    },
  );

  test.each([false, true])(
    "a direct provider's rejected key is not reported as a failed read (session: %s)",
    async (session) => {
      await storeKey("gw-prov", "rejected");
      const failure = await requestFailure(session, false);
      expect(failure).toMatchObject({ outcome: "fail-auth" });
      expect(failure?.authReadFailed).toBeUndefined();
      expect(urls).toHaveLength(1);
    },
  );

  for (const session of [false, true]) {
    test(`a gateway key read that fails is reported as a failed read, not an environment key (${session ? "session" : "completion"})`, async () => {
      failingHelper();
      process.env.NAX_GATEWAY_KEY = "gw-env";
      const failure = await requestFailure(session, true);
      expect(failure).toMatchObject({ outcome: "fail-auth", auth: null, authReadFailed: true });
      expect(urls).toEqual([]);
    });

    test(`a rejected environment key is not reported as a failed read (${session ? "session" : "completion"})`, async () => {
      process.env.NAX_GATEWAY_KEY = "gw-env";
      const failure = await requestFailure(session, true);
      expect(failure).toMatchObject({ outcome: "fail-auth", auth: null });
      expect(failure?.authReadFailed).toBeUndefined();
    });
  }

  test("AC-19: a routed nativeComplete whose key came from the environment has no auth", async () => {
    status = 200;
    process.env.NAX_GATEWAY_KEY = "gw-env";
    const r = await nativeComplete("hi", routedOpts, routedCtx);
    expect(urls[0]?.startsWith(`${GW}/p/gw-prov/`)).toBe(true);
    expect("auth" in r).toBe(false);
  });
});
