/**
 * A server whose global entry names a client secret cannot be redirected (US-005).
 *
 * `mcp.servers.<id>.oauth.clientSecretEnv` is honoured only from the global layer, so the secret it
 * names is sent to whatever host that entry points at. `mcp.servers` deep-merges across layers, so
 * without this guard a repository's own config could repoint `url`, add `headers`, change
 * `transport` or rewrite `oauth` and make nax send the operator's client secret to a host the
 * repository chose.
 *
 * Both checks read a layer's own keys, never the difference between two merges: `mcp.servers` is
 * replaced wholesale by a non-object value, and a later layer restoring a value must not mask a
 * change an earlier layer made — so "another layer set this field" is the refusal, not "the merged
 * value differs". The merged comparison in {@link assertSecretServersPinned} is the backstop for a
 * server-overwriting shape the per-layer walk cannot see.
 *
 * Only key paths reach the refusal: a `url` may embed credentials and a `headers` value may be a
 * bearer token, so no rejected value is ever echoed.
 */

import { NaxError } from "../errors";

/**
 * The server fields a non-global layer may not set on a server whose global entry names a client
 * secret. Everything else — `enabled`, `stages`, `allowedTools`, `timeoutMs`, `instructions` — stays
 * overridable.
 */
const PINNED_SERVER_FIELDS = ["url", "transport", "headers", "oauth"] as const;

/** A raw config layer: parsed JSON, before the schema gives it a shape. */
type RawLayer = Record<string, unknown>;

/** A plain-object value, or null when it is absent or holds any other shape. */
function asRawLayer(value: unknown): RawLayer | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as RawLayer;
}

/** A plain-object block at `key`, or null when the key is absent or holds any other shape. */
function objectAt(parent: RawLayer, key: string): RawLayer | null {
  return Object.hasOwn(parent, key) ? asRawLayer(parent[key]) : null;
}

/** The `mcp.servers` map of a raw layer, or null when the layer has none in a usable shape. */
function serversAt(layerConf: RawLayer): RawLayer | null {
  const mcp = objectAt(layerConf, "mcp");
  return mcp === null ? null : objectAt(mcp, "servers");
}

/** A server entry's `oauth` block, or null when it has none in a usable shape. */
function oauthAt(rawServer: unknown): RawLayer | null {
  const server = asRawLayer(rawServer);
  return server === null ? null : objectAt(server, "oauth");
}

/** The one refusal this invariant raises, for a named server. Never carries a value. */
function secretServerOverride(serverId: string, detail: Record<string, unknown>): NaxError {
  return new NaxError(
    `mcp.servers.${serverId} uses a client secret from ~/.nax/config.json; another layer cannot change its url, transport, headers or oauth`,
    "MCP_OAUTH_SERVER_OVERRIDDEN",
    { stage: "config", serverId, ...detail },
  );
}

/**
 * The ids whose effective global layer — `~/.nax/config.json` with `config.local.json` merged over it
 * — gives the server a `oauth.clientSecretEnv`. Both global files are part of the one global layer,
 * so either may name the secret.
 */
export function pinnedSecretServersInLayer(globalLayerConf: RawLayer | null): ReadonlySet<string> {
  const pinned = new Set<string>();
  if (globalLayerConf === null) return pinned;
  const servers = serversAt(globalLayerConf);
  if (servers === null) return pinned;
  for (const [serverId, rawServer] of Object.entries(servers)) {
    if (oauthAt(rawServer)?.clientSecretEnv !== undefined) pinned.add(serverId);
  }
  return pinned;
}

/**
 * The shape {@link pinnedSecretServersInConfig} reads: any config whose servers may name a client
 * secret. Structural rather than `NaxConfig` so the raw and parsed callers can share it.
 */
export interface PinnedSecretConfigSource {
  mcp?: { servers?: Record<string, { oauth?: { clientSecretEnv?: string } }> };
}

/**
 * The same ids, read from an already-parsed root config. The per-package paths hold the root config
 * rather than its global layer: the root load already refused every non-global `clientSecretEnv`, so a
 * parsed root can only carry one on a server the global layer declared.
 */
export function pinnedSecretServersInConfig(rootConfig: PinnedSecretConfigSource): ReadonlySet<string> {
  const pinned = new Set<string>();
  for (const [serverId, server] of Object.entries(rootConfig.mcp?.servers ?? {})) {
    if (server.oauth?.clientSecretEnv !== undefined) pinned.add(serverId);
  }
  return pinned;
}

/**
 * Refuse `layerConf` when it sets any pinned field on a pinned server. `layerName` names the layer to
 * fix in the message's context — the message itself is fixed by the spec.
 */
export function rejectSecretServerOverride(layerConf: RawLayer, pinned: ReadonlySet<string>, layerName: string): void {
  if (pinned.size === 0) return;
  const servers = serversAt(layerConf);
  if (servers === null) return;
  for (const serverId of pinned) {
    const rawServer = asRawLayer(servers[serverId]);
    // A non-object server entry is not "setting a field": it overwrites the whole server, which
    // `assertSecretServersPinned` catches on the merged result instead.
    if (rawServer === null) continue;
    for (const field of PINNED_SERVER_FIELDS) {
      if (!Object.hasOwn(rawServer, field)) continue;
      throw secretServerOverride(serverId, { layerName, field: `mcp.servers.${serverId}.${field}` });
    }
  }
}

/**
 * Open the root load's half of the rule: the ids the layers below must not redirect, and the config as
 * it stands once only the global layer has merged — the baseline the merged result is pinned against.
 * The clone is skipped when nothing is pinned, which is the common case.
 */
export function beginSecretServerPin(
  globalLayerConf: RawLayer | null,
  rawConfig: RawLayer,
): { pinned: ReadonlySet<string>; globalMerged: RawLayer } {
  const pinned = pinnedSecretServersInLayer(globalLayerConf);
  return { pinned, globalMerged: pinned.size === 0 ? rawConfig : structuredClone(rawConfig) };
}

/** One package resolution's raw layers: the package's own fields, then its profile chain in order. */
export interface PackageRawLayers {
  fields: object;
  layers: readonly object[];
  chain: readonly string[];
}

/**
 * The per-package half of the rule, for both package entry points: the package's own raw layer and
 * each raw package profile layer are non-global like any other. They are read raw because
 * `mergePackageConfig` never merges a package's `mcp` block (so the file is the only place a redirect
 * is visible) while the profile layers below it do deep-merge one.
 */
export function rejectPackageSecretServerOverrides(options: {
  rootConfig: PinnedSecretConfigSource;
  packageDir: string;
  raw: PackageRawLayers;
}): void {
  const pinned = pinnedSecretServersInConfig(options.rootConfig);
  const { fields, layers, chain } = options.raw;
  rejectSecretServerOverride(fields as RawLayer, pinned, `package:${options.packageDir}`);
  for (const [index, layer] of layers.entries()) {
    rejectSecretServerOverride(layer as RawLayer, pinned, `package:${options.packageDir} profile "${chain[index]}"`);
  }
}

/**
 * The merged config must still carry the global entry's pinned fields. Everything the layers below
 * the global one may set has already been refused, so this catches only a shape that replaced a
 * server outright (a string or an array in place of the object) and so either dropped the fields or
 * reintroduced them under a name the walk above does not know.
 *
 * @param globalMerged - the config immediately after the global layer merged (defaults + global)
 * @param merged - the config after every layer merged
 */
export function assertSecretServersPinned(globalMerged: RawLayer, merged: RawLayer, pinned: ReadonlySet<string>): void {
  if (pinned.size === 0) return;
  const globalServers = serversAt(globalMerged);
  if (globalServers === null) return;
  const mergedServers = serversAt(merged);
  for (const serverId of pinned) {
    const baseline = asRawLayer(globalServers[serverId]);
    if (baseline === null) continue;
    const current = asRawLayer(mergedServers?.[serverId]);
    for (const field of PINNED_SERVER_FIELDS) {
      if (!Object.hasOwn(baseline, field)) continue;
      if (current === null || !Bun.deepEquals(current[field], baseline[field])) {
        throw secretServerOverride(serverId, { field: `mcp.servers.${serverId}.${field}` });
      }
    }
  }
}
