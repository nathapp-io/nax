/**
 * `mcp` config block — external MCP servers the native agent may call tools on.
 *
 * `.strict()` throughout: a typo'd key must fail loudly. A silently stripped
 * `stage:` (for `stages:`) would leave a server attached to nothing, which
 * reads at runtime as "MCP is broken" rather than "the config has a typo".
 *
 * Server ids are PROVIDER ids (`#src/tools/provider-types.ts`): the id is the tool
 * name's namespace, so the two charsets must agree or a config that parses
 * would throw at adaptation time instead.
 */
import { z } from "zod";
import type { McpConfig } from "#src/mcp/config-types";

/** Mirrors PROVIDER_ID_RE; `__` is additionally excluded below (it is the namespace separator). */
export const MCP_SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Per-call ceiling. Not a measured value: nax's own bounds are GIT_TIMEOUT_MS
 * 10s (nax's src/utils/git.ts) and EXEC_TIMEOUT_MS 300s (src/tools/run-command-exec.ts),
 * and MCP calls span both extremes — a graph search is milliseconds, an index
 * rebuild is minutes. 60s is long enough for any interactive query and short
 * enough that a wedged server does not consume a hop. A server with genuinely
 * long operations raises its own `timeoutMs`.
 */
export const MCP_DEFAULT_TIMEOUT_MS = 60_000;

/**
 * The `PipelineStage` union (nax's `src/config/permissions.ts`) plus `"*"`. Spelled
 * out rather than derived so an unknown stage is a schema error at load, not a
 * server that silently attaches to nothing. There is no `implement` stage.
 */
export const McpStageSchema = z.enum(["plan", "run", "setup", "verify", "review", "complete", "*"]);

/**
 * A url server's OAuth settings. Configuration only: nothing here opens a connection — the
 * block reaches a transport through the host's auth hook (`McpAuthHook`), so parsing an `mcp`
 * block never signs anything in.
 *
 * `.strict()` like the server itself, and every cross-key rule is refused in `superRefine`
 * rather than silently ignored: a `clientSecretEnv` under an `authorization_code` grant would
 * read at runtime as "the secret is not being sent", which is the wrong thing to debug.
 */
const McpOAuthSchema = z
  .object({
    /** Filled by the schema, so a block's shape never depends on whether the key was typed. */
    grant: z.enum(["authorization_code", "client_credentials"]).default("authorization_code"),
    /** A pre-registered client id; absent means dynamic registration at sign-in. */
    clientId: z.string().min(1).optional(),
    /** `client_credentials` only: the NAME of an environment variable holding the client secret — never the secret. */
    clientSecretEnv: z.string().min(1).optional(),
    /** `client_credentials` only: the authorization server's issuer URL; the secret is sent only to it. */
    issuer: z.string().url().optional(),
    /** The scope requested at sign-in and for client credentials. */
    scope: z.string().min(1).optional(),
    /** `authorization_code` only: a fixed loopback port (1-65535) for the sign-in redirect. */
    callbackPort: z.number().int().min(1).max(65535).optional(),
  })
  .strict()
  .superRefine((oauth, ctx) => {
    if (oauth.grant === "client_credentials") {
      // Machine sign-in has no browser and no dynamic registration to fall back on, so all
      // three are needed before it can send anything.
      if (oauth.clientId === undefined || oauth.clientSecretEnv === undefined || oauth.issuer === undefined) {
        ctx.addIssue({ code: "custom", message: "client_credentials needs clientId, clientSecretEnv and issuer" });
      }
      if (oauth.callbackPort !== undefined) {
        ctx.addIssue({ code: "custom", message: "callbackPort applies only to authorization_code" });
      }
      return;
    }
    // A sign-in client is a public client with PKCE: a secret it cannot keep is a secret
    // that would be written to the store, and an issuer is what the flow discovers.
    if (oauth.clientSecretEnv !== undefined || oauth.issuer !== undefined) {
      ctx.addIssue({ code: "custom", message: "clientSecretEnv and issuer apply only to client_credentials" });
    }
  });

/** Header names are case-insensitive (RFC 9110), so `authorization` and `Authorization` collide. */
function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
}

export const McpServerSchema = z
  .object({
    /** stdio form: the executable to spawn. Exactly one of `command` and `url` is set. */
    command: z.string().min(1).optional(),
    /** HTTP form: an MCP endpoint, streamable HTTP unless `transport` says `"sse"`. `args` and `env` are ignored for it. */
    url: z.string().url().optional(),
    /**
     * A `url` server's wire protocol: `"sse"` for the 2024-11-05 HTTP+SSE transport. Absent means
     * streamable HTTP, and carries no key (there is no schema default). A stdio server has no
     * transport choice, so `command` together with it is refused below.
     */
    transport: z.enum(["http", "sse"]).optional(),
    /** Static request headers for an HTTP server; carried literally (no `${VAR}` expansion, and refused alongside `oauth`). */
    headers: z.record(z.string(), z.string()).default({}),
    /**
     * A url server's OAuth settings. Absent carries no key: a url server with no `oauth` block still
     * signs in interactively (dynamic registration, the server's own default scope, an ephemeral port).
     */
    oauth: McpOAuthSchema.optional(),
    instructions: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    stages: z.array(McpStageSchema).default([]),
    /** Omitted => every locked tool is grantable. */
    allowedTools: z.array(z.string().min(1)).optional(),
    timeoutMs: z.number().int().positive().default(MCP_DEFAULT_TIMEOUT_MS),
    /** Kill switch that needs no lock entry and invalidates no lock. */
    enabled: z.boolean().default(true),
  })
  .strict()
  .refine((server) => (server.command === undefined) !== (server.url === undefined), {
    message: "set exactly one of command or url",
  })
  // A stdio server has no transport choice: `command` picks stdio, and only a `url` server has a
  // wire protocol to select. Refusing here means a config that says `transport` on a command fails
  // at load instead of the key being silently meaningless.
  .refine((server) => server.transport === undefined || server.url !== undefined, {
    message: "transport applies only to a url server",
  })
  // OAuth rides the HTTP request: a stdio server has no request to attach a bearer token to.
  .refine((server) => server.oauth === undefined || server.url !== undefined, {
    message: "oauth applies only to a url server",
  })
  // A static Authorization header and the auth hook would both set that header. Refuse at load
  // rather than let one silently win over the other.
  .refine((server) => server.oauth === undefined || !hasAuthorizationHeader(server.headers), {
    message: "oauth and an Authorization header cannot both be set",
  });

const McpServerIdSchema = z
  .string()
  .regex(MCP_SERVER_ID_RE)
  .refine((id) => !id.includes("__"), { message: "server id may not contain '__' (the tool-name separator)" });

export const McpConfigSchema = z
  .object({
    servers: z.record(McpServerIdSchema, McpServerSchema).default({}),
  })
  .strict();

/**
 * Parses an `mcp` config block the way nax's config loader does. For an embedder that reads a
 * repository's `.nax/config.json` itself: the error joins zod's issues into one line for a log.
 */
export function parseMcpConfig(raw: unknown): { ok: true; config: McpConfig } | { ok: false; error: string } {
  const parsed = McpConfigSchema.safeParse(raw);
  if (parsed.success) return { ok: true, config: parsed.data };
  const error = parsed.error.issues.map((issue) => `${issue.path.join(".") || "mcp"}: ${issue.message}`).join("; ");
  return { ok: false, error };
}
