import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import {
  type CreateAgentSessionOptions,
  createMemoryTranscriptStore,
  type NativeBackendOptions,
  type NativeGatewayOptions,
  setAgentLogger,
} from "@nathapp/nax-agent";
import { waitForCondition } from "@nathapp/nax-test-kit/bun/timeout";
import { type AuthPorts, loadServerAuth } from "#src/server/auth";
import { type MainDeps, main } from "#src/server/main";
import { loadNaxConfig, type NaxConfigSubset, type ReadTextFile } from "#src/server/nax-config";
import { nativeOpenSession } from "#src/server/open-session";
import { resolveServerOptions } from "#src/server/options";
import { fakeAgentSession } from "#test/helpers/fake-agent-session";
import { recordingLogger } from "#test/helpers/recording-logger";

const GW: NativeGatewayOptions = { url: "http://127.0.0.1:8060" };
const DIR = "/cfg";

function files(map: Record<string, string>): ReadTextFile {
  return async (path) => {
    const text = map[path.replace(`${DIR}/`, "")];
    if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return text;
  };
}
const gw = (g: unknown) => JSON.stringify({ agent: { native: { gateway: g } } });

describe("loadNaxConfig gateway", () => {
  test("AC-1 a valid gateway is config.gateway", async () => {
    const r = await loadNaxConfig(DIR, files({ "config.json": gw(GW) }));
    expect(r.config.gateway).toEqual(GW);
    expect(r.refusal).toBeUndefined();
  });

  test("AC-2 a gateway only in config.local.json is config.gateway", async () => {
    const r = await loadNaxConfig(DIR, files({ "config.json": "{}", "config.local.json": gw(GW) }));
    expect(r.config.gateway).toEqual(GW);
  });

  test("local gateway merges key by key; local arrays replace", async () => {
    const r = await loadNaxConfig(
      DIR,
      files({
        "config.json": gw({ url: GW.url, providers: ["a", "b"], tagHeader: "x-t" }),
        "config.local.json": gw({ providers: ["c"] }),
      }),
    );
    expect(r.config.gateway).toEqual({ url: GW.url, providers: ["c"], tagHeader: "x-t" });
  });

  test("AC-3 gateway only in local plus invalid defaultMode in config.json is a refusal", async () => {
    const r = await loadNaxConfig(
      DIR,
      files({ "config.json": JSON.stringify({ agentServer: { defaultMode: "bogus" } }), "config.local.json": gw(GW) }),
    );
    expect(r.refusal).toBeDefined();
  });

  test("AC-4 a gateway in config.json and an unparseable config.local.json is a refusal", async () => {
    const r = await loadNaxConfig(DIR, files({ "config.json": gw(GW), "config.local.json": "{nope" }));
    expect(r.refusal).toBeDefined();
  });

  test("an unparseable config.local.json without a gateway is ignored", async () => {
    const r = await loadNaxConfig(DIR, files({ "config.json": "{}", "config.local.json": "{nope" }));
    expect(r.refusal).toBeUndefined();
  });

  test("AC-5 an invalid gateway url is a refusal naming agent.native.gateway", async () => {
    const r = await loadNaxConfig(DIR, files({ "config.json": gw({ url: "ftp://x" }) }));
    expect(r.refusal).toContain("agent.native.gateway");
  });

  test("AC-6 a valid gateway and an invalid defaultMode is a refusal", async () => {
    const r = await loadNaxConfig(
      DIR,
      files({
        "config.json": JSON.stringify({ agent: { native: { gateway: GW } }, agentServer: { defaultMode: "bogus" } }),
      }),
    );
    expect(r.refusal).toBeDefined();
  });

  test("AC-7 no gateway and an invalid defaultMode is a warning, no refusal", async () => {
    const r = await loadNaxConfig(
      DIR,
      files({ "config.json": JSON.stringify({ agentServer: { defaultMode: "bogus" } }) }),
    );
    expect(r.warning).toBeDefined();
    expect(r.refusal).toBeUndefined();
  });
});

describe("options, open session, auth", () => {
  test("AC-10 resolveServerOptions carries file.gateway", () => {
    const file: NaxConfigSubset = {
      tiers: [],
      catalogOverrides: [],
      auth: { source: "file", onChange: "warn" },
      agentServer: {},
      gateway: GW,
    };
    const r = resolveServerOptions({ flags: {}, env: {}, file, configDir: DIR });
    expect(r.ok && r.options.gateway).toEqual(GW);
  });

  test("AC-11 nativeOpenSession passes gateway to the backend factory", async () => {
    const calls: NativeBackendOptions[] = [];
    const open = nativeOpenSession({
      transcripts: createMemoryTranscriptStore(),
      catalogOverrides: [],
      turnTimeoutSeconds: 5,
      gateway: GW,
      backend: (o) => {
        calls.push(o);
        return { kind: "native", open: async () => Promise.reject(new Error("unused")) };
      },
      create: async (o: CreateAgentSessionOptions) => fakeAgentSession(o.sessionId ?? "x", []).session,
    });
    await open({ sessionId: "s", cwd: "/w", model: "anthropic/m", profile: "none", bashApproval: "gated", tools: [] });
    expect(calls[0]?.gateway).toEqual(GW);
  });

  const OPTIONS = {
    configDir: DIR,
    sessionsDir: "/cfg/s",
    defaultMode: "ask" as const,
    bashApproval: "gated" as const,
    tiers: [{ tier: "balanced" as const, model: "anthropic/claude-x" }],
    defaultModel: "anthropic/claude-x",
    catalogOverrides: [],
    mcpConnectTimeoutSeconds: 30,
    gateway: GW,
  };
  function portsRecording(calls: unknown[][]): AuthPorts {
    return {
      loginProviderIds: async () => ["anthropic"],
      providersWithoutCredentials: async (...args) => {
        calls.push(args);
        return [];
      },
      runLogin: async () => Promise.reject(new Error("unused")),
      interaction: () => ({ prompt: async () => "", notify: () => undefined }),
    };
  }

  test("AC-13 ensureCredentials checks the routed provider with the gateway", async () => {
    const calls: unknown[][] = [];
    const auth = await loadServerAuth({
      options: OPTIONS,
      overrides: [],
      ports: portsRecording(calls),
      logger: recordingLogger().logger,
    });
    await auth.ensureCredentials("anthropic/claude-x");
    expect(calls).toEqual([[["anthropic"], GW]]);
  });

  test("AC-14 no terminal login method for a routed provider", async () => {
    const auth = await loadServerAuth({
      options: OPTIONS,
      overrides: [],
      ports: portsRecording([]),
      logger: recordingLogger().logger,
    });
    expect(auth.methods).toEqual([]);
  });

  test("AC-15 a routed provider with a catalogOverrides entry is still checked", async () => {
    const calls: unknown[][] = [];
    const auth = await loadServerAuth({
      options: OPTIONS,
      overrides: [{ provider: "anthropic", models: [] }],
      ports: portsRecording(calls),
      logger: recordingLogger().logger,
    });
    await auth.ensureCredentials("anthropic/claude-x");
    expect(calls).toEqual([[["anthropic"], GW]]);
  });
});

describe("main with a gateway", () => {
  const realFetch = globalThis.fetch;
  const envBackup = { ...process.env };
  beforeEach(() => {
    process.env.NAX_GATEWAY_KEY = "gw-key";
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env = { ...envBackup };
    setAgentLogger(null);
  });

  function harness(readFile: ReadTextFile, env: Record<string, string> = {}) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const out: Buffer[] = [];
    stdout.on("data", (c: Buffer) => out.push(c));
    const err: string[] = [];
    const deps: MainDeps = {
      argv: [],
      env: { NAX_AGENT_MODE: "none", ...env },
      homedir: "/home/u",
      isTTY: false,
      auth: {
        loginProviderIds: async () => [],
        providersWithoutCredentials: async () => [],
        runLogin: async () => Promise.reject(new Error("unused")),
        interaction: () => ({ prompt: async () => "", notify: () => undefined }),
      },
      stdin,
      stdout,
      writeErr: (t) => err.push(t),
      readFile,
      onSignal: () => undefined,
    };
    const text = () => Buffer.concat(out).toString("utf8");
    const send = (m: unknown) => stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...(m as object) })}\n`);
    return { deps, stdin, text, err: () => err.join(""), send };
  }
  const HOME = (name: string) => `/home/u/.nax/${name}`;
  const reader =
    (map: Record<string, string>): ReadTextFile =>
    async (path) => {
      const text = map[path];
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return text;
    };

  test("AC-8/AC-9 a refusal exits 2 and goes to stderr", async () => {
    const h = harness(reader({ [HOME("config.json")]: gw({ url: "ftp://x" }) }));
    expect(await main(h.deps)).toBe(2);
    expect(h.err()).toContain("agent.native.gateway");
    expect(h.text()).toBe("");
  });

  test("AC-12 session/new then a prompt sends the model request to the gateway", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: Request | URL | string) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return new Response("{}", { status: 401, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const dir = await (await import("node:fs/promises")).mkdtemp(
      (await import("node:path")).join((await import("node:os")).tmpdir(), "gw-acp-"),
    );
    const h = harness(
      reader({
        [HOME("config.json")]: JSON.stringify({
          agent: { native: { gateway: GW } },
          models: { native: { balanced: "anthropic/claude-sonnet-5-5" } },
        }),
      }),
      { NAX_AGENT_SESSIONS_DIR: dir },
    );
    const exit = main(h.deps);
    h.send({ id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitForCondition(() => h.text().includes('"id":1'));
    h.send({ id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
    await waitForCondition(() => h.text().includes('"id":2'));
    const created = h
      .text()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .find((f) => f.id === 2);
    const sessionId = created.result.sessionId as string;
    h.send({
      id: 3,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "hi" }] },
    });
    await waitForCondition(() => urls.length > 0, 5000);
    expect(urls[0]?.startsWith("http://127.0.0.1:8060/p/anthropic")).toBe(true);
    h.stdin.end();
    await exit;
  });

  test("AC-16 a refusing reload keeps the previous options", async () => {
    let reads = 0;
    const good = JSON.stringify({ agent: { native: { gateway: GW } } });
    const bad = gw({ url: "ftp://x" });
    const h = harness(async (path) => {
      if (path !== HOME("config.json")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      reads += 1;
      return reads <= 1 ? good : bad;
    });
    const exit = main(h.deps);
    h.send({ id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitForCondition(() => h.text().includes('"id":1'));
    h.send({ id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } });
    await waitForCondition(() => h.text().includes('"id":2'));
    const reply = h
      .text()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .find((f) => f.id === 2);
    expect(reply.error).toBeDefined();
    expect(JSON.stringify(reply.error)).toContain("agent.native.gateway");
    expect(reads).toBeGreaterThan(1);
    expect(h.err()).toContain("agent.native.gateway");
    h.stdin.end();
    expect(await exit).toBe(0);
  });
});
