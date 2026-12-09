/** nax keeps its host options and diagnostics while delegating reusable OAuth rules. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { safeOAuthFetch as librarySafeOAuthFetch, McpOAuthProvider } from "@nathapp/nax-agent/mcp";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import type { McpServerConfig } from "@/config";
import { NaxError } from "@/errors";
import { createStoreOAuthProvider } from "@/mcp";
import { safeOAuthFetch } from "@/mcp/oauth-guard";

let globalDir: string;
let savedGlobalEnv: string | undefined;

beforeEach(() => {
  globalDir = makeTempDir("nax-mcp-oauth-delegation-");
  savedGlobalEnv = process.env.NAX_GLOBAL_CONFIG_DIR;
  process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
});

afterEach(() => {
  cleanupTempDir(globalDir);
  if (savedGlobalEnv === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
  else process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalEnv;
});

function server(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    url: "https://x.test/mcp",
    args: [],
    env: {},
    stages: ["*"],
    timeoutMs: 1_000,
    enabled: true,
    ...overrides,
  };
}

describe("nax OAuth library delegation", () => {
  test("AC-1: the connect factory returns the library provider instance", async () => {
    const provider = createStoreOAuthProvider({ mode: "connect", serverId: "s", server: server() });
    await provider.ready();
    expect(provider).toBeInstanceOf(McpOAuthProvider);
  });

  test("AC-2: the guard is the identical library function", () => {
    expect(safeOAuthFetch).toBe(librarySafeOAuthFetch);
  });

  test("AC-3: the delegated login provider registers the nax client name", async () => {
    const provider = createStoreOAuthProvider({
      mode: "login",
      serverId: "s",
      server: server(),
      redirectUri: "http://127.0.0.1:44567/callback",
      onRedirect: () => {},
    });
    await provider.ready();
    expect(provider.clientMetadata.client_name).toBe("nax");
    expect(provider).toBeInstanceOf(McpOAuthProvider);
  });

  test("AC-4: a server without a URL keeps the host's typed refusal", () => {
    const create = () =>
      createStoreOAuthProvider({ mode: "connect", serverId: "s", server: server({ url: undefined }) });
    expect(create).toThrow(NaxError);
    expect(create).toThrow(
      expect.objectContaining({
        code: "MCP_OAUTH_NO_URL",
        message: "mcp server s has no url: an OAuth provider is only for a url server",
        context: { stage: "mcp", serverId: "s" },
      }),
    );
  });
});
