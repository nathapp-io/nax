import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAgentLogger } from "#src/infra/agent-logger";
import {
  applyLock,
  instructionsHash,
  lockedReadOnlyTools,
  type McpLockFile,
  parseMcpLock,
  readMcpLockAt,
  schemaHash,
  toolHash,
} from "#src/mcp/lock";
import type { McpToolDescriptor } from "#src/mcp/server-types";
import { makeLogger, withTempDir } from "#test/helpers/index";

/** A pin is the full 64-hex sha256; a version-1 lock's 16-hex prefix is not one. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

const tool = (name: string, inputSchema: Record<string, unknown>): McpToolDescriptor => ({
  name,
  description: `${name} tool`,
  inputSchema,
});

/** Write a lock file into a temp dir and hand the path to `run`. */
const withLockFile = (contents: string, run: (path: string) => Promise<void>): Promise<void> =>
  withTempDir(async (dir) => {
    const path = join(dir, "mcp-lock.json");
    await writeFile(path, contents);
    await run(path);
  });

afterEach(() => setAgentLogger(null));

describe("toolHash", () => {
  test("AC-1: a tool's hash is a 64-character lowercase hex sha256", () => {
    const hash = toolHash({ inputSchema: { type: "object" }, description: "a" });
    expect(hash).toMatch(SHA256_HEX);
    expect(hash).toHaveLength(64);
  });

  test("AC-2: a different description with an equal input schema hashes differently", () => {
    const described = (description: string) => ({ inputSchema: { type: "object" }, description });
    expect(toolHash(described("a"))).not.toBe(toolHash(described("b")));
  });

  test("AC-3: the same keys in a different insertion order hash equal", () => {
    const first = { inputSchema: { type: "object", properties: { q: { type: "string" } } }, description: "a" };
    const second = {
      inputSchema: { properties: { q: { type: "string" } }, type: "object" },
      description: "a",
    };
    expect(toolHash(second)).toBe(toolHash(first));
  });

  test("the hash of a real tool differs from its version-1 schema hash", () => {
    const search = tool("search", { type: "object" });
    expect(toolHash(search)).not.toBe(schemaHash(search.inputSchema));
  });
});

describe("instructionsHash", () => {
  test("AC-4: hashes are 64-character lowercase hex and differ per text", () => {
    expect(instructionsHash("x")).toMatch(SHA256_HEX);
    expect(instructionsHash("x")).not.toBe(instructionsHash("y"));
  });
});

describe("parseMcpLock", () => {
  test("AC-6: a version-1 lock is no lock", () => {
    expect(parseMcpLock({ version: 1, servers: {} })).toBeUndefined();
  });

  test("AC-7: a version-2 lock keeps the instructions it pins", () => {
    const lock = parseMcpLock({
      version: 2,
      servers: { s: { t: "<hash>" } },
      instructions: { s: "<hash>" },
    });
    expect(lock?.instructions?.s).toBe("<hash>");
    expect(lock?.servers.s?.t).toBe("<hash>");
  });

  test("AC-8: a malformed instructions value is dropped, the rest kept", () => {
    const lock = parseMcpLock({ version: 2, servers: {}, instructions: "all" });
    expect(lock).toEqual({ version: 2, servers: {} });
    expect(Object.hasOwn(lock ?? {}, "instructions")).toBe(false);
  });

  test.each([
    ["an array", []],
    ["null", null],
    ["a number", 7],
    ["one non-string entry", { s: 1 }],
    ["one nested object", { s: { t: "x" } }],
  ])("instructions that are not wholly Record<string, string> are dropped: %s", (_label, instructions) => {
    expect(parseMcpLock({ version: 2, servers: {}, instructions })).toEqual({ version: 2, servers: {} });
  });

  test("a well-formed lock round-trips", () => {
    const lock: McpLockFile = {
      version: 2,
      servers: { s: { t: "<hash>" } },
      instructions: { s: "<instructions hash>" },
    };
    expect(parseMcpLock(lock)).toEqual(lock);
  });

  test("a malformed readOnly is dropped, the rest kept", () => {
    expect(parseMcpLock({ version: 2, servers: {}, readOnly: "all" })).toEqual({ version: 2, servers: {} });
  });

  test("lockedReadOnlyTools reads the parsed readOnly list", () => {
    const lock = parseMcpLock({ version: 2, servers: { s: {} }, readOnly: { s: ["get"] } });
    expect([...lockedReadOnlyTools(lock, "s")]).toEqual(["get"]);
  });
});

describe("applyLock", () => {
  test("AC-9: a tool pinned to its toolHash is admitted", () => {
    const search = tool("search", { type: "object" });
    const { admitted, withheld } = applyLock({ search: toolHash(search) }, [search]);
    expect(admitted).toEqual([search]);
    expect(withheld).toEqual([]);
  });

  test("AC-10: a changed description with the same schema is withheld as schema-changed", () => {
    const original = tool("search", { type: "object" });
    const changed: McpToolDescriptor = { ...original, description: "search tool, now with a hint" };
    const { admitted, withheld } = applyLock({ search: toolHash(original) }, [changed]);
    expect(admitted).toEqual([]);
    expect(withheld).toEqual([
      {
        name: "search",
        reason: "schema-changed",
        schemaHash: toolHash(changed),
        description: "search tool, now with a hint",
      },
    ]);
  });

  test("AC-11: a version-1 style 16-hex schema pin admits nothing", () => {
    const search = tool("search", { type: "object" });
    const { admitted, withheld } = applyLock({ search: schemaHash(search.inputSchema) }, [search]);
    expect(admitted).toEqual([]);
    expect(withheld.map((entry) => entry.name)).toEqual(["search"]);
  });

  test("a tool absent from the lock is withheld with its hash and description", () => {
    const fresh = tool("fresh", { type: "object", properties: { q: { type: "string" } } });
    const { withheld } = applyLock(undefined, [fresh]);
    expect(withheld).toEqual([
      {
        name: "fresh",
        reason: "absent-from-lock",
        schemaHash: toolHash(fresh),
        description: "fresh tool",
      },
    ]);
  });
});

describe("readMcpLockAt", () => {
  test("a missing file reads as undefined", async () => {
    expect(await readMcpLockAt(join(tmpdir(), "no-such-dir-nax", "mcp-lock.json"))).toBeUndefined();
  });

  test("a malformed file reads as undefined", async () => {
    await withLockFile("{ not json", async (path) => {
      expect(await readMcpLockAt(path)).toBeUndefined();
    });
  });

  test("a version-2 lock file reads back", async () => {
    const lock: McpLockFile = { version: 2, servers: { s: { t: toolHash(tool("t", { type: "object" })) } } };
    await withLockFile(JSON.stringify(lock), async (path) => {
      expect(await readMcpLockAt(path)).toEqual(lock);
    });
  });

  test("AC-22: a file holding a version-1 lock reads as no lock", async () => {
    await withLockFile('{"version": 1, "servers": {}}', async (path) => {
      expect(await readMcpLockAt(path)).toBeUndefined();
    });
  });

  test("AC-23: a version-1 file logs one warn on stage mcp naming the path and the version", async () => {
    const logger = makeLogger();
    setAgentLogger(logger);
    await withLockFile('{"version": 1, "servers": {}}', async (path) => {
      await readMcpLockAt(path);
      const warns = logger.calls.filter((call) => call.level === "warn");
      expect(warns).toHaveLength(1);
      expect(warns[0]?.stage).toBe("mcp");
      expect(warns[0]?.data).toEqual({ path, version: 1 });
      expect(warns[0]?.message).toContain(path);
    });
  });

  test("a file that is not an object, and a version-2 lock with a bad servers value, log nothing", async () => {
    const logger = makeLogger();
    setAgentLogger(logger);
    for (const contents of ['"just a string"', "null", "[]", '{"version": 2, "servers": null}']) {
      await withLockFile(contents, async (path) => {
        expect(await readMcpLockAt(path)).toBeUndefined();
      });
    }
    expect(logger.calls).toEqual([]);
  });
});
