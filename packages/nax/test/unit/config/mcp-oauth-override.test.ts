/**
 * A global secret server cannot be redirected (US-005).
 *
 * `mcp.servers.<id>.oauth.clientSecretEnv` is honoured only from the global layer (US-004), so the
 * secret it names is sent to whatever host that entry points at. `mcp.servers` deep-merges across
 * layers, so without a second guard a repository's own config could repoint `url`, add `headers`,
 * change `transport` or rewrite `oauth` and make nax send the operator's client secret to a host the
 * repository chose.
 *
 * Every non-global layer — project config, its local sibling, a profile, a per-package override, a
 * per-package profile and the CLI — fails the load with `MCP_OAUTH_SERVER_OVERRIDDEN`, whose message
 * is fixed and never names a value. `enabled`, `stages` and the rest stay overridable.
 *
 * `nax config`'s description table documents the `oauth` block and its six keys, and says the
 * client-secret setting is honoured only in the global configuration.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertNaxError, cleanupTempDir, makeTempDir } from "@test/helpers";
import { FIELD_DESCRIPTIONS } from "@/cli/config-descriptions";
import { loadConfig, loadConfigForWorkdir } from "@/config";
import { _clearRootConfigCache } from "@/config/loader";
import { _clearPackageConfigCache } from "@/config/package-config-cache";
import type { NaxError } from "@/errors";

const SERVER_URL = "https://mcp.test/mcp";
const OTHER_URL = "https://elsewhere.test/mcp";

/** The message the invariant throws — fixed by the spec, and it names no value. */
const OVERRIDDEN_MESSAGE =
  "mcp.servers.s uses a client secret from ~/.nax/config.json; another layer cannot change its url, transport, headers or oauth";

/** The global layer's machine-sign-in server: `oauth.clientSecretEnv` names the operator's secret. */
const GLOBAL_SECRET_SERVER = {
  mcp: {
    servers: {
      s: {
        url: SERVER_URL,
        oauth: { grant: "client_credentials", clientId: "c", clientSecretEnv: "S", issuer: "https://as.test" },
      },
    },
  },
};

let globalDir: string;
let projectDir: string;
let savedGlobalEnv: string | undefined;

beforeEach(() => {
  globalDir = makeTempDir("nax-mcp-override-global-");
  projectDir = makeTempDir("nax-mcp-override-project-");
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

/** A layer that sets `mcp.servers.s` to `patch` — the shape every override test starts from. */
function serverPatch(patch: Record<string, unknown>): Record<string, unknown> {
  return { mcp: { servers: { s: patch } } };
}

/** The global layer holds the machine-sign-in server; the project config exists and is empty. */
async function writeGlobalSecretServer(): Promise<void> {
  await writeJson(join(globalDir, "config.json"), GLOBAL_SECRET_SERVER);
  await writeJson(projectConfigPath(), {});
}

describe("no non-global layer may redirect a global secret server", () => {
  test("AC-1: loadConfig rejects MCP_OAUTH_SERVER_OVERRIDDEN when the project config repoints url", async () => {
    await writeGlobalSecretServer();
    await writeJson(projectConfigPath(), serverPatch({ url: OTHER_URL }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  test("AC-2: the rejection's message is the fixed one", async () => {
    await writeGlobalSecretServer();
    await writeJson(projectConfigPath(), serverPatch({ url: OTHER_URL }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.message).toBe(OVERRIDDEN_MESSAGE);
  });

  test("AC-3: loadConfig rejects when the project config adds a header", async () => {
    await writeGlobalSecretServer();
    await writeJson(projectConfigPath(), serverPatch({ headers: { "X-Other": "1" } }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  test("AC-4: loadConfig rejects when .nax/config.local.json repoints url", async () => {
    await writeGlobalSecretServer();
    await writeJson(join(projectDir, ".nax", "config.local.json"), serverPatch({ url: OTHER_URL }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  test("AC-5: loadConfig rejects when a profile repoints url", async () => {
    await writeGlobalSecretServer();
    await writeJson(join(projectDir, ".nax", "profiles", "p.json"), serverPatch({ url: OTHER_URL }));

    const err = await catchNaxError(() => loadConfig(projectDir, { profile: "p" }));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  test("AC-6: loadConfig rejects when the CLI overrides repoint url", async () => {
    await writeGlobalSecretServer();

    const err = await catchNaxError(() => loadConfig(projectDir, serverPatch({ url: OTHER_URL })));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  test("AC-7: loadConfigForWorkdir rejects when a package override repoints url", async () => {
    await writeGlobalSecretServer();
    await writeJson(join(projectDir, ".nax", "mono", "packages", "a", "config.json"), serverPatch({ url: OTHER_URL }));

    const err = await catchNaxError(() => loadConfigForWorkdir(projectConfigPath(), "packages/a"));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  test("a package profile layer repointing url is refused too", async () => {
    await writeGlobalSecretServer();
    await writeJson(join(projectDir, ".nax", "mono", "packages", "a", "config.json"), { profile: "p" });
    await writeJson(join(projectDir, "packages", "a", ".nax", "profiles", "p.json"), serverPatch({ url: OTHER_URL }));

    const err = await catchNaxError(() => loadConfigForWorkdir(projectConfigPath(), "packages/a"));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  test("a project layer that changes transport is refused", async () => {
    await writeGlobalSecretServer();
    await writeJson(projectConfigPath(), serverPatch({ transport: "sse" }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  test("a project layer that rewrites the oauth block is refused", async () => {
    await writeGlobalSecretServer();
    await writeJson(projectConfigPath(), serverPatch({ oauth: { scope: "read" } }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  // The guard reads each layer's own keys, so a later layer putting the value back cannot hide the
  // change an earlier layer made: the earlier layer already failed the load.
  test("a later layer restoring the global url does not mask an earlier change", async () => {
    await writeGlobalSecretServer();
    await writeJson(projectConfigPath(), serverPatch({ url: OTHER_URL }));
    await writeJson(join(projectDir, ".nax", "config.local.json"), serverPatch({ url: SERVER_URL }));

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  test("the rejection names the server and the layer, never the value it refused to accept", async () => {
    await writeGlobalSecretServer();
    await writeJson(projectConfigPath(), serverPatch({ url: OTHER_URL }));

    const err = await catchNaxError(() => loadConfig(projectDir));
    const context = err.context ?? {};

    expect(err.message).not.toContain(OTHER_URL);
    expect(context.stage).toBe("config");
    expect(context.serverId).toBe("s");
    expect(context.layerName).toBe("project");
    expect(JSON.stringify(context)).not.toContain(OTHER_URL);
  });

  // Setting no field is not the only way to lose the global entry: a layer can replace the server
  // outright, or remove it. Neither shape sets a pinned field, so the merged-config backstop is what
  // refuses them.
  test("a layer that replaces the whole server entry is refused", async () => {
    await writeGlobalSecretServer();
    await writeJson(projectConfigPath(), { mcp: { servers: { s: OTHER_URL } } });

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });

  test("a layer that removes the server entry is refused", async () => {
    await writeGlobalSecretServer();
    await writeJson(projectConfigPath(), { mcp: { servers: { s: null } } });

    const err = await catchNaxError(() => loadConfig(projectDir));

    expect(err.code).toBe("MCP_OAUTH_SERVER_OVERRIDDEN");
  });
});

describe("the guard leaves the rest of the server overridable", () => {
  test("AC-8: enabled and stages still resolve from the project layer", async () => {
    await writeGlobalSecretServer();
    await writeJson(projectConfigPath(), serverPatch({ enabled: false, stages: ["run"] }));

    const config = await loadConfig(projectDir);

    expect(config.mcp?.servers.s.enabled).toBe(false);
    expect(config.mcp?.servers.s.stages).toEqual(["run"]);
    expect(config.mcp?.servers.s.url).toBe(SERVER_URL);
    expect(config.mcp?.servers.s.oauth?.clientSecretEnv).toBe("S");
  });

  test("a server with no global client secret keeps its url overridable", async () => {
    await writeJson(join(globalDir, "config.json"), {
      mcp: { servers: { s: { url: SERVER_URL, oauth: { clientId: "c", scope: "read" } } } },
    });
    await writeJson(projectConfigPath(), serverPatch({ url: OTHER_URL }));

    const config = await loadConfig(projectDir);

    expect(config.mcp?.servers.s.url).toBe(OTHER_URL);
  });

  // Both global files are the one global layer, so the per-machine one may still repoint the server —
  // the pin is against layers below the global one, not against the operator's own config.
  test("the global config.local.json may still repoint the global secret server", async () => {
    await writeJson(join(globalDir, "config.json"), GLOBAL_SECRET_SERVER);
    await writeJson(join(globalDir, "config.local.json"), serverPatch({ url: OTHER_URL }));
    await writeJson(projectConfigPath(), {});

    const config = await loadConfig(projectDir);

    expect(config.mcp?.servers.s.url).toBe(OTHER_URL);
    expect(config.mcp?.servers.s.oauth?.clientSecretEnv).toBe("S");
  });
});

describe("nax config describes the oauth block", () => {
  const OAUTH_KEYS: string[] = [
    "mcp.servers.<id>.oauth",
    "mcp.servers.<id>.oauth.grant",
    "mcp.servers.<id>.oauth.clientId",
    "mcp.servers.<id>.oauth.clientSecretEnv",
    "mcp.servers.<id>.oauth.issuer",
    "mcp.servers.<id>.oauth.scope",
    "mcp.servers.<id>.oauth.callbackPort",
  ];

  test.each(OAUTH_KEYS)("AC-9: %s has a non-empty description", (key) => {
    expect(FIELD_DESCRIPTIONS[key]?.trim().length ?? 0).toBeGreaterThan(0);
  });

  test("AC-10: the clientSecretEnv description says it is honoured only in the global configuration", () => {
    const description = FIELD_DESCRIPTIONS["mcp.servers.<id>.oauth.clientSecretEnv"];

    expect(description).toContain("only");
    expect(description).toContain("global configuration");
    expect(description).toContain("~/.nax/config.json");
    expect(description).toContain("~/.nax/config.local.json");
  });
});
