import { NaxError } from "../errors";

export { readGlobalAuthConfig } from "./auth";

/**
 * koda settings a non-global layer may not choose: the API root and the headers
 * that carry the agent key. `memory.koda.project` is deliberately absent — that
 * is what `nax memory link` writes into the project config.
 */
const KODA_GLOBAL_ONLY_KEYS = ["url", "headers"] as const;

/**
 * `mcp.servers.<id>.oauth` settings a non-global layer may not choose: the name of the
 * environment variable holding the client secret, and the machine-sign-in grant that sends
 * it. Both are the operator's identity, not the repository's.
 */
const MCP_OAUTH_GLOBAL_ONLY_KEYS = ["clientSecretEnv"] as const;

/** The grant that sends a client secret — the second global-only machine sign-in setting. */
const MCP_MACHINE_GRANT = "client_credentials";

/** A nested plain-object block, or null when the key is absent or holds any other shape. */
function objectAt(parent: Record<string, unknown>, key: string): Record<string, unknown> | null {
  if (!Object.hasOwn(parent, key)) return null;
  const value = parent[key];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * `memory.koda.url` and `memory.koda.headers` are the operator's credentials, not the
 * repository's: a project (or profile, or per-package override) declaring either would
 * let a repository point nax — and the agent key it sends — at a host of its choosing.
 *
 * Only the key's path reaches the refusal; never the value, which may be a bearer token.
 */
function rejectNonGlobalKodaKeys(layerConf: Record<string, unknown>, layerName: string): void {
  const memory = objectAt(layerConf, "memory");
  if (memory === null) return;
  const koda = objectAt(memory, "koda");
  if (koda === null) return;
  for (const key of KODA_GLOBAL_ONLY_KEYS) {
    if (!Object.hasOwn(koda, key)) continue;
    throw new NaxError(
      `memory.koda.${key} belongs in ~/.nax/config.json and cannot be set in ${layerName}`,
      "MEMORY_KODA_CONFIG_NOT_GLOBAL",
      { stage: "config", layerName, path: `memory.koda.${key}` },
    );
  }
}

/**
 * `mcp.servers.<id>.oauth.clientSecretEnv` and `oauth.grant: "client_credentials"` are the
 * machine's sign-in identity: a repository (or a profile, or a per-package override) declaring
 * either would make its own host the one the operator's secret is sent to.
 *
 * Runs on RAW layer keys, before env resolution and before a merge or a package whitelist can
 * erase which layer supplied them. Only the key path reaches the refusal — the secret itself is
 * never resolved, read or echoed.
 */
function rejectNonGlobalMcpOAuthKeys(layerConf: Record<string, unknown>, layerName: string): void {
  const mcp = objectAt(layerConf, "mcp");
  if (mcp === null) return;
  const servers = objectAt(mcp, "servers");
  if (servers === null) return;
  for (const [serverId, rawServer] of Object.entries(servers)) {
    if (rawServer === null || typeof rawServer !== "object" || Array.isArray(rawServer)) continue;
    const oauth = objectAt(rawServer as Record<string, unknown>, "oauth");
    if (oauth === null) continue;
    for (const key of MCP_OAUTH_GLOBAL_ONLY_KEYS) {
      if (Object.hasOwn(oauth, key)) refuseMachineSignInKey(`mcp.servers.${serverId}.oauth.${key}`, layerName);
    }
    if (oauth.grant === MCP_MACHINE_GRANT) {
      refuseMachineSignInKey(`mcp.servers.${serverId}.oauth.grant`, layerName);
    }
  }
}

/** One refusal shape for both global-only machine sign-in settings. */
function refuseMachineSignInKey(path: string, layerName: string): never {
  throw new NaxError(
    `${path} belongs in ~/.nax/config.json and cannot be set in ${layerName}`,
    "MCP_OAUTH_CONFIG_NOT_GLOBAL",
    {
      stage: "config",
      layerName,
      path,
    },
  );
}

/**
 * `agent.native.gateway` redirects where native provider requests — and the
 * credentials they carry — are sent: a repository (or a profile, or a package
 * override) declaring it would pick the host the operator's gateway key goes to.
 *
 * Only the key's path reaches the refusal; the configured URL is never echoed.
 */
function rejectNonGlobalGatewayKey(layerConf: Record<string, unknown>, layerName: string): void {
  const agent = objectAt(layerConf, "agent");
  if (agent === null) return;
  const native = objectAt(agent, "native");
  if (native === null) return;
  if (!Object.hasOwn(native, "gateway")) return;
  throw new NaxError(
    `agent.native.gateway belongs in ~/.nax/config.json and cannot be set in ${layerName}`,
    "GATEWAY_CONFIG_NOT_GLOBAL",
    { stage: "config", layerName, path: "agent.native.gateway" },
  );
}

/** Rejects settings that are only trusted when supplied by the global operator config. */
export function rejectGlobalOnlyKeys<T extends Record<string, unknown>>(layerConf: T, layerName: string): T {
  // `trust` is a consent decision the operator makes about THIS repository. A
  // project (or a profile, or a package override) declaring its own trust would
  // be the repository granting itself the right to run its code on the host.
  if (Object.hasOwn(layerConf, "trust")) {
    throw new NaxError(`trust is global-only and cannot be set in ${layerName}`, "TRUST_CONFIG_NOT_GLOBAL", {
      stage: "config",
      layerName,
    });
  }
  if (Object.hasOwn(layerConf, "auth")) {
    throw new NaxError(`auth is global-only and cannot be set in ${layerName}`, "AUTH_CONFIG_NOT_GLOBAL", {
      stage: "config",
      layerName,
    });
  }
  rejectNonGlobalKodaKeys(layerConf, layerName);
  rejectNonGlobalMcpOAuthKeys(layerConf, layerName);
  rejectNonGlobalGatewayKey(layerConf, layerName);
  return layerConf;
}
