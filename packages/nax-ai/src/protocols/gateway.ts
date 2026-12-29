/**
 * Gateway routing: which requests go to a gateway, where they are sent, and the
 * fetch wrapper that rewrites the destination and keeps provider secrets off it.
 * Generic: knows nothing of nax config or credential store layout.
 */

import { type DirectFallback, isConnectFailure } from "./direct-fallback.ts";

export interface GatewayOptions {
  readonly url: string;
  /** Absent means every provider. */
  readonly providers?: readonly string[];
  /** The gateway key; undefined or "" means none is available. */
  readonly key: () => Promise<string | undefined>;
  /**
   * Sends a routed request straight to its provider when the gateway cannot be
   * reached. Absent means no direct request is ever made.
   */
  readonly directFallback?: DirectFallback;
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

/** The ChatGPT Codex protocol is routed for `openai-codex` only, and that provider with no other protocol. */
export function isGatewayRouted(
  gateway: { readonly providers?: readonly string[] } | undefined,
  provider: string,
  protocol?: string,
): boolean {
  if (gateway === undefined) return false;
  if (protocol !== undefined && (protocol === "openai-codex-responses") !== (provider === "openai-codex")) return false;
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

/** One request's gateway calls, and how many of them never connected. */
export interface GatewayProbe {
  /** Gateway calls this request made. */
  calls: number;
  /** Of those, how many failed before a connection was made. */
  connectFailures: number;
}

/**
 * `gatewayFetch` plus the two facts a fallback decision needs.
 *
 * The connect failure has to be caught HERE, in the fetch nax-ai hands to pi:
 * pi turns a thrown fetch error into an error stream event that holds only a
 * message, and the code is the one thing that separates a refused connection
 * (nothing was sent, so the request may be repeated elsewhere) from a reset one
 * (the gateway may have acted on it). Once the event arrives, the difference is
 * gone.
 *
 * Every connect failure records the outage, including one on a request that
 * itself may never go direct: pi calls fetch more than once inside one request
 * (its anthropic-messages adapter resends without strict tools), and the
 * gateway was just as unreachable for the second call as for the first.
 */
export function probedGatewayFetch(input: {
  readonly gateway: GatewayOptions;
  readonly provider: string;
  readonly key: string;
  readonly base: FetchFn;
  readonly probe: GatewayProbe;
}): FetchFn {
  const inner = gatewayFetch(input.gateway, input.provider, input.key, input.base);
  const outage = input.gateway.directFallback?.outage;
  return (async (request: Parameters<FetchFn>[0], init?: Parameters<FetchFn>[1]) => {
    input.probe.calls += 1;
    try {
      return await inner(request, init);
    } catch (error) {
      if (isConnectFailure(error)) {
        input.probe.connectFailures += 1;
        outage?.unreachable(input.provider);
      }
      throw error;
    }
  }) as FetchFn;
}
