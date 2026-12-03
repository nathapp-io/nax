import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyLock,
  lockedReadOnlyTools,
  type McpLockFile,
  parseMcpLock,
  readMcpLockAt,
  schemaHash,
} from "#src/mcp/lock";
import type { McpToolDescriptor } from "#src/mcp/server-types";

const tool = (name: string, inputSchema: Record<string, unknown>): McpToolDescriptor => ({
  name,
  description: `${name} tool`,
  inputSchema,
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("applyLock", () => {
  test("a tool pinned to its schema hash is admitted", () => {
    const search = tool("search", { type: "object" });
    const { admitted, withheld } = applyLock({ search: schemaHash(search.inputSchema) }, [search]);
    expect(admitted.map((t) => t.name)).toEqual(["search"]);
    expect(withheld).toEqual([]);
  });

  test("a tool absent from the lock is withheld with its hash and description", () => {
    const fresh = tool("fresh", { type: "object", properties: { q: { type: "string" } } });
    const { withheld } = applyLock(undefined, [fresh]);
    expect(withheld).toEqual([
      {
        name: "fresh",
        reason: "absent-from-lock",
        schemaHash: schemaHash(fresh.inputSchema),
        description: "fresh tool",
      },
    ]);
  });

  test("a tool whose schema changed is withheld with the new hash", () => {
    const changed = tool("search", { type: "object", properties: { limit: { type: "number" } } });
    const { withheld } = applyLock({ search: schemaHash({ type: "object" }) }, [changed]);
    expect(withheld).toEqual([
      {
        name: "search",
        reason: "schema-changed",
        schemaHash: schemaHash(changed.inputSchema),
        description: "search tool",
      },
    ]);
  });
});

describe("parseMcpLock", () => {
  test("a version other than 1 is no lock", () => {
    expect(parseMcpLock({ version: 2, servers: {} })).toBeUndefined();
  });

  test("a well-formed lock round-trips", () => {
    const lock: McpLockFile = { version: 1, servers: { s: { t: "0123456789abcdef" } } };
    expect(parseMcpLock(lock)).toEqual(lock);
  });

  test("a malformed readOnly is dropped, the rest kept", () => {
    expect(parseMcpLock({ version: 1, servers: {}, readOnly: "all" })).toEqual({ version: 1, servers: {} });
  });

  test("lockedReadOnlyTools reads the parsed readOnly list", () => {
    const lock = parseMcpLock({ version: 1, servers: { s: {} }, readOnly: { s: ["get"] } });
    expect([...lockedReadOnlyTools(lock, "s")]).toEqual(["get"]);
  });
});

describe("readMcpLockAt", () => {
  test("a missing file reads as undefined", async () => {
    expect(await readMcpLockAt(join(tmpdir(), "no-such-dir-nax", "mcp-lock.json"))).toBeUndefined();
  });

  test("a malformed file reads as undefined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nax-agent-lock-"));
    dirs.push(dir);
    const path = join(dir, "mcp-lock.json");
    await writeFile(path, "{ not json");
    expect(await readMcpLockAt(path)).toBeUndefined();
  });
});
