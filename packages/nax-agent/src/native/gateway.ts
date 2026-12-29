/**
 * Turns nax-agent's gateway setting into nax-ai's generic `GatewayOptions`:
 * the key lookup (credential store entry `gateway`, else the key variable).
 */
import {
  type CredentialStore,
  createGatewayOutage,
  DEFAULT_OUTAGE_MS,
  type GatewayOptions,
  type GatewayOutage,
  isGatewayRouted,
} from "@nathapp/nax-ai";
import { DEFAULT_GATEWAY_KEY_ENV, GATEWAY_CREDENTIAL_ID, type NativeGatewayOptions } from "#src/config/schemas-gateway";
import { getSafeLogger } from "#src/infra/index";
import { naxCredentialStore } from "./credentials/index.ts";
import { captureReadAuth, markDirectRequest, setGatewayAuth } from "./request-auth.ts";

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

/**
 * The outage state of each gateway address this process has seen. Keyed by the
 * url alone: one gateway address is one reachability fact, shared by every
 * client and classifier of the process, so a request that finds it down spares
 * the others the attempt. The default clock, so a test can end a window by
 * moving the system time rather than waiting 60 seconds.
 */
const outages = new Map<string, GatewayOutage>();

/**
 * The one warning an outage produces. It names the gateway, the provider that
 * found it down and how long the window lasts, and says what the operator
 * cannot see anywhere else: these requests bypass the gateway's accounting. No
 * key is passed, so there is nothing for a log sink to redact.
 */
function warnOutage(gatewayUrl: string, provider: string): void {
  const seconds = DEFAULT_OUTAGE_MS / 1000;
  getSafeLogger()?.warn(
    "native-gateway",
    `gateway ${gatewayUrl} is unreachable for provider ${provider}; routed requests go direct for the next ${seconds}s — the gateway does not count these requests`,
    { gatewayUrl, provider, seconds },
  );
}

/** The outage state of one gateway address, created on first use. */
function outageFor(gatewayUrl: string): GatewayOutage {
  const existing = outages.get(gatewayUrl);
  if (existing !== undefined) return existing;
  const outage = createGatewayOutage({ onStart: (provider) => warnOutage(gatewayUrl, provider) });
  outages.set(gatewayUrl, outage);
  return outage;
}

/**
 * Tests only: forget every outage window. A memoised client keeps the outage it
 * was built with, so a test that wants a fresh one resets the client too.
 */
export function _resetGatewayOutages(): void {
  outages.clear();
}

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
 * false.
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

/**
 * The nax-ai gateway option for a nax-agent gateway setting. With
 * `fallback: "direct"` a routed request may go to its provider when this
 * gateway address is unreachable: the outage is the process-wide one for the
 * url, the tag header is withheld from any direct request, and each direct
 * request marks the request context so its result is stamped with the provider
 * credential's identity.
 */
export function toGatewayOptions(gateway: NativeGatewayOptions, store: () => CredentialStore): GatewayOptions {
  return {
    url: gateway.url,
    ...(gateway.providers !== undefined ? { providers: gateway.providers } : {}),
    key: () => readGatewayKey(gateway, store()),
    ...(gateway.fallback === "direct"
      ? {
          directFallback: {
            outage: outageFor(gateway.url),
            ...(gateway.tagHeader !== undefined ? { gatewayHeaders: [gateway.tagHeader] } : {}),
            onDirect: () => markDirectRequest(),
          },
        }
      : {}),
  };
}
