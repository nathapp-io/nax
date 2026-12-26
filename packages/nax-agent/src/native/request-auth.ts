/** Request-local credential attribution, independent of the guard's retained identity. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { AuthStamp } from "#src/session/session-types";

interface ReadIdentity {
  readonly provider: string;
  auth?: AuthStamp;
}
const reads = new AsyncLocalStorage<ReadIdentity>();
const requests = new AsyncLocalStorage<{ identity?: { source: "store" | "environment"; auth?: AuthStamp } }>();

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
export function setGatewayAuth(source: "store" | "environment", auth?: AuthStamp): void {
  const request = requests.getStore();
  if (request !== undefined) request.identity = { source, ...(auth === undefined ? {} : { auth }) };
}

/** Environment-backed requests deliberately have no stored-credential fingerprint. */
export function gatewayAuthFields(): { auth?: AuthStamp } {
  const auth = requests.getStore()?.identity?.auth;
  return auth === undefined ? {} : { auth };
}

/** null explicitly forbids a cooldown consumer from falling back to shared store state. */
export function gatewayFailureAuth(): AuthStamp | null {
  return requests.getStore()?.identity?.auth ?? null;
}
