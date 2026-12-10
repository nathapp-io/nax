/**
 * The web tools' read bookkeeping, end to end through the provider: every successful read is
 * recorded on the session's exposure before the session is marked exposed, so the snapshot a
 * host persists on the first `onChange` that carries `exposedAt` already names what was read.
 *
 * Both seams are stand-ins -- the search backend and `_webProviderDeps.fetchWebPage` -- so
 * nothing here reaches the network, and the tool's own contract is the only thing under test.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ToolResult, ToolRunContext } from "#src/tools/registry";
import { createWebExposure, type WebExposure } from "#src/web/exposure";
import type { WebPage } from "#src/web/fetch-page";
import { _webProviderDeps, createWebToolProvider, type WebToolProviderOptions } from "#src/web/provider";
import type { SearchBackend } from "#src/web/search-backend";
import type { WebExposureSnapshot, WebSearchResult } from "#src/web/types";

const ROOT = "/tmp/nax-web-provider-reads";

/** The fixed clock every recorded read is stamped with. */
const NOW = new Date("2026-11-26T10:00:00.000Z");

/** The one context a provider tool needs; neither tool reads any of it but the cancellation. */
const CTX: ToolRunContext = { root: ROOT, resolvedPaths: [], maxBytes: 40_000, maxFileBytes: 2_000_000 };

/** The real page seam, restored after every test. */
const realFetchWebPage = _webProviderDeps.fetchWebPage;

afterEach(() => {
  _webProviderDeps.fetchWebPage = realFetchWebPage;
});

/** A backend that answers every search with `found`, without recording anything. */
function stubBackend(found: readonly WebSearchResult[]): SearchBackend {
  return { id: "tavily", search: async () => found };
}

/** A readable page the fetch seam answers with, overridden per test. */
function page(overrides: Partial<WebPage> = {}): WebPage {
  return {
    url: "https://docs.example/guide",
    status: 200,
    contentType: "text/html",
    text: "hi",
    links: [],
    truncated: false,
    unsupported: false,
    ...overrides,
  };
}

/** Replace the page seam so a fetch answers with `answered` and never opens a socket. */
function stubPage(answered: WebPage): void {
  _webProviderDeps.fetchWebPage = async () => answered;
}

function options(overrides: Partial<WebToolProviderOptions> = {}): WebToolProviderOptions {
  return {
    exposure: createWebExposure(),
    maxResults: 5,
    fetch: { maxBytes: 1_000, timeoutMs: 1_000 },
    allowOrigins: [],
    now: () => NOW,
    ...overrides,
  };
}

/** Run the tool whose local name is `localName` as the provider advertised it. */
async function run(
  opts: WebToolProviderOptions,
  localName: string,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  const tools = await createWebToolProvider(opts).tools(ROOT);
  const tool = tools.find((candidate) => candidate.localName === localName);
  if (tool === undefined) throw new Error(`the provider advertised no ${localName} tool`);
  return tool.run(input, CTX);
}

/** The read time every entry this file records carries. */
const AT = NOW.toISOString();

describe("a search's reads", () => {
  test("AC-1: two results leave two read entries naming their title, url and tool", async () => {
    const exposure = createWebExposure();
    const search = stubBackend([
      { title: "Alpha", url: "https://a.example/one", snippet: "first" },
      { title: "Beta", url: "https://b.example/two", snippet: "second" },
    ]);
    await run(options({ exposure, search }), "search", { query: "q" });

    expect(exposure.snapshot().reads).toEqual([
      { seq: 1, tool: "web__search", title: "Alpha", url: "https://a.example/one", at: AT },
      { seq: 1, tool: "web__search", title: "Beta", url: "https://b.example/two", at: AT },
    ]);
  });

  test("AC-2: the first onChange snapshot carrying an exposure time already holds the reads", async () => {
    const exposure = createWebExposure();
    const seen: WebExposureSnapshot[] = [];
    exposure.onChange((snapshot) => {
      seen.push(snapshot);
    });
    const search = stubBackend([
      { title: "Alpha", url: "https://a.example/one", snippet: "first" },
      { title: "Beta", url: "https://b.example/two", snippet: "second" },
    ]);
    await run(options({ exposure, search }), "search", { query: "q" });

    const exposed = seen.find((snapshot) => snapshot.exposedAt !== null);
    expect(exposed?.reads.map((read) => read.title)).toEqual(["Alpha", "Beta"]);
    expect(exposed?.readCount).toBe(1);
  });

  test("AC-5: a result whose title is blank is recorded under the host of its url", async () => {
    const exposure = createWebExposure();
    const search = stubBackend([{ title: "   ", url: "https://a.example/one", snippet: "first" }]);
    await run(options({ exposure, search }), "search", { query: "q" });

    expect(exposure.snapshot().reads).toEqual([
      { seq: 1, tool: "web__search", title: "a.example", url: "https://a.example/one", at: AT },
    ]);
  });
});

describe("a fetch's reads", () => {
  test("AC-3: a page titled Docs is recorded once, with the page url and the fetch tool", async () => {
    const exposure = createWebExposure();
    stubPage(page({ title: "Docs", url: "https://docs.example/guide" }));
    await run(options({ exposure }), "fetch", { url: "https://docs.example/guide" });

    expect(exposure.snapshot().reads).toEqual([
      { seq: 1, tool: "web__fetch", title: "Docs", url: "https://docs.example/guide", at: AT },
    ]);
  });

  test("AC-4: a page whose title is blank is recorded under the host of the page url", async () => {
    const exposure = createWebExposure();
    stubPage(page({ title: "  ", url: "https://docs.example/guide" }));
    await run(options({ exposure }), "fetch", { url: "https://docs.example/guide" });

    expect(exposure.snapshot().reads).toEqual([
      { seq: 1, tool: "web__fetch", title: "docs.example", url: "https://docs.example/guide", at: AT },
    ]);
  });

  test("AC-6: an unsupported page leaves the read count unchanged", async () => {
    const exposure: WebExposure = createWebExposure();
    // The supported read first, so "unchanged" is a count that could have moved.
    stubPage(page({ title: "Docs", url: "https://docs.example/guide" }));
    await run(options({ exposure }), "fetch", { url: "https://docs.example/guide" });
    stubPage(page({ unsupported: true, contentType: "application/pdf", text: "nothing was read" }));
    await run(options({ exposure }), "fetch", { url: "https://docs.example/guide" });

    expect(exposure.snapshot().readCount).toBe(1);
    expect(exposure.snapshot().reads).toHaveLength(1);
  });
});
