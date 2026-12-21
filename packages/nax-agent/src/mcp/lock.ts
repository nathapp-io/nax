/**
 * The MCP lock check: which discovered tools a lock admits. The data side of nax's
 * `.nax/mcp-lock.json` (moved from nax's `src/mcp/lock.ts`); where a lock lives, the global fallback
 * and `nax mcp lock` stay in nax. An embedder may pass a lock it did not read from a file.
 *
 * Version 2 pins a tool by `toolHash` — its input schema AND its description — and a server's
 * `initialize` instructions by `instructionsHash`. Both are model-visible text the server authors,
 * so a locked server that rewrites either is withheld until a person re-locks. A tool that appears
 * later is withheld too. A version-1 lock reads as no lock, which withholds everything.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getSafeLogger } from "#src/infra/agent-logger";
import type { McpToolDescriptor } from "#src/mcp/server-types";

export interface McpLockFile {
  readonly version: 2;
  /**
   * server id -> tool name -> `toolHash` of the tool (its description and input schema).
   * The description is pinned because it is model-visible text the server authors.
   */
  readonly servers: Record<string, Record<string, string>>;
  /**
   * server id -> `instructionsHash` of the server's `initialize` instructions. Text the
   * lock does not pin is withheld: a server may change it after a tool set was approved.
   */
  readonly instructions?: Record<string, string>;
  /**
   * server id -> tool names an operator vouches are read-only. A server's own
   * `readOnlyHint` is untrusted; it takes effect only for a tool listed here.
   * A malformed value reads as none.
   */
  readonly readOnly?: Record<string, string[]>;
}

/** The one lock format this build reads and writes. */
export const MCP_LOCK_VERSION = 2;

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

/**
 * The pin a version-2 lock carries for a tool: the full sha256 of its description and input
 * schema as key-sorted JSON. The description is in the hash because it is model-visible text
 * the server authors — a locked server that rewrites it must be re-approved like one that
 * widens its schema. Key sorting makes the hash independent of serialisation order.
 */
export function toolHash(tool: { readonly inputSchema: unknown; readonly description: string }): string {
  const { description, inputSchema } = tool;
  return createHash("sha256")
    .update(JSON.stringify(canonical({ description, inputSchema }) ?? null))
    .digest("hex");
}

/**
 * The pin for a server's `initialize` instructions: the full sha256 of the text exactly as the
 * server sent it, so any edit to it is visible to the lock check.
 */
export function instructionsHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * The value when it is wholly `Record<string, string>`; anything else (a string, an array, one
 * non-string entry) is none. Fail closed: an instructions pin that is half wrong admits nothing.
 */
function wellFormedStringRecord(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (!entries.every(([, entry]) => typeof entry === "string")) return undefined;
  return value as Record<string, string>;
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
 * Validate a parsed lock. Anything that is not a version-2 lock with a `servers` object is no
 * lock, which withholds every tool: failing closed is the point. A malformed `readOnly` or
 * `instructions` is dropped — the latter reads as "no server instructions pinned".
 */
export function parseMcpLock(raw: unknown): McpLockFile | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const parsed = raw as McpLockFile;
  if (parsed.version !== MCP_LOCK_VERSION || typeof parsed.servers !== "object" || parsed.servers === null) {
    return undefined;
  }
  const { readOnly: rawReadOnly, instructions: rawInstructions, ...rest } = parsed;
  const readOnly = wellFormedReadOnly(rawReadOnly);
  const instructions = wellFormedStringRecord(rawInstructions);
  return {
    ...rest,
    ...(instructions === undefined ? {} : { instructions }),
    ...(readOnly === undefined ? {} : { readOnly }),
  };
}

/**
 * Read a lock file. Missing and malformed both read as "nothing is pinned", which withholds every
 * tool; a throw here would abort a run over a file the operator may simply not have created yet.
 * A version this build does not know also reads as no lock — and says so once, so a person
 * upgrading sees why every tool is withheld.
 */
export async function readMcpLockAt(path: string): Promise<McpLockFile | undefined> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch {
    // Missing or unparseable: nothing is pinned, and there is no version to report.
    return undefined;
  }
  const lock = parseMcpLock(raw);
  if (lock === undefined) warnUnsupportedVersion(path, raw);
  return lock;
}

/**
 * One warn naming the file and the version it holds, for a file whose version this build does
 * not read. Anything else that fails to parse is not a version complaint and stays silent.
 */
function warnUnsupportedVersion(path: string, raw: unknown): void {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return;
  const version: unknown = Reflect.get(raw, "version");
  if (version === MCP_LOCK_VERSION) return;
  const found = version === undefined ? "none" : JSON.stringify(version);
  getSafeLogger()?.warn("mcp", `[lock] ${path} holds lock version ${found}, not version ${MCP_LOCK_VERSION}`, {
    path,
    version,
  });
}

export interface WithheldTool {
  readonly name: string;
  readonly reason: "absent-from-lock" | "schema-changed";
  /**
   * The discovered tool's `toolHash`: the pin a lock would have to carry to admit it. A
   * version-1 lock's 16-hex schema prefix is not one, so it admits nothing.
   */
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
    const hash = toolHash(tool);
    const pinned = locked?.[tool.name];
    const base = { name: tool.name, schemaHash: hash, description: tool.description };
    if (pinned === undefined) withheld.push({ ...base, reason: "absent-from-lock" });
    else if (pinned !== hash) withheld.push({ ...base, reason: "schema-changed" });
    else admitted.push(tool);
  }
  return { admitted, withheld };
}
