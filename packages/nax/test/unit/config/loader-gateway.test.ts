/**
 * `agent.native.gateway` — the nax config key (US-008): the schema field and
 * type, the global-only refusal, the strip-env fold and the field descriptions.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { assertNaxError, cleanupTempDir, makeTempDir } from "@test/helpers";
import { FIELD_DESCRIPTIONS } from "@/cli/config-descriptions";
import { DEFAULT_CONFIG, NaxConfigSchema } from "@/config";
import { _clearRootConfigCache, loadConfig, loadConfigForWorkdir } from "@/config/loader";
import { _clearPackageConfigCache } from "@/config/package-config-cache";
import type { NaxError } from "@/errors";

const GATEWAY_URL = "https://gateway.example.test/p";

let dir: string;
let globalDir: string;
let savedGlobalDir: string | undefined;
let savedProfile: string | undefined;

beforeEach(() => {
  dir = makeTempDir("nax-loader-gateway-");
  mkdirSync(join(dir, ".nax"), { recursive: true });
  globalDir = join(dir, ".global-nax");
  mkdirSync(globalDir, { recursive: true });
  savedGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
  savedProfile = process.env.NAX_PROFILE;
  process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
  delete process.env.NAX_PROFILE;
  _clearRootConfigCache();
  _clearPackageConfigCache();
});

afterEach(() => {
  cleanupTempDir(dir);
  if (savedGlobalDir === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
  else process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalDir;
  if (savedProfile === undefined) delete process.env.NAX_PROFILE;
  else process.env.NAX_PROFILE = savedProfile;
  _clearRootConfigCache();
  _clearPackageConfigCache();
});

const writeJson = (relative: string, data: unknown) => Bun.write(join(dir, relative), JSON.stringify(data));
const writeGlobal = (data: unknown) => writeJson(".global-nax/config.json", data);
const writeProject = (data: unknown) => writeJson(".nax/config.json", data);
const writePackage = (packageDir: string, data: unknown) => writeJson(`.nax/mono/${packageDir}/config.json`, data);

async function rejection(load: () => Promise<unknown>): Promise<NaxError> {
  try {
    await load();
  } catch (err) {
    assertNaxError(err, "gateway config refusal");
    return err;
  }
  throw new Error("expected a NaxError, but the call resolved");
}

describe("agent.native.gateway — schema and loading", () => {
  test("AC-1: the default config has no gateway property under agent.native", () => {
    const defaultNative = DEFAULT_CONFIG.agent?.native;
    const parsedNative = NaxConfigSchema.parse({}).agent.native;

    expect(defaultNative).toBeDefined();
    expect(Object.hasOwn(defaultNative ?? {}, "gateway")).toBe(false);
    expect(Object.hasOwn(parsedNative, "gateway")).toBe(false);
    // The key is optional with no default: it appears only when a config sets it.
    const gateway = { url: GATEWAY_URL };
    const withGateway = NaxConfigSchema.parse({ agent: { native: { gateway } } });
    expect(withGateway.agent.native?.gateway).toEqual(gateway);
  });

  test("AC-1: global fallback direct loads into the merged config", async () => {
    await writeGlobal({ agent: { native: { gateway: { url: GATEWAY_URL, fallback: "direct" } } } });

    const config = await loadConfig(dir);

    expect(config.agent?.native?.gateway?.fallback).toBe("direct");
  });

  test("AC-2: a project gateway fallback is refused", async () => {
    await writeProject({ agent: { native: { gateway: { url: GATEWAY_URL, fallback: "direct" } } } });

    const err = await rejection(() => loadConfig(dir));

    expect(err.code).toBe("GATEWAY_CONFIG_NOT_GLOBAL");
  });

  test("AC: loadConfig returns the global gateway object under config.agent.native.gateway", async () => {
    const gateway = { url: GATEWAY_URL, providers: ["anthropic"] };
    await writeGlobal({ agent: { native: { gateway } } });

    const config = await loadConfig(dir);

    expect(config.agent?.native?.gateway).toEqual(gateway);
  });

  test("AC-3: a remote plain-http gateway without allowInsecureHttp rejects naming agent.native.gateway.url", async () => {
    await writeGlobal({ agent: { native: { gateway: { url: "http://gateway.example.test/p" } } } });

    const err = await rejection(() => loadConfig(dir));

    expect(err.code).toBe("CONFIG_SCHEMA_INVALID");
    expect(err.message).toContain("agent.native.gateway.url");
  });
});

describe("agent.native.gateway — global-only refusal", () => {
  test("AC-4: a project config.json setting the gateway throws GATEWAY_CONFIG_NOT_GLOBAL", async () => {
    await writeProject({ agent: { native: { gateway: { url: GATEWAY_URL } } } });

    const err = await rejection(() => loadConfig(dir));

    expect(err.code).toBe("GATEWAY_CONFIG_NOT_GLOBAL");
  });

  test("AC-5: a project config.local.json setting the gateway throws GATEWAY_CONFIG_NOT_GLOBAL", async () => {
    await writeProject({});
    await writeJson(".nax/config.local.json", { agent: { native: { gateway: { url: GATEWAY_URL } } } });

    const err = await rejection(() => loadConfig(dir));

    expect(err.code).toBe("GATEWAY_CONFIG_NOT_GLOBAL");
  });

  test("AC-6: a selected profile setting the gateway throws GATEWAY_CONFIG_NOT_GLOBAL", async () => {
    mkdirSync(join(dir, ".nax", "profiles"), { recursive: true });
    await writeJson(".nax/profiles/team.json", { agent: { native: { gateway: { url: GATEWAY_URL } } } });

    const err = await rejection(() => loadConfig(dir, { profile: "team" }));

    expect(err.code).toBe("GATEWAY_CONFIG_NOT_GLOBAL");
  });

  test("AC-7: CLI overrides setting the gateway throw GATEWAY_CONFIG_NOT_GLOBAL", async () => {
    const err = await rejection(() => loadConfig(dir, { agent: { native: { gateway: { url: GATEWAY_URL } } } }));

    expect(err.code).toBe("GATEWAY_CONFIG_NOT_GLOBAL");
  });

  test("AC-8: loadConfigForWorkdir with a package config setting the gateway throws GATEWAY_CONFIG_NOT_GLOBAL", async () => {
    await writeGlobal({ quality: { commands: { test: "bun test" } } });
    await writeProject({});
    await writePackage("packages/a", { agent: { native: { gateway: { url: GATEWAY_URL } } } });

    const err = await rejection(() => loadConfigForWorkdir(join(dir, ".nax", "config.json"), "packages/a"));

    expect(err.code).toBe("GATEWAY_CONFIG_NOT_GLOBAL");
  });

  test("AC-9: the refusal names agent.native.gateway and omits the configured URL", async () => {
    const secretUrl = "https://gateway-secret-host.example.test/p";
    await writeProject({ agent: { native: { gateway: { url: secretUrl } } } });

    const err = await rejection(() => loadConfig(dir));

    expect(err.message).toContain("agent.native.gateway");
    expect(err.message).not.toContain("gateway-secret-host");
    expect(JSON.stringify(err.context)).not.toContain("gateway-secret-host");
  });

  test("AC-10: a package transportRetry override keeps the root gateway", async () => {
    const gateway = { url: GATEWAY_URL };
    await writeGlobal({ agent: { native: { gateway } } });
    await writeProject({});
    await writePackage("packages/a", { agent: { native: { transportRetry: { maxAttempts: 7 } } } });

    const config = await loadConfigForWorkdir(join(dir, ".nax", "config.json"), "packages/a");

    expect(config.agent?.native?.gateway).toEqual(gateway);
    expect(config.agent?.native?.transportRetry?.maxAttempts).toBe(7);
  });
});

describe("agent.native.gateway — quality.stripEnvVars fold", () => {
  test("AC-11: a gateway with no keyEnv strips the default NAX_GATEWAY_KEY", async () => {
    await writeGlobal({ agent: { native: { gateway: { url: GATEWAY_URL } } } });

    const config = await loadConfig(dir);

    expect(config.quality.stripEnvVars).toContain("NAX_GATEWAY_KEY");
  });

  test("AC-12: a gateway with keyEnv strips that variable name", async () => {
    await writeGlobal({
      agent: { native: { gateway: { url: GATEWAY_URL, keyEnv: "EXAMPLE_GATEWAY_KEY" } } },
    });

    const config = await loadConfig(dir);

    expect(config.quality.stripEnvVars).toContain("EXAMPLE_GATEWAY_KEY");
  });

  test("AC-13: with no gateway the strip list does not carry NAX_GATEWAY_KEY", async () => {
    // The fold still runs (extraStripEnvVars lands in the list) — it just adds no gateway key.
    await writeGlobal({
      quality: { commands: { test: "bun test" }, extraStripEnvVars: ["EXAMPLE_EXTRA_KEY"] },
    });

    const config = await loadConfig(dir);

    expect(config.quality.stripEnvVars).toContain("EXAMPLE_EXTRA_KEY");
    expect(config.quality.stripEnvVars).not.toContain("NAX_GATEWAY_KEY");
  });
});

describe("agent.native.gateway — FIELD_DESCRIPTIONS", () => {
  test("AC-14: the gateway description names nax auth import and NAX_GATEWAY_KEY", () => {
    const description = FIELD_DESCRIPTIONS["agent.native.gateway"];

    expect(description).toBeString();
    expect(description).toContain("nax auth import");
    expect(description).toContain("NAX_GATEWAY_KEY");
  });

  test('AC-4: fallback description explains what happens when it "cannot be reached"', () => {
    expect(FIELD_DESCRIPTIONS["agent.native.gateway.fallback"]).toContain("cannot be reached");
  });

  test("AC-14: every gateway field has its own description", () => {
    const fields = ["url", "allowInsecureHttp", "providers", "keyEnv", "tagHeader"];

    const undocumented = fields.filter(
      (field) => (FIELD_DESCRIPTIONS[`agent.native.gateway.${field}`]?.trim().length ?? 0) === 0,
    );

    expect(undocumented).toEqual([]);
  });
});
