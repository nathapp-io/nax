/**
 * The boundary between an authorization server's free-form error text and everything nax lets it
 * reach: the SDK's own diagnostics, the error it throws, the pool's `connect-failed` reason that is
 * built from that error, the logger, and `nax mcp login`'s failure line.
 *
 * An OAuth error answer is `{ "error": "<code>", "error_description": "<free text>" }` (RFC 6749
 * §5.2), and the SDK carries the description into both a thrown `OAuthError` message and its own
 * `console.warn` diagnostics (a recoverable code such as `invalid_grant` is announced there before
 * the flow retries). The description is whatever the server wrote. A server that quotes the request
 * back — a token endpoint refusing a client with "the secret … is wrong", or a code with "the
 * authorization code … is not valid" — therefore puts a client secret, an authorization code or a
 * refresh token into an error nax propagates and into a console line nax never authored. That text
 * cannot be allow-listed: it is free-form, and guessing which part of it is a credential is exactly
 * the enumeration that misses one.
 *
 * So every OAuth request nax makes goes through {@link safeOAuthFetch}, which reduces a failed
 * answer to its protocol code and drops the rest: the SDK still learns *what* was refused
 * (`invalid_grant`, `invalid_client`, …), because that is what drives its recovery, and never
 * carries the server's prose onward.
 *
 * The status is not what makes an answer a refusal. RFC 6749 puts the error document on a 400, but
 * the SDK reads one out of a *successful* answer too: a token response it cannot parse as tokens
 * whose body carries an `error` member is thrown as the same `OAuthError`, its `error_description`
 * and all. A server that answers `200` with `{"error":…,"error_description":"… the secret …"}` would
 * therefore put the description back into the SDK's `console.warn` and into the thrown error through
 * a door this module left open. So the reduction follows the body's shape, not the status: an answer
 * whose body is an OAuth error document is reduced whether it arrived as 400 or as 200, and every
 * genuine success — a token set, a registration, a metadata or discovery document — is untouched.
 *
 * The same wrapper carries the sign-in's cancellation: a login hands it the signal its deadline
 * owns, so a request still in flight when a person's sign-in is abandoned stops by itself.
 */

/** An OAuth error code, and nothing else: a short snake_case token from RFC 6749 §5.2. */
const OAUTH_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** What a failed answer is reduced to when it carries no usable OAuth error code. */
const SERVER_ERROR = "server_error";

/** Fetch null-body statuses: no OAuth error text to reduce, and no replacement body is permitted. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

export interface SafeOAuthFetchOptions {
  /** Aborts every request made through this fetch: the sign-in's own deadline and cancellation. */
  readonly signal?: AbortSignal;
}

/**
 * `base` with its OAuth error answers reduced to the protocol's error code, and every request bound
 * to `opts.signal`.
 *
 * A body that is an OAuth error document is replaced by `{"error":"<code>"}` whatever the status:
 * the code is kept when it is one (`invalid_grant`, `invalid_client`, …) and becomes `server_error`
 * otherwise, including when the body is not JSON at all — the SDK otherwise echoes an unparseable
 * body into the error it throws. Any other answer is handed back untouched, so tokens, metadata
 * documents and registrations are unaffected. Statuses that forbid a body also pass through unchanged.
 */
export function safeOAuthFetch(base: typeof fetch, opts: SafeOAuthFetchOptions = {}): typeof fetch {
  const guarded = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const response = await base(input, withSignal(init, opts.signal));
    if (NULL_BODY_STATUSES.has(response.status)) return response;
    // One read of the body decides this, whichever way it goes: an unreadable one leaves the caller
    // the response it would have had.
    const text = await readClone(response);
    if (text === undefined) return response;
    // A failed answer is always reduced. A successful one is reduced only when its body says it is
    // really a refusal — the status is the server's word, and the SDK trusts the body's instead.
    if (response.ok && !isOAuthErrorDocument(text)) return response;
    return scrubbed(response, text);
  };
  // Preserve Bun's preconnect even when non-enumerable, without requiring it on Node's fetch type.
  return Object.assign(guarded, base, "preconnect" in base ? { preconnect: base.preconnect } : {});
}

/** The request's own init, with the sign-in's signal added (never replacing one the request set). */
function withSignal(init: RequestInit | undefined, signal: AbortSignal | undefined): RequestInit | undefined {
  if (signal === undefined) return init;
  const given = init?.signal;
  return { ...init, signal: given === undefined || given === null ? signal : AbortSignal.any([signal, given]) };
}

/** The same answer, with a body nax is willing to let the SDK see. */
async function scrubbed(response: Response, text: string): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.set("content-type", "application/json");
  // The replacement body has its own length and is not encoded like the original.
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(safeErrorBody(text), { status: response.status, statusText: response.statusText, headers });
}

/**
 * Whether the body is an OAuth error document (RFC 6749 §5.2): a JSON object with an `error` member.
 *
 * The SDK asks the same question of a *successful* token answer — it tries the body as tokens, and
 * when that fails and the body carries `error` it throws the body's `error_description` back — so
 * this is the shape, not the status, that decides whether the answer may pass through.
 */
function isOAuthErrorDocument(text: string): boolean {
  const parsed = parseJsonObject(text);
  return parsed !== undefined && "error" in parsed;
}

/**
 * The response's body as text, read from a clone so the caller keeps its own; `undefined` when the
 * body cannot be read at all — already consumed, or an opaque redirect — which leaves the caller the
 * response it would have had anyway rather than turning this guard into a new failure.
 */
async function readClone(response: Response): Promise<string | undefined> {
  try {
    return await response.clone().text();
  } catch {
    // Deliberately swallowed: an unreadable body is one this module has no text to reduce.
    return undefined;
  }
}

/** `{"error":"<code>"}` for a failed answer: the protocol code alone, or `server_error`. */
function safeErrorBody(text: string): string {
  return JSON.stringify({ error: oauthErrorCode(text) });
}

/** The OAuth error code an answer carried, or `server_error` when it carried none nax will forward. */
function oauthErrorCode(text: string): string {
  const parsed = parseJsonObject(text);
  const code = parsed === undefined ? undefined : parsed.error;
  return typeof code === "string" && OAUTH_ERROR_CODE.test(code) ? code : SERVER_ERROR;
}

/** A JSON object body, or `undefined` for anything else (a non-JSON answer, an array, a scalar). */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    // A body that is not JSON is exactly the case this module reduces: nothing to parse.
    return undefined;
  }
}
