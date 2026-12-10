/**
 * The web wiring a host gives one native session: the tool provider, the exposure guard, the
 * exposure state they share, and the sandbox config the session must open with.
 *
 * Host-neutral on purpose. The host reads its own settings, its search key and its repository's
 * remote hosts, builds the search backend, and hands the results in; nothing here reads config,
 * the environment or git. What this module keeps in one place are the rules every host must
 * apply the same way:
 *
 *  - **The sandbox routes every host through srt's proxy while the web is on**, when the host
 *    configured no list. srt filters against ONE process-wide allowlist, so the guard can only
 *    narrow the network after exposure for commands that were proxied from the start; `["*"]` is
 *    srt's "every host" pattern. A configured list is used as it is.
 *  - **The exposed allowlist is the host's list (or the default one) plus the remote hosts**, so
 *    an exposed session that may reach the registries may still reach its own git host. The
 *    guard intersects it with the host's ORIGINAL configured list, never with the widened `["*"]`.
 *  - **The configured search base URL's origin is exempt from the fetch address check**: a
 *    self-hosted search is often on a private network by the operator's own choice.
 */

import { DEFAULT_SANDBOX_CONFIG, type SandboxConfig } from "#src/config/schemas-sandbox";
import type { ToolProvider } from "#src/tools/provider-types";
import { createWebExposure, type WebExposure } from "./exposure.ts";
import { createWebExposureGuard, type WebExposureGuard } from "./guard.ts";
import { createWebToolProvider } from "./provider.ts";
import type { SearchBackend } from "./search-backend.ts";
import type { WebExposureRestore } from "./types.ts";

/**
 * The hosts a sandboxed command may reach once the session is exposed, when the host configured
 * no list: the registries and content hosts a build or package install needs, plus the GitHub
 * content hosts a clone or tarball fetch lands on. The order is part of the contract.
 */
export const DEFAULT_WEB_EXPOSED_DOMAINS: readonly string[] = [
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
];

/** srt's pattern for "every host". */
const EVERY_HOST = "*";

/** What a host has resolved before the session opens. */
export interface SessionWebOptions {
  /** A backend the host built with `createSearchBackend`; absent, only fetch is offered. */
  readonly search?: SearchBackend;
  /** The configured search base URL (searxng); its origin is exempt from the fetch address check. */
  readonly searchBaseUrl?: string;
  /** How many results a search asks for when the call names none. */
  readonly maxResults: number;
  /** The bounds a page fetch runs under. */
  readonly fetch: { readonly maxBytes: number; readonly timeoutMs: number };
  /** Hosts an exposed session keeps; absent = `DEFAULT_WEB_EXPOSED_DOMAINS`, an empty list stays empty. */
  readonly exposedAllowedDomains?: readonly string[];
  /** Hosts the host already read (git remotes, clone URLs), appended to the exposed list. */
  readonly remoteHosts: readonly string[];
  /** The host's configured sandbox; absent = `DEFAULT_SANDBOX_CONFIG`. */
  readonly sandbox?: SandboxConfig;
  /** A stored exposure snapshot, so a resumed session keeps its exposure; absent trust fields restore at their defaults. */
  readonly snapshot?: WebExposureRestore;
}

/** The pieces one session owns once the web is on. */
export interface SessionWeb {
  readonly provider: ToolProvider;
  readonly guard: WebExposureGuard;
  readonly exposure: WebExposure;
  /** The sandbox the session must open with: pass it to `nativeBackend`'s `sandbox`. */
  readonly sandbox: SandboxConfig;
}

/** A URL's origin, or `null` when the text does not parse as one. */
function originOf(text: string): string | null {
  try {
    return new URL(text).origin;
  } catch {
    // Text that is not a URL has no origin, so it can exempt nothing.
    return null;
  }
}

/** The origins a page fetch skips the address check for: the search base URL's alone. */
function searchAllowOrigins(searchBaseUrl: string | undefined): readonly string[] {
  if (searchBaseUrl === undefined) return [];
  const origin = originOf(searchBaseUrl);
  return origin === null ? [] : [origin];
}

/** The sandbox the session opens with: every host proxied unless the host configured a list. */
function sessionSandbox(configured: SandboxConfig | undefined): SandboxConfig {
  const sandbox = configured ?? DEFAULT_SANDBOX_CONFIG;
  if (sandbox.network.allowedDomains !== undefined) return sandbox;
  return { ...sandbox, network: { ...sandbox.network, allowedDomains: [EVERY_HOST] } };
}

/** Build one session's web pieces from what the host has resolved. */
export function createSessionWeb(opts: SessionWebOptions): SessionWeb {
  const exposure = createWebExposure(opts.snapshot);
  const provider = createWebToolProvider({
    exposure,
    ...(opts.search === undefined ? {} : { search: opts.search }),
    maxResults: opts.maxResults,
    fetch: opts.fetch,
    allowOrigins: searchAllowOrigins(opts.searchBaseUrl),
  });
  const guard = createWebExposureGuard({
    exposure,
    exposedAllowedDomains: [...(opts.exposedAllowedDomains ?? DEFAULT_WEB_EXPOSED_DOMAINS), ...opts.remoteHosts],
    configuredAllowedDomains: opts.sandbox?.network.allowedDomains,
  });
  return { provider, guard, exposure, sandbox: sessionSandbox(opts.sandbox) };
}
