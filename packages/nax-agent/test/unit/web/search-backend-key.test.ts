/**
 * A search backend's key, given either as a string or as a function the backend calls once per
 * search. The function form lets a host fetch the key from its own vault on every search, so a
 * key it revokes stops working at the next search instead of when the session ends.
 *
 * Every search here is answered by a stub on `_webSearchDeps`, so no test reaches a search API.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ToolRunContext } from "#src/tools/registry";
import { createWebExposure } from "#src/web/exposure";
import { createWebToolProvider } from "#src/web/provider";
import { _webSearchDeps, createSearchBackend, type SearchKey } from "#src/web/search-backend";
import type { WebSearchBackendId } from "#src/web/types";
import { assertDefined, assertNaxError, makeFakeClock } from "#test/helpers/index";

const realFetch = _webSearchDeps.fetch;
const realSetTimeout = _webSearchDeps.setTimeout;
const realClearTimeout = _webSearchDeps.clearTimeout;

afterEach(() => {
  _webSearchDeps.fetch = realFetch;
  _webSearchDeps.setTimeout = realSetTimeout;
  _webSearchDeps.clearTimeout = realClearTimeout;
});

/** The header each keyed backend sends its key in, and how the value is written. */
const KEY_HEADERS: Readonly<Record<"tavily" | "brave" | "exa", (key: string) => readonly [string, string]>> = {
  tavily: (key) => ["authorization", `Bearer ${key}`],
  brave: (key) => ["x-subscription-token", key],
  exa: (key) => ["x-api-key", key],
};

/** An empty answer in each backend's own shape, so a search resolves with no results. */
const EMPTY_ANSWERS: Readonly<Record<"tavily" | "brave" | "exa", unknown>> = {
  tavily: { results: [] },
  brave: { web: { results: [] } },
  exa: { results: [] },
};

/** Record every request and answer it with `body`. */
function stubSearch(body: unknown): RequestInit[] {
  const sent: RequestInit[] = [];
  _webSearchDeps.fetch = async (_url, init) => {
    sent.push(init);
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return sent;
}

function headerOf(init: RequestInit | undefined, name: string): string | null {
  assertDefined(init, "a search request");
  return new Headers(init.headers).get(name);
}

/** A key function that answers `key-<n>` on its n-th call, and counts the calls. */
function countingKey(): { readonly key: SearchKey; readonly calls: () => number } {
  let calls = 0;
  return {
    key: async () => {
      calls += 1;
      return `key-${calls}-0123456789abcdef`;
    },
    calls: () => calls,
  };
}

/** The error `promise` rejected with. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => new Error("the search resolved, but this test expected it to fail"),
    (error: unknown) => error,
  );
}

describe("a string key", () => {
  test("is sent as before", async () => {
    const sent = stubSearch(EMPTY_ANSWERS.tavily);
    await createSearchBackend({ id: "tavily", apiKey: "k-1234567890abcdef" }).search("q", { limit: 3 });
    expect(headerOf(sent[0], "authorization")).toBe("Bearer k-1234567890abcdef");
  });
});

describe("a function key", () => {
  for (const id of ["tavily", "brave", "exa"] as const) {
    test(`${id}: is called once per search and each search sends its own answer`, async () => {
      const sent = stubSearch(EMPTY_ANSWERS[id]);
      const counting = countingKey();
      const backend = createSearchBackend({ id, apiKey: counting.key });
      await backend.search("q", { limit: 3 });
      await backend.search("q", { limit: 3 });
      expect(counting.calls()).toBe(2);
      const [name, value] = KEY_HEADERS[id]("key-2-0123456789abcdef");
      expect(headerOf(sent[1], name)).toBe(value);
    });
  }

  test("resolving undefined fails the search with WEB_SEARCH_FAILED and sends nothing", async () => {
    const sent = stubSearch(EMPTY_ANSWERS.tavily);
    const backend = createSearchBackend({ id: "tavily", apiKey: async () => undefined });
    const error = await rejectionOf(backend.search("q", { limit: 3 }));
    assertNaxError(error, "WEB_SEARCH_FAILED");
    expect(error.message).toBe("tavily search key is unavailable");
    expect(sent).toHaveLength(0);
  });

  test("resolving an empty string fails the search the same way", async () => {
    stubSearch(EMPTY_ANSWERS.brave);
    const backend = createSearchBackend({ id: "brave", apiKey: async () => "" });
    const error = await rejectionOf(backend.search("q", { limit: 3 }));
    assertNaxError(error, "WEB_SEARCH_FAILED");
    expect(error.message).toBe("brave search key is unavailable");
  });

  test("that throws does not leak its message", async () => {
    const sent = stubSearch(EMPTY_ANSWERS.exa);
    const backend = createSearchBackend({
      id: "exa",
      apiKey: async () => {
        throw new Error("secret-ish detail");
      },
    });
    const error = await rejectionOf(backend.search("q", { limit: 3 }));
    assertNaxError(error, "WEB_SEARCH_FAILED");
    expect(error.message).toBe("exa search key is unavailable");
    expect(JSON.stringify(error.context)).not.toContain("secret-ish");
    expect(sent).toHaveLength(0);
  });
});

describe("a key function that does not answer", () => {
  test("is bounded by the search deadline and fails as an unavailable key", async () => {
    const clock = makeFakeClock();
    _webSearchDeps.setTimeout = (fn, ms) => clock.setTimeout(fn, ms);
    _webSearchDeps.clearTimeout = (handle) => {
      if (typeof handle === "number") clock.clearTimeout(handle);
    };
    const sent = stubSearch(EMPTY_ANSWERS.tavily);
    const backend = createSearchBackend({ id: "tavily", apiKey: () => new Promise<string>(() => {}) });
    const search = rejectionOf(backend.search("q", { limit: 3 }));
    await Promise.resolve();
    await clock.advance(15_000);
    const error = await search;
    assertNaxError(error, "WEB_SEARCH_FAILED");
    expect(error.message).toBe("tavily search key is unavailable");
    expect(sent).toHaveLength(0);
    expect(clock.pending()).toBe(0);
  });

  test("is abandoned when the caller aborts", async () => {
    const sent = stubSearch(EMPTY_ANSWERS.brave);
    const controller = new AbortController();
    const backend = createSearchBackend({ id: "brave", apiKey: () => new Promise<string>(() => {}) });
    const search = rejectionOf(backend.search("q", { limit: 3, signal: controller.signal }));
    controller.abort();
    const error = await search;
    assertNaxError(error, "WEB_SEARCH_FAILED");
    expect(error.message).toBe("the search was aborted");
    expect(sent).toHaveLength(0);
  });
});

describe("the search tool with an unavailable key", () => {
  test("answers a tool error, not a thrown one", async () => {
    stubSearch(EMPTY_ANSWERS.tavily);
    const id: WebSearchBackendId = "tavily";
    const provider = createWebToolProvider({
      exposure: createWebExposure(),
      search: createSearchBackend({ id, apiKey: async () => undefined }),
      maxResults: 5,
      fetch: { maxBytes: 1_000, timeoutMs: 1_000 },
      allowOrigins: [],
    });
    const tools = await provider.tools("/tmp/nax-web-key");
    const search = tools.find((tool) => tool.localName === "search");
    assertDefined(search, "the search tool");
    const ctx: ToolRunContext = {
      root: "/tmp/nax-web-key",
      resolvedPaths: [],
      maxBytes: 40_000,
      maxFileBytes: 2_000_000,
    };
    const result = await search.run({ query: "q" }, ctx);
    expect(result.isError).toBe(true);
    expect(String(result.content)).toContain("search key is unavailable");
  });
});
