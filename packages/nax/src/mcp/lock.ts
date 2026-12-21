/**
 * Pinning for discovered MCP tool sets — `.nax/mcp-lock.json`.
 *
 * Without it, attaching a server grants whatever that server advertises TODAY:
 * a server upgrade silently widens the grant. codebase-memory-mcp ships
 * `delete_project`, `index_repository` and `manage_adr`, so this is a real
 * capability risk rather than a theoretical one.
 *
 * Same posture as `bun.lock`: drift is visible and refreshing it is deliberate
 * (`nax mcp lock`). A tool that appears later, or whose description or input schema
 * changes, is withheld until a human re-locks; so is a server whose `initialize`
 * instructions change (lock version 2 pins both).
 *
 * The lock has two homes. The project's `<root>/.nax/mcp-lock.json` wins
 * outright; when a project has none, `resolveMcpLock` falls back to the global
 * `<globalDir>/mcp-lock.json` that `nax mcp lock --global` writes, so an
 * operator who configures servers once does not have to lock in every project.
 */

import { lstat, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  lockedReadOnlyTools,
  MCP_LOCK_VERSION,
  type McpLockFile,
  readMcpLockAt,
  wellFormedReadOnly,
} from "@nathapp/nax-agent/mcp";
import { globalConfigDir, PROJECT_NAX_DIR } from "@/config";

/**
 * The lock check itself (`schemaHash`, `applyLock`, `parseMcpLock`, `readMcpLockAt`) lives in
 * `@nathapp/nax-agent/mcp` so an embedder applies the same rules; this file keeps where nax's locks
 * live, the global fallback and the writer behind `nax mcp lock`.
 */
export {
  applyLock,
  instructionsHash,
  lockedReadOnlyTools,
  MCP_LOCK_VERSION,
  type McpLockFile,
  parseMcpLock,
  readMcpLockAt,
  schemaHash,
  toolHash,
  type WithheldTool,
} from "@nathapp/nax-agent/mcp";

export interface ResolvedMcpLock extends McpLockFile {
  /** Which file the lock was read from. Never written to disk. */
  readonly source: "project" | "global";
}

export const MCP_LOCK_FILENAME = "mcp-lock.json";
export const MCP_LOCK_REFRESH_COMMAND = "nax mcp lock";

export function mcpLockPath(projectRoot: string): string {
  return join(projectRoot, PROJECT_NAX_DIR, MCP_LOCK_FILENAME);
}

/** The global lock lives beside `config.json`, not inside a project. */
export function globalMcpLockPath(globalDir?: string): string {
  return join(globalDir ?? globalConfigDir(), MCP_LOCK_FILENAME);
}

/**
 * The `readOnly` grants a refreshed lock may keep: a tool keeps its grant only
 * when the previous lock listed it and it is still pinned to the same schema
 * hash. A changed or vanished tool loses it, so a refresh never vouches for a
 * surface nobody has looked at.
 */
export function carryReadOnlyGrants(
  previous: McpLockFile | undefined,
  next: Record<string, Record<string, string>>,
): Record<string, string[]> | undefined {
  const carried: Record<string, string[]> = {};
  for (const [serverId, tools] of Object.entries(next)) {
    const kept = [...lockedReadOnlyTools(previous, serverId)].filter((name) => {
      // A malformed previous lock (`servers.docs: null`) has no pinned tools; it must not abort the refresh.
      const before: unknown = previous?.servers[serverId];
      if (before === null || typeof before !== "object") return false;
      return Object.hasOwn(before, name) && (before as Record<string, string>)[name] === tools[name];
    });
    if (kept.length > 0) carried[serverId] = kept;
  }
  return Object.keys(carried).length === 0 ? undefined : carried;
}

export async function readMcpLock(projectRoot: string): Promise<McpLockFile | undefined> {
  return readMcpLockAt(mcpLockPath(projectRoot));
}

/**
 * What a probe of the project lock path can conclude:
 * `present` (an entry is there, whatever it is), `absent` (`ENOENT` — nothing is
 * there), or `unreadable` (any other lookup error).
 */
type LockPresence = "present" | "absent" | "unreadable";

/** `ENOENT` — the only code that licenses "no project lock; consult the global one". */
const MISSING_CODE = "ENOENT";

function errorCode(err: unknown): unknown {
  return typeof err === "object" && err !== null ? Reflect.get(err, "code") : undefined;
}

/**
 * Is there an entry at `path`? `lstat`, not `stat`: a dangling symlink at the
 * project lock path is an entry — the operator's intent to have a project lock,
 * and the reason `nax mcp lock` will write there — while `stat` reports `ENOENT`
 * for it and would fall through to the global lock.
 *
 * Only `ENOENT` reads as absence. Every other error (`EACCES` on a parent
 * directory, `ELOOP` from a symlink loop) is `unreadable`, and `resolveMcpLock`
 * fails closed on it: withholding every tool is a visible failure, whereas
 * falling through to a broader global grant is a silent widening.
 */
async function lockPresence(path: string): Promise<LockPresence> {
  try {
    await lstat(path);
    return "present";
  } catch (err) {
    return errorCode(err) === MISSING_CODE ? "absent" : "unreadable";
  }
}

/**
 * Resolve the lock that governs `projectRoot`: a present project lock fully
 * overrides the global one.
 *
 * Existence is checked separately from parsing, and deliberately so: a
 * MALFORMED project lock fails closed rather than falling through to the global
 * lock, so a typo in the project file cannot silently swap in a wider grant.
 * The same applies to a project lock that cannot be looked up at all (B1) — the
 * global lock is consulted only on a confirmed absence.
 */
export async function resolveMcpLock(projectRoot: string, globalDir?: string): Promise<ResolvedMcpLock | undefined> {
  const projectPath = mcpLockPath(projectRoot);
  const presence = await lockPresence(projectPath);
  if (presence === "unreadable") return undefined;
  if (presence === "present") {
    const projectLock = await readMcpLockAt(projectPath);
    return projectLock === undefined ? undefined : { ...projectLock, source: "project" };
  }
  const globalLock = await readMcpLockAt(globalMcpLockPath(globalDir));
  return globalLock === undefined ? undefined : { ...globalLock, source: "global" };
}

/** Entries of a record sorted by key: a lock's maps are key-sorted so a re-run produces no diff noise. */
function sortedEntries<T>(record: Readonly<Record<string, T>>): [string, T][] {
  return Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Serialise a lock at an explicit path — the destination is the caller's choice. Always the
 * current lock version: this build reads nothing else, so writing any other version would write a
 * lock it reads as no lock. `instructions` is omitted when the lock pins no server's text.
 */
export async function writeMcpLockAt(path: string, lock: McpLockFile): Promise<void> {
  const servers = Object.fromEntries(
    sortedEntries(lock.servers).map(([id, tools]) => [id, Object.fromEntries(sortedEntries(tools))]),
  );
  const instructions = lock.instructions === undefined ? [] : sortedEntries(lock.instructions);
  const readOnly = wellFormedReadOnly(lock.readOnly);
  const sortedReadOnly =
    readOnly === undefined
      ? {}
      : {
          readOnly: Object.fromEntries(sortedEntries(readOnly).map(([id, names]) => [id, [...names].sort()])),
        };
  const file = {
    version: MCP_LOCK_VERSION,
    servers,
    ...(instructions.length === 0 ? {} : { instructions: Object.fromEntries(instructions) }),
    ...sortedReadOnly,
  };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`);
}

export async function writeMcpLock(projectRoot: string, lock: McpLockFile): Promise<void> {
  await writeMcpLockAt(mcpLockPath(projectRoot), lock);
}
