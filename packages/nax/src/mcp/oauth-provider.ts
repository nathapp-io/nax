/**
 * nax's file-store binding for the shared MCP OAuth provider. Connect mode may refresh a
 * stored session but never sign in; login mode holds a browser flow in memory until the CLI
 * commits it. Await ready() before handing either provider to the SDK, whose synchronous
 * redirectUrl and clientMetadata getters depend on the initial store read.
 */
import { createMcpOAuthProvider, type McpOAuthProvider } from "@nathapp/nax-agent/mcp";
import type { McpServerConfig } from "@/config";
import { NaxError } from "@/errors";
import { readMcpOAuthEntry, writeMcpOAuthEntry } from "./oauth-store";

/** The client name nax registers with an authorization server. */
export const OAUTH_CLIENT_NAME = "nax";

/** Advertised only: connect mode refuses every interactive step and never navigates here. */
export const CONNECT_REDIRECT_URL = "http://127.0.0.1/callback";

/** Fields every mode needs: which server, its config, and what this provider is for. */
interface StoreOAuthProviderCommon {
  /** The `mcp.servers` key: the store keeps one entry per id. */
  readonly serverId: string;
  /** Its URL binds the stored entry; its OAuth block supplies the client id and scope. */
  readonly server: McpServerConfig;
}

/** A connection may refresh a stored session, never start a sign-in. */
export interface ConnectStoreOAuthProviderOptions extends StoreOAuthProviderCommon {
  readonly mode: "connect";
}

/** One `nax mcp login`: its loopback callback and where its authorization URL goes. */
export interface LoginStoreOAuthProviderOptions extends StoreOAuthProviderCommon {
  readonly mode: "login";
  readonly redirectUri: string;
  readonly onRedirect: (authorizationUrl: URL) => void | Promise<void>;
}

export type StoreOAuthProviderOptions = ConnectStoreOAuthProviderOptions | LoginStoreOAuthProviderOptions;
export type StoreOAuthProvider = McpOAuthProvider;

/** The shared SDK provider over nax's server-id- and URL-bound file store. */
export function createStoreOAuthProvider(opts: StoreOAuthProviderOptions): StoreOAuthProvider {
  const { url } = opts.server;
  if (url === undefined) {
    throw new NaxError(
      `mcp server ${opts.serverId} has no url: an OAuth provider is only for a url server`,
      "MCP_OAUTH_NO_URL",
      { stage: "mcp", serverId: opts.serverId },
    );
  }
  return createMcpOAuthProvider({
    ...(opts.mode === "login"
      ? { mode: opts.mode, redirectUri: opts.redirectUri, onRedirect: opts.onRedirect }
      : { mode: opts.mode }),
    serverUrl: url,
    oauth: opts.server.oauth,
    store: {
      read: () => readMcpOAuthEntry(opts.serverId, url),
      write: (entry) => writeMcpOAuthEntry(opts.serverId, entry),
    },
    clientName: OAUTH_CLIENT_NAME,
    signInHint: `run nax mcp login ${opts.serverId}`,
    placeholderRedirectUrl: CONNECT_REDIRECT_URL,
  });
}
