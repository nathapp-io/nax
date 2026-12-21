/**
 * One `ToolProvider` (`src/tools/provider-types.ts`) per configured MCP server. Moved from nax's
 * `src/mcp/provider.ts`; where the lock comes from and what the withheld warning tells a person to do
 * are the host's (`readLock`, `lockRefreshHint`).
 *
 * The provider id IS the config key, which makes one identifier carry across
 * `mcp.servers.<id>`, the advertised name `<id>__<tool>`, the ledger's
 * `provider` field and every denial message. Ruling D1 of this plan: the
 * spec's `mcp__<server>__<tool>` is unreachable because `namespacedToolName`
 * owns the namespace and `validateProviderId` forbids `__` inside an id.
 *
 * WHICH WORKDIR: `tools(workdir)` receives the HOP'S PERMITTED ROOT from
 * `resolveProviderTools`, and every `run()` closure below captures THAT value.
 * Reaching for the runtime's workdir instead — which is right there on the
 * object the pool hangs off — silently reintroduces the stale-index bug spec R7
 * exists to prevent, and it passes every test that does not use two worktrees.
 */

import { getSafeLogger } from "#src/infra/agent-logger";
import type { McpConfig, McpServerConfig } from "#src/mcp/config-types";
import { applyLock, instructionsHash, lockedReadOnlyTools, type McpLockFile } from "#src/mcp/lock";
import type { McpPool } from "#src/mcp/pool";
import type { McpServerCallResult, McpToolDescriptor } from "#src/mcp/server-types";
import type { JSONSchema } from "#src/session/tool-descriptor";
import { type ProviderTool, type ToolProvider, validateProviderId } from "#src/tools/provider-types";
import type { ToolResult } from "#src/tools/registry";

export interface McpWithheldEntry {
  readonly serverId: string;
  readonly name: string;
  readonly reason: string;
  /** Which lock decided the withholding; `"none"` when no lock resolved. */
  readonly lockSource: "project" | "global" | "none";
  /** The discovered tool's schema hash: what a lock must pin to admit it. */
  readonly schemaHash: string;
  /** The discovered tool's description, for a person deciding whether to approve it. */
  readonly description: string;
}

/**
 * A lock as a read produced it: `readLock`'s documented return type is a bare
 * `McpLockFile`, and only `resolveMcpLock` annotates its result with `source`.
 */
type LockReadResult = McpLockFile & { readonly source?: "project" | "global" };

/**
 * Which lock decided a withholding. A stub returning a bare `McpLockFile` can
 * only stand for the project's own lock, so a lock with no `source` is
 * attributed to the project.
 */
function lockSourceOf(lock: LockReadResult | undefined): McpWithheldEntry["lockSource"] {
  if (lock === undefined) return "none";
  return lock.source ?? "project";
}

export function createMcpProviders(args: {
  config: McpConfig | undefined;
  pool: McpPool;
  projectRoot: string;
  storyId?: string;
  /**
   * The lock that decides which tools are advertised; read once per providers instance. A bare
   * `McpLockFile` is attributed to the project (`lockSource: "project"`); nax's resolver annotates a
   * global lock with `source: "global"`.
   */
  readLock: (projectRoot: string) => Promise<McpLockFile | undefined>;
  /** What the withheld warning tells a person to do (nax: `nax mcp lock`). */
  lockRefreshHint: string;
  onWithheld?: (entry: McpWithheldEntry) => void;
}): readonly ToolProvider[] {
  const servers = Object.entries(args.config?.servers ?? {}).filter(([, server]) => server.enabled);
  if (servers.length === 0) return [];

  // Validated once, at construction: a bad id must fail where the config is
  // read, not on the first hop that happens to reach this server.
  for (const [id] of servers) validateProviderId(id);

  const read: (projectRoot: string) => Promise<LockReadResult | undefined> = args.readLock;
  // Memoized: the lock pins a capability surface, which does not change during a
  // run, and a per-hop filesystem read on the dispatch path is pure waste.
  let lockPromise: Promise<LockReadResult | undefined> | undefined;
  // A read that FAILS is not remembered: the next listing reads again, so a host's transient error
  // (its lock lives in a database) does not fail every later listing of this instance.
  const lock = (): Promise<LockReadResult | undefined> =>
    (lockPromise ??= read(args.projectRoot).catch((error: unknown) => {
      lockPromise = undefined;
      throw error;
    }));

  return servers.map(([serverId, server]): ToolProvider => {
    let checkedInstructions = false;
    // Once per provider: a server whose own instructions the lock does not pin says so once, not
    // once per hop — and not again once the lock is re-read and matches.
    let warnedInstructions = false;
    // Once per colliding name for this instance: two hops of one run list the same server twice.
    const shadowWarned = new Set<ResourceToolName>();

    const withholdInstructions = (reason: string): undefined => {
      if (!warnedInstructions) {
        warnedInstructions = true;
        warnWithheldInstructions({
          serverId,
          reason,
          storyId: args.storyId,
          refresh: args.lockRefreshHint,
        });
      }
      return undefined;
    };

    /**
     * The server's own instructions: admitted only while the lock pins `instructionsHash` of
     * exactly this text. The text is model-visible and the server authors it, so a locked
     * server that rewrites it is withheld like one that widens a tool's schema.
     */
    const admittedInstructions = async (text: string | undefined): Promise<string | undefined> => {
      // No text, nothing to admit: a server without instructions never consults the lock.
      if (text === undefined || text.length === 0) return undefined;
      let resolved: LockReadResult | undefined;
      try {
        resolved = await lock();
      } catch {
        // A read that fails admits nothing; the memo is cleared, so the next call reads again.
        return withholdInstructions("lock-unreadable");
      }
      const pinned = pinnedInstructionsHash(resolved, serverId);
      if (pinned === instructionsHash(text)) return text;
      return withholdInstructions(pinned === undefined ? "absent-from-lock" : "instructions-changed");
    };

    const instructions = async (workdir: string): Promise<string | undefined> => {
      const poolText = await args.pool.instructions?.(serverId, workdir);
      // The operator's own text is trusted by construction: it never goes through the lock.
      const configText = server.instructions?.replaceAll("{workdir}", () => workdir);
      const serverText = await admittedInstructions(poolText);
      return [serverText, configText].filter((text) => text !== undefined && text.length > 0).join("\n\n") || undefined;
    };
    return {
      id: serverId,
      kind: "discovered",
      stages: server.stages,
      instructions,
      async tools(workdir: string): Promise<readonly ProviderTool[]> {
        const discovered = await args.pool.listTools(serverId, workdir);
        // Claim before awaiting: concurrent listings and other workdirs must not warn twice.
        if (!checkedInstructions) {
          checkedInstructions = true;
          const text = await instructions(workdir).catch(() => undefined);
          warnWithheldInstructionTool({
            serverId,
            text,
            discovered,
            allowed: server.allowedTools,
            storyId: args.storyId,
          });
        }
        if (discovered.length === 0) return [];
        // A name collision is a fact about the server, not about what a person vouched for, so it is
        // diagnosed here — before the lock, and for a pool that offers no resource operations at all.
        const shadowed = shadowedResourceTools({ serverId, discovered, warned: shadowWarned, storyId: args.storyId });

        const resolved = await lock();
        const lockSource = lockSourceOf(resolved);
        const { admitted, withheld } = applyLock(resolved?.servers[serverId], discovered);
        for (const entry of withheld) {
          args.onWithheld?.({
            serverId,
            name: entry.name,
            reason: entry.reason,
            lockSource,
            schemaHash: entry.schemaHash,
            description: entry.description,
          });
          // The tool is never advertised, so no call is made and there is no
          // denial to carry a redirect. This log is where the refresh
          // instruction actually reaches a human.
          getSafeLogger()?.warn("mcp", `[provider] ${serverId}__${entry.name} withheld`, {
            storyId: args.storyId,
            serverId,
            tool: entry.name,
            reason: entry.reason,
            lockSource,
            refresh: args.lockRefreshHint,
          });
        }

        const allowed = server.allowedTools;
        const selected = allowed === undefined ? admitted : admitted.filter((tool) => allowed.includes(tool.name));

        // The hint is server-stated and untrusted: it counts only when the lock
        // also lists the tool as read-only for this server.
        const vouched = lockedReadOnlyTools(resolved, serverId);
        const serverTools = selected.map((tool): ProviderTool => {
          // One answer decides two things: whether the tool is advertised read-only, and
          // whether the pool may re-dispatch it after an interruption. A tool the lock does
          // not vouch for is neither — an unknown tool is not assumed read-only, and a write
          // that happened to be lost with its reply must not be sent a second time.
          const readOnly = tool.readOnly === true && vouched.has(tool.name);
          return {
            localName: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            ...(readOnly ? { readOnly: true as const } : {}),
            run: async (input, ctx) => {
              const result = await args.pool.call(serverId, workdir, tool.name, input, {
                timeoutMs: server.timeoutMs,
                maxBytes: ctx.maxBytes,
                replaySafety: readOnly ? "replay-safe" : "at-most-once",
              });
              return {
                content: result.content,
                ...(result.isError ? { isError: true } : {}),
                resultBytesPreTruncation: result.bytesPreTruncation,
              };
            },
          };
        });
        // The server's resources follow its tools: appended after them, and only for a server a
        // person has already vouched for.
        const resourceTools = await builtinResourceTools({
          serverId,
          server,
          workdir,
          pool: args.pool,
          admitted: admitted.length,
          shadowed,
        });
        return [...serverTools, ...resourceTools];
      },
    };
  });
}

/** The two built-in resource tools, in the order they follow a server's own tools. */
const RESOURCE_TOOL_NAMES = ["list_resources", "read_resource"] as const;

type ResourceToolName = (typeof RESOURCE_TOOL_NAMES)[number];

const LIST_RESOURCES_SCHEMA: JSONSchema = { type: "object", properties: {}, additionalProperties: false };

const READ_RESOURCE_SCHEMA: JSONSchema = {
  type: "object",
  properties: {
    uri: { type: "string", description: "The resource URI, from list_resources or a filled-in template" },
  },
  required: ["uri"],
  additionalProperties: false,
};

const RESOURCE_TOOL_SCHEMAS: Readonly<Record<ResourceToolName, JSONSchema>> = {
  list_resources: LIST_RESOURCES_SCHEMA,
  read_resource: READ_RESOURCE_SCHEMA,
};

const RESOURCE_TOOL_DESCRIPTIONS: Readonly<Record<ResourceToolName, string>> = {
  list_resources: "Lists this MCP server's resources and resource templates.",
  read_resource: "Reads one of this MCP server's resources by URI.",
};

/** What a built-in answers for a call that names no resource; no request is sent. */
const MISSING_URI = "read_resource needs a non-empty uri";

/** A pool carrying all three resource operations — the only shape a built-in can dispatch through. */
type ResourcePool = Required<Pick<McpPool, "resources" | "listResources" | "readResource">>;

/**
 * The three optional resource operations as a whole, or nothing. Checked together because they are
 * one capability: a host's pool written before resources existed carries none of them, and a
 * half-implemented one has nothing coherent to answer either name with.
 *
 * Each verb is BOUND to the pool it came from: a host may implement `McpPool` as a class whose methods
 * read instance state, and an unbound copy would run with this three-method object as its receiver
 * (wrong answers from `resources`, a throw from either dispatch) rather than with the pool.
 */
function resourcePoolOf(pool: McpPool): ResourcePool | undefined {
  const { resources, listResources, readResource } = pool;
  if (resources === undefined || listResources === undefined || readResource === undefined) return undefined;
  return {
    resources: resources.bind(pool),
    listResources: listResources.bind(pool),
    readResource: readResource.bind(pool),
  };
}

/**
 * The built-in names a server's own discovered tool takes over, warning once per name for this
 * provider instance. The server's tool wins the name whether or not the lock admits it and whether
 * or not the server advertises resources: a caller must never see two tools with one name.
 */
function shadowedResourceTools(args: {
  serverId: string;
  discovered: readonly McpToolDescriptor[];
  warned: Set<ResourceToolName>;
  storyId: string | undefined;
}): ReadonlySet<ResourceToolName> {
  const shadowed = new Set<ResourceToolName>();
  for (const name of RESOURCE_TOOL_NAMES) {
    if (!args.discovered.some((tool) => tool.name === name)) continue;
    shadowed.add(name);
    if (args.warned.has(name)) continue;
    args.warned.add(name);
    getSafeLogger()?.warn("mcp", `[provider] ${args.serverId} tool ${name} shadows the built-in resource tool`, {
      storyId: args.storyId,
      serverId: args.serverId,
      tool: name,
    });
  }
  return shadowed;
}

/**
 * The pin the lock carries for a server's own instructions, or nothing. Own property only: a
 * server id such as `constructor` is a legal id and must not reach Object.prototype.
 */
function pinnedInstructionsHash(lock: McpLockFile | undefined, serverId: string): string | undefined {
  const pins = lock?.instructions;
  if (pins === undefined || !Object.hasOwn(pins, serverId)) return undefined;
  return pins[serverId];
}

/**
 * One warn per server whose own instructions are withheld: the text the model sees is not
 * what a person approved, so the host is told why it is missing.
 */
function warnWithheldInstructions(args: {
  serverId: string;
  reason: string;
  storyId: string | undefined;
  refresh: string;
}): void {
  getSafeLogger()?.warn("mcp", `[provider] ${args.serverId} server instructions withheld`, {
    storyId: args.storyId,
    serverId: args.serverId,
    reason: args.reason,
    refresh: args.refresh,
  });
}

/** A pool answer as a tool result: text and error flag pass through, the size becomes the ledger's. */
function resourceResult(answer: McpServerCallResult): ToolResult {
  return {
    content: answer.content,
    ...(answer.isError ? { isError: true } : {}),
    resultBytesPreTruncation: answer.bytesPreTruncation,
  };
}

/** One built-in: read-only, and its `run` is a single pass-through of the pool's own answer. */
function resourceTool(args: {
  name: ResourceToolName;
  serverId: string;
  server: McpServerConfig;
  workdir: string;
  pool: ResourcePool;
}): ProviderTool {
  const budget = (maxBytes: number) => ({ timeoutMs: args.server.timeoutMs, maxBytes });
  return {
    localName: args.name,
    // The provider's own tool, not one the server discovered: this marker is what says the built-in
    // is offered, and no name is enough — a server tool may carry the same one.
    builtin: true,
    description: RESOURCE_TOOL_DESCRIPTIONS[args.name],
    inputSchema: RESOURCE_TOOL_SCHEMAS[args.name],
    // Read-only by protocol definition, so the lock's read-only vouching does not apply: there is
    // nothing a resource request could change, and the server had to be vouched for already.
    readOnly: true,
    run: async (input, ctx) => {
      const opts = budget(ctx.maxBytes);
      if (args.name === "list_resources") {
        return resourceResult(await args.pool.listResources(args.serverId, args.workdir, opts));
      }
      const uri = input.uri;
      // Asked before any request is sent: a read with no address is the caller's bug, not the server's.
      if (typeof uri !== "string" || uri.length === 0) return { content: MISSING_URI, isError: true };
      return resourceResult(await args.pool.readResource(args.serverId, args.workdir, uri, opts));
    },
  };
}

/**
 * The resource tools this server is offered. A server's resources follow its tools, so all of these
 * hold: the pool implements the resource operations, the lock admits at least one of the server's OWN
 * tools (the lock is the approval surface and does not cover the built-ins), the server advertises the
 * `resources` capability, `allowedTools` names the built-in when the server sets it, and the server's
 * own tools leave the name free.
 */
async function builtinResourceTools(args: {
  serverId: string;
  server: McpServerConfig;
  workdir: string;
  pool: McpPool;
  admitted: number;
  shadowed: ReadonlySet<ResourceToolName>;
}): Promise<readonly ProviderTool[]> {
  // A server a person never vouched for gets no resource tools.
  if (args.admitted === 0) return [];
  const pool = resourcePoolOf(args.pool);
  if (pool === undefined) return [];
  const allowed = args.server.allowedTools;
  const wanted = RESOURCE_TOOL_NAMES.filter(
    (name) => !args.shadowed.has(name) && (allowed === undefined || allowed.includes(name)),
  );
  if (wanted.length === 0) return [];
  // Asked last, so a server offered neither name costs no connection.
  if (!(await pool.resources(args.serverId, args.workdir))) return [];
  return wanted.map((name) =>
    resourceTool({ name, serverId: args.serverId, server: args.server, workdir: args.workdir, pool }),
  );
}

/** One diagnostic per server; do not confuse a substring with a named tool. */
function warnWithheldInstructionTool(args: {
  serverId: string;
  text: string | undefined;
  discovered: readonly { name: string }[];
  allowed: readonly string[] | undefined;
  storyId: string | undefined;
}): void {
  if (!args.text || args.allowed === undefined) return;
  const tool = args.discovered.find(({ name }) => {
    if (args.allowed?.includes(name)) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`).test(args.text ?? "");
  });
  if (tool === undefined) return;
  getSafeLogger()?.warn("mcp", `[provider] ${args.serverId} instructions name withheld tool ${tool.name}`, {
    storyId: args.storyId,
    serverId: args.serverId,
    tool: tool.name,
    reason: "allowedTools",
  });
}
