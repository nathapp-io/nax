import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalConfigDir, PROJECT_NAX_DIR } from "@/config";
import type { McpLockFile, ResolvedMcpLock } from "@/mcp/lock";
import {
  applyLock,
  carryReadOnlyGrants,
  globalMcpLockPath,
  instructionsHash,
  lockedReadOnlyTools,
  MCP_LOCK_VERSION,
  mcpLockPath,
  readMcpLock,
  resolveMcpLock,
  schemaHash,
  toolHash,
  writeMcpLock,
  writeMcpLockAt,
} from "@/mcp/lock";
import type { McpToolDescriptor } from "@/mcp/types";

const dirs: string[] = [];
const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "nax-mcp-lock-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.allSettled(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const tool = (name: string, schema: Record<string, unknown> = { type: "object" }): McpToolDescriptor => ({
  name,
  description: "d",
  inputSchema: schema,
});

describe("schemaHash", () => {
  test("is stable across key order", () => {
    expect(schemaHash({ a: 1, b: { c: 2, d: 3 } })).toBe(schemaHash({ b: { d: 3, c: 2 }, a: 1 }));
  });

  test("changes when the schema changes", () => {
    expect(schemaHash({ type: "object" })).not.toBe(schemaHash({ type: "object", required: ["q"] }));
  });
});

describe("applyLock", () => {
  test("admits a tool whose name and tool hash match", () => {
    const t = tool("search_graph");
    const result = applyLock({ search_graph: toolHash(t) }, [t]);
    expect(result.admitted.map((x) => x.name)).toEqual(["search_graph"]);
    expect(result.withheld).toEqual([]);
  });

  test("withholds a tool absent from the lock", () => {
    const deleteProject = tool("delete_project");
    const result = applyLock({}, [deleteProject]);
    expect(result.admitted).toEqual([]);
    expect(result.withheld).toEqual([
      {
        name: "delete_project",
        reason: "absent-from-lock",
        schemaHash: toolHash(deleteProject),
        description: deleteProject.description,
      },
    ]);
  });

  test("withholds a tool whose pin changed", () => {
    const searchGraph = tool("search_graph");
    const result = applyLock({ search_graph: "deadbeef" }, [searchGraph]);
    expect(result.admitted).toEqual([]);
    expect(result.withheld).toEqual([
      {
        name: "search_graph",
        reason: "schema-changed",
        schemaHash: toolHash(searchGraph),
        description: searchGraph.description,
      },
    ]);
  });

  test("an absent lock section withholds everything", () => {
    expect(applyLock(undefined, [tool("a"), tool("b")]).withheld.map((w) => w.name)).toEqual(["a", "b"]);
  });
});

describe("read/write", () => {
  test("round-trips and is byte-identical for an unchanged tool set", async () => {
    const dir = await tempDir();
    const lock: McpLockFile = { version: MCP_LOCK_VERSION, servers: { memory: { b: "2", a: "1" } } };
    await writeMcpLock(dir, lock);
    const first = await Bun.file(mcpLockPath(dir)).text();
    await writeMcpLock(dir, JSON.parse(JSON.stringify(lock)));
    expect(await Bun.file(mcpLockPath(dir)).text()).toBe(first);
    expect(await readMcpLock(dir)).toEqual(lock);
  });

  test("keys are sorted so a re-run produces no diff noise", async () => {
    const dir = await tempDir();
    await writeMcpLock(dir, { version: MCP_LOCK_VERSION, servers: { z: { b: "2", a: "1" }, a: { c: "3" } } });
    const text = await Bun.file(mcpLockPath(dir)).text();
    expect(text.indexOf('"a"')).toBeLessThan(text.indexOf('"z"'));
  });

  test("a missing lock reads as undefined, not a throw", async () => {
    expect(await readMcpLock(await tempDir())).toBeUndefined();
  });

  test("a malformed lock reads as undefined", async () => {
    const dir = await tempDir();
    await Bun.write(mcpLockPath(dir), "{ not json");
    expect(await readMcpLock(dir)).toBeUndefined();
  });
});

describe("readOnly section", () => {
  test("round-trips through write and read, sorted", async () => {
    const dir = await tempDir();
    await writeMcpLock(dir, {
      version: MCP_LOCK_VERSION,
      servers: { docs: { a: "1" } },
      readOnly: { docs: ["b", "a"] },
    });
    expect((await readMcpLock(dir))?.readOnly).toEqual({ docs: ["a", "b"] });
  });

  test("a lock with no readOnly reads with no readOnly key", async () => {
    const dir = await tempDir();
    await writeMcpLock(dir, { version: MCP_LOCK_VERSION, servers: { docs: { a: "1" } } });
    expect(Object.keys((await readMcpLock(dir)) ?? {})).toEqual(["version", "servers"]);
  });

  test("a malformed readOnly is dropped on read", async () => {
    const dir = await tempDir();
    await Bun.write(mcpLockPath(dir), JSON.stringify({ version: MCP_LOCK_VERSION, servers: {}, readOnly: "x" }));
    expect((await readMcpLock(dir))?.readOnly).toBeUndefined();
  });

  test("F4: an inherited property name as server id reads as empty, not a throw", () => {
    const lock: McpLockFile = { version: MCP_LOCK_VERSION, servers: {}, readOnly: { docs: ["get"] } };
    for (const id of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect([...lockedReadOnlyTools(lock, id)]).toEqual([]);
    }
  });

  test("F1: carryReadOnlyGrants keeps a grant only for a tool still pinned to the same hash", () => {
    const previous: McpLockFile = {
      version: MCP_LOCK_VERSION,
      servers: { docs: { get: "h1", put: "h2", gone: "h3" } },
      readOnly: { docs: ["get", "put", "gone"], old: ["x"] },
    };
    const next = { docs: { get: "h1", put: "CHANGED" }, fresh: { z: "h9" } };
    expect(carryReadOnlyGrants(previous, next)).toEqual({ docs: ["get"] });
  });

  test("F1: carryReadOnlyGrants is undefined when nothing carries", () => {
    expect(carryReadOnlyGrants(undefined, { docs: { get: "h" } })).toBeUndefined();
    expect(
      carryReadOnlyGrants({ version: MCP_LOCK_VERSION, servers: { docs: { get: "h" } } }, { docs: { get: "h" } }),
    ).toBeUndefined();
  });

  test("M1: carryReadOnlyGrants does not throw on a malformed previous lock with a null server entry", () => {
    // JSON.parse yields the shape a hand-edited lock file would: servers.docs is null.
    const previous: McpLockFile = JSON.parse('{"version":2,"servers":{"docs":null},"readOnly":{"docs":["get"]}}');
    expect(carryReadOnlyGrants(previous, { docs: { get: "h" } })).toBeUndefined();
  });

  test("lockedReadOnlyTools reads a malformed or missing entry as empty", () => {
    const lock: McpLockFile = { version: MCP_LOCK_VERSION, servers: {}, readOnly: { docs: ["get"] } };
    expect([...lockedReadOnlyTools(lock, "docs")]).toEqual(["get"]);
    expect([...lockedReadOnlyTools(lock, "other")]).toEqual([]);
    expect([...lockedReadOnlyTools(undefined, "docs")]).toEqual([]);
  });
});

/** Raw write: the resolver tests must not depend on the writer's canonicalisation. */
async function writeLockFile(path: string, lock: unknown): Promise<void> {
  await Bun.write(path, JSON.stringify(lock));
}

const pin = toolHash({ description: "d", inputSchema: { type: "object" } });
const projectLock: McpLockFile = { version: MCP_LOCK_VERSION, servers: { memory: { search_graph: pin } } };
const globalLock: McpLockFile = {
  version: MCP_LOCK_VERSION,
  servers: { memory: { search_graph: pin, delete_project: pin } },
};

describe("globalMcpLockPath", () => {
  test("AC-6: defaults to <globalConfigDir>/mcp-lock.json, honouring NAX_GLOBAL_CONFIG_DIR", async () => {
    const dir = await tempDir();
    const previous = process.env.NAX_GLOBAL_CONFIG_DIR;
    process.env.NAX_GLOBAL_CONFIG_DIR = dir;
    try {
      expect(globalMcpLockPath()).toBe(join(globalConfigDir(), "mcp-lock.json"));
      expect(globalMcpLockPath()).toBe(join(dir, "mcp-lock.json"));
    } finally {
      if (previous === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
      else process.env.NAX_GLOBAL_CONFIG_DIR = previous;
    }
  });

  test("AC-6: an explicit globalDir wins over the environment", async () => {
    const dir = await tempDir();
    expect(globalMcpLockPath(dir)).toBe(join(dir, "mcp-lock.json"));
  });
});

describe("resolveMcpLock", () => {
  test("AC-1: the project lock wins, with source project, even when a global lock exists", async () => {
    const root = await tempDir();
    const globalDir = await tempDir();
    await writeLockFile(mcpLockPath(root), projectLock);
    await writeLockFile(join(globalDir, "mcp-lock.json"), globalLock);

    expect(await resolveMcpLock(root, globalDir)).toEqual({ ...projectLock, source: "project" });
  });

  test("AC-2: falls back to the global lock, with source global, when the project has none", async () => {
    const root = await tempDir();
    const globalDir = await tempDir();
    await writeLockFile(join(globalDir, "mcp-lock.json"), globalLock);

    expect(await resolveMcpLock(root, globalDir)).toEqual({ ...globalLock, source: "global" });
  });

  test("AC-3: a malformed project lock fails closed rather than falling through to the global lock", async () => {
    const root = await tempDir();
    const globalDir = await tempDir();
    // Version 3 is this build's next lock: it is not version 2, so it reads as no lock.
    await writeLockFile(mcpLockPath(root), { version: 3, servers: {} });
    await writeLockFile(join(globalDir, "mcp-lock.json"), globalLock);

    expect(await resolveMcpLock(root, globalDir)).toBeUndefined();
  });

  test("AC-12: a version-1 project lock reads as no lock, even though a version-2 one resolves", async () => {
    const root = await tempDir();
    const globalDir = await tempDir();
    await writeLockFile(mcpLockPath(root), { version: 1, servers: { memory: { search_graph: schemaHash({}) } } });

    // The contrast that makes this discriminating: the same directory with a version-2 lock resolves.
    expect(await resolveMcpLock(root, globalDir)).toBeUndefined();
    await writeLockFile(mcpLockPath(root), projectLock);
    expect(await resolveMcpLock(root, globalDir)).toEqual({ ...projectLock, source: "project" });
  });

  test("AC-4: a malformed global lock resolves to undefined", async () => {
    const root = await tempDir();
    const globalDir = await tempDir();
    await writeLockFile(join(globalDir, "mcp-lock.json"), "{ not json");

    expect(await resolveMcpLock(root, globalDir)).toBeUndefined();
  });

  test("AC-5: no project lock and no global lock resolves to undefined", async () => {
    expect(await resolveMcpLock(await tempDir(), await tempDir())).toBeUndefined();
  });

  // B1: a project lock the lookup cannot resolve is NOT an absent project lock.
  // `stat` answers ENOENT for a dangling symlink, which read as "no project lock"
  // and silently widened the grant to the global lock.

  test("B1: a dangling project-lock symlink fails closed instead of adopting the global lock", async () => {
    const root = await tempDir();
    const globalDir = await tempDir();
    await mkdir(join(root, PROJECT_NAX_DIR), { recursive: true });
    await symlink(join(root, "target-never-written"), mcpLockPath(root));
    await writeLockFile(join(globalDir, "mcp-lock.json"), globalLock);

    expect(await resolveMcpLock(root, globalDir)).toBeUndefined();
  });

  test("B1: a lookup that errors (self-referential .nax symlink, ELOOP) fails closed", async () => {
    const root = await tempDir();
    const globalDir = await tempDir();
    // `.nax` points at itself, so resolving any path beneath it is ELOOP — an
    // unreadable lookup rather than a confirmed absence.
    await symlink(PROJECT_NAX_DIR, join(root, PROJECT_NAX_DIR));
    await writeLockFile(join(globalDir, "mcp-lock.json"), globalLock);

    expect(await resolveMcpLock(root, globalDir)).toBeUndefined();
  });

  test("B1: a directory at the project lock path fails closed", async () => {
    const root = await tempDir();
    const globalDir = await tempDir();
    await mkdir(mcpLockPath(root), { recursive: true });
    await writeLockFile(join(globalDir, "mcp-lock.json"), globalLock);

    expect(await resolveMcpLock(root, globalDir)).toBeUndefined();
  });

  test("B1: a genuinely absent project lock still consults the global lock", async () => {
    const root = await tempDir();
    const globalDir = await tempDir();
    await mkdir(join(root, PROJECT_NAX_DIR), { recursive: true });
    await writeLockFile(join(globalDir, "mcp-lock.json"), globalLock);

    expect(await resolveMcpLock(root, globalDir)).toEqual({ ...globalLock, source: "global" });
  });
});

describe("writeMcpLockAt", () => {
  test("AC-1: writes a file whose parsed version is 2", async () => {
    const dir = await tempDir();
    await writeMcpLock(dir, projectLock);

    expect(JSON.parse(await Bun.file(mcpLockPath(dir)).text()).version).toBe(2);
  });

  test("AC-2: writes an instructions object with its keys in sorted order", async () => {
    const dir = await tempDir();
    const path = join(dir, "mcp-lock.json");
    await writeMcpLockAt(path, {
      version: MCP_LOCK_VERSION,
      servers: {},
      instructions: { b: "h2", a: "h1" },
    });

    const text = await Bun.file(path).text();
    expect(Object.keys(JSON.parse(text).instructions)).toEqual(["a", "b"]);
    expect(text.indexOf('"a": "h1"')).toBeLessThan(text.indexOf('"b": "h2"'));
  });

  test("AC-3: writes no instructions key when the lock pins none", async () => {
    const dir = await tempDir();
    const path = join(dir, "mcp-lock.json");
    await writeMcpLockAt(path, { version: MCP_LOCK_VERSION, servers: { a: { t: pin } } });

    const text = await Bun.file(path).text();
    expect(text).not.toContain("instructions");
    // The whole file, so the no-instructions claim is about a version-2 lock and not about a writer
    // that never writes instructions at all.
    expect(JSON.parse(text)).toEqual({ version: 2, servers: { a: { t: pin } } });
  });

  test("an empty instructions map is omitted too", async () => {
    const dir = await tempDir();
    const path = join(dir, "mcp-lock.json");
    await writeMcpLockAt(path, { version: MCP_LOCK_VERSION, servers: {}, instructions: {} });

    expect(JSON.parse(await Bun.file(path).text())).toEqual({ version: 2, servers: {} });
  });

  test("pinned instructions round-trip through write and read", async () => {
    const dir = await tempDir();
    await writeMcpLock(dir, {
      version: MCP_LOCK_VERSION,
      servers: { memory: { search_graph: pin } },
      instructions: { memory: instructionsHash("use the index") },
    });

    expect((await readMcpLock(dir))?.instructions).toEqual({ memory: instructionsHash("use the index") });
  });

  test("AC-13: never serialises the resolver's source field", async () => {
    const dir = await tempDir();
    const path = join(dir, "nested", "mcp-lock.json");
    const resolved: ResolvedMcpLock = { ...globalLock, source: "global" };
    await writeMcpLockAt(path, resolved);

    const text = await Bun.file(path).text();
    expect(text).not.toContain("source");
    expect(JSON.parse(text)).toEqual({ version: 2, servers: globalLock.servers });
  });

  test("AC-17: writeMcpLock still writes key-sorted version-and-servers JSON with a trailing newline", async () => {
    const dir = await tempDir();
    await writeMcpLock(dir, { version: MCP_LOCK_VERSION, servers: { z: { b: "2", a: "1" }, a: { c: "3" } } });

    expect(await Bun.file(mcpLockPath(dir)).text()).toBe(
      `${JSON.stringify({ version: 2, servers: { a: { c: "3" }, z: { a: "1", b: "2" } } }, null, 2)}\n`,
    );
  });

  test("AC-9: serialises readOnly with server ids and tool names sorted", async () => {
    const dir = await tempDir();
    const path = join(dir, "mcp-lock.json");
    await writeMcpLockAt(path, { version: MCP_LOCK_VERSION, servers: { a: {} }, readOnly: { a: ["z", "b"] } });

    expect(JSON.parse(await Bun.file(path).text()).readOnly.a).toEqual(["b", "z"]);
  });
});
