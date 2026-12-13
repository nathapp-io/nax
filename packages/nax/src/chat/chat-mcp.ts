/**
 * MCP servers for `nax chat`: configured and catalog servers composed into one lazily
 * connected pool, attached as discovered tool providers. The chat owns the pool's lifetime.
 */
import type { ToolProvider } from "@nathapp/nax-agent";
import {
  createMcpPromptAccess,
  createMcpResourceAccess,
  type McpPromptAccess,
  type McpResourceAccess,
} from "@nathapp/nax-agent/mcp";
import type { McpServerConfig, NaxConfig } from "@/config";
import {
  createMcpPool,
  createMcpProviders,
  type McpLockFile,
  type McpPool,
  type McpServerEvent,
  type McpWithheldEntry,
  resolveMcpLock,
} from "@/mcp";
import {
  type McpServerSource,
  mergeCatalogMcpServers,
  type ResourceCatalog,
  type ResourceDiagnostic,
} from "@/resources";

/** One attempt per server: session open resolves providers one after another, so retries would stall the start. */
export const CHAT_MCP_RETRY = { maxAttempts: 1, baseDelayMs: 0 } as const;

/** Built-in provider ids; an MCP server may not shadow them. */
const RESERVED_SERVER_IDS: ReadonlySet<string> = new Set([
  "nax-skills",
  "nax-agents",
  "nax-workflow",
  "nax-jobs",
  "nax-tasks",
  "nax-memory",
  "nax-todo",
]);

export interface ChatMcpServerRow {
  readonly id: string;
  readonly source: McpServerSource;
  readonly plugin?: string;
  readonly transport: "stdio" | "http" | "sse";
  /** False for a catalog server the lock does not list; it is not connected. */
  readonly locked: boolean;
}

export interface ChatMcpState {
  readonly servers: readonly ChatMcpServerRow[];
  readonly diagnostics: readonly ResourceDiagnostic[];
  /**
   * The attached servers' resources, for `@server:uri` mentions and the picker. Present exactly when
   * at least one server is attached (the pool exists); absent means no token is a resource mention.
   */
  readonly resources?: ChatMcpResources;
  /**
   * The attached servers' prompts, for `/server:prompt` and the menu rows offering it. Present exactly
   * when `resources` is (at least one server attached); absent means no prompt is reachable.
   */
  readonly prompts?: ChatMcpPrompts;
  /** Pool connection events, read live for /mcp. */
  events(): readonly McpServerEvent[];
  /** Tools the lock withheld so far, read live for /mcp. */
  withheld(): readonly McpWithheldEntry[];
}

/**
 * A server's resources, for a person who wants one in the conversation instead of asking the agent
 * to read it. An alias of the shared handle, so a mention, the picker and a `@server:uri` read all
 * reach the one implementation in `@nathapp/nax-agent/mcp`: the provider gate — the server is
 * attached, it advertises `resources`, the lock admits one of its own tools, `allowedTools`, name
 * shadowing — is decided there, per operation, exactly as it was decided here.
 */
export type ChatMcpResources = McpResourceAccess;

/**
 * A server's prompts — named, parameterised messages a person picks ("review this file") — for the
 * `/server:prompt` command and the menu rows that offer it. An alias of the shared handle, for the
 * same reason as `ChatMcpResources`: "may this server's prompts be offered HERE?" is one question
 * with one answer, asked in `@nathapp/nax-agent/mcp`.
 */
export type ChatMcpPrompts = McpPromptAccess;

export interface ChatMcp {
  readonly state: ChatMcpState;
  readonly providers: readonly ToolProvider[];
  close(): Promise<void>;
}

export const _chatMcpDeps = {
  createMcpPool,
  createMcpProviders,
  readLock: (repoRoot: string): Promise<McpLockFile | undefined> => resolveMcpLock(repoRoot),
};

type Env = Readonly<Record<string, string | undefined>>;

const CATALOG_DIAGNOSTIC_SUFFIXES = [".mcp.json", ".claude.json"] as const;
const PLUGIN_MANIFEST_SUFFIX = ".claude-plugin/plugin.json";

/**
 * A catalog diagnostic `/mcp` shows: anything about the MCP files, and from a plugin manifest only
 * what concerns its inline `mcpServers` (the manifest also carries unrelated findings).
 */
function isMcpDiagnostic(d: ResourceDiagnostic): boolean {
  if (CATALOG_DIAGNOSTIC_SUFFIXES.some((suffix) => d.path.endsWith(suffix))) return true;
  return d.path.endsWith(PLUGIN_MANIFEST_SUFFIX) && /\bmcp/i.test(d.message);
}

function reservedDiagnostic(id: string): ResourceDiagnostic {
  return {
    severity: "error",
    // No file owns this finding; name the configuration surface instead.
    path: `mcp.servers.${id}`,
    origin: { kind: "claude-project" },
    message: `[resources] mcp server id ${id} is reserved`,
  };
}

/** A catalog server is attached only once `nax mcp lock` has pinned it; configured servers are not gated. */
function isLocked(lock: McpLockFile | undefined, id: string, source: McpServerSource): boolean {
  return source === "config" || (lock !== undefined && Object.hasOwn(lock.servers, id));
}

function noop(): Promise<void> {
  return Promise.resolve();
}

export async function createChatMcp(input: {
  readonly config: NaxConfig;
  readonly catalog: ResourceCatalog;
  readonly repoRoot: string;
  readonly env: Env;
}): Promise<ChatMcp> {
  const merged = mergeCatalogMcpServers({ mcp: input.config.mcp, catalog: input.catalog, env: input.env });
  const lock = await _chatMcpDeps.readLock(input.repoRoot);
  const diagnostics: ResourceDiagnostic[] = [...merged.diagnostics];
  const rows: ChatMcpServerRow[] = [];
  const attached: Record<string, McpServerConfig> = {};

  for (const [id, server] of Object.entries(merged.config.servers)) {
    if (!server.enabled) continue;
    if (RESERVED_SERVER_IDS.has(id)) {
      diagnostics.push(reservedDiagnostic(id));
      continue;
    }
    const origin = merged.sources.get(id) ?? { source: "config" as const };
    const locked = isLocked(lock, id, origin.source);
    rows.push({
      id,
      source: origin.source,
      ...(origin.plugin === undefined ? {} : { plugin: origin.plugin }),
      transport: server.url === undefined ? "stdio" : (server.transport ?? "http"),
      locked,
    });
    // `stages` picks `nax run` stages; a chat session is not one.
    if (locked) attached[id] = { ...server, stages: ["*"] };
  }
  diagnostics.push(...input.catalog.diagnostics.filter(isMcpDiagnostic));

  const withheld = new Map<string, McpWithheldEntry>();
  let pool: McpPool | undefined;
  let providers: readonly ToolProvider[] = [];
  if (Object.keys(attached).length > 0) {
    pool = _chatMcpDeps.createMcpPool({ servers: attached, retry: CHAT_MCP_RETRY });
    providers = _chatMcpDeps.createMcpProviders({
      config: { servers: attached },
      pool,
      projectRoot: input.repoRoot,
      // The lock that decided which servers attach also decides which tools do.
      readLock: async () => lock,
      // Every session reopen resolves providers again and re-reports; one entry per tool.
      onWithheld: (entry) => withheld.set(JSON.stringify([entry.serverId, entry.name]), entry),
    });
  }

  let closing: Promise<void> | undefined;
  // Both handles exist exactly when a server is attached — the same condition, so `prompts` is absent
  // precisely when `resources` is. `ids` is the row order the menu and the mention grammar read, and
  // `attached` is what both gates mean by "this chat attached that server".
  const ids = Object.keys(attached);
  const access = pool === undefined ? undefined : { ids, servers: attached, providers, pool };
  const resources = access === undefined ? undefined : createMcpResourceAccess(access);
  const prompts = access === undefined ? undefined : createMcpPromptAccess(access);
  return {
    state: {
      servers: rows,
      diagnostics,
      events: () => pool?.events() ?? [],
      withheld: () => [...withheld.values()],
      // Absent, not empty, without an attached server: the screen and the expander both test for it.
      ...(resources === undefined ? {} : { resources }),
      ...(prompts === undefined ? {} : { prompts }),
    },
    providers,
    close: () => (closing ??= pool?.close() ?? noop()),
  };
}
