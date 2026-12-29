/**
 * With `agent.native.gateway.fallback: "direct"` a routed provider can still be
 * called on its own host with its own credential, so precheck has to say what is
 * missing before the gateway goes down rather than after.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { NativeGatewayOptions } from "@nathapp/nax-agent";
import { cleanupTempDir, makeNaxConfig, makeSpawn, makeTempDir } from "@test/helpers";
import { NaxError } from "@/errors";
import {
  _gatewayCheckDeps,
  _modelResolutionDeps,
  _nativeCredentialDeps,
  checkGatewayFallbackCredentials,
  checkModelResolution,
  runEnvironmentPrecheck,
} from "@/precheck";
import { _checkCliDeps } from "@/precheck/checks-cli";

const DIRECT: NativeGatewayOptions = { url: "http://127.0.0.1:8060", fallback: "direct" };
const ROUTED_ONLY: NativeGatewayOptions = { url: "http://127.0.0.1:8060" };

const originalCredentialDeps = { ..._nativeCredentialDeps };
const originalGatewayDeps = { ..._gatewayCheckDeps };
const originalModelDeps = { ..._modelResolutionDeps };

beforeEach(() => {
  _gatewayCheckDeps.hasGatewayKey = async () => true;
  _modelResolutionDeps.env = {};
  _modelResolutionDeps.resolveNative = async () => ({ status: "resolved" });
});

afterEach(() => {
  Object.assign(_nativeCredentialDeps, originalCredentialDeps);
  Object.assign(_gatewayCheckDeps, originalGatewayDeps);
  Object.assign(_modelResolutionDeps, originalModelDeps);
});

/** Every provider in `missing` has no credential; records what was asked. */
function stubMissing(missing: readonly string[]) {
  const probe = mock(async (ids: readonly string[], _gateway?: NativeGatewayOptions) =>
    ids.filter((id) => missing.includes(id)),
  );
  _nativeCredentialDeps.providersWithoutCredentials = probe;
  return probe;
}

function config(gateway: NativeGatewayOptions | undefined, native: Record<string, unknown> = {}, agent?: string) {
  return makeNaxConfig({
    agent: {
      ...(agent !== undefined ? { default: agent } : {}),
      native: { ...(gateway ? { gateway } : {}), ...native },
    },
    models: { native: { fast: "deepseek/a", balanced: "openrouter/b/c", powerful: "deepseek/d" } },
  });
}

describe("checkGatewayFallbackCredentials", () => {
  test("warns, never blocks, naming the routed providers without their own credential", async () => {
    const probe = stubMissing(["deepseek"]);
    const checks = await checkGatewayFallbackCredentials(config(DIRECT));

    expect(checks).toHaveLength(1);
    expect(checks[0]?.tier).toBe("warning");
    expect(checks[0]?.passed).toBe(false);
    expect(checks[0]?.message).toContain("deepseek (models.native.fast, models.native.powerful)");
    expect(checks[0]?.message).toContain("nax auth login deepseek");
    expect(checks[0]?.message).not.toContain("openrouter");
    // Asked without the gateway: with it, the gateway key would count as the credential.
    expect(probe.mock.calls).toEqual([[["deepseek", "openrouter"]]]);
  });

  test("says nothing when every routed provider has its own credential", async () => {
    stubMissing([]);
    await expect(checkGatewayFallbackCredentials(config(DIRECT))).resolves.toEqual([]);
  });

  test.each([
    ["no gateway", undefined, undefined],
    ["a gateway without the fallback", ROUTED_ONLY, undefined],
    ["another default agent", DIRECT, "claude"],
  ])("does not read credentials with %s", async (_name, gateway, agent) => {
    const probe = stubMissing(["deepseek", "openrouter"]);
    await expect(checkGatewayFallbackCredentials(config(gateway, {}, agent))).resolves.toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  test("asks only about routed providers", async () => {
    const probe = stubMissing(["deepseek", "openrouter"]);
    const checks = await checkGatewayFallbackCredentials(config({ ...DIRECT, providers: ["openrouter"] }));
    expect(probe.mock.calls).toEqual([[["openrouter"]]]);
    expect(checks[0]?.message).not.toContain("deepseek");
  });

  test.each([
    ["baseUrl", { baseUrl: "https://local.test/v1" }],
    ["authEnv", { authEnv: "DEEPSEEK_KEY" }],
    ["headers", { headers: { "x-key": "v" } }],
  ])("skips a provider whose catalog override sets %s", async (_name, extra) => {
    const probe = stubMissing(["deepseek", "openrouter"]);
    await checkGatewayFallbackCredentials(
      config(DIRECT, { catalogOverrides: [{ provider: "deepseek", models: [], ...extra }] }),
    );
    expect(probe.mock.calls).toEqual([[["openrouter"]]]);
  });

  test("still asks about a provider whose override only adds models", async () => {
    const probe = stubMissing(["deepseek"]);
    const checks = await checkGatewayFallbackCredentials(
      config(DIRECT, { catalogOverrides: [{ provider: "deepseek", models: [] }] }),
    );
    expect(probe.mock.calls).toEqual([[["deepseek", "openrouter"]]]);
    expect(checks[0]?.message).toContain("deepseek");
  });

  test("nax precheck reports it as a warning, also when a blocker fails", async () => {
    const project = makeTempDir("nax-gw-fallback-");
    const savedSpawn = _checkCliDeps.spawn;
    _checkCliDeps.spawn = makeSpawn(() => ({ exitCode: 0 })).spawn;
    // The blocker asks with the gateway and is satisfied; the fallback check asks without it.
    _nativeCredentialDeps.providersWithoutCredentials = mock(
      async (_ids: readonly string[], gateway?: NativeGatewayOptions) => (gateway === undefined ? ["deepseek"] : []),
    );
    try {
      const git = (args: string[]) =>
        Bun.spawnSync(["git", ...args], { cwd: project, stdout: "ignore", stderr: "ignore" });
      git(["init"]);
      git(["config", "user.email", "test@test.com"]);
      git(["config", "user.name", "Test"]);
      git(["commit", "--allow-empty", "-m", "init"]);
      const result = await runEnvironmentPrecheck(config(DIRECT), project, { silent: true });
      expect(result.warnings.map((check) => check.name)).toContain("gateway-fallback");
      expect(result.blockers.map((check) => check.name)).not.toContain("gateway-fallback");
    } finally {
      _checkCliDeps.spawn = savedSpawn;
      cleanupTempDir(project);
    }
  });

  test("a credential fault is a warning naming its code", async () => {
    _nativeCredentialDeps.providersWithoutCredentials = mock(async () => {
      throw new NaxError("helper failed", "CREDENTIAL_HELPER_FAILED", { stage: "credentials" });
    });
    const checks = await checkGatewayFallbackCredentials(config(DIRECT));
    expect(checks[0]?.tier).toBe("warning");
    expect(checks[0]?.message).toContain("CREDENTIAL_HELPER_FAILED");
  });
});

describe("checkModelResolution — overrides of routed providers", () => {
  const overrides = [
    { provider: "local", baseUrl: "http://192.0.2.7/v1", allowInsecureHttp: true, authEnv: "LOCAL_KEY", models: [] },
  ];

  test("with the fallback, the direct-destination warnings return and say when they apply", async () => {
    const checks = await checkModelResolution({ agent: { native: { gateway: DIRECT, catalogOverrides: overrides } } });
    const messages = checks.filter((check) => check.tier === "warning").map((check) => check.message);
    expect(messages.some((m) => m.includes("redirects provider"))).toBe(true);
    expect(messages.some((m) => m.includes("unencrypted"))).toBe(true);
    expect(messages.some((m) => m.includes("LOCAL_KEY is unset"))).toBe(true);
    for (const message of messages) expect(message).toContain("only when the gateway cannot be reached");
  });

  test("a provider the gateway does not route keeps its warning unqualified", async () => {
    const gateway = { ...DIRECT, providers: ["openrouter"] };
    const checks = await checkModelResolution({ agent: { native: { gateway, catalogOverrides: overrides } } });
    const redirect = checks.find((check) => check.message.includes("redirects provider"));
    expect(redirect).toBeDefined();
    expect(redirect?.message).not.toContain("only when the gateway cannot be reached");
  });

  test("without the fallback, a routed override still earns no warning", async () => {
    const checks = await checkModelResolution({
      agent: { native: { gateway: ROUTED_ONLY, catalogOverrides: overrides } },
    });
    expect(checks.filter((check) => check.tier === "warning")).toEqual([]);
  });
});
