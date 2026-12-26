/**
 * Gateway precheck (US-011).
 *
 * `checkModelResolution` gains the gateway's own warnings — no gateway key, a
 * key lookup that threw, and `providers` naming `openai-codex` — and drops the
 * direct-destination warnings for providers the gateway routes: their host is
 * never contacted and their credential is never sent.
 *
 * The key lookup is driven through `_gatewayCheckDeps.hasGatewayKey` and the
 * catalog through `_modelResolutionDeps.resolveNative`, so no test reads a real
 * credential store or the bundled catalog. The one exception is AC-4, which
 * drives `runEnvironmentPrecheck` end to end against a failing exec helper —
 * that is the fault the report has to survive.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type NativeGatewayOptions, providersWithoutCredentials } from "@nathapp/nax-agent";
import { _resetCredentialStore } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeNaxConfig, makeSpawn, makeTempDir } from "@test/helpers";
import { NaxError } from "@/errors";
import {
  _gatewayCheckDeps,
  _modelResolutionDeps,
  _nativeCredentialDeps,
  checkGateway,
  checkModelResolution,
  runEnvironmentPrecheck,
} from "@/precheck";
import { _checkCliDeps } from "@/precheck/checks-cli";

const GW = "http://127.0.0.1:8060";
const gateway: NativeGatewayOptions = { url: GW };
/** The host a `catalogOverrides` baseUrl redirects to; distinct from GW so a message names one or the other. */
const REDIRECT_HOST = "redirect.test";
const REDIRECT_BASE_URL = `https://${REDIRECT_HOST}/v1`;

const originalGatewayDeps = { ..._gatewayCheckDeps };
const originalModelDeps = { ..._modelResolutionDeps };

beforeEach(() => {
  // The catalog lookup is not the subject here; every id resolves.
  _modelResolutionDeps.resolveNative = async () => ({ status: "resolved" });
});

afterEach(() => {
  Object.assign(_gatewayCheckDeps, originalGatewayDeps);
  Object.assign(_modelResolutionDeps, originalModelDeps);
});

/** A routed `catalogOverrides` entry for provider `provider`, optionally naming authEnv/baseUrl. */
function override(provider: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { provider, models: [{ id: "some-model" }], ...extra };
}

function configWith(overrides: readonly Record<string, unknown>[], gatewayValue: NativeGatewayOptions = gateway) {
  return {
    agent: { native: { gateway: gatewayValue, catalogOverrides: overrides } },
  };
}

describe("checkGateway", () => {
  test("returns nothing when no gateway is set", async () => {
    await expect(checkGateway(undefined)).resolves.toEqual([]);
  });

  test("returns nothing when the key is available and providers names nothing unroutable", async () => {
    _gatewayCheckDeps.hasGatewayKey = async () => true;
    await expect(checkGateway(gateway)).resolves.toEqual([]);
  });
});

describe("checkModelResolution — gateway key warnings", () => {
  test("AC-1: with a gateway and no gateway key, a warning names the gateway key", async () => {
    _gatewayCheckDeps.hasGatewayKey = async () => false;

    const checks = await checkModelResolution({ agent: { native: { gateway } } });

    const warning = checks.find((check) => check.tier === "warning" && check.message.includes("gateway key"));
    expect(warning).toBeDefined();
    expect(warning?.passed).toBe(false);
  });

  test("AC-2: with a gateway and a key available, no such warning appears", async () => {
    _gatewayCheckDeps.hasGatewayKey = async () => true;

    const checks = await checkModelResolution({ agent: { native: { gateway } } });

    expect(checks.filter((check) => check.message.includes("gateway key"))).toEqual([]);
    expect(checks.some((check) => !check.passed)).toBe(false);
  });

  test("AC-3: a key lookup that throws yields a warning naming the error code", async () => {
    _gatewayCheckDeps.hasGatewayKey = async () => {
      throw new NaxError("the helper exited 1", "CREDENTIAL_HELPER_FAILED", { stage: "credentials" });
    };

    const checks = await checkModelResolution({ agent: { native: { gateway } } });

    const warning = checks.find(
      (check) => check.tier === "warning" && check.message.includes("CREDENTIAL_HELPER_FAILED"),
    );
    expect(warning).toBeDefined();
    expect(warning?.passed).toBe(false);
  });
});

describe("checkModelResolution — gateway provider list", () => {
  test("AC-5: providers listing openai-codex yields a warning naming openai-codex", async () => {
    _gatewayCheckDeps.hasGatewayKey = async () => true;

    const checks = await checkModelResolution({
      agent: { native: { gateway: { ...gateway, providers: ["openai-codex"] } } },
    });

    const warning = checks.find((check) => check.tier === "warning" && check.message.includes("openai-codex"));
    expect(warning).toBeDefined();
    expect(warning?.passed).toBe(false);
  });
});

describe("checkModelResolution — routed providers drop the direct-destination warnings", () => {
  test("AC-6: a routed override's baseUrl emits no redirect warning", async () => {
    _gatewayCheckDeps.hasGatewayKey = async () => true;

    const checks = await checkModelResolution(configWith([override("anthropic", { baseUrl: REDIRECT_BASE_URL })]));

    expect(checks.filter((check) => check.message.includes(REDIRECT_HOST))).toEqual([]);
  });

  test("AC-7: a routed override declaring authEnv and baseUrl emits no catalog-endpoints warning", async () => {
    _gatewayCheckDeps.hasGatewayKey = async () => true;

    const checks = await checkModelResolution(
      configWith([override("anthropic", { baseUrl: REDIRECT_BASE_URL, authEnv: "STRATA_API_KEY" })]),
    );

    expect(checks.filter((check) => check.name === "catalog-endpoints")).toEqual([]);
    expect(checks.filter((check) => check.message.includes("STRATA_API_KEY"))).toEqual([]);
  });

  test("AC-8: an override the gateway does not route still emits the redirect warning", async () => {
    _gatewayCheckDeps.hasGatewayKey = async () => true;

    const checks = await checkModelResolution(
      configWith([override("anthropic", { baseUrl: REDIRECT_BASE_URL })], { ...gateway, providers: ["openai"] }),
    );

    const redirect = checks.find((check) => check.tier === "warning" && check.message.includes(REDIRECT_HOST));
    expect(redirect).toBeDefined();
    expect(redirect?.message).toContain("anthropic");
  });
});

describe("runEnvironmentPrecheck with a gateway whose key lookup throws", () => {
  let project: string;
  let globalDir: string;
  let savedGlobalDir: string | undefined;
  let savedSpawn: typeof _checkCliDeps.spawn;
  let savedProviders: typeof _nativeCredentialDeps.providersWithoutCredentials;

  beforeEach(() => {
    project = makeTempDir("nax-gw-precheck-project-");
    const git = (args: string[]) =>
      Bun.spawnSync(["git", ...args], { cwd: project, stdout: "ignore", stderr: "ignore" });
    git(["init"]);
    git(["config", "user.email", "test@test.com"]);
    git(["config", "user.name", "Test"]);
    writeFileSync(join(project, "README.md"), "# test");
    mkdirSync(join(project, "node_modules"), { recursive: true });
    git(["add", "."]);
    git(["commit", "-m", "init"]);

    // An exec helper that fails: the store read the key lookup makes rejects.
    globalDir = makeTempDir("nax-gw-precheck-global-");
    const helper = join(globalDir, "helper.sh");
    writeFileSync(helper, "#!/bin/sh\ncat > /dev/null\nexit 1\n");
    chmodSync(helper, 0o755);
    writeFileSync(
      join(globalDir, "config.json"),
      JSON.stringify({ auth: { source: "exec", exec: { command: [helper], timeoutMs: 5000 } } }),
    );

    savedGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
    process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
    savedSpawn = _checkCliDeps.spawn;
    _checkCliDeps.spawn = makeSpawn(() => ({ exitCode: 0 })).spawn;
    savedProviders = _nativeCredentialDeps.providersWithoutCredentials;
    _nativeCredentialDeps.providersWithoutCredentials = providersWithoutCredentials;
    _resetCredentialStore();
  });

  afterEach(() => {
    _nativeCredentialDeps.providersWithoutCredentials = savedProviders;
    _checkCliDeps.spawn = savedSpawn;
    if (savedGlobalDir === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
    else process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalDir;
    _resetCredentialStore();
    cleanupTempDir(project);
    cleanupTempDir(globalDir);
  });

  test("AC-4: the report still completes and carries the gateway warning", async () => {
    const result = await runEnvironmentPrecheck(makeNaxConfig({ agent: { native: { gateway } } }), project, {
      silent: true,
    });

    expect(Array.isArray(result.blockers)).toBe(true);
    const warning = result.warnings.find(
      (check) => check.tier === "warning" && check.message.includes("CREDENTIAL_HELPER_"),
    );
    expect(warning).toBeDefined();
    expect(typeof result.passed).toBe("boolean");
  });
});
