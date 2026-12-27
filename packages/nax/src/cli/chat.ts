import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { errorMessage, neutralRuntimeArgv } from "@nathapp/nax-agent/internal";
import chalk from "chalk";
import type { Command } from "commander";
import type { Instance } from "ink";
import { listCatalogModels, lookupThinkingLevels } from "@/agents/catalog";
import {
  type AcpCatalog,
  type ChatHost,
  type ChatHostState,
  type ChatResources,
  chatEffortLevels,
  chatModelChoices,
  configuredChatModels,
  createAcpCatalog,
  createChatHost,
  createChatMcp,
  createChatStorage,
  createRecentModelStore,
  createWorkflowProvider,
  idleCompactAfterMs,
  isChatAcpModel,
  MEMLOG_DIR,
  MEMLOG_ENV,
  parseMemlogInterval,
  recentModelsPath,
  resolveChatSessionsDir,
  startChatMemorySampler,
  tierModels,
  withEffort,
} from "@/chat";
import { findProjectDir, getProjectKey, globalConfigDir, loadConfig, modelEntryId, type NaxConfig } from "@/config";
import { NaxError } from "@/errors";
import { loadAgentHookHandlers } from "@/hooks";
import { type InteractionChain, initInteractionChain } from "@/interaction";
import { getInitializedLogger } from "@/logger";
import { createMemoryHost, createMemoryToolProvider, type MemoryHost, type MemoryLogger } from "@/memory";
import { loadPlugins, PluginRegistry } from "@/plugins";
import { createSkillsProvider, loadResourceCatalog, naxPluginPackages } from "@/resources";
import { projectOutputDir } from "@/runtime";
import { ensureProjectTrusted, normalizeTrustPath, resolveTrustRoot } from "@/trust";
import { type ChatAppProps, formatChatExitSummary, renderChat, resolveChatTheme } from "@/tui/chat";
import { NAX_VERSION } from "@/version";
import { collectAuthList } from "./auth-list";
import { createChatLogger, createStartupOwnership, isStartupCancelled, type StartupOwnership } from "./chat-startup";

const SIGNAL_EXIT_CODES = { SIGTERM: 143, SIGHUP: 129 } as const;
type MountedSignal = keyof typeof SIGNAL_EXIT_CODES;
/** SIGINT belongs to the trusted startup until the handoff; the mounted screen owns it after. */
type ChatSignal = MountedSignal | "SIGINT";
type ChatShell = Pick<Instance, "unmount" | "waitUntilExit">;

export interface ChatCommandOptions {
  resume?: boolean | string;
  mode?: string;
  model?: string;
  profile?: string[];
  dir?: string;
}

export const _chatCommandDeps = {
  createWorkflowProvider,
  collectAuthList,
  naxEntry: (): readonly string[] | undefined =>
    process.argv[1] === undefined ? undefined : [...neutralRuntimeArgv(), process.argv[1]],
  listCatalogModels,
  lookupThinkingLevels,
  stdinIsTTY: (): boolean => process.stdin.isTTY === true,
  ensureTrusted: async (cwd: string): Promise<void> => {
    await ensureProjectTrusted(await normalizeTrustPath(resolveTrustRoot(cwd)), { interactive: true });
  },
  loadPlugins,
  loadResourceCatalog,
  loadAgentHookHandlers,
  createChatMcp,
  env: process.env,
  loadConfig,
  findProjectDir,
  initInteractionChain,
  createChatStorage,
  createAcpCatalog,
  createChatHost,
  createRecentModelStore,
  createMemoryHost,
  startChatMemorySampler,
  renderChat: (props: ChatAppProps): ChatShell => renderChat(props),
  onSignal: (signal: ChatSignal, handler: () => Promise<void>): (() => void) => {
    process.on(signal, handler);
    return () => {
      process.off(signal, handler);
    };
  },
  /** Whether stderr is a terminal: only then is a transient progress line shown (US-001). */
  stderrIsTTY: (): boolean => process.stderr.isTTY === true,
  /** The raw stderr writer: the transient startup progress line and its erasure, with no newline. */
  writeErrRaw: (text: string): void => {
    process.stderr.write(text);
  },
  writeErr: (message: string): void => {
    process.stderr.write(`${message}\n`);
  },
  /** The normal screen's writer: the exit summary is printed here, after the alt screen is gone. */
  writeOut: (message: string): void => {
    process.stdout.write(`${message}\n`);
  },
  setExitCode: (code: number): void => {
    process.exitCode = code;
  },
  /** Leave with the code `setExitCode` recorded (`process.exit()` reads `process.exitCode`). */
  exit: (): void => {
    process.exit();
  },
};
export type ChatCommandDeps = typeof _chatCommandDeps;

async function interactionChain(config: NaxConfig, deps: ChatCommandDeps): Promise<InteractionChain | null> {
  try {
    return await deps.initInteractionChain(config, true);
  } catch (error) {
    deps.writeErr(`interaction chain unavailable: ${errorMessage(error)}; asks stay in the terminal`);
    return null;
  }
}

function launchModel(config: NaxConfig, model?: string): string {
  if (model !== undefined) return model;
  const entry = config.models.native?.balanced;
  if (entry === undefined) {
    throw new NaxError("[chat] configure models.native.balanced or pass --model", "CHAT_SESSION_MODEL_REQUIRED", {
      stage: "chat",
    });
  }
  return modelEntryId(entry);
}

async function startHost(host: ChatHost, options: ChatCommandOptions, config: NaxConfig): Promise<void> {
  const mode = options.mode === "full" || options.mode === "guarded" ? options.mode : undefined;
  if (options.resume) {
    await host.resume(typeof options.resume === "string" ? { id: options.resume } : {});
    if (mode !== undefined || options.model !== undefined) {
      await host.switchTo({
        ...(mode !== undefined ? { mode } : {}),
        ...(options.model !== undefined ? { model: options.model } : {}),
      });
    }
  } else {
    await host.start({ mode: mode ?? "guarded", model: launchModel(config, options.model) });
  }
}

/**
 * Print what the user is left with once the screen is gone. The host keeps the last session
 * readable after `close`, so this runs after teardown; a host that never opened a session
 * throws and has nothing to summarize, which must not disturb the run's exit code.
 */
function writeExitSummary(host: ChatHost, deps: ChatCommandDeps): void {
  let state: ChatHostState;
  try {
    state = host.current();
  } catch {
    return;
  }
  deps.writeOut(formatChatExitSummary(state));
}

/**
 * The props the screen draws with: the terminal's own theme, build, launch directory and home —
 * and the loaded config's idle-compaction delay (US-007), which every render of the screen
 * reads. The config is threaded from the caller rather than reloaded here.
 */
function screenProps(host: ChatHost, deps: ChatCommandDeps, cwd: string, config: NaxConfig): ChatAppProps {
  return {
    host,
    theme: resolveChatTheme({ env: deps.env, colorLevel: chalk.level }),
    version: NAX_VERSION,
    cwd,
    home: homedir(),
    idleCompactAfterMs: idleCompactAfterMs(config),
  };
}

/**
 * Own the terminal lifetime; signal shutdown awaits lock release before allowing exit.
 *
 * The handoff at the top is where the trusted startup gives the terminal up (US-001): the
 * progress line is erased, the chat's logger stops writing to it, and the startup SIGINT
 * handler is dropped so the mounted screen receives CTRL-C exactly once. A startup cancelled
 * before this point mounts nothing.
 */
async function runShell(
  host: ChatHost,
  deps: ChatCommandDeps,
  cwd: string,
  config: NaxConfig,
  startup: StartupOwnership,
  onMount: () => void,
): Promise<void> {
  let shell: ChatShell | undefined;
  let closing: Promise<void> | undefined;
  let shutdown: Promise<void> | undefined;
  const removers: (() => void)[] = [];
  const close = (): Promise<void> => (closing ??= host.close());
  const stop = (signal: MountedSignal): Promise<void> =>
    (shutdown ??= (async () => {
      try {
        await close();
        deps.setExitCode(SIGNAL_EXIT_CODES[signal]);
      } catch (error) {
        deps.writeErr(errorMessage(error));
        deps.setExitCode(1);
      } finally {
        shell?.unmount();
      }
    })());
  try {
    if (startup.cancelled) return;
    startup.handoff();
    for (const signal of ["SIGTERM", "SIGHUP"] as const) removers.push(deps.onSignal(signal, () => stop(signal)));
    shell = deps.renderChat(screenProps(host, deps, cwd, config));
    onMount();
    await shell.waitUntilExit();
    await shutdown;
  } finally {
    try {
      await close();
    } finally {
      shell?.unmount();
      for (const remove of removers) remove();
      // A cancelled startup never showed a session: there is nothing to summarize.
      if (!startup.cancelled) writeExitSummary(host, deps);
    }
  }
}

/** The label a note this chat writes records as its origin. */
const CHAT_MEMORY_SOURCE = "nax-chat";

/**
 * The memory host for this chat, or `undefined` when memory is off or cannot be
 * composed.
 *
 * Memory is a convenience, not a prerequisite: a mirror that cannot be placed
 * (an unresolvable repo root, an unreadable global directory) is warned about
 * once, and the chat starts without memory rather than failing to start.
 */
async function chatMemory(
  input: { readonly repoRoot: string; readonly config: NaxConfig; readonly logger: MemoryLogger },
  deps: ChatCommandDeps,
): Promise<MemoryHost | undefined> {
  try {
    const host = await deps.createMemoryHost({
      config: input.config,
      repoRoot: input.repoRoot,
      source: CHAT_MEMORY_SOURCE,
      logger: input.logger,
    });
    return host ?? undefined;
  } catch (error) {
    input.logger.warn("chat", "memory unavailable", { error: errorMessage(error) });
    return undefined;
  }
}

/**
 * Compose everything a chat session shares: the catalog, the tool providers, the
 * plugin lifetime — and the memory host, whose provider sits after the workflow
 * provider and before the MCP ones, so a subagent (which takes these providers)
 * is handed the memory tools too.
 *
 * The host is handed over bare, to the resources and to its provider alike: nothing
 * watches a save any more, and the compaction card a full index used to raise at
 * start-up belongs to the agent's own `compact` tool (US-007).
 *
 * @param input.logger - The chat's own logger; the memory host and its repo reads log through it
 */
async function chatResources(
  input: {
    readonly repoRoot: string;
    readonly config: NaxConfig;
    readonly logger: MemoryLogger;
  },
  deps: ChatCommandDeps,
): Promise<ChatResources> {
  const { repoRoot, config, logger } = input;
  let registry: PluginRegistry;
  try {
    registry = await deps.loadPlugins(
      join(globalConfigDir(), "plugins"),
      join(repoRoot, ".nax", "plugins"),
      config.plugins ?? [],
      repoRoot,
      config.disabledPlugins,
    );
  } catch (error) {
    deps.writeErr(`nax plugins unavailable: ${errorMessage(error)}`);
    registry = new PluginRegistry([]);
  }
  try {
    const catalog = await deps.loadResourceCatalog({
      repoRoot,
      config,
      env: deps.env,
      naxPluginPackages: await naxPluginPackages(registry.getResourceDirs()),
    });
    const memory = await chatMemory({ repoRoot, config, logger }, deps);
    const outputDir = projectOutputDir(getProjectKey(config, repoRoot), config.outputDir);
    const mcp = await deps.createChatMcp({ config, catalog, repoRoot, env: deps.env });
    return {
      catalog,
      toolProviders: [
        createSkillsProvider(async () => catalog),
        deps.createWorkflowProvider({
          repoRoot,
          outputDir,
          // Absent (undefined) when `chat.workflow` is unconfigured: the provider
          // then renders the default instructions.
          workflow: config.chat?.workflow,
        }),
        ...(memory === undefined ? [] : [createMemoryToolProvider(memory)]),
        ...mcp.providers,
      ],
      // Plugin handlers first, then the agent hooks: `ChatHost` appends rule
      // delivery after both, so the "rules after plugins" order is unchanged.
      // The hooks are loaded once here, when the surface starts.
      pluginHandlers: [
        ...registry.getLoopHandlers(),
        ...(await deps.loadAgentHookHandlers({ surface: "chat", repoRoot })),
      ],
      naxPlugins: registry.plugins.map(({ name, provides }) => ({ name, provides })),
      ...(memory === undefined ? {} : { memory }),
      mcp: mcp.state,
      teardown: async () => {
        try {
          await mcp.close();
        } finally {
          await registry.teardownAll();
        }
      },
    };
  } catch (error) {
    await registry.teardownAll();
    throw error;
  }
}

async function discoverModels(config: NaxConfig, deps: ChatCommandDeps): Promise<readonly string[]> {
  const requested = [
    ...new Set([
      ...tierModels(config).map((model) => model.slice(0, model.indexOf("/"))),
      ...(config.agent?.native?.catalogOverrides ?? []).map(({ provider }) => provider),
    ]),
  ];
  let availableProviders: string[] = [];
  try {
    const report = await deps.collectAuthList(requested);
    availableProviders = report.providers.filter(({ available }) => available).map(({ providerId }) => providerId);
  } catch {
    // Auth discovery is optional; explicitly configured models remain usable.
  }
  return chatModelChoices({ config, availableProviders, listCatalogModels: deps.listCatalogModels });
}

/**
 * The logger the whole chat writes through: the run's own when the CLI initialized one, and
 * otherwise a writer for the terminal the chat owns while it starts.
 *
 * `getSafeLogger()` answers with a silent no-op instead of `null` when nothing initialized it,
 * so asking it here would drop every chat warning — the memory host's "memory unavailable"
 * among them. The chat owns stderr during startup, so it is the surface that can report those
 * lines rather than lose them with the session; once the renderer has the terminal the logger
 * writes nothing (US-001), so a late optional ACP failure cannot be drawn over the frame.
 */
function chatLogger(deps: ChatCommandDeps, startup: StartupOwnership): MemoryLogger {
  return createChatLogger({ initialized: getInitializedLogger(), writeErr: deps.writeErr, ownership: startup });
}

async function composeChat(
  options: ChatCommandOptions,
  deps: ChatCommandDeps,
  cwd: string,
  startup: StartupOwnership,
): Promise<void> {
  const naxDir = deps.findProjectDir(cwd);
  const config = options.profile?.length
    ? await deps.loadConfig(naxDir ?? undefined, { profile: options.profile })
    : await deps.loadConfig(naxDir ?? undefined);
  startup.check();
  const repoRoot = naxDir ? dirname(naxDir) : cwd;
  // Read first: a bad value fails the command before anything is composed or drawn.
  const memlogSeconds = parseMemlogInterval(deps.env[MEMLOG_ENV]);
  let models = configuredChatModels({ config });
  const effortLevels = new Map(
    await chatEffortLevels({
      config,
      models: options.model === undefined ? models : [...models, options.model],
      lookupThinkingLevels: deps.lookupThinkingLevels,
    }),
  );
  // A resumed or directly named model may be absent from the picker until auth settles.
  // Its effort limits come from the local catalog and need no provider credentials.
  async function primeEffort(model: string): Promise<void> {
    if (isChatAcpModel(model) || effortLevels.has(withEffort(model, "default"))) return;
    const levels = await chatEffortLevels({ config, models: [model], lookupThinkingLevels: deps.lookupThinkingLevels });
    for (const [base, supported] of levels) effortLevels.set(base, supported);
  }
  startup.check();
  // Auth helpers can take seconds. Publish catalog rows and their effort limits together
  // so the picker never offers a newly discovered model with the wrong controls.
  const mounted = Promise.withResolvers<void>();
  const modelsReady = mounted.promise
    .then(() => discoverModels(config, deps))
    .then(async (choices) => {
      const extra = choices.filter((model) => !models.includes(model));
      if (extra.length === 0) return;
      const levels = await chatEffortLevels({ config, models: extra, lookupThinkingLevels: deps.lookupThinkingLevels });
      for (const [base, supported] of levels) effortLevels.set(base, supported);
      models = choices;
    })
    .catch(() => {
      // The configured choices remain usable if optional catalog metadata fails.
    });
  // Built before the resources: the memory host and its repo reads log through it.
  const logger = chatLogger(deps, startup);
  const resources = await chatResources({ repoRoot, config, logger }, deps);
  const storage = deps.createChatStorage({ pid: process.pid, now: () => new Date(), logger });
  const naxEntry = deps.naxEntry();
  let host: ChatHost;
  let acp: AcpCatalog;
  let chain: InteractionChain | null = null;
  try {
    chain = await interactionChain(config, deps);
    startup.check();
    const sessionsDir = resolveChatSessionsDir(deps.env);
    acp = deps.createAcpCatalog({ env: deps.env, sessionsDir, logger });
    await acp.load();
    startup.check();
    // Built beside the catalog and read before the host exists: the rows `/model` draws on the
    // first frame are the ones the last chat left behind.
    const recentModels = deps.createRecentModelStore({ path: recentModelsPath(sessionsDir), logger });
    const recents = { store: recentModels, initial: await recentModels.load() };
    host = deps.createChatHost({
      get models() {
        return models;
      },
      modelsReady,
      acp,
      effortLevels,
      primeEffort,
      ...(naxEntry === undefined ? {} : { naxEntry }),
      config,
      cwd,
      repoRoot,
      resources,
      storage,
      chain,
      recents,
      now: () => new Date(),
      logger,
    });
  } catch (error) {
    try {
      await resources.teardown();
    } finally {
      await chain?.destroy();
    }
    throw error;
  }
  // Nothing here offers a compaction: the chat's one card for memory is the agent's own
  // `compact` tool, asked in the conversation rather than at start-up (US-007).
  try {
    const starting = startHost(host, options, config);
    // A CTRL-C here must not wait on a session still opening: the race settles on the
    // cancellation, and the host it acquired is closed exactly once by the catch below.
    starting.catch(() => {});
    await Promise.race([starting, startup.interrupted]);
    // The host exists from here on: a cancelled startup closes it through the catch below,
    // exactly once, and never mounts it.
    startup.check();
  } catch (error) {
    try {
      await host.close();
    } catch (closeError) {
      deps.writeErr(errorMessage(closeError));
    }
    throw error;
  }
  acp.warm(cwd);
  const sampler =
    memlogSeconds === undefined
      ? undefined
      : deps.startChatMemorySampler({
          dir: join(projectOutputDir(getProjectKey(config, repoRoot), config.outputDir), MEMLOG_DIR),
          pid: process.pid,
          intervalSeconds: memlogSeconds,
          now: () => new Date(),
        });
  try {
    await runShell(host, deps, cwd, config, startup, mounted.resolve);
  } finally {
    // After runShell: the screen is gone, so the path and any queued failure reach the user.
    if (sampler !== undefined) {
      const warnings = await sampler.stop();
      deps.writeOut(`memory log: ${sampler.logPath}`);
      for (const warning of warnings) deps.writeErr(`[chat] ${warning}`);
    }
  }
}

/** Report why the launch directory could not be trusted, and with which exit code. */
function reportTrustRefusal(error: unknown, deps: ChatCommandDeps, cwd: string): void {
  if (error instanceof NaxError && error.code === "PROJECT_UNTRUSTED") {
    const root = error.context?.root ?? cwd;
    deps.writeErr(`Project not trusted: ${root}`);
    deps.writeErr(typeof error.context?.hint === "string" ? error.context.hint : `run: nax trust add ${root}`);
    deps.setExitCode(2);
    return;
  }
  deps.writeErr(errorMessage(error));
  deps.setExitCode(error instanceof NaxError && error.code === "TRUST_STORE_UNREADABLE" ? 2 : 1);
}

export async function chatCommand(
  options: ChatCommandOptions,
  deps: ChatCommandDeps = _chatCommandDeps,
): Promise<void> {
  if (!deps.stdinIsTTY()) {
    deps.writeErr("nax chat needs an interactive terminal");
    deps.setExitCode(1);
    return;
  }
  if (options.mode !== undefined && options.mode !== "full" && options.mode !== "guarded") {
    deps.writeErr(`unknown mode ${options.mode}; expected full or guarded`);
    deps.setExitCode(1);
    return;
  }
  // CLI bootstrap anchor: trust the launch directory before any repository composition.
  const cwd = resolve(options.dir ?? process.cwd());
  try {
    await deps.ensureTrusted(cwd);
  } catch (error) {
    reportTrustRefusal(error, deps, cwd);
    return;
  }
  // A trusted startup owns the terminal until the renderer takes it over (US-001): the
  // progress line is announced on an interactive stderr and a CTRL-C here ends the startup
  // with 130 instead of hanging or mounting cancelled work.
  const startup = createStartupOwnership(deps);
  startup.announce();
  const chatDeps: ChatCommandDeps = {
    ...deps,
    // A line written while the progress line is showing must not land on top of it.
    writeErr: (message: string): void => {
      startup.clear();
      deps.writeErr(message);
    },
  };
  try {
    await composeChat(options, chatDeps, cwd, startup);
  } catch (error) {
    startup.clear();
    // A cancelled startup is not a failure: its code was set when CTRL-C arrived, and a
    // composition step that rejects afterwards is the unwind, not a reportable setup error.
    if (!startup.cancelled && !isStartupCancelled(error)) {
      chatDeps.writeErr(errorMessage(error));
      deps.setExitCode(1);
    }
  } finally {
    startup.handoff();
  }
}

function collectChatProfile(value: string, previous: string[]): string[] {
  return previous.concat(value);
}

export function registerChatCommand(program: Command, deps: ChatCommandDeps = _chatCommandDeps): void {
  program
    .command("chat", { isDefault: true })
    .description("Open an interactive native chat session")
    .option("--resume [id]", "Resume a stored session (latest when no id is given)")
    .option("--mode <full|guarded>", "Chat permission mode (default: guarded for new sessions)")
    .option("--model <id>", "Provider/model id")
    .option("--profile <name>", "Profile(s) to overlay (repeatable)", collectChatProfile, [])
    .option("-d, --dir <path>", "Working directory")
    .action(async (options: ChatCommandOptions) => {
      await chatCommand(options, deps);
      // Leave explicitly. Teardown is complete and the summary is printed, but a handle
      // that outlives it (seen on Ubuntu) would keep the process alive behind a closed
      // screen until a second ctrl-c. Exiting also runs srt's exit-time mount cleanup.
      deps.exit();
    });
}
