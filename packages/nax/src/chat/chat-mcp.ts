/**
 * MCP servers for `nax chat`: configured and catalog servers composed into one lazily
 * connected pool, attached as discovered tool providers. The chat owns the pool's lifetime.
 */
import type { ToolProvider } from "@nathapp/nax-agent";
import type { McpPromptAnswer, McpPromptInfo, McpResourceList, McpServerCallResult } from "@nathapp/nax-agent/mcp";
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
 * to read it. Both operations ask the server's own provider first (spec: Gating), so every rule 2a
 * applies to the built-in resource tools — the server is attached, it advertises `resources`, the
 * lock admits one of its own tools, `allowedTools`, name shadowing — is decided in one place.
 */
export interface ChatMcpResources {
  /** The attached server ids, in row order. */
  readonly ids: readonly string[];
  /** The server's resources when its provider offers list_resources; undefined otherwise or on any failure. */
  entries(serverId: string, workdir: string): Promise<McpResourceList["resources"] | undefined>;
  /** One resource as text when its provider offers read_resource; error as data otherwise. Should not throw (a caller still guards a rejection). */
  read(serverId: string, workdir: string, uri: string, maxBytes: number): Promise<McpServerCallResult>;
}

/** The two built-in resource tools 2a's provider offers, named as the gate reads them. */
const READ_RESOURCE = "read_resource";
const LIST_RESOURCES = "list_resources";

/**
 * A server's prompts — named, parameterised messages a person picks ("review this file") — for the
 * `/server:prompt` command and the menu rows that offer it. Both operations ask the server's own
 * provider first (spec: Gate), so "may this server's prompts be offered HERE?" is one question with
 * one answer: the server is attached, the lock admitted at least one of its OWN tools,
 * `allowedTools` kept it, and the server advertises `prompts`.
 */
export interface ChatMcpPrompts {
  /** The attached server ids, in row order (the same list as `resources.ids`). */
  readonly ids: readonly string[];
  /**
   * The server's prompts when it passes the gate; undefined otherwise or on any failure.
   * Never rejects.
   */
  entries(serverId: string, workdir: string): Promise<readonly McpPromptInfo[] | undefined>;
  /** One prompt when the server passes the gate; `{ ok: false }` otherwise. Never rejects. */
  get(
    serverId: string,
    workdir: string,
    name: string,
    args: Readonly<Record<string, string>>,
  ): Promise<McpPromptAnswer>;
}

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

/** What a server that can offer nothing mentionable answers a read with; no request is sent. */
function noMentionableResources(serverId: string): McpServerCallResult {
  const content = `MCP server "${serverId}" offers no mentionable resources`;
  return { content, isError: true, bytesPreTruncation: Buffer.byteLength(content, "utf8") };
}

/**
 * Whether the server's provider offers one of the built-in resource tools RIGHT NOW.
 *
 * Asked per read and per listing, not remembered: `tools()` is where 2a's gate is evaluated, so
 * asking again re-reads the connection state behind it. The lock, by contrast, is the one this chat
 * read at session start — a lock change made mid-session is not seen, as specified.
 *
 * The local name alone does not answer it. A server may have discovered its own tool named
 * `read_resource` / `list_resources`; 2a then omits its built-in and advertises the server's tool
 * under that name instead. Matching on the name would accept that replacement and dispatch
 * `pool.readResource` / `pool.resourceEntries` for a server whose built-in never passed 2a's rules
 * (an admitted tool, the `resources` capability, `allowedTools`), so the gate requires the marker
 * 2a sets on its own tools as well.
 */
async function offersBuiltinResource(args: {
  readonly providers: readonly ToolProvider[];
  readonly serverId: string;
  readonly workdir: string;
  readonly name: string;
}): Promise<boolean> {
  const provider = args.providers.find((candidate) => candidate.id === args.serverId);
  if (provider === undefined) return false;
  try {
    const tools = await provider.tools(args.workdir);
    return tools.some((tool) => tool.localName === args.name && tool.builtin === true);
  } catch {
    // A provider that cannot say what it offers offers nothing mentionable: the connection it would
    // have had to read the answer from is the one that failed.
    return false;
  }
}

/** The attached servers' resources, wired to the providers and the pool this chat already holds. */
function createChatResources(args: {
  readonly ids: readonly string[];
  readonly attached: Readonly<Record<string, McpServerConfig>>;
  readonly providers: readonly ToolProvider[];
  readonly pool: McpPool;
}): ChatMcpResources {
  const offers = (serverId: string, workdir: string, name: string): Promise<boolean> =>
    offersBuiltinResource({ providers: args.providers, serverId, workdir, name });

  return {
    ids: args.ids,

    async entries(serverId, workdir) {
      const server = args.attached[serverId];
      // A pool written before US-001 carries no listing at all; kept bound to the pool, so a
      // class-based one answers with its own receiver rather than this options object's.
      const list = args.pool.resourceEntries;
      // Asked for an attached server only, so an id nothing attached costs neither a call nor a listing.
      if (server === undefined || list === undefined) return undefined;
      if (!(await offers(serverId, workdir, LIST_RESOURCES))) return undefined;
      try {
        const listing = await list.call(args.pool, serverId, workdir, { timeoutMs: server.timeoutMs });
        return listing?.resources;
      } catch {
        // Absence is this operation's answer, exactly as in the pool: the picker shows no rows for the
        // server and asks again later, and nothing here may reject the turn filling in a message.
        return undefined;
      }
    },

    async read(serverId, workdir, uri, maxBytes) {
      const server = args.attached[serverId];
      const read = args.pool.readResource;
      // Fail closed, before any connection: a server this chat never attached, or a pool with no read,
      // cannot produce a resource, so the answer says so instead of asking the server.
      if (server === undefined || read === undefined) return noMentionableResources(serverId);
      if (!(await offers(serverId, workdir, READ_RESOURCE))) return noMentionableResources(serverId);
      return read.call(args.pool, serverId, workdir, uri, { timeoutMs: server.timeoutMs, maxBytes });
    },
  };
}

/**
 * Whether the server's provider offers at least one of the server's OWN tools RIGHT NOW.
 *
 * Asked per operation rather than remembered, for the reason `offersBuiltinResource` is: `tools()` is
 * where 2a's gate is evaluated (the lock admitted the tool, `allowedTools` kept it), so asking again
 * re-reads the answer instead of pinning the first one this chat saw. The marker decides, never a
 * name: 2a's built-in resource tools carry `builtin: true`, and those alone never authorize a prompt.
 */
async function offersOwnTool(args: {
  readonly providers: readonly ToolProvider[];
  readonly serverId: string;
  readonly workdir: string;
}): Promise<boolean> {
  const provider = args.providers.find((candidate) => candidate.id === args.serverId);
  if (provider === undefined) return false;
  try {
    const tools = await provider.tools(args.workdir);
    return tools.some((tool) => tool.builtin !== true);
  } catch {
    // A provider that cannot say what it offers offers nothing: the connection it would have had to
    // read the answer from is the one that failed.
    return false;
  }
}

/** What a server that can offer this chat no prompt answers one with; no request is sent. */
function noPromptsToThisChat(serverId: string): McpPromptAnswer {
  return { ok: false, reason: `MCP server "${serverId}" offers no prompts to this chat` };
}

/** The attached servers' prompts, wired to the providers and the pool this chat already holds. */
function createChatPrompts(args: {
  readonly ids: readonly string[];
  readonly attached: Readonly<Record<string, McpServerConfig>>;
  readonly providers: readonly ToolProvider[];
  readonly pool: McpPool;
}): ChatMcpPrompts {
  const offers = (serverId: string, workdir: string): Promise<boolean> =>
    offersOwnTool({ providers: args.providers, serverId, workdir });

  return {
    ids: args.ids,

    async entries(serverId, workdir) {
      const server = args.attached[serverId];
      // Asked for an attached server only, so an id nothing attached costs neither a call nor a listing.
      if (server === undefined) return undefined;
      if (!(await offers(serverId, workdir))) return undefined;
      try {
        // Read INSIDE the guard: a host may implement `McpPool` with an accessor, and a getter that
        // throws on read is the same fact to this caller as a pool written before prompts — no
        // listing. Kept bound to the pool, so a class-based one answers with its own receiver rather
        // than this options object's.
        const list = args.pool.promptEntries;
        if (list === undefined) return undefined;
        return await list.call(args.pool, serverId, workdir, { timeoutMs: server.timeoutMs });
      } catch {
        // Absence is this operation's answer, exactly as in the pool: the menu shows no rows for the
        // server, and nothing here may reject the turn filling in a message.
        return undefined;
      }
    },

    async get(serverId, workdir, name, promptArgs) {
      const server = args.attached[serverId];
      // Fail closed, before any connection: a server this chat never attached cannot produce a prompt,
      // so the answer says so instead of asking the server.
      if (server === undefined) return noPromptsToThisChat(serverId);
      if (!(await offers(serverId, workdir))) return noPromptsToThisChat(serverId);
      try {
        // Read inside the guard for the reason `entries` is: a throwing accessor and a pool with no
        // get are one answer, and this contract never rejects.
        const get = args.pool.getPrompt;
        if (get === undefined) return noPromptsToThisChat(serverId);
        return await get.call(args.pool, serverId, workdir, name, promptArgs, { timeoutMs: server.timeoutMs });
      } catch {
        // The contract never rejects: a host whose implementation breaks its own promise — or whose
        // accessor throws — answers the refusal a failed gate answers, since the prompt cannot be had
        // either way.
        return noPromptsToThisChat(serverId);
      }
    },
  };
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
  diagnostics.push(
    ...input.catalog.diagnostics.filter((d) => CATALOG_DIAGNOSTIC_SUFFIXES.some((suffix) => d.path.endsWith(suffix))),
  );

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
  // precisely when `resources` is.
  const ids = Object.keys(attached);
  const resources = pool === undefined ? undefined : createChatResources({ ids, attached, providers, pool });
  const prompts = pool === undefined ? undefined : createChatPrompts({ ids, attached, providers, pool });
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
