/**
 * US-005: a write or a delete takes a lock on the store's real path and refuses any store it
 * cannot read safely, leaving the file exactly as it was (M9).
 *
 * Two writers of different servers used to lose one of the two entries: each read the document,
 * appended its own entry and wrote it back. A store that could not be read — a read failure, a
 * truncated file, a document from another version — used to read as an empty one, so the next
 * write replaced every other server's session.
 *
 * Every test points `NAX_GLOBAL_CONFIG_DIR` at a fresh temp directory, so nothing here can touch
 * the developer's real `~/.nax`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, realOrRaw } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeTempDir, withDepsRestore } from "@test/helpers";
import { NaxError } from "@/errors";
import {
  _oauthStoreDeps,
  deleteMcpOAuthEntry,
  MCP_CREDENTIALS_FILENAME,
  MCP_OAUTH_STORE_UNREADABLE,
  type McpOAuthEntry,
  mcpCredentialsPath,
  readMcpOAuthEntry,
  writeMcpOAuthEntry,
} from "@/mcp";

const URL_A = "https://a.test/mcp";
const URL_B = "https://b.test/mcp";
const URL_C = "https://c.test/mcp";

let globalDir: string;
let extraDirs: string[];
let savedGlobalEnv: string | undefined;

beforeEach(() => {
  globalDir = makeTempDir("nax-mcp-oauth-safety-");
  extraDirs = [];
  savedGlobalEnv = process.env.NAX_GLOBAL_CONFIG_DIR;
  process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
});

afterEach(() => {
  cleanupTempDir(globalDir);
  for (const dir of extraDirs.splice(0)) cleanupTempDir(dir);
  if (savedGlobalEnv === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
  else process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalEnv;
});

const entry = (url: string, overrides: Partial<McpOAuthEntry> = {}): McpOAuthEntry => ({
  url,
  issuer: "https://as.test",
  clientInformation: { client_id: "abc", redirect_uris: ["http://127.0.0.1:33418/callback"] },
  redirectUri: "http://127.0.0.1:33418/callback",
  tokens: { access_token: `at-${url}`, refresh_token: `rt-${url}`, token_type: "Bearer" },
  savedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

/** The store file the write path acts on: the one under the realpath of the global config dir. */
function storePath(): string {
  return join(realOrRaw(globalDir), MCP_CREDENTIALS_FILENAME);
}

/** A directory that outlives nothing but this test. */
function trackDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  extraDirs.push(dir);
  return dir;
}

/** The error a rejected call threw, or `undefined` when the call resolved. */
async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
  return await pending.then(
    () => undefined,
    (error: unknown) => error,
  );
}

const codeOf = (error: unknown): string | undefined => (error instanceof NaxError ? error.code : undefined);

const contextOf = (error: unknown): Record<string, unknown> | undefined =>
  error instanceof NaxError ? error.context : undefined;

/** The servers the store file names, read straight from the document. */
async function storedServerIds(path: string = storePath()): Promise<string[]> {
  const document = JSON.parse(await Bun.file(path).text());
  return Object.keys(document.servers).sort();
}

describe("the store serialises its writers", () => {
  withDepsRestore(_oauthStoreDeps);

  test("AC-1: two concurrent writes for servers a and b both survive", async () => {
    await Promise.all([writeMcpOAuthEntry("a", entry(URL_A)), writeMcpOAuthEntry("b", entry(URL_B))]);

    expect(await storedServerIds()).toEqual(["a", "b"]);
    expect((await readMcpOAuthEntry("a", URL_A))?.url).toBe(URL_A);
    expect((await readMcpOAuthEntry("b", URL_B))?.url).toBe(URL_B);
  });

  test("AC-2: a concurrent write of a and delete of b leave a and c", async () => {
    await writeMcpOAuthEntry("b", entry(URL_B));
    await writeMcpOAuthEntry("c", entry(URL_C));

    await Promise.all([writeMcpOAuthEntry("a", entry(URL_A)), deleteMcpOAuthEntry("b")]);

    expect(await storedServerIds()).toEqual(["a", "c"]);
    expect((await readMcpOAuthEntry("a", URL_A))?.url).toBe(URL_A);
    expect((await readMcpOAuthEntry("c", URL_C))?.url).toBe(URL_C);
    expect(await readMcpOAuthEntry("b", URL_B)).toBeUndefined();
  });

  test("AC-14: a write locks and reads the store at its real path", async () => {
    const realDir = trackDir("nax-mcp-oauth-real-");
    await mkdir(realDir, { recursive: true });
    const realPath = join(realDir, MCP_CREDENTIALS_FILENAME);
    await Bun.write(realPath, `${JSON.stringify({ version: 1, servers: { b: entry(URL_B) } }, null, 2)}\n`);
    _oauthStoreDeps.realOrRaw = () => realDir;

    await writeMcpOAuthEntry("a", entry(URL_A));

    expect(await storedServerIds(realPath)).toEqual(["a", "b"]);
    // The lock lives beside the store it guards, and the guest directory is left untouched.
    expect(await readdir(realDir)).toEqual([MCP_CREDENTIALS_FILENAME]);
    expect(existsSync(mcpCredentialsPath())).toBe(false);
  });
});

describe("a read failure on the write path", () => {
  withDepsRestore(_oauthStoreDeps);

  /** A write whose store read is refused, answering what was written instead. */
  async function writeWithRefusedRead(): Promise<{ readonly error: unknown; readonly written: string[] }> {
    const writeFileAtomic = _oauthStoreDeps.writeFileAtomic;
    const written: string[] = [];
    _oauthStoreDeps.readText = async () => {
      const refusal = new Error("EACCES: permission denied");
      throw Object.assign(refusal, { code: "EACCES" });
    };
    _oauthStoreDeps.writeFileAtomic = async (path, text, opts) => {
      written.push(path);
      return await writeFileAtomic(path, text, opts);
    };

    const error = await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));
    return { error, written };
  }

  test("AC-3: rejects with code MCP_OAUTH_STORE_UNREADABLE", async () => {
    const { error } = await writeWithRefusedRead();

    expect(error).toBeInstanceOf(NaxError);
    expect(codeOf(error)).toBe(MCP_OAUTH_STORE_UNREADABLE);
  });

  test("AC-4: never calls writeFileAtomic", async () => {
    const { written } = await writeWithRefusedRead();

    expect(written).toEqual([]);
  });
});

describe("a corrupt store on the write and delete paths", () => {
  withDepsRestore(_oauthStoreDeps);

  test("AC-5: a write over an unparseable store rejects with code MCP_OAUTH_STORE_UNREADABLE", async () => {
    await Bun.write(mcpCredentialsPath(), "not json");

    const error = await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));

    expect(error).toBeInstanceOf(NaxError);
    expect(codeOf(error)).toBe(MCP_OAUTH_STORE_UNREADABLE);
  });

  test("AC-6: that write leaves the file content unchanged", async () => {
    await Bun.write(mcpCredentialsPath(), "not json");

    await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));

    expect(await Bun.file(mcpCredentialsPath()).text()).toBe("not json");
  });

  test("AC-7: a write over another version rejects with code MCP_OAUTH_STORE_UNREADABLE", async () => {
    await Bun.write(mcpCredentialsPath(), JSON.stringify({ version: 99, servers: {} }));

    const error = await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));

    expect(error).toBeInstanceOf(NaxError);
    expect(codeOf(error)).toBe(MCP_OAUTH_STORE_UNREADABLE);
  });

  test("AC-8: that write leaves the file content unchanged", async () => {
    const original = JSON.stringify({ version: 99, servers: {} });
    await Bun.write(mcpCredentialsPath(), original);

    await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));

    expect(await Bun.file(mcpCredentialsPath()).text()).toBe(original);
  });

  test("AC-9: a delete over an unparseable store rejects with code MCP_OAUTH_STORE_UNREADABLE", async () => {
    await Bun.write(mcpCredentialsPath(), "not json");

    const error = await rejectionOf(deleteMcpOAuthEntry("a"));

    expect(error).toBeInstanceOf(NaxError);
    expect(codeOf(error)).toBe(MCP_OAUTH_STORE_UNREADABLE);
  });

  test("AC-10: that delete leaves the file content unchanged", async () => {
    await Bun.write(mcpCredentialsPath(), "not json");

    await rejectionOf(deleteMcpOAuthEntry("a"));

    expect(await Bun.file(mcpCredentialsPath()).text()).toBe("not json");
  });

  test("AC-13: a connect read of an unparseable store answers undefined without throwing", async () => {
    await Bun.write(mcpCredentialsPath(), "not json");

    expect(await readMcpOAuthEntry("a", URL_A)).toBeUndefined();
  });

  test("a document that is not a store object is refused, not read as empty", async () => {
    await Bun.write(mcpCredentialsPath(), '"just a string"');

    const error = await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));

    expect(codeOf(error)).toBe(MCP_OAUTH_STORE_UNREADABLE);
    expect(await Bun.file(mcpCredentialsPath()).text()).toBe('"just a string"');
  });

  test("a version-1 document whose servers is not a map is refused, not read as empty", async () => {
    const original = JSON.stringify({ version: 1, servers: ["a"] });
    await Bun.write(mcpCredentialsPath(), original);

    const error = await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));

    expect(codeOf(error)).toBe(MCP_OAUTH_STORE_UNREADABLE);
    expect(await Bun.file(mcpCredentialsPath()).text()).toBe(original);
  });
});

describe("a store with no file", () => {
  withDepsRestore(_oauthStoreDeps);

  test("AC-11: a write stores only the new entry", async () => {
    await writeMcpOAuthEntry("a", entry(URL_A));

    expect(await storedServerIds()).toEqual(["a"]);
    expect((await readMcpOAuthEntry("a", URL_A))?.url).toBe(URL_A);
  });

  test("AC-21: a delete answers false and creates neither the directory nor a lock file", async () => {
    const missing = join(globalDir, "nax");
    process.env.NAX_GLOBAL_CONFIG_DIR = missing;

    expect(await deleteMcpOAuthEntry("a")).toBe(false);
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(`${join(missing, MCP_CREDENTIALS_FILENAME)}.lock`)).toBe(false);
  });
});

describe("what the unreadable-store error says", () => {
  withDepsRestore(_oauthStoreDeps);

  test("AC-12: the message names the store path and carries no token from the entry", async () => {
    await Bun.write(mcpCredentialsPath(), "not json");
    const secret = entry(URL_A, {
      tokens: { access_token: "at-SECRET-123", refresh_token: "rt-SECRET-456", token_type: "Bearer" },
    });

    const error = await rejectionOf(writeMcpOAuthEntry("a", secret));
    const message = errorMessage(error);

    expect(message).toContain(storePath());
    expect(message).not.toContain("at-SECRET-123");
    expect(message).not.toContain("rt-SECRET-456");
  });

  test("AC-15: a truncated store's message names the path and not the quoted secret", async () => {
    await Bun.write(mcpCredentialsPath(), '{"secret": "abc123"');

    const error = await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));
    const message = errorMessage(error);

    expect(message).toContain(storePath());
    expect(message).not.toContain("abc123");
  });

  test("AC-16: a truncated store's error has context stage mcp", async () => {
    await Bun.write(mcpCredentialsPath(), '{"secret": "abc123"');

    const error = await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));

    expect(contextOf(error)?.stage).toBe("mcp");
  });

  test("AC-22: an unparseable store's error has no cause in its context", async () => {
    await Bun.write(mcpCredentialsPath(), "not json");

    const error = await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));

    expect(contextOf(error)?.path).toBe(storePath());
    expect(contextOf(error)).not.toHaveProperty("cause");
  });
});

describe("a store holding a malformed entry beside a valid one", () => {
  withDepsRestore(_oauthStoreDeps);

  /** A valid entry for c and a malformed entry for bad that still holds recoverable credentials. */
  async function mixedStore(): Promise<{ readonly bad: Record<string, unknown> }> {
    const bad = { url: URL_B, tokens: { access_token: "recoverable-token" } };
    await Bun.write(mcpCredentialsPath(), JSON.stringify({ version: 1, servers: { bad, c: entry(URL_C) } }, null, 2));
    return { bad };
  }

  test("writing another server keeps the malformed entry's raw content", async () => {
    const { bad } = await mixedStore();

    await writeMcpOAuthEntry("a", entry(URL_A));

    const document = JSON.parse(await Bun.file(mcpCredentialsPath()).text());
    expect(Object.keys(document.servers).sort()).toEqual(["a", "bad", "c"]);
    expect(document.servers.bad).toEqual(bad);
    expect(document.servers.c.url).toBe(URL_C);
  });

  test("deleting another server keeps the malformed entry's raw content", async () => {
    const { bad } = await mixedStore();

    expect(await deleteMcpOAuthEntry("c")).toBe(true);

    const document = JSON.parse(await Bun.file(mcpCredentialsPath()).text());
    expect(Object.keys(document.servers)).toEqual(["bad"]);
    expect(document.servers.bad).toEqual(bad);
  });

  test("a connect read still ignores the malformed entry and sees the valid one", async () => {
    await mixedStore();

    expect(await readMcpOAuthEntry("bad", URL_B)).toBeUndefined();
    expect((await readMcpOAuthEntry("c", URL_C))?.url).toBe(URL_C);
  });
});

describe("a directory at the store path", () => {
  withDepsRestore(_oauthStoreDeps);

  /** A directory standing where the store file belongs; the production filesystem deps run. */
  async function storeIsDirectory(): Promise<void> {
    await mkdir(mcpCredentialsPath(), { recursive: true });
  }

  test("deleteMcpOAuthEntry refuses it as unreadable instead of reporting no sign-in", async () => {
    await storeIsDirectory();

    const error = await rejectionOf(deleteMcpOAuthEntry("a"));

    expect(error).toBeInstanceOf(NaxError);
    expect(codeOf(error)).toBe(MCP_OAUTH_STORE_UNREADABLE);
  });

  test("deleteMcpOAuthEntry leaves the directory in place", async () => {
    await storeIsDirectory();

    await rejectionOf(deleteMcpOAuthEntry("a"));

    expect((await stat(mcpCredentialsPath())).isDirectory()).toBe(true);
  });

  test("writeMcpOAuthEntry refuses it as unreadable", async () => {
    await storeIsDirectory();

    const error = await rejectionOf(writeMcpOAuthEntry("a", entry(URL_A)));

    expect(codeOf(error)).toBe(MCP_OAUTH_STORE_UNREADABLE);
  });

  test("a connect read still answers absent without throwing", async () => {
    await storeIsDirectory();

    expect(await readMcpOAuthEntry("a", URL_A)).toBeUndefined();
  });
});
