/**
 * US-005: `nax mcp logout` over a store nax cannot read safely.
 *
 * `deleteMcpOAuthEntry` refuses such a store with `MCP_OAUTH_STORE_UNREADABLE`; the command
 * prints that error's own message — which names the file to remove — on stderr, sets the exit
 * code and does not throw. The stack is not printed: the point of the line is the file to delete.
 *
 * Every test points `NAX_GLOBAL_CONFIG_DIR` at a fresh temp directory, so nothing here can touch
 * the developer's real `~/.nax`.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, realOrRaw } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeTempDir, withDepsRestore } from "@test/helpers";
import { runMcpLogoutCommand } from "@/cli/mcp-login";
import { _oauthStoreDeps, deleteMcpOAuthEntry, MCP_CREDENTIALS_FILENAME, mcpCredentialsPath } from "@/mcp";

const SERVER_ID = "s";

let globalDir: string;
let savedGlobalEnv: string | undefined;
let errorCalls: unknown[][] = [];
let errorSpy: ReturnType<typeof spyOn> | undefined;
let logSpy: ReturnType<typeof spyOn> | undefined;
let savedExitCode: typeof process.exitCode;

beforeEach(() => {
  globalDir = makeTempDir("nax-mcp-logout-unreadable-");
  savedGlobalEnv = process.env.NAX_GLOBAL_CONFIG_DIR;
  process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
  errorCalls = [];
  savedExitCode = process.exitCode;
  // A number, not `undefined`: Bun keeps a non-zero code already set when the property is
  // assigned `undefined`, so every case would start from the previous case's refusal.
  process.exitCode = 0;
  errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errorCalls.push(args);
  });
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy?.mockRestore();
  logSpy?.mockRestore();
  errorSpy = undefined;
  logSpy = undefined;
  const restored = savedExitCode ?? 0;
  process.exitCode = restored;
  expect(process.exitCode).toBe(restored);
  cleanupTempDir(globalDir);
  if (savedGlobalEnv === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
  else process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalEnv;
});

/** The store file the delete path acts on: the one under the realpath of the global config dir. */
function storePath(): string {
  return join(realOrRaw(globalDir), MCP_CREDENTIALS_FILENAME);
}

/** The error the refusal throws, for comparing with what the command printed. */
async function refusal(): Promise<unknown> {
  return await deleteMcpOAuthEntry(SERVER_ID).then(
    () => undefined,
    (error: unknown) => error,
  );
}

/** A store holding text no parser can read. */
async function corruptStore(): Promise<void> {
  await Bun.write(mcpCredentialsPath(), "not json");
}

/** A store written by another version of this build. */
async function otherVersionStore(): Promise<void> {
  await Bun.write(mcpCredentialsPath(), JSON.stringify({ version: 99, servers: {} }));
}

/** A store file whose read is refused before its content is ever seen. */
async function unreadableStore(): Promise<void> {
  await Bun.write(mcpCredentialsPath(), "{}");
  _oauthStoreDeps.readText = async () => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  };
}

/**
 * The one line the command printed, in the shape AC-20 asks for: a single string argument, with
 * no stack and no error name in front of the message.
 */
function printedLine(): string {
  expect(errorCalls).toHaveLength(1);
  const args = errorCalls[0];
  expect(args).toHaveLength(1);
  const line = String(args[0]);
  expect(line).not.toContain("NaxError");
  expect(line).not.toContain("\n");
  return line;
}

describe("nax mcp logout over an unreadable store", () => {
  withDepsRestore(_oauthStoreDeps);

  test("AC-17: resolves without throwing", async () => {
    await corruptStore();

    await expect(runMcpLogoutCommand(SERVER_ID)).resolves.toBeUndefined();
  });

  test("AC-18: writes a console.error line naming the store path", async () => {
    await corruptStore();

    await runMcpLogoutCommand(SERVER_ID);

    expect(errorCalls).toHaveLength(1);
    expect(String(errorCalls[0][0])).toContain(storePath());
  });

  test("AC-19: leaves process.exitCode 1", async () => {
    await corruptStore();

    await runMcpLogoutCommand(SERVER_ID);

    expect(process.exitCode).toBe(1);
  });

  test("AC-20: over an unparseable store, prints only the error's message", async () => {
    await corruptStore();
    const thrown = await refusal();

    await runMcpLogoutCommand(SERVER_ID);

    expect(printedLine()).toBe(errorMessage(thrown));
  });

  test("AC-20: over an unsupported-version store, prints only the error's message", async () => {
    await otherVersionStore();
    const thrown = await refusal();

    await runMcpLogoutCommand(SERVER_ID);

    expect(printedLine()).toBe(errorMessage(thrown));
  });

  test("AC-20: over an unreadable store, prints only the error's message", async () => {
    await unreadableStore();
    const thrown = await refusal();

    await runMcpLogoutCommand(SERVER_ID);

    expect(printedLine()).toBe(errorMessage(thrown));
  });

  test("over a directory at the store path, prints the unreadable-store error and exits 1", async () => {
    await mkdir(mcpCredentialsPath(), { recursive: true });

    await runMcpLogoutCommand(SERVER_ID);

    expect(process.exitCode).toBe(1);
    expect(printedLine()).toContain(storePath());
  });
});
