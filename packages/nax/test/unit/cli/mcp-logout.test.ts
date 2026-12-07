/**
 * `nax mcp login`'s refusals and `nax mcp logout` (US-012).
 *
 * A login has four answers besides actually signing in, and each one is what the person who ran
 * it needs to read: an id no server answers to, a command server (sign-in is for `url` servers),
 * a server that already sends its own `Authorization` header (nax must not overwrite a credential
 * the operator configured), and a `client_credentials` server (a machine signs in, so there is
 * nothing for a person to do). The first three are refusals — stderr, exit 1 — and the fourth is
 * a no-op answer — stdout, exit 0 — that must not open a browser.
 *
 * `nax mcp logout` deletes the local entry and nothing else. The authorization server keeps its
 * grant: revocation (RFC 7009) is out of scope, so the store is the only thing that changes.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { makeNaxConfig, withDepsRestore } from "@test/helpers";
import { _mcpLoginDeps, runMcpLoginCommand, runMcpLogoutCommand } from "@/cli/mcp-login";
import type { McpServerConfig } from "@/config";
import { mcpCredentialsPath, readMcpOAuthEntry, writeMcpOAuthEntry } from "@/mcp/oauth-store";

const SERVER_ID = "s";
const WORKDIR = "/nax-mcp-logout-workdir";
const ISSUER = "https://auth.example.test";
const MCP_URL = "https://mcp.example.test/mcp";

const urlServer = (over: Partial<McpServerConfig> = {}): McpServerConfig => ({
  url: MCP_URL,
  args: [],
  env: {},
  headers: {},
  stages: ["*"],
  timeoutMs: 5_000,
  enabled: true,
  ...over,
});

const commandServer = (): McpServerConfig => ({
  command: "bun",
  args: [],
  env: {},
  headers: {},
  stages: ["*"],
  timeoutMs: 5_000,
  enabled: true,
});

let stdout: string[] = [];
let stderr: string[] = [];
let logSpy: ReturnType<typeof spyOn> | undefined;
let errorSpy: ReturnType<typeof spyOn> | undefined;
let savedExitCode: typeof process.exitCode;
let openedUrls: string[];

/** Resolve the login's servers from this config, with the Claude Code catalog switched off. */
function stubServers(servers: Record<string, McpServerConfig>): void {
  _mcpLoginDeps.loadConfig = async () => makeNaxConfig({ resources: { claudeCode: false }, mcp: { servers } });
}

describe("nax mcp login refusals (US-012)", () => {
  withDepsRestore(_mcpLoginDeps);

  beforeEach(() => {
    stdout = [];
    stderr = [];
    openedUrls = [];
    savedExitCode = process.exitCode;
    // A number, not `undefined`: Bun keeps whatever non-zero code is already set when the property
    // is assigned `undefined`, so every case would start from the previous case's refusal.
    process.exitCode = 0;
    _mcpLoginDeps.openUrl = (url: string) => {
      openedUrls.push(url);
    };
    logSpy = spyOn(console, "log").mockImplementation((line: unknown) => {
      stdout.push(String(line));
    });
    errorSpy = spyOn(console, "error").mockImplementation((line: unknown) => {
      stderr.push(String(line));
    });
  });

  afterEach(async () => {
    logSpy?.mockRestore();
    errorSpy?.mockRestore();
    logSpy = undefined;
    errorSpy = undefined;
    // Several cases here set `process.exitCode = 1` on purpose, and Bun keeps a non-zero code when
    // it is assigned `undefined`. Restoring the captured value alone would leave the whole run — and
    // the runner's own exit status — at 1 with every test green, so restore a number and check it took.
    const restored = savedExitCode ?? 0;
    process.exitCode = restored;
    expect(process.exitCode).toBe(restored);
    await rm(mcpCredentialsPath(), { force: true });
  });

  describe("an id no server answers to", () => {
    beforeEach(() => {
      stubServers({ [SERVER_ID]: urlServer() });
    });

    test('AC-1: writes No MCP server "nope" is configured. to stderr', async () => {
      await runMcpLoginCommand(WORKDIR, "nope");

      expect(stderr).toContain('No MCP server "nope" is configured.');
    });

    test("AC-2: sets process.exitCode 1", async () => {
      await runMcpLoginCommand(WORKDIR, "nope");

      expect(process.exitCode).toBe(1);
    });
  });

  describe("a command server", () => {
    beforeEach(() => {
      stubServers({ [SERVER_ID]: commandServer() });
    });

    test("AC-3: says sign-in applies to url servers", async () => {
      await runMcpLoginCommand(WORKDIR, SERVER_ID);

      expect(stderr).toContain(`MCP server "${SERVER_ID}" is a command server; sign-in applies to url servers.`);
    });

    test("AC-4: sets process.exitCode 1", async () => {
      await runMcpLoginCommand(WORKDIR, SERVER_ID);

      expect(process.exitCode).toBe(1);
    });
  });

  describe("a url server that sends its own Authorization header", () => {
    beforeEach(() => {
      stubServers({ [SERVER_ID]: urlServer({ headers: { Authorization: "Bearer static-key" } }) });
    });

    test("AC-5: says the header must be removed to use OAuth", async () => {
      await runMcpLoginCommand(WORKDIR, SERVER_ID);

      expect(stderr).toContain(`MCP server "${SERVER_ID}" sends its own Authorization header; remove it to use OAuth.`);
    });

    test("AC-6: sets process.exitCode 1", async () => {
      await runMcpLoginCommand(WORKDIR, SERVER_ID);

      expect(process.exitCode).toBe(1);
    });
  });

  describe("a client_credentials server", () => {
    beforeEach(() => {
      stubServers({
        [SERVER_ID]: urlServer({
          oauth: { grant: "client_credentials", clientId: "pre-1", clientSecretEnv: "SECRET", issuer: ISSUER },
        }),
      });
    });

    test("AC-7: says no sign-in is needed, on stdout", async () => {
      await runMcpLoginCommand(WORKDIR, SERVER_ID);

      expect(stdout).toContain(`MCP server "${SERVER_ID}" uses client_credentials; no sign-in is needed.`);
    });

    test("AC-8: leaves process.exitCode 0", async () => {
      await runMcpLoginCommand(WORKDIR, SERVER_ID);

      expect(process.exitCode).toBe(0);
    });

    test("AC-9: never calls openUrl", async () => {
      await runMcpLoginCommand(WORKDIR, SERVER_ID);

      expect(openedUrls).toEqual([]);
    });
  });
});

describe("nax mcp logout (US-012)", () => {
  withDepsRestore(_mcpLoginDeps);

  beforeEach(() => {
    stdout = [];
    stderr = [];
    savedExitCode = process.exitCode;
    // A number, not `undefined` — see the refusals block above: Bun keeps a non-zero code on `undefined`.
    process.exitCode = 0;
    logSpy = spyOn(console, "log").mockImplementation((line: unknown) => {
      stdout.push(String(line));
    });
    errorSpy = spyOn(console, "error").mockImplementation((line: unknown) => {
      stderr.push(String(line));
    });
  });

  afterEach(async () => {
    logSpy?.mockRestore();
    errorSpy?.mockRestore();
    logSpy = undefined;
    errorSpy = undefined;
    const restored = savedExitCode ?? 0;
    process.exitCode = restored;
    expect(process.exitCode).toBe(restored);
    await rm(mcpCredentialsPath(), { force: true });
  });

  describe("with a stored session", () => {
    beforeEach(async () => {
      await writeMcpOAuthEntry(SERVER_ID, {
        url: MCP_URL,
        issuer: ISSUER,
        savedAt: "2026-11-01T00:00:00.000Z",
        tokens: { access_token: "at-stored", token_type: "Bearer" },
      });
    });

    test("AC-10: writes Signed out of s.", async () => {
      await runMcpLogoutCommand(SERVER_ID);

      expect(stdout).toContain(`Signed out of ${SERVER_ID}.`);
    });

    test("AC-11: leaves process.exitCode 0", async () => {
      await runMcpLogoutCommand(SERVER_ID);

      expect(process.exitCode).toBe(0);
    });

    test("AC-12: the store no longer holds an entry for s", async () => {
      await runMcpLogoutCommand(SERVER_ID);

      expect(await readMcpOAuthEntry(SERVER_ID, MCP_URL)).toBeUndefined();
    });
  });

  describe("with no stored session", () => {
    beforeEach(async () => {
      // The store is the real one, redirected into the isolated global dir; another file may have
      // left an entry there, so this case states its own precondition.
      await rm(mcpCredentialsPath(), { force: true });
    });

    test("AC-13: writes No stored sign-in for s.", async () => {
      await runMcpLogoutCommand(SERVER_ID);

      expect(stdout).toContain(`No stored sign-in for ${SERVER_ID}.`);
    });

    test("AC-14: leaves process.exitCode 0", async () => {
      await runMcpLogoutCommand(SERVER_ID);

      expect(process.exitCode).toBe(0);
    });
  });
});
