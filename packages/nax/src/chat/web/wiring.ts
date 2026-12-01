/**
 * The chat session's web wiring (US-017): one call turns the resolved `chat.web` settings plus
 * the repository's git remotes into the pieces a session needs — a tool provider, an exposure
 * guard, the exposure state itself, and the sandbox config the session opens with.
 *
 * The host-neutral rules (the `["*"]` sandbox while the web is on, the exposed allowlist plus
 * the repository's own hosts, the searxng origin exemption) live in nax-agent's
 * `createSessionWeb`, shared with every other host that embeds a web session. What stays here is
 * nax's part: reading `chat.web` and the search key from the environment, reading the git
 * remotes, and the notices — a missing search key costs the search, never the session.
 *
 * This is the only nax import site for the web factories: `nax run`, story, bot and subagent
 * sessions never reach them (`scripts/check-web-chat-only.ts`, US-020).
 */

import type { SessionMeta } from "@nathapp/nax-agent";
import {
  createSearchBackend,
  createSessionWeb,
  errorMessage,
  gitRemoteHostsOf,
  type SearchBackend,
  type SessionWeb,
} from "@nathapp/nax-agent/internal";
import type { NaxConfig } from "@/config";
import { NaxError } from "@/errors";
import { getLogger } from "@/logger";
import { gitWithTimeout } from "@/utils/git";
import { type ChatWebSettings, resolveChatWebSettings } from "./settings";

/** Re-exported so nax callers keep one import site for the chat web wiring. */
export { gitRemoteHostsOf };

/** The stage every line this module logs carries. */
const LOG_STAGE = "chat";

/** What an ACP-backed chat is told: the tools live in-process, and that agent is not in it. */
const ACP_NOTICE = "web tools need the native agent; they are off in this session";

/** What the wiring needs, all of it resolved by the caller before the session opens. */
export interface ChatWebOptions {
  readonly config: NaxConfig;
  /** The repository the session runs in: where its git remotes are read from. */
  readonly repoRoot: string;
  /** The stored meta of the session being (re)opened, whose `web` restores the exposure. */
  readonly meta: SessionMeta | undefined;
  /** Which transport drives the chat; only the native one is in this process. */
  readonly backend: "native" | "acp";
}

/** What one chat session owns once the web is switched on: the host-neutral session web pieces. */
export type ChatWeb = SessionWeb;

/** What the session opens with: the web pieces, and at most one thing to tell the person. */
export interface ChatWebResult {
  readonly web?: ChatWeb;
  readonly notice?: string;
}

/**
 * Test seam: the environment, the remote hosts and the backend factory, and nothing else. Every
 * one is stubbed by the tests, so no case reads the ambient environment or runs git.
 */
export const _chatWebDeps: {
  env: () => Readonly<Record<string, string | undefined>>;
  gitRemoteHosts: (repoRoot: string) => Promise<readonly string[]>;
  createSearchBackend: typeof createSearchBackend;
} = {
  env: () => process.env,
  gitRemoteHosts: (repoRoot) => readGitRemoteHosts(repoRoot),
  createSearchBackend: (p) => createSearchBackend(p),
};

/**
 * The hosts `git remote -v` reports in `repoRoot`.
 *
 * A git that exits non-zero (a directory that is not a repository) throws rather than answering
 * "no hosts": the caller degrades the allowlist and logs why, and a silent empty answer would
 * hide the reason. A read that fails is never fatal to the session (F10).
 */
async function readGitRemoteHosts(repoRoot: string): Promise<readonly string[]> {
  const { stdout, exitCode, stderr, timedOut } = await gitWithTimeout(["remote", "-v"], repoRoot);
  if (exitCode !== 0 || timedOut === true) {
    throw new NaxError("could not read the repository's git remotes", "GIT_REMOTE_LIST_FAILED", {
      stage: LOG_STAGE,
      repoRoot,
      exitCode,
      stderr: stderr.trim(),
    });
  }
  return gitRemoteHostsOf(stdout);
}

/**
 * The repository's own remote hosts, which the exposed allowlist keeps so a build that may reach
 * the registries may also reach the git host this repository is pushed to. A read that fails
 * degrades to no remote hosts and logs once (F10): a session that cannot read its remotes still
 * opens.
 */
async function remoteHostsOf(repoRoot: string): Promise<readonly string[]> {
  try {
    return await _chatWebDeps.gitRemoteHosts(repoRoot);
  } catch (error) {
    getLogger().debug(LOG_STAGE, "could not read the repository's git remotes; the exposed allowlist omits them", {
      repoRoot,
      error: errorMessage(error),
    });
    return [];
  }
}

/** What the backend factory is asked: the id, and whichever of its key or URL is set. */
function backendOptions(search: NonNullable<ChatWebSettings["search"]>): Parameters<typeof createSearchBackend>[0] {
  const { id, apiKey, baseUrl } = search;
  if (apiKey !== undefined) return { id, apiKey };
  if (baseUrl !== undefined) return { id, baseUrl };
  return { id };
}

/**
 * The search backend the settings resolved, or undefined when there is no usable one.
 *
 * A key-needing backend whose key is missing has no `search` in the settings, and this is the
 * one place that absence becomes "no search tool": the provider is never handed a backend that
 * could only fail (F12).
 */
function searchBackendOf(settings: ChatWebSettings): SearchBackend | undefined {
  const search = settings.search;
  return search === undefined ? undefined : _chatWebDeps.createSearchBackend(backendOptions(search));
}

/**
 * The one line a session with a missing search key is told: which variable to set, for which
 * backend, and that the half of the web that needs no key still works.
 *
 * `missingKeyEnv` is set exactly when a keyed backend's variable was absent or empty, so the
 * backend id is read from the config — the settings carry it on a usable `search`, and there is
 * none here.
 */
function missingKeyNotice(config: NaxConfig, settings: ChatWebSettings): string | undefined {
  const keyEnv = settings.missingKeyEnv;
  const backend = config.chat?.web?.search?.backend;
  if (keyEnv === undefined || backend === undefined) return undefined;
  return `web search is off: set ${keyEnv} to use ${backend}; web fetch is available`;
}

/**
 * Build one chat session's web pieces from the resolved settings and the repository's remotes.
 *
 * A disabled config costs nothing — no git read, no backend, no provider — and an ACP-backed
 * chat is told once why it gets none: the tools run in this process, and that session's agent
 * does not (US-018 passes its notice through with the session's own).
 */
export async function createChatWeb(p: ChatWebOptions): Promise<ChatWebResult> {
  const settings = resolveChatWebSettings(p.config, _chatWebDeps.env());
  if (!settings.enabled) return {};
  if (p.backend === "acp") return { notice: ACP_NOTICE };

  const search = searchBackendOf(settings);
  const web = createSessionWeb({
    ...(search === undefined ? {} : { search }),
    ...(settings.search?.baseUrl === undefined ? {} : { searchBaseUrl: settings.search.baseUrl }),
    maxResults: settings.maxResults,
    fetch: settings.fetch,
    exposedAllowedDomains: settings.exposedAllowedDomains,
    remoteHosts: await remoteHostsOf(p.repoRoot),
    ...(p.config.execution.sandbox === undefined ? {} : { sandbox: p.config.execution.sandbox }),
    ...(p.meta?.web === undefined ? {} : { snapshot: p.meta.web }),
  });
  const notice = missingKeyNotice(p.config, settings);
  return {
    web,
    ...(notice === undefined ? {} : { notice }),
  };
}
