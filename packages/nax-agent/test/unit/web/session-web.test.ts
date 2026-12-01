/**
 * `createSessionWeb`: the host-neutral wiring that turns a host's resolved web settings into the
 * pieces a native session opens with (provider, guard, exposure, sandbox). No test here opens a
 * socket: page fetches go through the `_webProviderDeps.fetchWebPage` stand-in.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_SANDBOX_CONFIG, type SandboxConfig } from "#src/config/schemas-sandbox";
import type { ToolRunContext } from "#src/tools/registry";
import { _webProviderDeps } from "#src/web/provider";
import type { SearchBackend } from "#src/web/search-backend";
import { createSessionWeb, DEFAULT_WEB_EXPOSED_DOMAINS, type SessionWebOptions } from "#src/web/session-web";
import { assertDefined } from "#test/helpers/index";

const ROOT = "/tmp/nax-session-web";
const CTX: ToolRunContext = { root: ROOT, resolvedPaths: [], maxBytes: 40_000, maxFileBytes: 2_000_000 };

const realFetchWebPage = _webProviderDeps.fetchWebPage;

afterEach(() => {
  _webProviderDeps.fetchWebPage = realFetchWebPage;
});

const STUB_SEARCH: SearchBackend = { id: "tavily", search: async () => [] };

function options(overrides: Partial<SessionWebOptions> = {}): SessionWebOptions {
  return { maxResults: 5, fetch: { maxBytes: 1_000, timeoutMs: 1_000 }, remoteHosts: [], ...overrides };
}

async function toolNames(opts: SessionWebOptions): Promise<string[]> {
  return (await createSessionWeb(opts).provider.tools(ROOT)).map((tool) => tool.localName);
}

function sandboxWith(allowedDomains: readonly string[]): SandboxConfig {
  return {
    ...DEFAULT_SANDBOX_CONFIG,
    network: { ...DEFAULT_SANDBOX_CONFIG.network, allowedDomains: [...allowedDomains] },
  };
}

describe("the tools", () => {
  test("no search: the provider advertises fetch only", async () => {
    expect(await toolNames(options())).toEqual(["fetch"]);
  });

  test("a search backend: the provider advertises search and fetch", async () => {
    expect((await toolNames(options({ search: STUB_SEARCH }))).sort((a, b) => a.localeCompare(b))).toEqual([
      "fetch",
      "search",
    ]);
  });
});

describe("the sandbox and the exposed network", () => {
  test("no sandbox: opens every host, and narrows to the default list plus remotes once exposed", () => {
    const web = createSessionWeb(options({ remoteHosts: ["github.com"] }));
    expect(web.sandbox.network.allowedDomains).toEqual(["*"]);
    expect(web.guard.exposedNetwork()).toBeUndefined();
    web.exposure.markExposed(new Date(0));
    expect(web.guard.exposedNetwork()).toEqual([...DEFAULT_WEB_EXPOSED_DOMAINS, "github.com"]);
  });

  test("a configured sandbox list is kept and intersects the exposed list", () => {
    const sandbox = sandboxWith(["registry.npmjs.org", "example.com"]);
    const web = createSessionWeb(options({ sandbox }));
    expect(web.sandbox).toEqual(sandbox);
    web.exposure.markExposed(new Date(0));
    expect(web.guard.exposedNetwork()).toEqual(["registry.npmjs.org"]);
  });

  test("a configured sandbox with no list keeps its other fields and opens every host", () => {
    const sandbox: SandboxConfig = { ...DEFAULT_SANDBOX_CONFIG, enabled: false };
    const web = createSessionWeb(options({ sandbox }));
    expect(web.sandbox.enabled).toBe(false);
    expect(web.sandbox.network.allowedDomains).toEqual(["*"]);
  });

  test("an empty exposed list stays empty, plus the remotes", () => {
    const web = createSessionWeb(options({ exposedAllowedDomains: [], remoteHosts: ["git.example.com"] }));
    web.exposure.markExposed(new Date(0));
    expect(web.guard.exposedNetwork()).toEqual(["git.example.com"]);
  });
});

describe("the search base URL", () => {
  async function fetchOrigins(searchBaseUrl: string | undefined): Promise<readonly string[]> {
    let seen: readonly string[] | undefined;
    _webProviderDeps.fetchWebPage = async (_url, opts) => {
      seen = opts.allowOrigins;
      return {
        url: "http://10.0.0.5:8080/page",
        status: 200,
        contentType: "text/plain",
        text: "ok",
        links: [],
        truncated: false,
        unsupported: false,
      };
    };
    const web = createSessionWeb(options(searchBaseUrl === undefined ? {} : { searchBaseUrl }));
    const fetch = (await web.provider.tools(ROOT)).find((tool) => tool.localName === "fetch");
    assertDefined(fetch, "the fetch tool");
    await fetch.run({ url: "http://10.0.0.5:8080/page" }, CTX);
    assertDefined(seen, "the fetch options");
    return seen;
  }

  test("its origin is exempt from the fetch address check", async () => {
    expect(await fetchOrigins("http://10.0.0.5:8080/x")).toEqual(["http://10.0.0.5:8080"]);
  });

  test("none, or one that does not parse, exempts nothing", async () => {
    expect(await fetchOrigins(undefined)).toEqual([]);
    expect(await fetchOrigins("search.example.lan")).toEqual([]);
  });
});

describe("a restored exposure", () => {
  test("an exposed snapshot asks from the first call", () => {
    const web = createSessionWeb(
      options({ snapshot: { exposedAt: "2026-12-01T00:00:00.000Z", seenUrls: [], searches: 0 } }),
    );
    const decision = web.guard.assess({
      tool: "Bash",
      input: { command: "git push" },
      root: ROOT,
      resolvedPaths: [],
      sandboxed: true,
    });
    expect(decision?.rule).toBe("web-exposure");
  });
});

describe("DEFAULT_WEB_EXPOSED_DOMAINS", () => {
  test("is the build and package hosts, in order", () => {
    expect(DEFAULT_WEB_EXPOSED_DOMAINS).toEqual([
      "registry.npmjs.org",
      "registry.yarnpkg.com",
      "pypi.org",
      "files.pythonhosted.org",
      "crates.io",
      "index.crates.io",
      "static.crates.io",
      "proxy.golang.org",
      "sum.golang.org",
      "bun.sh",
      "nodejs.org",
      "github.com",
      "codeload.github.com",
      "objects.githubusercontent.com",
    ]);
  });
});
