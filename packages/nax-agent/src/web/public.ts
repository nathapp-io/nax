/**
 * The public `@nathapp/nax-agent/web` entry: what an embedder needs to give a native session web
 * search and fetch with the same safety posture `nax chat` has. Covered by semver, unlike
 * `./internal`.
 *
 * `createSessionWeb` is the usual way in; the building blocks are exported for a host that needs
 * one of them on its own (building a search backend, recording the URLs a person typed with
 * `extractWebUrls`, or parsing a clone URL's host with `remoteUrlHost`). Every name is listed
 * explicitly: no `_` test seam and no `fenceWebContent`, which stays the web tools' own concern.
 */
export { extractWebUrls, normalizeWebUrl } from "./content.ts";
export { createWebExposure, type WebExposure } from "./exposure.ts";
export {
  createWebExposureGuard,
  type WebCallAssessment,
  type WebExposureGuard,
  type WebGuardDecision,
  type WebGuardRow,
} from "./guard.ts";
export { createWebToolProvider, type WebToolProviderOptions } from "./provider.ts";
export { gitRemoteHostsOf, remoteUrlHost } from "./remote-hosts.ts";
export { createSearchBackend, type SearchBackend, type SearchKey, WEB_SEARCH_KEY_ENV } from "./search-backend.ts";
export {
  createSessionWeb,
  DEFAULT_WEB_EXPOSED_DOMAINS,
  type SessionWeb,
  type SessionWebOptions,
} from "./session-web.ts";
export {
  WEB_READ_CAP,
  WEB_READ_TITLE_MAX,
  WEB_READ_URL_MAX,
  WEB_SEEN_URL_CAP,
  type WebExposureRestore,
  type WebExposureSnapshot,
  type WebRead,
  type WebSearchBackendId,
  type WebSearchResult,
  type WebTrustGrant,
} from "./types.ts";
