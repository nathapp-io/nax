/** US-012 — `nax auth list` shows the gateway and routed providers; cooldowns and hints use the gateway credential. */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { _authDeps, _resetCredentialStore, naxCredentialStore } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeAgentAdapter, makeAgentRegistry, makeTempDir } from "@test/helpers";
import { _agentManagerDeps, AgentManager } from "@/agents/manager";
import { _cliAuthDeps, authListCommand } from "@/cli/auth";
import { collectAuthList } from "@/cli/auth-list";
import { NaxConfigSchema } from "@/config/schemas";
import type { AdapterFailure } from "@/context/engine";

const URL_ = "http://127.0.0.1:8060";
const SENTINEL = "sentinel-gw-key-12345";
let dir: string;
let out: string[];
const savedDir = process.env.NAX_GLOBAL_CONFIG_DIR;
const savedKey = process.env.NAX_GATEWAY_KEY;
const realAmbient = _authDeps.ambientAuthAvailable;
const realLog = _cliAuthDeps.log;
const realDeps = { ..._agentManagerDeps };

function writeConfig(config: unknown, file = "config.json"): void {
  writeFileSync(join(dir, file), JSON.stringify(config), "utf8");
  _resetCredentialStore();
}
function gw(extra: Record<string, unknown> = {}) {
  return { agent: { native: { gateway: { url: URL_, ...extra } } } };
}
async function storeKey(providerId: string, key: string): Promise<void> {
  await naxCredentialStore().modify(providerId, async () => ({ kind: "api-key", key }));
}

beforeEach(() => {
  out = [];
  _cliAuthDeps.log = (text: string) => {
    out.push(text);
  };
  dir = makeTempDir("nax-auth-gw-");
  process.env.NAX_GLOBAL_CONFIG_DIR = dir;
  delete process.env.NAX_GATEWAY_KEY;
  _resetCredentialStore();
  _authDeps.ambientAuthAvailable = mock(async () => false);
});
afterEach(() => {
  _authDeps.ambientAuthAvailable = realAmbient;
  _cliAuthDeps.log = realLog;
  Object.assign(_agentManagerDeps, realDeps);
  process.env.NAX_GLOBAL_CONFIG_DIR = savedDir;
  if (savedKey === undefined) delete process.env.NAX_GATEWAY_KEY;
  else process.env.NAX_GATEWAY_KEY = savedKey;
  _resetCredentialStore();
  cleanupTempDir(dir);
});

describe("collectAuthList with a gateway", () => {
  test("AC-2: gateway provider description documents Codex routing", async () => {
    const { FIELD_DESCRIPTIONS } = await import("@/cli/config-descriptions");
    expect(FIELD_DESCRIPTIONS["agent.native.gateway.providers"]).toContain(
      "Omit to route every provider, openai-codex included",
    );
  });
  test("AC-1/AC-2/AC-3: url, providers and keyAvailable", async () => {
    writeConfig(gw({ providers: ["anthropic"] }));
    await storeKey("gateway", "k");
    const report = await collectAuthList([]);
    expect(report.gateway).toEqual({ url: URL_, providers: ["anthropic"], keyAvailable: true });
  });

  test("AC-4/5/6: a throwing key lookup gives keyAvailable false, the error code, and still lists providers", async () => {
    const script = join(dir, "helper.sh");
    writeFileSync(script, "#!/bin/sh\ncat >/dev/null\nexit 1\n");
    chmodSync(script, 0o755);
    writeConfig({
      ...gw(),
      auth: { source: "exec", exec: { command: [script], timeoutMs: 10_000 }, onChange: "warn" },
    });
    const report = await collectAuthList(["anthropic"]);
    expect(report.gateway?.keyAvailable).toBe(false);
    expect(report.gateway?.error).toBe("CREDENTIAL_HELPER_FAILED");
    expect(report.providers.map((p) => p.providerId)).toContain("anthropic");
  });

  test("AC-7: the gateway credential entry is not a provider row", async () => {
    writeConfig(gw());
    await storeKey("gateway", "k");
    await storeKey("anthropic", "a");
    const report = await collectAuthList([]);
    expect(report.providers.map((p) => p.providerId)).toEqual(["anthropic"]);
  });

  test("AC-8/AC-9: a routed row is flagged and unavailable without a gateway key", async () => {
    writeConfig(gw());
    await storeKey("anthropic", "a");
    const row = (await collectAuthList([])).providers[0];
    expect(row?.routed).toBe(true);
    expect(row?.available).toBe(false);
  });

  test("AC-10: a routed row with no credential is available with a gateway key", async () => {
    writeConfig(gw());
    process.env.NAX_GATEWAY_KEY = SENTINEL;
    const row = (await collectAuthList(["anthropic"])).providers[0];
    expect(row?.available).toBe(true);
  });

  test("AC-4: listed Codex provider is routed and available with the gateway key", async () => {
    writeConfig(gw({ providers: ["openai-codex"] }));
    process.env.NAX_GATEWAY_KEY = SENTINEL;
    const row = (await collectAuthList(["openai-codex"])).providers.find((p) => p.providerId === "openai-codex");
    expect(row?.routed).toBe(true);
    expect(row?.available).toBe(true);
  });

  test("AC-5: Codex is routed when providers is omitted", async () => {
    writeConfig(gw());
    process.env.NAX_GATEWAY_KEY = SENTINEL;
    const row = (await collectAuthList(["openai-codex"])).providers.find((p) => p.providerId === "openai-codex");
    expect(row?.routed).toBe(true);
  });

  test("Codex is not routed when providers does not list it", async () => {
    writeConfig(gw({ providers: ["anthropic"] }));
    process.env.NAX_GATEWAY_KEY = SENTINEL;
    const row = (await collectAuthList(["openai-codex"])).providers.find((p) => p.providerId === "openai-codex");
    expect(row).toBeDefined();
    expect(row && "routed" in row).toBe(false);
  });

  test("AC-11: a provider that is not routed has no routed property", async () => {
    writeConfig(gw({ providers: ["anthropic"] }));
    const rows = (await collectAuthList(["anthropic", "openai"])).providers;
    expect("routed" in (rows.find((p) => p.providerId === "openai") ?? { routed: 1 })).toBe(false);
    expect(rows.find((p) => p.providerId === "anthropic")?.routed).toBe(true);
  });

  test("AC-12: no gateway means no gateway property", async () => {
    writeConfig({});
    expect("gateway" in (await collectAuthList([]))).toBe(false);
  });
});

describe("authListCommand with a gateway", () => {
  test("AC-13/AC-14: prints the URL and marks routed rows", async () => {
    writeConfig(gw());
    await storeKey("anthropic", "a");
    expect(await authListCommand([])).toBe(0);
    expect(out.some((l) => l.includes(URL_))).toBe(true);
    expect(out.some((l) => l.includes("anthropic") && l.includes("via gateway"))).toBe(true);
  });

  test("AC-15: json output never contains the key", async () => {
    writeConfig(gw());
    process.env.NAX_GATEWAY_KEY = SENTINEL;
    await authListCommand([], { json: true });
    expect(out.join("\n")).not.toContain(SENTINEL);
  });

  test("AC-16: an invalid gateway block prints GATEWAY_CONFIG_INVALID", async () => {
    writeConfig({ agent: { native: { gateway: { url: "not a url" } } } });
    expect(await authListCommand([], { json: true })).toBe(1);
    expect(JSON.parse(out.join("\n")).error.code).toBe("GATEWAY_CONFIG_INVALID");
  });

  test("AC-17: prints the URL with an env-only key and no rows", async () => {
    writeConfig(gw());
    process.env.NAX_GATEWAY_KEY = SENTINEL;
    await authListCommand([]);
    expect(out.some((l) => l.includes(URL_))).toBe(true);
    expect(out.join("\n")).not.toContain(SENTINEL);
  });

  test("AC-18: a gateway only in config.local.json is shown", async () => {
    writeConfig({});
    writeConfig(gw(), "config.local.json");
    await authListCommand([]);
    expect(out.some((l) => l.includes(URL_))).toBe(true);
  });
});

describe("gateway auth cooldowns and hints", () => {
  const AUTH: AdapterFailure = { outcome: "fail-auth", category: "availability", retriable: false, message: "401" };
  let fingerprint: string;
  let reads: string[];
  const managers: AgentManager[] = [];

  function build(keyEnv?: string): AgentManager {
    const config = NaxConfigSchema.parse({
      agent: {
        protocol: "hybrid",
        default: "native",
        native: { gateway: { url: URL_, ...(keyEnv ? { keyEnv } : {}) } },
      },
      models: { native: { balanced: "anthropic/claude-sonnet-4-5" } },
    });
    const logger = { info: mock(() => {}), warn: mock(() => {}), debug: mock(() => {}) };
    const m = new AgentManager(config, makeAgentRegistry({ getAgent: () => makeAgentAdapter({}) }), {
      models: config.models,
      logger,
    });
    managers.push(m);
    return m;
  }

  beforeEach(() => {
    fingerprint = "aaa";
    reads = [];
    _agentManagerDeps.servedAuth = (id: string) => (id === "gateway" ? { fingerprint, source: "file" } : undefined);
    _agentManagerDeps.readCredential = async (id: string) => {
      reads.push(id);
    };
    _agentManagerDeps.listStoredProviders = async () => [{ providerId: "gateway", kind: "api-key" }];
  });
  afterEach(() => {
    for (const m of managers) m.close();
    managers.length = 0;
  });

  test("AC-19/AC-20: the re-login notice names the gateway credential", async () => {
    const m = build();
    await m.reportAuthFailure("native", AUTH, "balanced");
    const [notice] = m.authRelogins();
    expect(notice?.message).toBe(
      'Gateway key was rejected for anthropic. Replace the "gateway" credential with nax auth import, or update NAX_GATEWAY_KEY.',
    );
    expect(notice?.message).not.toContain("nax auth login");
  });

  test("AC-21/22/23: cooldown follows the gateway credential fingerprint", async () => {
    const m = build();
    m.markUnavailable("native", AUTH, "balanced");
    await m.refreshAuthCooldowns();
    expect(m.isUnavailable("native", "balanced")).toBe(true);
    fingerprint = "bbb";
    reads.length = 0;
    await m.refreshAuthCooldowns();
    expect(m.isUnavailable("native", "balanced")).toBe(false);
    expect(reads).not.toContain("anthropic");
    expect(reads).toContain("gateway");
  });

  test("AC-24: a changed gateway key removes the notice", async () => {
    const m = build();
    await m.reportAuthFailure("native", AUTH, "balanced");
    expect(m.authRelogins()).toHaveLength(1);
    fingerprint = "bbb";
    await m.refreshAuthCooldowns();
    expect(m.authRelogins()).toHaveLength(0);
  });
});
