/**
 * The live provider gates and the prompt/resource access handles a chat surface holds (spec US-004),
 * lifted out of `nax chat` so any host can build them from a pool and the providers it already has.
 *
 * Both handles ask the server's OWN provider before dispatching anything, per operation rather than
 * once: `tools()` is where the gate lives (the server is attached, the lock admitted one of its
 * tools, `allowedTools` kept it, the server advertises the capability), so asking again re-reads the
 * answer instead of pinning the first one a host saw. The gate reads whatever providers the host
 * passes, so a host that wraps them — filtering tools for a read-only session — gets its own view.
 *
 * The pair is asymmetric on purpose, and both sides keep the behaviour they had in nax chat.
 * Prompts never reject: each pool accessor is read INSIDE the guard, so an accessor that throws and
 * an accessor that is absent are one answer. Resources are looser: `entries` reads its accessor
 * unguarded and swallows a rejecting listing into `undefined`, while `read` reads its accessor
 * unguarded and passes a rejecting pool read THROUGH to its caller (the expander turns that into a
 * `refused` record, and a handle that swallowed it would hide the reason).
 *
 * Every failure is an absence or the refusal text a person reads — `MCP server "<id>" offers no
 * mentionable resources`, `MCP server "<id>" offers no prompts to this chat` — and neither side
 * dispatches a pool request for a server that offers nothing.
 */
import type { McpPool } from "#src/mcp/pool";
import type { McpPromptAnswer } from "#src/mcp/pool-prompts";
import type { McpServerCallResult } from "#src/mcp/server-types";
import type { McpPromptInfo, McpResourceList } from "#src/mcp/types";
import type { ToolProvider } from "#src/tools/provider-types";

/** What both handles need: the attached servers, the session's providers and the pool they share. */
export interface McpAccessInput {
  /** The attached server ids, in the host's row order. */
  readonly ids: readonly string[];
  /** Each attached server's call timeout; a server id absent here is not attached. */
  readonly servers: Readonly<Record<string, { readonly timeoutMs: number }>>;
  /** The session's tool providers; the gate asks the provider whose `id` is the server id. */
  readonly providers: readonly ToolProvider[];
  readonly pool: McpPool;
}

/**
 * A server's prompts — named, parameterised messages a person picks ("review this file"). Both
 * operations ask the server's own provider first (spec: Gate), so "may this server's prompts be
 * offered HERE?" is one question with one answer: the server is attached, the lock admitted at least
 * one of its OWN tools, `allowedTools` kept it, and the server advertises `prompts`.
 */
export interface McpPromptAccess {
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

/**
 * A server's resources, for a person who wants one in the conversation instead of asking the agent
 * to read it. Both operations ask the server's own provider first (spec: Gating), so every rule 2a
 * applies to the built-in resource tools — the server is attached, it advertises `resources`, the
 * lock admits one of its own tools, `allowedTools`, name shadowing — is decided in one place.
 */
export interface McpResourceAccess {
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
 * The server the host attached under this id, or `undefined` when it attached none.
 *
 * The ownership check is the point: `servers` is a host's plain record, so a bare lookup answers
 * `Object.prototype`'s members — `constructor`, `__proto__`, `toString` — as though a server were
 * attached under those names, and an id whose provider happens to answer would then reach the pool
 * with a `timeoutMs` nothing configured. `Object.hasOwn` makes "attached" mean "a key of this
 * record", which is what the input contract says.
 */
function attachedServer(input: McpAccessInput, serverId: string): { readonly timeoutMs: number } | undefined {
  if (!Object.hasOwn(input.servers, serverId)) return undefined;
  return input.servers[serverId];
}

/**
 * Whether the server's provider offers at least one of the server's OWN tools RIGHT NOW.
 *
 * Asked per operation rather than remembered, for the reason {@link offersBuiltinResource} is:
 * `tools()` is where 2a's gate is evaluated, so asking again re-reads the answer. The marker
 * decides, never a name: 2a's built-in resource tools carry `builtin: true`, and those alone never
 * authorize a prompt.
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

/** The attached servers' prompts, wired to the providers and the pool the host already holds. */
export function createMcpPromptAccess(input: McpAccessInput): McpPromptAccess {
  const offers = (serverId: string, workdir: string): Promise<boolean> =>
    offersOwnTool({ providers: input.providers, serverId, workdir });

  return {
    ids: input.ids,

    async entries(serverId, workdir) {
      const server = attachedServer(input, serverId);
      // Asked for an attached server only, so an id nothing attached costs neither a call nor a listing.
      if (server === undefined) return undefined;
      if (!(await offers(serverId, workdir))) return undefined;
      try {
        // Read INSIDE the guard: a host may implement `McpPool` with an accessor, and a getter that
        // throws on read is the same fact to this caller as a pool written before prompts — no
        // listing. Kept bound to the pool, so a class-based one answers with its own receiver rather
        // than this factory's input object.
        const list = input.pool.promptEntries;
        if (list === undefined) return undefined;
        return await list.call(input.pool, serverId, workdir, { timeoutMs: server.timeoutMs });
      } catch {
        // Absence is this operation's answer, exactly as in the pool: the menu shows no rows for the
        // server, and nothing here may reject the turn filling in a message.
        return undefined;
      }
    },

    async get(serverId, workdir, name, promptArgs) {
      const server = attachedServer(input, serverId);
      // Fail closed, before any connection: a server this host never attached cannot produce a
      // prompt, so the answer says so instead of asking the server.
      if (server === undefined) return noPromptsToThisChat(serverId);
      if (!(await offers(serverId, workdir))) return noPromptsToThisChat(serverId);
      try {
        // Read inside the guard for the reason `entries` is: a throwing accessor and a pool with no
        // get are one answer, and this contract never rejects.
        const get = input.pool.getPrompt;
        if (get === undefined) return noPromptsToThisChat(serverId);
        return await get.call(input.pool, serverId, workdir, name, promptArgs, { timeoutMs: server.timeoutMs });
      } catch {
        // The contract never rejects: a host whose implementation breaks its own promise — or whose
        // accessor throws — answers the refusal a failed gate answers, since the prompt cannot be had
        // either way.
        return noPromptsToThisChat(serverId);
      }
    },
  };
}

/**
 * Whether the server's provider offers one of the built-in resource tools RIGHT NOW.
 *
 * Asked per read and per listing, not remembered: `tools()` is where the gate is evaluated, so
 * asking again re-reads the connection state behind it.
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

/** What a server that can offer nothing mentionable answers a read with; no request is sent. */
function noMentionableResources(serverId: string): McpServerCallResult {
  const content = `MCP server "${serverId}" offers no mentionable resources`;
  return { content, isError: true, bytesPreTruncation: Buffer.byteLength(content, "utf8") };
}

/**
 * The attached servers' resources, wired to the providers and the pool the host already holds.
 *
 * Looser than the prompt side on purpose, and it keeps exactly that looseness: both accessors are
 * read OUTSIDE the guard, so a pool whose accessor throws rejects out of here. A listing swallows a
 * rejection into `undefined` (a picker shows no rows and asks again) while a read passes one through
 * (the caller's expander records the reason).
 */
export function createMcpResourceAccess(input: McpAccessInput): McpResourceAccess {
  const offers = (serverId: string, workdir: string, name: string): Promise<boolean> =>
    offersBuiltinResource({ providers: input.providers, serverId, workdir, name });

  return {
    ids: input.ids,

    async entries(serverId, workdir) {
      const server = attachedServer(input, serverId);
      // A pool written before the listing existed carries no `resourceEntries` at all; kept bound to
      // the pool, so a class-based one answers with its own receiver rather than this factory's input.
      const list = input.pool.resourceEntries;
      // Asked for an attached server only, so an id nothing attached costs neither a call nor a listing.
      if (server === undefined || list === undefined) return undefined;
      if (!(await offers(serverId, workdir, LIST_RESOURCES))) return undefined;
      try {
        const listing = await list.call(input.pool, serverId, workdir, { timeoutMs: server.timeoutMs });
        return listing?.resources;
      } catch {
        // Absence is this operation's answer, exactly as in the pool: the picker shows no rows for the
        // server and asks again later, and nothing here may reject the turn filling in a message.
        return undefined;
      }
    },

    async read(serverId, workdir, uri, maxBytes) {
      const server = attachedServer(input, serverId);
      const read = input.pool.readResource;
      // Fail closed, before any connection: a server this host never attached, or a pool with no
      // read, cannot produce a resource, so the answer says so instead of asking the server.
      if (server === undefined || read === undefined) return noMentionableResources(serverId);
      if (!(await offers(serverId, workdir, READ_RESOURCE))) return noMentionableResources(serverId);
      // No guard here, deliberately: a rejecting pool read reaches the caller, which records why.
      return read.call(input.pool, serverId, workdir, uri, { timeoutMs: server.timeoutMs, maxBytes });
    },
  };
}
