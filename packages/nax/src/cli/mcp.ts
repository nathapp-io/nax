/**
 * `nax mcp lock` — refresh `.nax/mcp-lock.json` from what each configured
 * (or Claude-Code-discovered) server advertises right now. `--global` writes `<globalDir>/mcp-lock.json`
 * instead, for servers configured once in `~/.nax/config.json` (US-002).
 *
 * Connects every enabled server ONCE, at the project root. That is deliberate:
 * the lock pins a server's capability surface, which does not vary per worktree,
 * even though connections at runtime do (spec R7).
 *
 * A server that refused the connect because someone has to sign in advertises no
 * tools — which is not the same as a server that advertises nothing. Writing the
 * empty entry would revoke every grant approved at the last sign-in, so that
 * server keeps the entry, its instruction pin and the `readOnly` grants the
 * previous lock recorded for it, and the run says why it was skipped (US-012).
 */
import { loadConfig, type McpServerConfig } from "@/config";
// The BARREL, not `@/mcp/pool` — `check:alias-internals` forbids a value import
// of `@/<dir>/<internal>` from `src/` once `src/<dir>/index.ts` exists.
import {
  carryReadOnlyGrants,
  createMcpPool,
  globalMcpLockPath,
  instructionsHash,
  MCP_LOCK_VERSION,
  type McpLockFile,
  type McpServerEvent,
  mcpLockPath,
  readMcpLockAt,
  redactMcpUrl,
  toolHash,
  writeMcpLockAt,
} from "@/mcp";
import { loadResourceCatalog, resolveCatalogMcpConfig } from "@/resources";

/** Injectable seams: tests point `env` at an empty Claude config dir and stub the catalog and pool. */
export const _mcpLockCommandDeps = {
  loadConfig,
  loadResourceCatalog,
  createMcpPool,
  env: process.env as Readonly<Record<string, string | undefined>>,
};

function sortedNames(names: string[]): string[] {
  return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** What to tell the operator to check: the url of an HTTP server, the command of a stdio one. */
function serverTarget(server: McpServerConfig | undefined): string {
  if (server?.url !== undefined) return redactMcpUrl(server.url);
  return server?.command ?? "(unconfigured)";
}

// `loadConfig(startDir)` — NOT `loadConfigForWorkdir`, whose first argument is a
// config FILE path (src/config/loader.ts:403), not a directory. Every other CLI
// command loads this way (src/cli/setup.ts:31, src/cli/generate.ts:56).
export async function runMcpLockCommand(
  workdir: string,
  opts?: { global?: boolean; retry?: { maxAttempts: number; baseDelayMs: number } },
): Promise<void> {
  const deps = _mcpLockCommandDeps;
  const config = await deps.loadConfig(workdir);
  // Configured servers plus every Claude Code catalog server (unless resources.claudeCode
  // is off), so a catalog server is pinned beside the configured ones.
  const mcp = await resolveCatalogMcpConfig({
    config,
    repoRoot: workdir,
    env: deps.env,
    load: deps.loadResourceCatalog,
  });
  const servers = mcp?.servers ?? {};
  const enabled = Object.entries(servers).filter(([, server]) => server.enabled);
  if (enabled.length === 0) {
    console.log("No enabled MCP servers configured; nothing to lock.");
    return;
  }

  // A global lock pins capability for every project on this machine, so it is
  // keyed by server id alone; the project lock stays the per-project override.
  const target = opts?.global === true ? globalMcpLockPath() : mcpLockPath(workdir);
  // Read BEFORE the servers are listed: a signed-out server keeps what this lock
  // already pinned for it, and the file is only rewritten at the end.
  const previous = await readMcpLockAt(target);

  const pool = deps.createMcpPool({ servers, retry: opts?.retry });
  try {
    const locked: Record<string, Record<string, string>> = {};
    const pinnedText: Record<string, string> = {};
    const hinted: Record<string, string[]> = {};
    for (const [id, server] of enabled) {
      const contribution = await lockOneServer({ pool, serverId: id, server, workdir, previous });
      if (contribution.tools !== undefined) locked[id] = contribution.tools;
      if (contribution.instructions !== undefined) pinnedText[id] = contribution.instructions;
      if (contribution.readOnly !== undefined) hinted[id] = contribution.readOnly;
    }
    const readOnly = mergeReadOnly(carryReadOnlyGrants(previous, locked), hinted);
    const lock: McpLockFile = {
      version: MCP_LOCK_VERSION,
      servers: locked,
      ...(Object.keys(pinnedText).length === 0 ? {} : { instructions: pinnedText }),
      ...(readOnly === undefined ? {} : { readOnly }),
    };
    await writeMcpLockAt(target, lock);
    console.log(`Wrote ${target}`);
  } finally {
    await pool.close();
  }
}

/**
 * What one server's listing contributes to the refreshed lock: the tools to pin
 * (absent when this server contributes no entry at all), the pin for its own
 * `initialize` instructions, and the names it hinted read-only.
 */
interface LockContribution {
  readonly tools?: Record<string, string>;
  readonly instructions?: string;
  readonly readOnly?: string[];
}

/** List one server's tools and decide what it contributes — including the sign-in refusal. */
async function lockOneServer(args: {
  readonly pool: ReturnType<typeof createMcpPool>;
  readonly serverId: string;
  readonly server: McpServerConfig | undefined;
  readonly workdir: string;
  readonly previous: McpLockFile | undefined;
}): Promise<LockContribution> {
  const tools = await args.pool.listTools(args.serverId, args.workdir);
  const refusal = signInRefusal(args.pool.events(), args.serverId);
  if (refusal !== undefined) {
    console.log(`${args.serverId}: not locked: ${refusal}`);
    // Carrying the pins keeps the previous `readOnly` grants with them:
    // `carryReadOnlyGrants` re-checks each grant against the hash it pins.
    return carriedEntry(args.previous, args.serverId);
  }
  const pinned = Object.fromEntries(tools.map((tool) => [tool.name, toolHash(tool)]));
  const instructions = await pinnedInstructions(args.pool, args.serverId, args.workdir);
  const readOnly = sortedNames(tools.filter((tool) => tool.readOnly === true).map((tool) => tool.name));
  console.log(`${args.serverId}: ${tools.length} tool(s) locked`);
  if (tools.length === 0) console.log(`  (server advertised nothing - check \`${serverTarget(args.server)}\` runs)`);
  return {
    tools: pinned,
    ...(instructions === undefined ? {} : { instructions }),
    ...(readOnly.length === 0 ? {} : { readOnly }),
  };
}

/**
 * The pin for a server's own `initialize` instructions, or `undefined` when it sent none: text the
 * server does not send is nothing to pin, and an empty pin must not be written as `""`.
 */
async function pinnedInstructions(
  pool: ReturnType<typeof createMcpPool>,
  serverId: string,
  workdir: string,
): Promise<string | undefined> {
  const text = await pool.instructions?.(serverId, workdir);
  return text === undefined || text.length === 0 ? undefined : instructionsHash(text);
}

/**
 * What a server that needs a sign-in contributes: the pins the previous lock already
 * held for it — its tools and its instructions — copied. Absent stays absent: a
 * server that never locked tools is not written as an empty entry on its way
 * through a sign-in failure.
 */
function carriedEntry(previous: McpLockFile | undefined, serverId: string): LockContribution {
  const tools = pinnedTools(previous, serverId);
  const instructions = pinnedString(previous?.instructions, serverId);
  return {
    ...(tools === undefined ? {} : { tools }),
    ...(instructions === undefined ? {} : { instructions }),
  };
}

/** One server's value in a previous lock's string map, or `undefined` when it holds none. */
function pinnedString(map: Readonly<Record<string, string>> | undefined, serverId: string): string | undefined {
  // Own property only: a server id such as `constructor` is a legal id and must not reach Object.prototype.
  if (map === undefined || !Object.hasOwn(map, serverId)) return undefined;
  const value: unknown = map[serverId];
  return typeof value === "string" ? value : undefined;
}

/**
 * Why a server's latest pool event says a person has to sign in, or `undefined`
 * when it does not. The latest event for that id is the one describing the
 * listing that just finished, so an earlier failure in the same run cannot
 * withhold a server whose reconnect worked.
 */
function signInRefusal(events: readonly McpServerEvent[], serverId: string): string | undefined {
  let latest: McpServerEvent | undefined;
  for (const event of events) if (event.serverId === serverId) latest = event;
  return latest?.kind === "connect-failed" && latest.authRequired === true ? latest.reason : undefined;
}

/**
 * The tools a previous lock pinned for `serverId`, copied, or `undefined` when it
 * held no usable entry for it. Absent stays absent: a server that never locked
 * tools is not written as an empty entry on its way through a sign-in failure.
 */
function pinnedTools(previous: McpLockFile | undefined, serverId: string): Record<string, string> | undefined {
  const servers = previous?.servers;
  if (servers === null || typeof servers !== "object" || !Object.hasOwn(servers, serverId)) return undefined;
  const tools: unknown = servers[serverId];
  if (tools === null || typeof tools !== "object") return undefined;
  return { ...(tools as Record<string, string>) };
}

/**
 * The read-only grants a refreshed lock records: the servers' own `readOnly`
 * hints (the operator reviews and commits the lock, so writing one is the
 * deliberate step), plus any previously written grant still valid for its tool.
 */
function mergeReadOnly(
  carried: Record<string, string[]> | undefined,
  hinted: Record<string, string[]>,
): Record<string, string[]> | undefined {
  // A Map, not a record: `constructor` is a legal server id and must not resolve to Object.prototype.
  const merged = new Map<string, Set<string>>();
  for (const source of [carried ?? {}, hinted]) {
    for (const [id, names] of Object.entries(source)) {
      const seen = merged.get(id) ?? new Set<string>();
      for (const name of names) seen.add(name);
      merged.set(id, seen);
    }
  }
  if (merged.size === 0) return undefined;
  return Object.fromEntries([...merged].map(([id, names]) => [id, sortedNames([...names])]));
}
