/**
 * The web tool family's surface, for the one consumer: `nax`, which reaches it through
 * `@nathapp/nax-agent/internal`.
 *
 * This barrel is deliberately narrow. It re-exports only the names nax itself calls, so
 * an internal helper stays reachable from its own module and its tests without becoming
 * part of anything a caller can depend on -- `fenceWebContent` is the clearest case: the
 * web tools fence their results, nax never does, and re-exporting it here would make the
 * fence a cross-package contract. Each story adds its own names as nax starts using them.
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
export { _webProviderDeps, createWebToolProvider, type WebToolProviderOptions } from "./provider.ts";
export { gitRemoteHostsOf, remoteUrlHost } from "./remote-hosts.ts";
export { createSearchBackend, type SearchBackend, WEB_SEARCH_KEY_ENV } from "./search-backend.ts";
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
