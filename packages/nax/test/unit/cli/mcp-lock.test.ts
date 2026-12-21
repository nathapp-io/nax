import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeNaxConfig, makeTempDir, withDepsRestore } from "@test/helpers";
import { _mcpLockCommandDeps, runMcpLockCommand } from "@/cli/mcp";
import type { McpServerConfig } from "@/config";
import {
  type createMcpPool,
  instructionsHash,
  type McpPool,
  type McpServerEvent,
  type McpToolDescriptor,
  schemaHash,
  toolHash,
} from "@/mcp";
import { _claudePathsDeps, loadResourceCatalog } from "@/resources";

const NO_RETRY = { maxAttempts: 1, baseDelayMs: 0 };
const SCHEMA = { type: "object", properties: { q: { type: "string" } } };
/** The one tool a fake server advertises, unless a case builds its own. */
const TOOL: McpToolDescriptor = { name: "t", description: "d", inputSchema: SCHEMA };
/** What a server that refused the connection for a sign-in records, as `nax mcp login` words it. */
const NEEDS_SIGN_IN = "needs sign-in: run nax mcp login s";

let projectDir: string;
let claudeDir: string;
let globalDir: string;
let homeDir: string;
let savedHomedir: typeof _claudePathsDeps.homedir;
let previousGlobalDir: string | undefined;
let requested: Record<string, McpServerConfig>[];
let listed: string[];
let toolsByServer: Record<string, McpToolDescriptor[]>;
let instructionsByServer: Record<string, string>;
let eventsByServer: Record<string, McpServerEvent[]>;
let recorded: McpServerEvent[];

function fakePool(servers: Readonly<Record<string, McpServerConfig>>): McpPool {
  requested.push({ ...servers });
  return {
    listTools: async (id) => {
      listed.push(id);
      // The real pool records a connect failure while `listTools` is running, so a listing reads
      // the events it left behind — which is exactly the order the lock command depends on. Own
      // property only: `constructor` is a legal server id and must not reach Object.prototype.
      recorded.push(...(Object.hasOwn(eventsByServer, id) ? (eventsByServer[id] ?? []) : []));
      return Object.hasOwn(toolsByServer, id) ? (toolsByServer[id] ?? []) : [];
    },
    // The real pool answers `undefined` for a server that sent no `initialize` instructions.
    instructions: async (id) => (Object.hasOwn(instructionsByServer, id) ? instructionsByServer[id] : undefined),
    call: async () => ({ content: "", isError: false, bytesPreTruncation: 0 }),
    events: () => recorded,
    close: async () => {},
  };
}

const configured = (command: string): McpServerConfig => ({
  command,
  args: [],
  env: {},
  headers: {},
  stages: ["run"],
  timeoutMs: 5,
  enabled: true,
});

function writeConfig(config: Record<string, unknown> = {}): void {
  writeFileSync(join(projectDir, ".nax", "config.json"), JSON.stringify({ name: "probe", ...config }));
}

function writeProjectMcpJson(): void {
  writeFileSync(
    join(projectDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { ctx: { command: "npx", args: ["s"] } } }),
  );
}

/** One project, one empty Claude config dir, one global dir, and a pool stub with nothing recorded. */
function resetFixture(): void {
  projectDir = realpathSync(makeTempDir("nax-mcp-lock-project-"));
  claudeDir = realpathSync(makeTempDir("nax-mcp-lock-claude-"));
  globalDir = realpathSync(makeTempDir("nax-mcp-lock-global-"));
  // `loadResourceCatalog` reads `agentsSkillsDir()`, i.e. the real home directory: pin it.
  homeDir = realpathSync(makeTempDir("nax-mcp-lock-home-"));
  savedHomedir = _claudePathsDeps.homedir;
  _claudePathsDeps.homedir = () => homeDir;
  mkdirSync(join(projectDir, ".nax"), { recursive: true });
  previousGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
  process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
  requested = [];
  listed = [];
  toolsByServer = {};
  instructionsByServer = {};
  eventsByServer = {};
  recorded = [];
  writeConfig();
  writeProjectMcpJson();
  _mcpLockCommandDeps.env = { CLAUDE_CONFIG_DIR: claudeDir };
  _mcpLockCommandDeps.createMcpPool = ((opts: { servers: Readonly<Record<string, McpServerConfig>> }) =>
    fakePool(opts.servers)) as typeof createMcpPool;
}

function dropFixture(): void {
  _claudePathsDeps.homedir = savedHomedir;
  if (previousGlobalDir === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
  else process.env.NAX_GLOBAL_CONFIG_DIR = previousGlobalDir;
  cleanupTempDir(projectDir);
  cleanupTempDir(claudeDir);
  cleanupTempDir(globalDir);
  cleanupTempDir(homeDir);
}

async function lock(opts?: { global?: boolean }): Promise<void> {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runMcpLockCommand(projectDir, { ...opts, retry: NO_RETRY });
  } finally {
    log.mockRestore();
  }
}

/** The same run, keeping what it printed: the sign-in cases assert on the line, not just the file. */
async function lockLines(): Promise<string[]> {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  try {
    await runMcpLockCommand(projectDir, { retry: NO_RETRY });
  } finally {
    log.mockRestore();
  }
  return lines;
}

const readLock = async (
  path: string,
): Promise<{
  version: number;
  servers: Record<string, Record<string, string>>;
  instructions?: Record<string, string>;
  readOnly?: unknown;
}> => JSON.parse(await Bun.file(path).text());
const projectLock = (): string => join(projectDir, ".nax", "mcp-lock.json");

/** Pin an existing lock file: what a previous, signed-in `nax mcp lock` would have written. */
function writeExistingLock(lock: {
  servers?: Record<string, Record<string, string>>;
  instructions?: Record<string, string>;
  readOnly?: Record<string, string[]>;
}): void {
  writeFileSync(projectLock(), JSON.stringify({ version: 2, ...lock }));
}

/**
 * A lock written by an older nax: version 1 pinned each tool by its input-schema hash and carried
 * no instructions. This build reads it as no lock, so nothing in it can be carried.
 */
function writeVersionOneLock(lock: {
  servers?: Record<string, Record<string, string>>;
  readOnly?: Record<string, string[]>;
}): void {
  writeFileSync(projectLock(), JSON.stringify({ version: 1, ...lock }));
}

/** Config for one server `s`, with the Claude Code catalog off so only `s` is listed. */
function configOneServer(server: Record<string, unknown>): void {
  writeConfig({ resources: { claudeCode: false }, mcp: { servers: { s: server } } });
}

/** The event the real pool records when a server refused the connect for a sign-in. */
function signInFailure(serverId: string, authRequired: boolean): McpServerEvent[] {
  return [
    {
      kind: "connect-failed",
      serverId,
      workdir: projectDir,
      at: "2026-11-01T00:00:00.000Z",
      reason: NEEDS_SIGN_IN,
      attempt: 1,
      ...(authRequired ? { authRequired: true as const } : {}),
    },
  ];
}

describe("runMcpLockCommand with catalog servers", () => {
  withDepsRestore(_mcpLockCommandDeps);

  beforeEach(resetFixture);
  afterEach(dropFixture);

  test("AC-7 pins a .mcp.json server's tools by tool hash in the project lock", async () => {
    toolsByServer.ctx = [{ name: "t", description: "d", inputSchema: SCHEMA }];

    await lock();

    expect((await readLock(projectLock())).servers.ctx).toEqual({ t: toolHash(TOOL) });
  });

  test("AC-8 records readOnly[id] as the sorted names of read-only-hinted tools", async () => {
    toolsByServer.ctx = [
      { name: "w", description: "d", inputSchema: SCHEMA },
      { name: "r", description: "d", inputSchema: SCHEMA, readOnly: true },
    ];

    await lock();

    expect((await readLock(projectLock())).readOnly).toEqual({ ctx: ["r"] });
  });

  test("AC-8 omits readOnly when no listed tool is hinted read-only", async () => {
    toolsByServer.ctx = [{ name: "w", description: "d", inputSchema: SCHEMA }];

    await lock();

    expect((await readLock(projectLock())).readOnly).toBeUndefined();
  });

  test("a server id of constructor records its read-only grants without crashing", async () => {
    writeFileSync(
      join(projectDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { constructor: { command: "npx", args: ["s"] } } }),
    );
    Object.assign(toolsByServer, {
      constructor: [{ name: "r", description: "d", inputSchema: SCHEMA, readOnly: true }],
    });

    await lock();

    expect((await readLock(projectLock())).readOnly).toEqual({ constructor: ["r"] });
  });

  test("AC-10 writes the catalog server into the global lock under --global", async () => {
    toolsByServer.ctx = [{ name: "t", description: "d", inputSchema: SCHEMA }];

    await lock({ global: true });

    expect((await readLock(join(globalDir, "mcp-lock.json"))).servers.ctx).toBeDefined();
  });

  test("AC-11 lists tools through the pool for both configured and catalog servers", async () => {
    writeConfig({ mcp: { servers: { a: { command: "bun", stages: ["run"] } } } });

    await lock();

    expect([...listed].sort()).toEqual(["a", "ctx"]);
    expect(Object.keys(requested[0] ?? {}).sort()).toEqual(["a", "ctx"]);
  });

  test("AC-16 sends only configured servers to the pool when resources.claudeCode is false", async () => {
    writeConfig({ resources: { claudeCode: false }, mcp: { servers: { a: { command: "bun", stages: ["run"] } } } });
    let catalogLoads = 0;
    _mcpLockCommandDeps.loadResourceCatalog = (async (options) => {
      catalogLoads++;
      return loadResourceCatalog(options);
    }) as typeof loadResourceCatalog;

    await lock();

    expect(Object.keys(requested[0] ?? {})).toEqual(["a"]);
    expect(catalogLoads).toBe(0);
  });

  test("a configured server keeps its own block over a catalog server with the same id", async () => {
    writeConfig({ mcp: { servers: { ctx: configured("mine") } } });

    await lock();

    expect(requested[0]?.ctx?.command).toBe("mine");
  });

  test("loads the catalog with no nax plugin packages and the seam's env", async () => {
    const seen: Parameters<typeof loadResourceCatalog>[0][] = [];
    _mcpLockCommandDeps.loadResourceCatalog = (async (options) => {
      seen.push(options);
      return loadResourceCatalog(options);
    }) as typeof loadResourceCatalog;
    _mcpLockCommandDeps.loadConfig = (async () => makeNaxConfig()) as typeof _mcpLockCommandDeps.loadConfig;

    await lock();

    expect(seen[0]?.naxPluginPackages).toEqual([]);
    expect(seen[0]?.env).toEqual({ CLAUDE_CONFIG_DIR: claudeDir });
    expect(seen[0]?.repoRoot).toBe(projectDir);
  });
});

/**
 * A server that refused the connect because a person has to sign in (US-012).
 *
 * The lock is a capability pin, and a signed-out server advertises no tools — which is not the same
 * as a server that advertises nothing. Writing the empty entry would revoke every grant the operator
 * approved at the last sign-in, so the refusal keeps the previous entry, prints why, and walks away.
 */
describe("runMcpLockCommand for a server that needs a sign-in", () => {
  withDepsRestore(_mcpLockCommandDeps);

  beforeEach(() => {
    resetFixture();
    configOneServer({ url: "https://mcp.example.test/mcp", stages: ["run"] });
  });
  afterEach(dropFixture);

  describe("a connect-failed event carrying authRequired", () => {
    beforeEach(() => {
      eventsByServer.s = signInFailure("s", true);
    });

    test("AC-15: prints s: not locked: with the pool's reason", async () => {
      const lines = await lockLines();

      expect(lines).toContain(`s: not locked: ${NEEDS_SIGN_IN}`);
    });

    test("AC-16: keeps s's previous lock entry", async () => {
      writeExistingLock({ servers: { s: { t: toolHash(TOOL) } } });

      await lock();

      expect((await readLock(projectLock())).servers.s).toEqual({ t: toolHash(TOOL) });
    });

    test("AC-7 (US-003): carries s's previous servers pins into the version-2 lock", async () => {
      writeExistingLock({ servers: { s: { t: toolHash(TOOL) } } });

      await lock();

      const written = await readLock(projectLock());
      expect(written.version).toBe(2);
      expect(written.servers.s).toEqual({ t: toolHash(TOOL) });
    });

    test("AC-8 (US-003): carries s's previous instructions pin into the version-2 lock", async () => {
      const pinned = instructionsHash("Use the index before searching");
      writeExistingLock({ servers: { s: { t: toolHash(TOOL) } }, instructions: { s: pinned } });

      await lock();

      expect((await readLock(projectLock())).instructions).toEqual({ s: pinned });
    });

    test("AC-17: writes no entry at all for s when the previous lock had none", async () => {
      await lock();

      expect(Object.hasOwn((await readLock(projectLock())).servers, "s")).toBe(false);
    });

    test("AC-22: keeps s's previous readOnly grants", async () => {
      writeExistingLock({ servers: { s: { t: toolHash(TOOL) } }, readOnly: { s: ["t"] } });

      await lock();

      expect((await readLock(projectLock())).readOnly).toEqual({ s: ["t"] });
    });
  });

  describe("a connect-failed event without authRequired", () => {
    beforeEach(() => {
      eventsByServer.s = signInFailure("s", false);
    });

    test("AC-18: writes s as an empty entry", async () => {
      await lock();

      expect((await readLock(projectLock())).servers.s).toEqual({});
    });

    test("AC-19: prints s: 0 tool(s) locked", async () => {
      const lines = await lockLines();

      expect(lines).toContain("s: 0 tool(s) locked");
    });

    test("AC-24: prints the check-runs hint after locking the empty entry", async () => {
      const lines = await lockLines();

      const lockedAt = lines.indexOf("s: 0 tool(s) locked");
      const hintAt = lines.indexOf("  (server advertised nothing - check `https://mcp.example.test/mcp` runs)");
      expect({ lockedAt, hintAt }).toEqual({ lockedAt: 0, hintAt: 1 });
    });
  });
});

/**
 * What a refresh writes (US-003): version 2 pins each tool by its description and input schema, and
 * each server's `initialize` instructions, so a locked server that rewrites either is withheld until
 * a person re-locks. A version-1 lock reads as no lock, so none of its read-only grants carry.
 */
describe("runMcpLockCommand writes a version-2 lock", () => {
  withDepsRestore(_mcpLockCommandDeps);

  beforeEach(() => {
    resetFixture();
    configOneServer({ command: "fake", stages: ["run"] });
  });
  afterEach(dropFixture);

  test("AC-4: pins a tool by toolHash, which covers its description as well as its schema", async () => {
    toolsByServer.s = [TOOL];

    await lock();

    expect((await readLock(projectLock())).servers.s).toEqual({ t: toolHash(TOOL) });
  });

  test("AC-5: pins the server's instructions by instructionsHash", async () => {
    toolsByServer.s = [TOOL];
    instructionsByServer.s = "Use the index before searching";

    await lock();

    expect((await readLock(projectLock())).instructions).toEqual({
      s: instructionsHash("Use the index before searching"),
    });
  });

  test("AC-6: writes no instructions entry for a server that sent none", async () => {
    toolsByServer.s = [TOOL];

    await lock();

    const written = await readLock(projectLock());
    expect(written.version).toBe(2);
    expect(written.instructions).toBeUndefined();
  });

  test("AC-9: a version-1 lock's readOnly grant does not carry into the version-2 lock", async () => {
    writeVersionOneLock({ servers: { s: { t: schemaHash(SCHEMA) } }, readOnly: { s: ["t"] } });
    toolsByServer.s = [TOOL];

    await lock();

    const written = await readLock(projectLock());
    expect(written.version).toBe(2);
    expect(written.readOnly).toBeUndefined();
  });

  test("AC-10: a version-1 lock is re-written at version 2 from the server's own read-only hint", async () => {
    writeVersionOneLock({ servers: { s: { t: schemaHash(SCHEMA) } }, readOnly: { s: ["t"] } });
    toolsByServer.s = [{ ...TOOL, readOnly: true }];

    await lock();

    const written = await readLock(projectLock());
    expect(written.version).toBe(2);
    expect(written.readOnly).toEqual({ s: ["t"] });
  });

  test("AC-11: a version-2 lock's readOnly grant carries while its tool pin still matches", async () => {
    writeExistingLock({ servers: { s: { t: toolHash(TOOL) } }, readOnly: { s: ["t"] } });
    toolsByServer.s = [TOOL];

    await lock();

    expect((await readLock(projectLock())).readOnly).toEqual({ s: ["t"] });
  });

  test("a version-2 lock's readOnly grant does not carry once the tool pin moved", async () => {
    writeExistingLock({ servers: { s: { t: toolHash(TOOL) } }, readOnly: { s: ["t"] } });
    toolsByServer.s = [{ ...TOOL, description: "rewritten after the grant" }];

    await lock();

    expect((await readLock(projectLock())).readOnly).toBeUndefined();
  });
});
