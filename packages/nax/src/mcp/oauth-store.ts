/**
 * The MCP OAuth session store: `<globalConfigDir>/credentials-mcp.json` (US-006).
 *
 * An embedding host whose sign-in runs elsewhere — a server-side web flow with its own
 * secret store, a headless worker that only needs a current token — has no way to hand
 * nax a token per request. This file is where a sign-in is kept so the next process
 * finds it.
 *
 * One entry per MCP server id, keyed by id and bound to the server's url: an entry whose
 * `url` differs from the configured one reads as absent, because a server that moved is a
 * server to sign in to again. Every read goes to disk, so a login or refresh written by
 * another nax process is picked up.
 *
 * The `credentials` prefix is deliberate. nax sets `ProtectedPathsPolicy.credentialDir`
 * to `globalConfigDir()` (`src/agents/nax-protected-paths.ts`), so the native read tools
 * refuse everything under it and the native shell sandbox denies `credentials*` files
 * there — the store gets the model credentials' floors with no sandbox change.
 *
 * Nothing here logs. The document holds tokens and a client secret's worth of state, and
 * a log line is the one place it must never end up.
 *
 * A write or a delete runs inside the path lock beside the store, so two nax processes writing
 * different servers cannot drop one of the two entries. Both refuse a store that exists but
 * cannot be read safely with `MCP_OAUTH_STORE_UNREADABLE` — never as an empty one, which would
 * replace every other server's session. A connect read stays forgiving, because a connection
 * must never fail on the store.
 */

import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { realOrRaw, withPathFileLock, writeFileAtomic } from "@nathapp/nax-agent/internal";
import type { McpOAuthEntry } from "@nathapp/nax-agent/mcp";
import { globalConfigDir } from "@/config/paths";
import { NaxError } from "@/errors";

export type { McpOAuthEntry } from "@nathapp/nax-agent/mcp";

/** The store's file name inside the global config directory. */
export const MCP_CREDENTIALS_FILENAME = "credentials-mcp.json";

/** The only store layout this build writes or understands. */
export const MCP_CREDENTIALS_VERSION = 1;

/**
 * The store cannot be read safely: it exists but is unreadable, unparseable, or another version.
 * A write or a delete refuses it rather than replacing every other server's session.
 */
export const MCP_OAUTH_STORE_UNREADABLE = "MCP_OAUTH_STORE_UNREADABLE";

/** A global config directory this store has to create belongs to the user alone. */
const GLOBAL_DIR_MODE = 0o700;

/** The store holds credentials: only the user may read it. */
const STORE_FILE_MODE = 0o600;

/**
 * Injectable external calls, so a test can drive the failure paths without a real
 * filesystem and the write still goes through the package's atomic writer.
 */
export const _oauthStoreDeps: {
  realOrRaw: (path: string) => string;
  mkdir: (dir: string) => Promise<void>;
  exists: (path: string) => Promise<boolean>;
  readText: (path: string) => Promise<string | null>;
  writeFileAtomic: typeof writeFileAtomic;
} = {
  realOrRaw,
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true, mode: GLOBAL_DIR_MODE });
  },
  exists: async (path) => {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if (isEnoent(error)) return false;
      throw error;
    }
  },
  readText: async (path) => {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(path);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
    if (!info.isFile()) {
      throw Object.assign(new Error(`the MCP OAuth store at ${path} is not a regular file`), { code: "EISDIR" });
    }
    return await readFile(path, "utf8");
  },
  writeFileAtomic,
};

/** Whether a filesystem error is the path not existing, rather than a store that cannot be read. */
function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Absolute path of the store: `<globalConfigDir()>/credentials-mcp.json`. */
export function mcpCredentialsPath(): string {
  return join(globalConfigDir(), MCP_CREDENTIALS_FILENAME);
}

/**
 * The directory and file a write or a delete acts on: the realpath of the global config directory,
 * so a symlinked `~/.nax` never puts the lock, the stage and the target on different filesystems.
 */
interface StoreLocation {
  readonly dir: string;
  readonly path: string;
}

function storeLocation(): StoreLocation {
  const dir = _oauthStoreDeps.realOrRaw(globalConfigDir());
  return { dir, path: join(dir, MCP_CREDENTIALS_FILENAME) };
}

/**
 * The stored sign-in for `serverId`, or `undefined` when there is none for `url`.
 *
 * A missing file, one that cannot be read, an unparseable one and one whose `version` is
 * not this build's all read as empty: a connect must never fail on the store. A write is
 * where an unreadable store is refused (see `readServersForWrite`).
 */
export async function readMcpOAuthEntry(serverId: string, url: string): Promise<McpOAuthEntry | undefined> {
  const servers = await readServers();
  if (!Object.hasOwn(servers, serverId)) return undefined;
  const entry = servers[serverId];
  return entry.url === url ? entry : undefined;
}

/**
 * Store `entry` for `serverId`, keeping every other server's entry.
 *
 * The read-modify-write runs under a lock beside the store, so two nax processes writing different
 * servers cannot drop one of the two entries. A store that exists but cannot be read safely is
 * refused with `MCP_OAUTH_STORE_UNREADABLE` and nothing is written: replacing it would destroy
 * every other server's session.
 *
 * `opts.signal` is the caller's cancellation, and it is checked at the last moment before the file is
 * replaced: reading the store, creating the directory and staging the file all wait. A sign-in
 * cancelled during any of them must leave the previous session exactly as it was rather than replace
 * it with one the person was already told did not finish.
 */
export async function writeMcpOAuthEntry(
  serverId: string,
  entry: McpOAuthEntry,
  opts: WriteMcpOAuthEntryOptions = {},
): Promise<void> {
  const { dir, path } = storeLocation();
  // The lock file lives beside the store, so the directory exists before the lock is taken.
  await _oauthStoreDeps.mkdir(dir);
  await withPathFileLock(path, async () => {
    const servers = await readServersForWrite(path);
    await writeServers(path, { ...servers, [serverId]: entry }, opts.signal);
  });
}

/** What bounds a write: the caller's cancellation, checked before the store is replaced. */
export interface WriteMcpOAuthEntryOptions {
  /** Aborts the write: when it is aborted, nothing is written and its reason is thrown. */
  readonly signal?: AbortSignal;
}

/**
 * Delete `serverId`'s entry, keeping every other server's. `false` when there was none — the store
 * was missing or held no entry for this id — and nothing is written.
 *
 * With no store file there is nothing to delete, so neither the global config directory nor the
 * lock beside the store is created. A store that does exist and cannot be read safely is refused
 * with `MCP_OAUTH_STORE_UNREADABLE`, exactly as on the write path.
 */
export async function deleteMcpOAuthEntry(serverId: string): Promise<boolean> {
  const { path } = storeLocation();
  let present: boolean;
  try {
    present = await _oauthStoreDeps.exists(path);
  } catch (error) {
    throw unreadableStore(path, { cause: error });
  }
  if (!present) return false;
  return await withPathFileLock(path, async () => {
    const servers = await readServersForWrite(path);
    if (!Object.hasOwn(servers, serverId)) return false;
    const remaining = Object.fromEntries(Object.entries(servers).filter(([id]) => id !== serverId));
    await writeServers(path, remaining);
    return true;
  });
}

/** The entry map a connect reads, fresh every call; `{}` for anything not readable as one. */
async function readServers(): Promise<Record<string, McpOAuthEntry>> {
  const raw = await _oauthStoreDeps.readText(mcpCredentialsPath()).catch(() => null);
  return raw === null ? {} : parseServers(raw);
}

/** Version-1 documents only; individual entries keep their own shape's say. */
function parseServers(raw: string): Record<string, McpOAuthEntry> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A connect reads an unparseable store as empty; a write refuses it instead.
    return {};
  }
  return readVersionOne(parsed) ?? {};
}

/**
 * The raw server map a write or a delete builds on, read inside the lock from `path`. A missing
 * file is an empty store; a read error, an unparseable or non-object document and a `version`
 * other than 1 all throw `MCP_OAUTH_STORE_UNREADABLE` — never an empty store, which would replace
 * the file. Entries are kept as they are, so a malformed one this build cannot read is never
 * dropped when an unrelated server is written or deleted.
 */
async function readServersForWrite(path: string): Promise<Record<string, unknown>> {
  let raw: string | null;
  try {
    raw = await _oauthStoreDeps.readText(path);
  } catch (error) {
    throw unreadableStore(path, { cause: error });
  }
  if (raw === null) return {};
  return parseServersForWrite(raw, path);
}

/**
 * Version-1 documents only, and only one this build can read. A JSON parse error's message can
 * quote the file, which holds tokens, so its context carries the error's name and nothing else.
 */
function parseServersForWrite(raw: string, path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw unreadableStore(path, { errorName: error instanceof Error ? error.name : typeof error });
  }
  const servers = readVersionOneServers(parsed);
  if (servers === undefined) throw unreadableStore(path);
  return servers;
}

/**
 * The raw server map of a version-1 document, or `undefined` when `parsed` is not one. Entries
 * are not validated here: each reader decides what it can accept.
 */
function readVersionOneServers(parsed: unknown): Record<string, unknown> | undefined {
  if (!isRecord(parsed) || parsed.version !== MCP_CREDENTIALS_VERSION) return undefined;
  const servers = parsed.servers;
  if (!isRecord(servers)) return undefined;
  return servers;
}

/**
 * The entries of a version-1 document a connect can use, or `undefined` when `parsed` is not one.
 * Individual entries keep their own shape's say, so one corrupt server cannot poison the rest of
 * the store; a write or a delete keeps the raw map instead and drops nothing.
 */
function readVersionOne(parsed: unknown): Record<string, McpOAuthEntry> | undefined {
  const servers = readVersionOneServers(parsed);
  if (servers === undefined) return undefined;
  const kept: [string, McpOAuthEntry][] = [];
  for (const [serverId, value] of Object.entries(servers)) {
    if (isEntry(value)) kept.push([serverId, value]);
  }
  return Object.fromEntries(kept);
}

/**
 * A store that exists but cannot be read safely. The message names the file to remove and quotes
 * none of its content; `extra` carries a `cause` for an I/O failure and nothing for a document
 * problem, whose text could quote the tokens the file holds.
 */
function unreadableStore(path: string, extra: Record<string, unknown> = {}): NaxError {
  return new NaxError(
    `Cannot read the MCP OAuth store at ${path}. Remove the file to start a fresh store.`,
    MCP_OAUTH_STORE_UNREADABLE,
    { stage: "mcp", path, ...extra },
  );
}

/**
 * Write the document atomically at 0600 to `path`, inside the realpath of the global config
 * directory so a symlinked `~/.nax` keeps the stage and the target on one filesystem.
 *
 * Check cancellation before staging and again in the atomic writer's pre-publish hook, so a
 * cancellation during asynchronous staging cannot replace the previous session.
 */
async function writeServers(path: string, servers: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
  const document = { version: MCP_CREDENTIALS_VERSION, servers };
  const text = `${JSON.stringify(document, null, 2)}\n`;
  signal?.throwIfAborted();
  await _oauthStoreDeps.writeFileAtomic(path, text, {
    mode: STORE_FILE_MODE,
    beforePublish: async () => signal?.throwIfAborted(),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A well-formed entry, so one corrupt server cannot poison the rest of the store. */
function isEntry(value: unknown): value is McpOAuthEntry {
  if (!isRecord(value)) return false;
  if (typeof value.url !== "string" || typeof value.savedAt !== "string") return false;
  if (value.issuer !== undefined && typeof value.issuer !== "string") return false;
  if (value.redirectUri !== undefined && typeof value.redirectUri !== "string") return false;
  if (value.clientInformation !== undefined && !isRecord(value.clientInformation)) return false;
  if (value.tokens !== undefined && !isRecord(value.tokens)) return false;
  return true;
}
