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
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { realOrRaw, writeFileAtomic } from "@nathapp/nax-agent/internal";
import { globalConfigDir } from "@/config/paths";

/** The store's file name inside the global config directory. */
export const MCP_CREDENTIALS_FILENAME = "credentials-mcp.json";

/** The only store layout this build writes or understands. */
export const MCP_CREDENTIALS_VERSION = 1;

/** A global config directory this store has to create belongs to the user alone. */
const GLOBAL_DIR_MODE = 0o700;

/** The store holds credentials: only the user may read it. */
const STORE_FILE_MODE = 0o600;

/**
 * One server's stored sign-in.
 *
 * `clientInformation` and `tokens` are the MCP SDK's `StoredOAuthClientInformation` and
 * `StoredOAuthTokens` as JSON: this module stores them, it does not interpret them.
 */
export interface McpOAuthEntry {
  readonly url: string;
  readonly issuer?: string;
  readonly clientInformation?: Record<string, unknown>;
  readonly redirectUri?: string;
  readonly tokens?: Record<string, unknown>;
  readonly savedAt: string;
}

/**
 * Injectable external calls, so a test can drive the failure paths without a real
 * filesystem and the write still goes through the package's atomic writer.
 */
export const _oauthStoreDeps: {
  realOrRaw: (path: string) => string;
  mkdir: (dir: string) => Promise<void>;
  readText: (path: string) => Promise<string | null>;
  writeFileAtomic: typeof writeFileAtomic;
} = {
  realOrRaw,
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true, mode: GLOBAL_DIR_MODE });
  },
  readText: async (path) => {
    const file = Bun.file(path);
    return (await file.exists()) ? await file.text() : null;
  },
  writeFileAtomic,
};

/** Absolute path of the store: `<globalConfigDir()>/credentials-mcp.json`. */
export function mcpCredentialsPath(): string {
  return join(globalConfigDir(), MCP_CREDENTIALS_FILENAME);
}

/**
 * The stored sign-in for `serverId`, or `undefined` when there is none for `url`.
 *
 * A missing file, one that cannot be read, an unparseable one and one whose `version` is
 * not this build's all read as empty: a connect must never fail on the store, and the next
 * write replaces it.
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
 * `opts.signal` is the caller's cancellation, and it is checked at the last moment before the file is
 * replaced: reading the store and creating the directory both wait, and a sign-in cancelled during
 * either of them must leave the previous session exactly as it was rather than replace it with one
 * the person was already told did not finish.
 */
export async function writeMcpOAuthEntry(
  serverId: string,
  entry: McpOAuthEntry,
  opts: WriteMcpOAuthEntryOptions = {},
): Promise<void> {
  const servers = await readServers();
  await writeServers({ ...servers, [serverId]: entry }, opts.signal);
}

/** What bounds a write: the caller's cancellation, checked before the store is replaced. */
export interface WriteMcpOAuthEntryOptions {
  /** Aborts the write: when it is aborted, nothing is written and its reason is thrown. */
  readonly signal?: AbortSignal;
}

/**
 * Delete `serverId`'s entry, keeping every other server's. `false` when there was none —
 * the store was missing, unreadable, or held no entry for this id — and nothing is written.
 */
export async function deleteMcpOAuthEntry(serverId: string): Promise<boolean> {
  const servers = await readServers();
  if (!Object.hasOwn(servers, serverId)) return false;
  const remaining = Object.fromEntries(Object.entries(servers).filter(([id]) => id !== serverId));
  await writeServers(remaining);
  return true;
}

/** The entry map on disk, read fresh every call; `{}` for anything not readable as one. */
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
    // The caller treats an unreadable store as empty and replaces it on the next write.
    return {};
  }
  if (!isRecord(parsed) || parsed.version !== MCP_CREDENTIALS_VERSION) return {};
  const servers = parsed.servers;
  if (!isRecord(servers)) return {};
  const kept: [string, McpOAuthEntry][] = [];
  for (const [serverId, value] of Object.entries(servers)) {
    if (isEntry(value)) kept.push([serverId, value]);
  }
  return Object.fromEntries(kept);
}

/**
 * Write the document atomically at 0600, inside the realpath of the global config
 * directory (created 0700 when missing) so a symlinked `~/.nax` never puts the stage
 * and the target on different filesystems.
 *
 * The cancellation check sits between the directory's creation and the replacement, which is the
 * last await a write has: it is the one place nothing can slip past it.
 */
async function writeServers(servers: Record<string, McpOAuthEntry>, signal?: AbortSignal): Promise<void> {
  const dir = _oauthStoreDeps.realOrRaw(globalConfigDir());
  await _oauthStoreDeps.mkdir(dir);
  const document = { version: MCP_CREDENTIALS_VERSION, servers };
  const text = `${JSON.stringify(document, null, 2)}\n`;
  // Checked at the last moment: a sign-in cancelled while this write waited throws its own reason
  // here, and the store keeps the session it had.
  signal?.throwIfAborted();
  await _oauthStoreDeps.writeFileAtomic(join(dir, MCP_CREDENTIALS_FILENAME), text, { mode: STORE_FILE_MODE });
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
