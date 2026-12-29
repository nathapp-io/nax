/**
 * Direct fallback: what "the gateway cannot be reached" means, and how long
 * that verdict lasts.
 *
 * Kept free of any pi-ai import (see scripts/check-pi-ai-imports.ts) so the
 * outage state, the connect-failure rule and the fallback option can be shared
 * by every call path — the chat protocols and classify alike — without any of
 * them reimplementing the rule.
 *
 * A connect failure is a failure for which no connection was ever made, so
 * nothing was sent and nothing was billed: the request can safely be repeated
 * against the provider. Everything else — a reset connection, a TLS error, a
 * timeout — may have reached the gateway and is deliberately NOT a connect
 * failure; those keep today's behaviour.
 */

/** How long a gateway stays marked unreachable after a connect failure. */
export const DEFAULT_OUTAGE_MS = 60_000;

/**
 * The codes a connect failure carries. Bun and Node disagree on the first one
 * (`ECONNREFUSED` on current versions, `ConnectionRefused` on older Bun), and
 * a Node `fetch` failure keeps the code on `cause` rather than on the error
 * itself — see `isConnectFailure`.
 */
const CONNECT_FAILURE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ConnectionRefused",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/** How many entries of a `cause` chain `isConnectFailure` walks. */
const MAX_CAUSE_LINKS = 8;

/**
 * Whether the gateway can currently be reached.
 *
 * One window, one process: the state lives here rather than on disk because a
 * second process may reach the gateway the first one cannot.
 */
export interface GatewayOutage {
  /** True during an outage window. */
  active(): boolean;
  /** Records a connect failure: starts a window, or restarts the running one. */
  unreachable(provider: string): void;
}

/**
 * The outage state one gateway address shares across requests.
 *
 * `durationMs`, `now` and `onStart` are all optional and all default to the
 * production behaviour; they exist so a caller (and a test) can decide when the
 * window ends without waiting 60 seconds for it.
 */
export function createGatewayOutage(options?: {
  /** Default: `DEFAULT_OUTAGE_MS`. */
  readonly durationMs?: number;
  /** Default: `Date.now`, looked up at each call. */
  readonly now?: () => number;
  /** Called when a window starts, not when a running one is restarted. */
  readonly onStart?: (provider: string) => void;
}): GatewayOutage {
  const durationMs = options?.durationMs ?? DEFAULT_OUTAGE_MS;
  // Looked up at each call, never captured: a test that stubs Date.now after
  // constructing the outage must still be seen.
  const now = options?.now ?? (() => Date.now());
  /** The instant the window closes, or undefined when none has opened. */
  let until: number | undefined;

  const runningAt = (at: number): boolean => until !== undefined && at < until;

  return {
    active() {
      return runningAt(now());
    },
    unreachable(provider) {
      const at = now();
      const wasRunning = runningAt(at);
      // Restarted, not ignored: the gateway has just failed again, so the
      // second failure is as good evidence as the first that it is still down.
      until = at + durationMs;
      if (!wasRunning) options?.onStart?.(provider);
    },
  };
}

/**
 * What a caller opts into by asking for a direct request when the gateway is
 * unreachable. Absent means a routed request never goes direct.
 */
export interface DirectFallback {
  /** The shared outage state; the same object across requests. */
  readonly outage: GatewayOutage;
  /** Names of request headers meant for the gateway only, compared without case. */
  readonly gatewayHeaders?: readonly string[];
  /** Called each time a routed request is about to be sent direct. */
  readonly onDirect?: (provider: string) => void;
}

/**
 * Whether a thrown error means the connection was never made.
 *
 * The `cause` chain is walked because a Node `fetch` reports a refused
 * connection as `TypeError: fetch failed` with the code on `cause`, and a
 * provider SDK may wrap that again. Bounded at 8 links so a cycle cannot hang
 * the request, and it never throws: this runs inside a fetch wrapper, where a
 * throwing probe would replace the real transport error with its own.
 */
export function isConnectFailure(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (let link = 0; link < MAX_CAUSE_LINKS; link += 1) {
      if (current === undefined || current === null) return false;
      const code: unknown = (current as { code?: unknown }).code;
      if (typeof code === "string" && CONNECT_FAILURE_CODES.has(code)) return true;
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // A hostile or exotic error object (a throwing getter, a revoked proxy) is
    // not evidence of a connect failure, and must not replace the error the
    // fetch was going to throw with this function's own.
    return false;
  }
  return false;
}

/**
 * Drops the headers that are meant for the gateway alone.
 *
 * Compared without case, because a header name is case-insensitive on the wire
 * while it is case-sensitive as an object key: a caller writing
 * `x-request-tag` for a gateway configured with `X-Request-Tag` must still have
 * it removed before the request reaches a provider.
 */
export function dropGatewayHeaders<T>(
  headers: Readonly<Record<string, T>>,
  gatewayHeaders: readonly string[] | undefined,
): Record<string, T> {
  if (gatewayHeaders === undefined || gatewayHeaders.length === 0) return { ...headers };
  const dropped = new Set(gatewayHeaders.map((name) => name.toLowerCase()));
  const kept: Record<string, T> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!dropped.has(name.toLowerCase())) kept[name] = value;
  }
  return kept;
}
