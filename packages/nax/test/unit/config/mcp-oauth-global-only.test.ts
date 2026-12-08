/**
 * The global-only MCP machine-sign-in rule at every non-global config layer (US-004).
 *
 * `mcp.servers.<id>.oauth.clientSecretEnv` and `.oauth.grant: "client_credentials"` are the
 * machine's identity, not the repository's: only the global operator config
 * (`~/.nax/config.json`, `~/.nax/config.local.json`) may name them. Every other layer — the
 * project config, its local sibling, a profile, a per-package override and the CLI — fails the
 * load with `NaxError` code `MCP_OAUTH_CONFIG_NOT_GLOBAL`, naming the key path and the layer.
 *
 * The guard reads raw layer keys, before env resolution and before a merge or whitelist can
 * erase provenance, so the value of the named secret variable is never read.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertNaxError, cleanupTempDir, makeTempDir } from "@test/helpers";
import { loadConfig, loadConfigForWorkdir } from "@/config";
import { rejectGlobalOnlyKeys } from "@/config/global-only-keys";
import { _clearRootConfigCache } from "@/config/loader";
import { _clearPackageConfigCache } from "@/config/package-config-cache";
import type { NaxError } from "@/errors";

let globalDir: string;
let projectDir: string;
let savedGlobalEnv: string | undefined;

beforeEach(() => {
  globalDir = makeTempDir("nax-mcp-oauth-global-");
  projectDir = makeTempDir("nax-mcp-oauth-project-");
  savedGlobalEnv = process.env.NAX_GLOBAL_CONFIG_DIR;
  process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
  mkdirSync(join(projectDir, ".nax"), { recursive: true });
  _clearRootConfigCache();
  _clearPackageConfigCache();
});

afterEach(() => {
  cleanupTempDir(globalDir);
  cleanupTempDir(projectDir);
  _clearRootConfigCache();
  _clearPackageConfigCache();
  if (savedGlobalEnv === undefined) {
    delete process.env.NAX_GLOBAL_CONFIG_DIR;
  } else {
    process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalEnv;
  }
});

/** A `mcp` block with one url server whose `oauth` block is `oauth`. */
function projectWithOAuth(oauth: Record<string, unknown>): Record<string, unknown> {
  return { mcp: { servers: { s: { url: "https://mcp.test/mcp", oauth } } } };
}

async function catchNaxError(run: () => Promise<unknown>): Promise<NaxError> {
  try {
    await run();
  } catch (err) {
    assertNaxError(err, "config load rejection");
    return err;
  }
  throw new Error("expected a NaxError, but the call resolved");
}

/** Write a JSON config file, creating its parent directory. */
async function writeJson(path: string, content: Record<string, unknown>): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  await Bun.write(path, JSON.stringify(content));
}

/** The project-level `<project>/.nax/config.json` path for the current test. */
function projectConfigPath(): string {
  return join(projectDir, ".nax", "config.json");
}

describe("project layer refuses machine sign-in settings", () => {
  test("AC-1: loadConfig throws MCP_OAUTH_CONFIG_NOT_GLOBAL when the project config sets oauth.clientSecretEnv", async () => {
    await writeJson(projectConfigPath(), projectWithOAuth({ clientSecretEnv: "S" }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.code).toBe("MCP_OAUTH_CONFIG_NOT_GLOBAL");
  });

  test("AC-2: the refusal names the key path and the project layer", async () => {
    await writeJson(projectConfigPath(), projectWithOAuth({ clientSecretEnv: "S" }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.message).toBe(
      "mcp.servers.s.oauth.clientSecretEnv belongs in ~/.nax/config.json and cannot be set in project",
    );
  });

  test("AC-3: the refusal names oauth.grant for a project-level client_credentials grant", async () => {
    await writeJson(projectConfigPath(), projectWithOAuth({ grant: "client_credentials" }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.message).toBe("mcp.servers.s.oauth.grant belongs in ~/.nax/config.json and cannot be set in project");
  });

  test("AC-4: an authorization_code block in the project config resolves with all of its values", async () => {
    const oauth = { grant: "authorization_code", clientId: "c", scope: "read", callbackPort: 33418 };
    await writeJson(projectConfigPath(), projectWithOAuth(oauth));

    const config = await loadConfig(projectDir);

    expect(config.mcp?.servers.s.oauth).toEqual({
      grant: "authorization_code",
      clientId: "c",
      scope: "read",
      callbackPort: 33418,
    });
  });
});

describe("project local layer refuses machine sign-in settings", () => {
  test("AC-5: loadConfig throws MCP_OAUTH_CONFIG_NOT_GLOBAL for clientSecretEnv in .nax/config.local.json", async () => {
    await writeJson(projectConfigPath(), {});
    await writeJson(join(projectDir, ".nax", "config.local.json"), projectWithOAuth({ clientSecretEnv: "S" }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.code).toBe("MCP_OAUTH_CONFIG_NOT_GLOBAL");
    expect(err.message.endsWith("cannot be set in project local config")).toBe(true);
  });
});

describe("profile layer refuses machine sign-in settings", () => {
  test("AC-6: loadConfig throws MCP_OAUTH_CONFIG_NOT_GLOBAL for clientSecretEnv in a profile", async () => {
    await writeJson(projectConfigPath(), {});
    await writeJson(join(globalDir, "profiles", "p.json"), projectWithOAuth({ clientSecretEnv: "S" }));

    const err = await catchNaxError(() => loadConfig(projectDir, { profile: "p" }));

    expect(err.code).toBe("MCP_OAUTH_CONFIG_NOT_GLOBAL");
    expect(err.message.endsWith("cannot be set in profile:p")).toBe(true);
  });
});

describe("per-package layer refuses machine sign-in settings", () => {
  test("AC-7: loadConfigForWorkdir throws MCP_OAUTH_CONFIG_NOT_GLOBAL for clientSecretEnv in a package override", async () => {
    await writeJson(projectConfigPath(), {});
    await writeJson(
      join(projectDir, ".nax", "mono", "packages", "a", "config.json"),
      projectWithOAuth({ clientSecretEnv: "S" }),
    );

    const err = await catchNaxError(() => loadConfigForWorkdir(projectConfigPath(), "packages/a"));

    expect(err.code).toBe("MCP_OAUTH_CONFIG_NOT_GLOBAL");
    expect(err.message.endsWith("cannot be set in package:packages/a")).toBe(true);
  });
});

describe("CLI override layer refuses machine sign-in settings", () => {
  test("AC-8: loadConfig throws MCP_OAUTH_CONFIG_NOT_GLOBAL for a CLI-supplied client_credentials grant", async () => {
    await writeJson(projectConfigPath(), {});

    const err = await catchNaxError(() =>
      loadConfig(projectDir, {
        mcp: { servers: { s: { url: "https://mcp.test/mcp", oauth: { grant: "client_credentials" } } } },
      }),
    );

    expect(err.code).toBe("MCP_OAUTH_CONFIG_NOT_GLOBAL");
  });
});

describe("global layer keeps machine sign-in settings", () => {
  /** A global `client_credentials` server whose secret variable is `S`. */
  const MACHINE_SERVER = {
    mcp: {
      servers: {
        s: {
          url: "https://mcp.test/mcp",
          oauth: {
            grant: "client_credentials",
            clientId: "c",
            clientSecretEnv: "S",
            issuer: "https://as.test",
          },
        },
      },
    },
  };

  test("AC-9: a client_credentials server declared globally resolves with its clientSecretEnv", async () => {
    await writeJson(projectConfigPath(), {});
    await writeJson(join(globalDir, "config.json"), MACHINE_SERVER);

    const config = await loadConfig(projectDir);

    expect(config.mcp?.servers.s.oauth?.clientSecretEnv).toBe("S");
  });

  // The other half of the global-only rule: `~/.nax/config.local.json` is part of the global
  // layer, so the per-machine file may set the same settings.
  test("a client_credentials server declared in the global config.local.json also resolves", async () => {
    await writeJson(projectConfigPath(), {});
    await writeJson(join(globalDir, "config.local.json"), MACHINE_SERVER);

    const config = await loadConfig(projectDir);

    expect(config.mcp?.servers.s.oauth?.clientSecretEnv).toBe("S");
  });
});

describe("the refusal never reads the named secret", () => {
  test("AC-10: neither the message nor the context carries the variable's value", async () => {
    const savedSecret = process.env.S;
    process.env.S = "sec-9911";
    try {
      await writeJson(projectConfigPath(), projectWithOAuth({ clientSecretEnv: "S" }));

      const err = await catchNaxError(() => loadConfig(projectDir));

      expect(err.code).toBe("MCP_OAUTH_CONFIG_NOT_GLOBAL");
      expect(err.message).not.toContain("sec-9911");
      expect(JSON.stringify(err.context)).not.toContain("sec-9911");
    } finally {
      if (savedSecret === undefined) {
        delete process.env.S;
      } else {
        process.env.S = savedSecret;
      }
    }
  });
});

describe("the existing global-only auth guard survives beside the new MCP guard", () => {
  test("AC-11: rejectGlobalOnlyKeys still throws AUTH_CONFIG_NOT_GLOBAL for an auth block in the project layer", () => {
    let caught: unknown;
    try {
      rejectGlobalOnlyKeys({ auth: { source: "file" } }, "project");
    } catch (err) {
      caught = err;
    }

    assertNaxError(caught, "rejectGlobalOnlyKeys rejection");
    expect(caught.code).toBe("AUTH_CONFIG_NOT_GLOBAL");
  });

  test("AC-11: the auth refusal still wins in a layer that sets auth and a machine sign-in setting together", () => {
    let caught: unknown;
    try {
      rejectGlobalOnlyKeys({ ...projectWithOAuth({ clientSecretEnv: "S" }), auth: { source: "file" } }, "project");
    } catch (err) {
      caught = err;
    }

    assertNaxError(caught, "rejectGlobalOnlyKeys rejection");
    expect(caught.code).toBe("AUTH_CONFIG_NOT_GLOBAL");
  });
});

describe("the guard leaves a layer with no machine sign-in setting untouched", () => {
  const ACCEPTED_LAYERS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["mcp is not an object", { mcp: "servers" }],
    ["mcp has no servers block", { mcp: {} }],
    ["servers is not an object", { mcp: { servers: [] } }],
    ["a server is not an object", { mcp: { servers: { s: "https://mcp.test/mcp" } } }],
    ["a server has no oauth block", { mcp: { servers: { s: { url: "https://mcp.test/mcp" } } } }],
    ["oauth is not an object", { mcp: { servers: { s: { oauth: "authorization_code" } } } }],
    ["oauth sets only an interactive grant", projectWithOAuth({ grant: "authorization_code", clientId: "c" })],
  ];

  test.each(ACCEPTED_LAYERS)("accepts a layer whose %s", (_label, layerConf) => {
    expect(rejectGlobalOnlyKeys(layerConf, "project")).toBe(layerConf);
  });
});
