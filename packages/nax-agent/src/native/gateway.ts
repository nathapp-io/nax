/**
 * Turns nax-agent's gateway setting into nax-ai's generic `GatewayOptions`:
 * the key lookup (credential store entry `gateway`, else the key variable).
 */
import { type CredentialStore, type GatewayOptions, isGatewayRouted } from "@nathapp/nax-ai";
import { DEFAULT_GATEWAY_KEY_ENV, GATEWAY_CREDENTIAL_ID, type NativeGatewayOptions } from "#src/config/schemas-gateway";
import { naxCredentialStore } from "./credentials/index.ts";
import { captureReadAuth, setGatewayAuth } from "./request-auth.ts";

/**
 * The key order: an `api-key` store entry with a non-empty key wins; any other
 * entry means no key; with no entry the `keyEnv` variable is read. A store read
 * that throws propagates (the wire library reports it as an auth failure) and
 * the variable is not consulted.
 */
export async function readGatewayKey(
  gateway: Pick<NativeGatewayOptions, "keyEnv">,
  store: CredentialStore,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string | undefined> {
  setGatewayAuth("unread");
  const { value: entry, auth } = await captureReadAuth(GATEWAY_CREDENTIAL_ID, () => store.read(GATEWAY_CREDENTIAL_ID));
  setGatewayAuth("environment");
  if (entry !== undefined) {
    if (entry.kind !== "api-key" || entry.key === "") return undefined;
    setGatewayAuth("store", auth);
    return entry.key;
  }
  const value = env[gateway.keyEnv ?? DEFAULT_GATEWAY_KEY_ENV];
  return value === undefined || value === "" ? undefined : value;
}

export { isGatewayRouted };

/** The credential id whose identity stamps a result: the gateway for a routed request, else the provider. */
export function stampId(routing: GatewayRouting | undefined, provider: string): string {
  return routing?.credentialId ?? provider;
}

/** Is a gateway key available (store entry `gateway`, else the key variable)? Rejects when the store read fails. */
export async function hasGatewayKey(gateway: NativeGatewayOptions): Promise<boolean> {
  return (await readGatewayKey(gateway, naxCredentialStore())) !== undefined;
}

/** What a routed request needs to name and stamp: the key variable and the credential id. */
export interface GatewayRouting {
  readonly keyEnv: string;
  readonly credentialId: string;
}

/**
 * The routing of a request for `model`, or undefined when it is not routed:
 * exactly when `isGatewayRouted(gateway, model.provider, model.protocol)` is
 * false. A Codex model (provider `openai-codex`, protocol
 * `openai-codex-responses`) is routed only when the gateway's `providers`
 * lists `openai-codex`.
 */
export function gatewayRouting(
  gateway: NativeGatewayOptions | undefined,
  model: { readonly provider: string; readonly protocol?: string },
): GatewayRouting | undefined {
  if (gateway === undefined || !isGatewayRouted(gateway, model.provider, model.protocol)) return undefined;
  return { keyEnv: gateway.keyEnv ?? DEFAULT_GATEWAY_KEY_ENV, credentialId: GATEWAY_CREDENTIAL_ID };
}

const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;

/**
 * The tag header for one request: only when the gateway names a `tagHeader`, the provider is
 * routed and the tag is non-empty printable ASCII. The tag is never altered.
 */
export function gatewayTagHeaders(
  gateway: NativeGatewayOptions | undefined,
  model: { readonly provider: string; readonly protocol?: string },
  tag: string | undefined,
): { readonly headers?: Readonly<Record<string, string>> } {
  if (gateway?.tagHeader === undefined || tag === undefined || !PRINTABLE_ASCII.test(tag)) return {};
  if (gatewayRouting(gateway, model) === undefined) return {};
  return { headers: { [gateway.tagHeader]: tag } };
}

/** The nax-ai gateway option for a nax-agent gateway setting. */
export function toGatewayOptions(gateway: NativeGatewayOptions, store: () => CredentialStore): GatewayOptions {
  return {
    url: gateway.url,
    ...(gateway.providers !== undefined ? { providers: gateway.providers } : {}),
    key: () => readGatewayKey(gateway, store()),
  };
}
