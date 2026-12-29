/** Request-local credential attribution, independent of the guard's retained identity. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { AuthStamp } from "#src/session/session-types";

interface ReadIdentity {
  readonly provider: string;
  auth?: AuthStamp;
}
const reads = new AsyncLocalStorage<ReadIdentity>();
/** `unread` = the key read has not completed; it is what a read that throws leaves behind. */
type GatewayAuthSource = "store" | "environment" | "unread";
const requests = new AsyncLocalStorage<{
  identity?: { source: GatewayAuthSource; auth?: AuthStamp };
  /** The last routed trip of this request went to the provider, not the gateway. */
  direct?: boolean;
}>();

/** Called by the guard at the exact point a read's identity is accepted. */
export function observeReadAuth(provider: string, auth: AuthStamp): void {
  const read = reads.getStore();
  if (read?.provider === provider) read.auth = auth;
}

/** Captures the identity of this read, not a later read of the same provider. */
export async function captureReadAuth<T>(
  provider: string,
  read: () => Promise<T>,
): Promise<{ value: T; auth?: AuthStamp }> {
  const identity: ReadIdentity = { provider };
  const value = await reads.run(identity, read);
  return { value, ...(identity.auth === undefined ? {} : { auth: identity.auth }) };
}

/** Each completion/turn gets its own context, even when sharing a memoised client. */
export function withRequestAuth<T>(request: () => Promise<T>): Promise<T> {
  return requests.run({}, request);
}

/** Reset before a key read so a failed read cannot inherit an earlier round trip's stamp. */
export function setGatewayAuth(source: GatewayAuthSource, auth?: AuthStamp): void {
  const request = requests.getStore();
  if (request === undefined) return;
  request.identity = { source, ...(auth === undefined ? {} : { auth }) };
  // A key read opens a routed trip, so this request has not gone direct *yet*:
  // the mark belongs to the last trip, never to an earlier round trip's.
  request.direct = false;
}

/**
 * Marks this request's last routed trip as a direct one — the gateway refused
 * the connection, or its outage window was already open. Called from the
 * gateway options `toGatewayOptions` hands nax-ai, inside the request context
 * `withRequestAuth` opened, as `readGatewayKey` is.
 */
export function markDirectRequest(): void {
  const request = requests.getStore();
  if (request !== undefined) request.direct = true;
}

/** Whether the last routed trip of this request went straight to its provider. */
export function requestWentDirect(): boolean {
  return requests.getStore()?.direct === true;
}

/** Environment-backed requests deliberately have no stored-credential fingerprint. */
export function gatewayAuthFields(): { auth?: AuthStamp } {
  const auth = requests.getStore()?.identity?.auth;
  return auth === undefined ? {} : { auth };
}

/**
 * `auth: null` explicitly forbids a cooldown consumer from falling back to shared store state.
 * `authReadFailed` tells a key that was never read from an environment key; both have no identity.
 */
export function gatewayFailureAuth(): { auth: AuthStamp | null; authReadFailed?: true } {
  const identity = requests.getStore()?.identity;
  return { auth: identity?.auth ?? null, ...(identity?.source === "unread" ? { authReadFailed: true } : {}) };
}
