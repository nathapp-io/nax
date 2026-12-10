/**
 * The public `@nathapp/nax-agent/web` entry: exactly the names an embedder builds a web session
 * from, and nothing internal (no `_` test seam, no `fenceWebContent`).
 */
import { expect, test } from "bun:test";
import * as web from "@nathapp/nax-agent/web";

test("the entry exports exactly the web session runtime names", () => {
  expect(Object.keys(web).sort()).toEqual([
    "DEFAULT_WEB_EXPOSED_DOMAINS",
    "WEB_READ_CAP",
    "WEB_READ_TITLE_MAX",
    "WEB_READ_URL_MAX",
    "WEB_SEARCH_KEY_ENV",
    "WEB_SEEN_URL_CAP",
    "createSearchBackend",
    "createSessionWeb",
    "createWebExposure",
    "createWebExposureGuard",
    "createWebToolProvider",
    "extractWebUrls",
    "gitRemoteHostsOf",
    "normalizeWebUrl",
    "remoteUrlHost",
  ]);
});

test("the entry exports no test seam and no content fence", () => {
  const names = Object.keys(web);
  expect(names.filter((name) => name.startsWith("_"))).toEqual([]);
  expect(names).not.toContain("fenceWebContent");
});
