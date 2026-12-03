/**
 * The MCP lock check: which discovered tools a lock admits. The data side of nax's
 * `.nax/mcp-lock.json` (moved from nax's `src/mcp/lock.ts`); where a lock lives, the global fallback
 * and `nax mcp lock` stay in nax. An embedder may pass a lock it did not read from a file.
 *
 * A tool that appears later, or whose input schema changes, is withheld until a person re-locks.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { McpToolDescriptor } from "#src/mcp/server-types";

export interface McpLockFile {
  readonly version: 1;
  /** server id -> tool name -> input-schema hash */
  readonly servers: Record<string, Record<string, string>>;
  /**
   * server id -> tool names an operator vouches are read-only. A server's own
   * `readOnlyHint` is untrusted; it takes effect only for a tool listed here.
   * A malformed value reads as none.
   */
  readonly readOnly?: Record<string, string[]>;
}

/**
 * A lock plus the file it was read from. `source` is a read-side annotation
 * only — `writeMcpLockAt` serialises `version` and `servers`, never this.
 */
/** Key-sorted JSON, so a hash depends on the schema's content and not its serialisation order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries.map(([k, v]) => [k, canonical(v)]));
}

export function schemaHash(schema: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(schema) ?? null))
    .digest("hex")
    .slice(0, 16);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * The `readOnly` map when it is wholly `Record<string, string[]>`; anything else
 * (a string, an array, one bad entry) is none. Fail closed: a read-only grant
 * exists to skip an approval, so a file that is half wrong grants nothing.
 */
export function wellFormedReadOnly(value: unknown): Record<string, string[]> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length === 0 || !entries.every((entry) => isStringArray(entry[1]))) return undefined;
  return value as Record<string, string[]>;
}

/** Tool names the lock lists as read-only for `serverId`; empty for a missing or malformed entry. */
export function lockedReadOnlyTools(lock: McpLockFile | undefined, serverId: string): ReadonlySet<string> {
  const map = wellFormedReadOnly(lock?.readOnly);
  // Own property only: a server id such as `constructor` is a legal id and must not reach Object.prototype.
  const names = map !== undefined && Object.hasOwn(map, serverId) ? map[serverId] : undefined;
  return new Set(isStringArray(names) ? names : []);
}

/**
 * Validate a parsed lock. Anything that is not a version-1 lock with a `servers` object is no lock,
 * which withholds every tool: failing closed is the point. A malformed `readOnly` is dropped.
 */
export function parseMcpLock(raw: unknown): McpLockFile | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const parsed = raw as McpLockFile;
  if (parsed.version !== 1 || typeof parsed.servers !== "object" || parsed.servers === null) return undefined;
  const { readOnly: rawReadOnly, ...rest } = parsed;
  const readOnly = wellFormedReadOnly(rawReadOnly);
  return readOnly === undefined ? rest : { ...rest, readOnly };
}

/**
 * Read a lock file. Missing and malformed both read as "nothing is pinned", which withholds every
 * tool; a throw here would abort a run over a file the operator may simply not have created yet.
 */
export async function readMcpLockAt(path: string): Promise<McpLockFile | undefined> {
  try {
    return parseMcpLock(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return undefined;
  }
}

export interface WithheldTool {
  readonly name: string;
  readonly reason: "absent-from-lock" | "schema-changed";
  /** The discovered tool's schema hash: what a lock would have to pin to admit it. */
  readonly schemaHash: string;
  /** The discovered tool's description, so a person can decide whether to approve it. */
  readonly description: string;
}

export function applyLock(
  locked: Record<string, string> | undefined,
  discovered: readonly McpToolDescriptor[],
): { admitted: readonly McpToolDescriptor[]; withheld: readonly WithheldTool[] } {
  const admitted: McpToolDescriptor[] = [];
  const withheld: WithheldTool[] = [];
  for (const tool of discovered) {
    const hash = schemaHash(tool.inputSchema);
    const pinned = locked?.[tool.name];
    const base = { name: tool.name, schemaHash: hash, description: tool.description };
    if (pinned === undefined) withheld.push({ ...base, reason: "absent-from-lock" });
    else if (pinned !== hash) withheld.push({ ...base, reason: "schema-changed" });
    else admitted.push(tool);
  }
  return { admitted, withheld };
}
