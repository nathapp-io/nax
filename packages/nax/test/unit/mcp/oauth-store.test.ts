/**
 * The MCP OAuth session store (US-006): `<globalConfigDir>/credentials-mcp.json`.
 *
 * Every test points `NAX_GLOBAL_CONFIG_DIR` at a fresh temp directory, so nothing
 * here can read or write the developer's real `~/.nax`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { _atomicWriteDeps, errorMessage } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { NaxError } from "@/errors";
import type { McpOAuthEntry } from "@/mcp";
import {
  _oauthStoreDeps,
  deleteMcpOAuthEntry,
  MCP_OAUTH_STORE_UNREADABLE,
  mcpCredentialsPath,
  readMcpOAuthEntry,
  writeMcpOAuthEntry,
} from "@/mcp";

let globalDir: string;
let extraDirs: string[];
let savedGlobalEnv: string | undefined;

beforeEach(() => {
  globalDir = makeTempDir("nax-mcp-oauth-store-");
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

const MCP_URL = "https://x.test/mcp";

const entry = (overrides: Partial<McpOAuthEntry> = {}): McpOAuthEntry => ({
  url: MCP_URL,
  issuer: "https://as.test",
  clientInformation: { client_id: "abc", redirect_uris: ["http://127.0.0.1:33418/callback"] },
  redirectUri: "http://127.0.0.1:33418/callback",
  tokens: { access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer" },
  savedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

/** A directory that outlives nothing but this test. */
function trackDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  extraDirs.push(dir);
  return dir;
}

const modeOf = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

describe("mcpCredentialsPath", () => {
  test("AC-1: returns <globalConfigDir>/credentials-mcp.json", () => {
    expect(mcpCredentialsPath()).toBe(join(globalDir, "credentials-mcp.json"));
  });
});

describe("writeMcpOAuthEntry / readMcpOAuthEntry", () => {
  test("AC-2: reads back the tokens and client information it wrote", async () => {
    const written = entry();

    await writeMcpOAuthEntry("s", written);

    const read = await readMcpOAuthEntry("s", MCP_URL);
    expect(read?.tokens).toEqual(written.tokens);
    expect(read?.clientInformation).toEqual(written.clientInformation);
  });

  test("AC-3: the store file is 0600 after a write", async () => {
    await writeMcpOAuthEntry("s", entry());

    expect(await modeOf(mcpCredentialsPath())).toBe(0o600);
  });

  test("AC-4: an entry stored for another url reads as absent", async () => {
    await writeMcpOAuthEntry("s", entry());

    expect(await readMcpOAuthEntry("s", "https://y.test/mcp")).toBeUndefined();
  });

  test("AC-5: an unparseable store reads as absent", async () => {
    await Bun.write(mcpCredentialsPath(), "not json");

    expect(await readMcpOAuthEntry("s", MCP_URL)).toBeUndefined();
  });

  test("AC-6: a store whose version is not 1 reads as absent", async () => {
    await Bun.write(mcpCredentialsPath(), JSON.stringify({ version: 2, servers: {} }));

    expect(await readMcpOAuthEntry("s", MCP_URL)).toBeUndefined();
  });

  test("AC-7: a write over an unparseable store rejects and leaves the file unchanged", async () => {
    await Bun.write(mcpCredentialsPath(), "not json");

    const caught = await writeMcpOAuthEntry("s", entry()).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught instanceof NaxError ? caught.code : undefined).toBe(MCP_OAUTH_STORE_UNREADABLE);
    expect(await Bun.file(mcpCredentialsPath()).text()).toBe("not json");
  });

  test("an unreadable store reads as absent instead of throwing", async () => {
    const readText = _oauthStoreDeps.readText;
    _oauthStoreDeps.readText = async () => {
      throw new Error("EACCES");
    };
    try {
      expect(await readMcpOAuthEntry("s", MCP_URL)).toBeUndefined();
    } finally {
      _oauthStoreDeps.readText = readText;
    }
  });

  test("AC-12: a symlinked global config dir keeps the store in the link's target", async () => {
    const link = join(trackDir("nax-mcp-oauth-link-"), "nax");
    await symlink(globalDir, link);
    process.env.NAX_GLOBAL_CONFIG_DIR = link;

    await writeMcpOAuthEntry("s", entry());

    expect(await readdir(globalDir)).toEqual(["credentials-mcp.json"]);
    expect((await readMcpOAuthEntry("s", MCP_URL))?.url).toBe(MCP_URL);
  });

  test("AC-13: a missing global config dir is created 0700", async () => {
    const missing = join(globalDir, "nax");
    process.env.NAX_GLOBAL_CONFIG_DIR = missing;

    await writeMcpOAuthEntry("s", entry());

    expect(await modeOf(missing)).toBe(0o700);
  });
});

describe("a write its caller cancels", () => {
  /**
   * The window is real: the store reads the existing document and creates the global config directory
   * before it can replace the file, and a login cancelled in either of those waits has already told
   * the person it did not finish. The check therefore sits at the last moment before the replacement.
   */
  async function cancelledDuringDirectoryCreation(): Promise<{ readonly reason: string; readonly written: string[] }> {
    const seeded = entry();
    await writeMcpOAuthEntry("s", seeded);
    const mkdir = _oauthStoreDeps.mkdir;
    const writeFileAtomic = _oauthStoreDeps.writeFileAtomic;
    const controller = new AbortController();
    const reason = new Error("the sign-in was cancelled");
    const written: string[] = [];
    // Abort while the write waits for the directory, then let it continue: exactly what a person's
    // cancellation arriving between the last check and the replacement does.
    _oauthStoreDeps.mkdir = async (dir) => {
      controller.abort(reason);
      await mkdir(dir);
    };
    _oauthStoreDeps.writeFileAtomic = async (path, text, opts) => {
      written.push(path);
      return await writeFileAtomic(path, text, opts);
    };
    try {
      const reason = await writeMcpOAuthEntry("s", entry({ tokens: { access_token: "at-new" } }), {
        signal: controller.signal,
      }).then(
        () => "",
        (error: unknown) => errorMessage(error),
      );
      return { reason, written };
    } finally {
      _oauthStoreDeps.mkdir = mkdir;
      _oauthStoreDeps.writeFileAtomic = writeFileAtomic;
    }
  }

  test("a cancellation during the directory creation rejects with the caller's reason", async () => {
    const { reason } = await cancelledDuringDirectoryCreation();

    expect(reason).toBe("the sign-in was cancelled");
  });

  test("that write never reaches the file replacement", async () => {
    const { written } = await cancelledDuringDirectoryCreation();

    expect(written).toEqual([]);
  });

  test("that write leaves the stored session exactly as it was", async () => {
    await cancelledDuringDirectoryCreation();

    expect((await readMcpOAuthEntry("s", MCP_URL))?.tokens).toEqual({
      access_token: "at-1",
      refresh_token: "rt-1",
      token_type: "Bearer",
    });
  });

  test("cancellation while atomic staging is paused rejects and preserves the previous session", async () => {
    const seeded = entry();
    await writeMcpOAuthEntry("s", seeded);
    const previous = await Bun.file(mcpCredentialsPath()).text();
    const stage = _atomicWriteDeps.stage;
    const staged = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const controller = new AbortController();
    const reason = new Error("the sign-in was cancelled during staging");
    _atomicWriteDeps.stage = async (dir, mode) => {
      await stage(dir, mode);
      staged.resolve();
      await resume.promise;
    };
    const write = writeMcpOAuthEntry("s", entry({ tokens: { access_token: "at-new" } }), {
      signal: controller.signal,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await staged.promise;
      controller.abort(reason);
      resume.resolve();
      const result = await write;

      expect(await Bun.file(mcpCredentialsPath()).text()).toBe(previous);
      expect(await readMcpOAuthEntry("s", MCP_URL)).toEqual(seeded);
      expect(result).toBe(reason);
    } finally {
      resume.resolve();
      await write;
      _atomicWriteDeps.stage = stage;
    }
  });

  test("a write whose signal was never aborted still stores the entry", async () => {
    const controller = new AbortController();

    await writeMcpOAuthEntry("s", entry(), { signal: controller.signal });

    expect((await readMcpOAuthEntry("s", MCP_URL))?.url).toBe(MCP_URL);
  });
});

describe("deleteMcpOAuthEntry", () => {
  /** A store holding one entry for `s` and one for `t`. */
  async function storeTwo(): Promise<void> {
    await writeMcpOAuthEntry("s", entry());
    await writeMcpOAuthEntry("t", entry({ url: "https://t.test/mcp" }));
  }

  test("AC-8: deleting a stored entry resolves true", async () => {
    await storeTwo();

    expect(await deleteMcpOAuthEntry("s")).toBe(true);
  });

  test("AC-9: the other server's entry still reads back after the delete", async () => {
    await storeTwo();

    await deleteMcpOAuthEntry("s");

    expect((await readMcpOAuthEntry("t", "https://t.test/mcp"))?.url).toBe("https://t.test/mcp");
  });

  test("AC-10: the deleted server's entry reads absent", async () => {
    await storeTwo();

    await deleteMcpOAuthEntry("s");

    expect(await readMcpOAuthEntry("s", MCP_URL)).toBeUndefined();
  });

  test("AC-11: deleting an absent entry resolves false", async () => {
    expect(await deleteMcpOAuthEntry("s")).toBe(false);
  });

  test("deleting an absent server keeps the entries that are there", async () => {
    await writeMcpOAuthEntry("t", entry({ url: "https://t.test/mcp" }));

    expect(await deleteMcpOAuthEntry("s")).toBe(false);
    expect((await readMcpOAuthEntry("t", "https://t.test/mcp"))?.url).toBe("https://t.test/mcp");
  });
});
