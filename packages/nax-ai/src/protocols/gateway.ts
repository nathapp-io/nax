/**
 * Gateway routing: which requests go to a gateway, where they are sent, and the
 * fetch wrapper that rewrites the destination and keeps provider secrets off it.
 * Generic: knows nothing of nax config or credential store layout.
 */

export interface GatewayOptions {
  readonly url: string;
  /** Absent means every provider except `openai-codex`. */
  readonly providers?: readonly string[];
  /** The gateway key; undefined or "" means none is available. */
  readonly key: () => Promise<string | undefined>;
}

/** The provider id reserved for the gateway credential; never routed. */
export const GATEWAY_PROVIDER_ID = "gateway";

const CREDENTIAL_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "cf-aig-authorization",
  "cookie",
]);

export function isGatewayRouted(
  gateway: { readonly providers?: readonly string[] } | undefined,
  provider: string,
  protocol?: string,
): boolean {
  if (gateway === undefined) return false;
  if (protocol === "openai-codex-responses" && provider !== "openai-codex") return false;
  if (provider === "openai-codex") {
    return protocol !== undefined && protocol !== "openai-codex-responses"
      ? false
      : (gateway.providers?.includes(provider) ?? false);
  }
  if (provider === GATEWAY_PROVIDER_ID) return false;
  return gateway.providers === undefined || gateway.providers.includes(provider);
}

export function gatewayRequestUrl(requestUrl: string, gatewayUrl: string, provider: string): string {
  if (provider === "" || provider === "." || provider === "..") {
    throw new Error(`Provider id "${provider}" cannot be used as a gateway path segment.`);
  }
  const u = new URL(requestUrl);
  return `${gatewayUrl.replace(/\/+$/, "")}/p/${encodeURIComponent(provider)}${u.pathname}${u.search}`;
}

export function reservedGatewayProviderMessage(): string {
  return `The provider id "${GATEWAY_PROVIDER_ID}" is reserved for the gateway credential and cannot be used as a provider while a gateway is set.`;
}

/** Drops declared credential headers (case-insensitive) from a header record. */
export function dropCredentialHeaders<T>(headers: Readonly<Record<string, T>>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!CREDENTIAL_HEADERS.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

/** Exactly the key, or the key as a bearer token: the forms the wire library generates. */
function carriesGatewayKey(value: string, key: string): boolean {
  const v = value.trim();
  return v === key || (v.length === key.length + 7 && /^bearer /i.test(v) && v.slice(7) === key);
}

type FetchFn = typeof globalThis.fetch;

/**
 * A fetch that sends the request to the gateway instead of the provider,
 * refuses redirects, and drops credential headers not carrying the gateway key.
 */
export function gatewayFetch(gateway: GatewayOptions, provider: string, key: string, base?: FetchFn): FetchFn {
  return (async (input: Parameters<FetchFn>[0], init?: Parameters<FetchFn>[1]) => {
    const inner = base ?? globalThis.fetch;
    const original = input instanceof Request ? input : undefined;
    const target = gatewayRequestUrl(
      original !== undefined ? original.url : input instanceof URL ? input.href : String(input),
      gateway.url,
      provider,
    );
    const headers = new Headers(init?.headers ?? original?.headers);
    for (const name of [...headers.keys()]) {
      if (CREDENTIAL_HEADERS.has(name.toLowerCase()) && !carriesGatewayKey(headers.get(name) ?? "", key)) {
        headers.delete(name);
      }
    }
    if (provider === "openai-codex") {
      headers.set("authorization", `Bearer ${key}`);
      headers.delete("chatgpt-account-id");
    }
    const nextInit: RequestInit = { ...(init ?? {}), headers, redirect: "manual" };
    if (original !== undefined) {
      return inner(
        new Request(target, {
          method: original.method,
          body: original.body,
          signal: original.signal,
          ...(original.body !== null ? { duplex: "half" } : {}),
          ...nextInit,
        } as RequestInit),
      );
    }
    return inner(target, nextInit);
  }) as FetchFn;
}
