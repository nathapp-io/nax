/**
 * Turns nax-agent's gateway setting into nax-ai's generic `GatewayOptions`:
 * the key lookup (credential store entry `gateway`, else the key variable).
 */
import { type CredentialStore, type GatewayOptions, isGatewayRouted } from "@nathapp/nax-ai";
import { DEFAULT_GATEWAY_KEY_ENV, GATEWAY_CREDENTIAL_ID, type NativeGatewayOptions } from "#src/config/schemas-gateway";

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
  const entry = await store.read(GATEWAY_CREDENTIAL_ID);
  if (entry !== undefined) return entry.kind === "api-key" && entry.key !== "" ? entry.key : undefined;
  const value = env[gateway.keyEnv ?? DEFAULT_GATEWAY_KEY_ENV];
  return value === undefined || value === "" ? undefined : value;
}

const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;

/**
 * The tag header for one request: only when the gateway names a `tagHeader`, the provider is
 * routed and the tag is non-empty printable ASCII. The tag is never altered.
 */
export function gatewayTagHeaders(
  gateway: NativeGatewayOptions | undefined,
  provider: string,
  tag: string | undefined,
): { readonly headers?: Readonly<Record<string, string>> } {
  if (gateway?.tagHeader === undefined || tag === undefined || !PRINTABLE_ASCII.test(tag)) return {};
  if (!isGatewayRouted(gateway, provider)) return {};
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
