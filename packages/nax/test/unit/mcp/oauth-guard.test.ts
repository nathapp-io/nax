/**
 * The secret-safe boundary over an authorization server's answers (branch fix B1).
 *
 * An OAuth error description is free-form (RFC 6749 §5.2) and the SDK carries it into both its own
 * `console.warn` diagnostics and the error it throws. `safeOAuthFetch` reduces a failed answer to the
 * protocol's `error` code, so a server that quotes what the request presented back — a client secret,
 * a refresh token, an authorization code — cannot put it there. What this file pins is that
 * reduction, the untouched success path, and the sign-in cancellation it also carries.
 *
 * The integration cases that drive it through the real connection and the real `nax mcp login` are
 * `test/integration/mcp/oauth-{connect,machine}.test.ts` and
 * `test/integration/cli/mcp-login-failures.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { safeOAuthFetch } from "@/mcp/oauth-guard";

/** One request the base fetch was handed. */
interface Recorded {
  readonly input: RequestInfo | URL;
  readonly init?: RequestInit;
}

/** A `fetch` that answers with `respond` and records what it was asked for. */
function baseFetch(respond: (input: RequestInfo | URL) => Response): {
  readonly fetch: typeof fetch;
  readonly calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const stub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push(init === undefined ? { input } : { input, init });
    return respond(input);
  };
  // The global's type carries Bun's `preconnect`; the stub keeps the real one rather than faking it.
  return { fetch: Object.assign(stub, { preconnect: globalThis.fetch.preconnect }), calls };
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** What one guarded request answered, body included. */
async function answer(response: Response, opts: Parameters<typeof safeOAuthFetch>[1] = {}): Promise<Response> {
  const guarded = safeOAuthFetch(baseFetch(() => response).fetch, opts);
  return await guarded("http://127.0.0.1:9/token", { method: "POST" });
}

describe("a failed OAuth answer is reduced to its protocol code", () => {
  test("a refusal keeps the error code and drops the free-form description", async () => {
    const response = await answer(
      jsonResponse(
        { error: "invalid_grant", error_description: "the refresh token rt-secret-1 is not valid", error_uri: "x" },
        400,
      ),
    );

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: { error: "invalid_grant" },
    });
  });

  test("a body that is not JSON becomes server_error", async () => {
    const response = await answer(new Response("<html>secret rt-secret-2</html>", { status: 500 }));

    expect(await response.json()).toEqual({ error: "server_error" });
  });

  test("an error code that is not a protocol token becomes server_error", async () => {
    const response = await answer(jsonResponse({ error: "Invalid Grant rt-secret-3" }, 400));

    expect(await response.json()).toEqual({ error: "server_error" });
  });

  test("a JSON array or a scalar body becomes server_error", async () => {
    const fromArray = await answer(jsonResponse(["rt-secret-4"], 400));
    const fromScalar = await answer(jsonResponse("rt-secret-5", 400));

    expect([await fromArray.json(), await fromScalar.json()]).toEqual([
      { error: "server_error" },
      { error: "server_error" },
    ]);
  });

  test("the status and the other headers survive, so the SDK still reads the refusal it got", async () => {
    const response = await answer(
      jsonResponse({ error: "invalid_client" }, 401, { "retry-after": "7", "content-length": "999" }),
    );

    expect({
      status: response.status,
      retryAfter: response.headers.get("retry-after"),
      contentType: response.headers.get("content-type"),
      length: response.headers.get("content-length"),
    }).toEqual({ status: 401, retryAfter: "7", contentType: "application/json", length: null });
  });
});

describe("a successful answer is handed back untouched", () => {
  test("the body, status and headers of a token answer pass through", async () => {
    const original = jsonResponse({ access_token: "at-1", token_type: "Bearer" }, 200, { "x-seen": "yes" });

    const response = await answer(original);

    expect({ body: await response.text(), status: response.status, seen: response.headers.get("x-seen") }).toEqual({
      body: JSON.stringify({ access_token: "at-1", token_type: "Bearer" }),
      status: 200,
      seen: "yes",
    });
  });

  test("an unreadable body leaves the caller the response it would have had", async () => {
    const original = jsonResponse({ error: "invalid_grant" }, 400);
    // A body already read: `clone()` refuses it, and the guard must not turn that into a failure of
    // its own — the caller gets the very response it was handed.
    await original.text();
    const guarded = safeOAuthFetch(baseFetch(() => original).fetch);

    expect(await guarded("http://127.0.0.1:9/token")).toBe(original);
  });
});

describe("the fetch itself", () => {
  test("keeps the base fetch's preconnect", async () => {
    const base = baseFetch(() => new Response(null, { status: 204 }));

    expect(safeOAuthFetch(base.fetch).preconnect).toBe(base.fetch.preconnect);
  });

  test("carries the sign-in's signal on every request", async () => {
    const controller = new AbortController();
    const base = baseFetch(() => new Response(null, { status: 204 }));

    await safeOAuthFetch(base.fetch, { signal: controller.signal })("http://127.0.0.1:9/token");

    expect(base.calls[0]?.init?.signal).toBe(controller.signal);
  });

  test("aborts a request whose own signal says so too", async () => {
    const signIn = new AbortController();
    const own = new AbortController();
    const base = baseFetch(() => new Response(null, { status: 204 }));

    await safeOAuthFetch(base.fetch, { signal: signIn.signal })("http://127.0.0.1:9/token", { signal: own.signal });

    const carried = base.calls[0]?.init?.signal;
    own.abort();
    expect({ own: own.signal.aborted, carried: carried?.aborted }).toEqual({ own: true, carried: true });
  });

  test("a request with no sign-in signal is passed on exactly as it was given", async () => {
    const base = baseFetch(() => new Response(null, { status: 204 }));

    await safeOAuthFetch(base.fetch)("http://127.0.0.1:9/token", { method: "POST" });

    expect(base.calls[0]?.init).toEqual({ method: "POST" });
  });

  test("a base fetch that refuses propagates its own failure", async () => {
    const boom = new Error("ECONNREFUSED");
    const guarded = safeOAuthFetch(
      baseFetch(() => {
        throw boom;
      }).fetch,
    );

    const thrown = await guarded("http://127.0.0.1:9/token").catch((error: unknown) => error);

    expect(thrown).toBe(boom);
  });
});
