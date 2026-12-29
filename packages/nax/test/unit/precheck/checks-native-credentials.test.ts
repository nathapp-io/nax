/**
 * checkNativeCredentials: with native the built-in default agent, an install
 * whose only credential belongs to another provider must fail before a billed
 * call, not at the first request to the default tier map's provider.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { providersWithoutCredentials } from "@nathapp/nax-agent";
import { _resetCredentialStore, naxCredentialStore } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeNaxConfig, makeTempDir, withDepsRestore, withEnvVars } from "@test/helpers";
import {
  _nativeCredentialDeps,
  checkNativeCredentials,
  describeMissingNativeCredentials,
  findMissingNativeCredentials,
} from "@/precheck/checks";

const originalDeps = { ..._nativeCredentialDeps };

afterEach(() => {
  _nativeCredentialDeps.providersWithoutCredentials = originalDeps.providersWithoutCredentials;
});

describe("checkNativeCredentials", () => {
  test("blocks when a provider the default native map names has no credential, naming it and the fixes", async () => {
    const asked: string[][] = [];
    _nativeCredentialDeps.providersWithoutCredentials = mock(async (ids: readonly string[]) => {
      asked.push([...ids]);
      return ["anthropic"];
    });

    const check = await checkNativeCredentials(makeNaxConfig());

    expect(asked).toEqual([["anthropic"]]);
    expect(check.passed).toBe(false);
    expect(check.tier).toBe("blocker");
    expect(check.name).toBe("native-credentials");
    expect(check.message).toContain("anthropic");
    expect(check.message).toContain("nax auth login anthropic");
    expect(check.message).toContain('agent.default "claude"');
    expect(check.message).toContain("to use an ACP agent");
  });

  test("passes when every provider has a credential", async () => {
    _nativeCredentialDeps.providersWithoutCredentials = mock(async () => []);
    const check = await checkNativeCredentials(makeNaxConfig());
    expect(check.passed).toBe(true);
  });

  test("asks about each provider in the configured map once, from string and object entries", async () => {
    const asked: string[][] = [];
    _nativeCredentialDeps.providersWithoutCredentials = mock(async (ids: readonly string[]) => {
      asked.push([...ids]);
      return [];
    });
    await checkNativeCredentials(
      makeNaxConfig({
        models: {
          native: {
            fast: "openrouter/deepseek/deepseek-v4[high]",
            balanced: { provider: "minimax", model: "minimax/MiniMax-M3" },
            powerful: "openrouter/z-ai/glm-5.3",
          },
        },
      }),
    );
    expect(asked).toEqual([["openrouter", "minimax"]]);
  });

  test("names the tiers that use a missing provider", async () => {
    _nativeCredentialDeps.providersWithoutCredentials = mock(async () => ["anthropic"]);
    const check = await checkNativeCredentials(
      makeNaxConfig({ models: { native: { fast: "openrouter/deepseek/deepseek-v4" } } }),
    );
    // fast is overridden to openrouter; balanced/powerful keep the built-in anthropic ids.
    expect(check.message).toContain("models.native.balanced");
    expect(check.message).toContain("models.native.powerful");
    expect(check.message).not.toContain("models.native.fast");
  });

  test("skips providers declared in agent.native.catalogOverrides: they authenticate through the override", async () => {
    const asked: string[][] = [];
    _nativeCredentialDeps.providersWithoutCredentials = mock(async (ids: readonly string[]) => {
      asked.push([...ids]);
      return [];
    });
    await checkNativeCredentials(
      makeNaxConfig({
        models: {
          native: { fast: "lmstudio/qwen3", balanced: "lmstudio/qwen3", powerful: "anthropic/claude-opus-5-5" },
        },
        agent: {
          native: {
            catalogOverrides: [
              { provider: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1", models: [{ id: "qwen3" }] },
            ],
          },
        },
      }),
    );
    expect(asked).toEqual([["anthropic"]]);
  });

  test("skips an entry with no provider prefix instead of guessing one", async () => {
    const asked: string[][] = [];
    _nativeCredentialDeps.providersWithoutCredentials = mock(async (ids: readonly string[]) => {
      asked.push([...ids]);
      return [];
    });
    await checkNativeCredentials(
      makeNaxConfig({
        models: { native: { fast: "deepseek-v4", balanced: "openai/gpt-5.4", powerful: "openai/gpt-5.4" } },
      }),
    );
    expect(asked).toEqual([["openai"]]);
  });

  test("does not apply when the default agent is an acpx agent", async () => {
    const probe = mock(async () => ["anthropic"]);
    _nativeCredentialDeps.providersWithoutCredentials = probe;
    const check = await checkNativeCredentials(makeNaxConfig({ agent: { default: "claude" } }));
    expect(check.passed).toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });
});

/**
 * US-001: the provider map comes from the shared derivation through the
 * `_nativeCredentialDeps.nativeTierProviders` seam, so the precheck no longer
 * owns the rule and a caller outside nax can reuse it.
 */
describe("findMissingNativeCredentials", () => {
  withDepsRestore(_nativeCredentialDeps);

  test("AC7: asks the credential probe once, with the providers the shared derivation returns", async () => {
    const asked: string[][] = [];
    _nativeCredentialDeps.nativeTierProviders = mock(() => new Map([["x-provider", ["fast"]]]));
    _nativeCredentialDeps.providersWithoutCredentials = mock(async (ids: readonly string[]) => {
      asked.push([...ids]);
      return [];
    });

    await findMissingNativeCredentials(makeNaxConfig({ agent: { default: "native" } }));

    expect(asked).toEqual([["x-provider"]]);
  });

  test("AC8: reports each missing provider with the tiers the shared derivation gave it", async () => {
    _nativeCredentialDeps.nativeTierProviders = mock(() => new Map([["x-provider", ["fast"]]]));
    _nativeCredentialDeps.providersWithoutCredentials = mock(async () => ["x-provider"]);

    const missing = await findMissingNativeCredentials(makeNaxConfig({ agent: { default: "native" } }));

    expect(missing).toEqual([{ provider: "x-provider", tiers: ["fast"] }]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// US-011: a routed provider's credential is the gateway key. Its own stored
// entry is never read, so a stored key of its own does not satisfy the check.
// ─────────────────────────────────────────────────────────────────────────────

const GATEWAY_URL = "http://127.0.0.1:8060";

const gatewayConfig = () => makeNaxConfig({ agent: { default: "native", native: { gateway: { url: GATEWAY_URL } } } });
const codexGatewayConfig = () =>
  makeNaxConfig({
    agent: { default: "native", native: { gateway: { url: GATEWAY_URL, providers: ["openai-codex"] } } },
    models: {
      native: { fast: "openai-codex/gpt-5.4", balanced: "openai-codex/gpt-5.4", powerful: "openai-codex/gpt-5.4" },
    },
  });

/**
 * Run `fn` against a fresh isolated global config dir, optionally holding a
 * stored api-key credential, with the real `providersWithoutCredentials`
 * installed on the seam (preload stubs it to "all credentialed").
 */
async function withGatewayStore(
  options: { readonly providerId?: string; readonly env: Readonly<Record<string, string | undefined>> },
  fn: () => Promise<void>,
): Promise<void> {
  const dir = makeTempDir("nax-precheck-gw-cred-");
  try {
    await withEnvVars({ NAX_GLOBAL_CONFIG_DIR: dir, ...options.env }, async () => {
      _resetCredentialStore();
      if (options.providerId !== undefined) {
        await naxCredentialStore().modify(options.providerId, async () => ({
          kind: "api-key",
          key: "sk-stored-direct",
        }));
      }
      _nativeCredentialDeps.providersWithoutCredentials = providersWithoutCredentials;
      try {
        await fn();
      } finally {
        _resetCredentialStore();
      }
    });
  } finally {
    cleanupTempDir(dir);
  }
}

describe("findMissingNativeCredentials with a gateway", () => {
  withDepsRestore(_nativeCredentialDeps);

  test("AC-9: a routed tier provider with its own stored key and no gateway key is reported missing", async () => {
    await withGatewayStore({ providerId: "anthropic", env: { NAX_GATEWAY_KEY: undefined } }, async () => {
      const missing = await findMissingNativeCredentials(gatewayConfig());

      expect(missing.map((entry) => entry.provider)).toEqual(["anthropic"]);
      expect(missing[0]?.gatewayKeyEnv).toBe("NAX_GATEWAY_KEY");
    });
  });

  test("AC-10: with a gateway key no routed tier provider is reported missing", async () => {
    await withGatewayStore({ env: { NAX_GATEWAY_KEY: "gw-key" } }, async () => {
      expect(await findMissingNativeCredentials(gatewayConfig())).toEqual([]);
    });
  });

  test("AC-6: listed Codex tier is satisfied by the gateway key", async () => {
    await withGatewayStore({ env: { NAX_GATEWAY_KEY: "gw-key" } }, async () => {
      const missing = await findMissingNativeCredentials(codexGatewayConfig());
      expect(missing.some((entry) => entry.provider === "openai-codex")).toBe(false);
    });
  });

  test("AC-7: stored Codex sign-in does not satisfy a routed request without gateway key", async () => {
    await withGatewayStore({ providerId: "openai-codex", env: { NAX_GATEWAY_KEY: undefined } }, async () => {
      const missing = await findMissingNativeCredentials(codexGatewayConfig());
      const entry = missing.find((item) => item.provider === "openai-codex");
      expect(entry).toBeDefined();
      expect(entry?.gatewayKeyEnv).toBe("NAX_GATEWAY_KEY");
    });
  });
});

describe("describeMissingNativeCredentials with a routed provider", () => {
  const routed = { provider: "anthropic", tiers: ["powerful"], gatewayKeyEnv: "NAX_GATEWAY_KEY" };

  test("AC-11: names the NAX_GATEWAY_KEY variable", () => {
    const text = describeMissingNativeCredentials([routed]);

    expect(text).toContain("NAX_GATEWAY_KEY");
    expect(text).toContain("gateway");
  });

  test("AC-12: names the configured keyEnv variable", () => {
    const text = describeMissingNativeCredentials([{ ...routed, gatewayKeyEnv: "EXAMPLE_GATEWAY_KEY" }]);

    expect(text).toContain("EXAMPLE_GATEWAY_KEY");
  });

  test("AC-13: does not suggest nax auth login for the routed provider", () => {
    expect(describeMissingNativeCredentials([routed])).not.toContain("nax auth login");
  });

  test("AC-14: still suggests nax auth login for a direct provider missing beside it", () => {
    const text = describeMissingNativeCredentials([routed, { provider: "openai", tiers: ["fast"] }]);

    expect(text).toContain("nax auth login openai");
    expect(text).not.toContain("nax auth login anthropic");
  });
});
