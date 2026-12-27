/**
 * The native backend (S4 spec 5.2): the S3 facade's native half behind the
 * SessionBackend seam. Sandbox floor, profile tools, the interaction handler
 * with built-in and embedder tools, the NativeSessionAdapter, loop handlers
 * and the resume model check.
 */
import { backgroundToolOptions } from "#src/coding-tools/coding-tool-extras";
import { getLogger } from "#src/infra/agent-logger";
import { errorMessage } from "#src/infra/errors";
import { DEFAULT_SPIN_BREAKER_SETTINGS } from "#src/infra/spin-breaker/index";
import { NATIVE_AGENT } from "#src/native/models";
import { resolveCompaction } from "#src/native/session/compaction-settings";
import { transcriptModelIdentity } from "#src/native/session/transcript-identity";
import type { TranscriptDoc } from "#src/native/session/transcript-types";
import type { TurnRetryConfig } from "#src/native/session/turn-retry";
import { NativeSessionAdapter } from "#src/native/session-adapter";
import { type ResolvedProviderTools, resolveProviderTools } from "#src/tools/provider-advertise";
import { createTodoProvider } from "#src/tools/todo-provider";
import { createTodoStalenessTracker, type TodoStalenessTracker } from "#src/tools/todo-staleness";
import { AgentSessionError } from "./agent-session-errors.ts";
import type { TurnTimeoutSeconds } from "./agent-session-types.ts";
import {
  type NativeBackendOptions,
  nativeProfileRules,
  parseNativeBackendOptions,
  type ResolvedNativeOptions,
} from "./native-backend-options.ts";
import { effectiveBashApproval, nativePostureRules } from "./native-posture-rules.ts";
import { createSessionAskLink, createSessionAskResolver } from "./session-ask-link.ts";
import type { BackendOpenContext, OpenedBackend, SessionBackend } from "./session-backend.ts";
import { createSessionInteractionHandler, embedderToolDescriptor } from "./session-interaction.ts";
import { holdSessionTmp, releaseSessionTmp, type SessionTmp, sessionTmpFor } from "./session-tmp-folder.ts";
import {
  buildSessionToolSupport,
  defaultProtectedPaths,
  profileRunsCommands,
  providerAdmits,
  resolveSessionLauncher,
  SESSION_STAGE,
} from "./session-tool-support.ts";
import { todoListFromHistory } from "./todo-list.ts";

export const NATIVE_BACKEND_KIND = "native";

/** nax's agent.native.transportRetry default (S3 spec 5.3). */
const SESSION_TRANSPORT_RETRY: TurnRetryConfig = {
  maxAttempts: 3,
  baseDelayMs: 2000,
};

/**
 * The native open's turn budget. `"none"` opens with no turn deadline (#2962): `timeoutSeconds`
 * is required by the type and only labels the turn's events then, and `noTurnDeadline` is what
 * the native session reads.
 */
function nativeTurnTimeout(seconds: TurnTimeoutSeconds): {
  readonly timeoutSeconds: number;
  readonly noTurnDeadline?: true;
} {
  return seconds === "none" ? { timeoutSeconds: 0, noTurnDeadline: true } : { timeoutSeconds: seconds };
}

function createAdapter(raw: NativeBackendOptions): NativeSessionAdapter {
  const overrides = raw.catalogOverrides ?? [];
  const owns = overrides.length > 0 || raw.credentials !== undefined;
  return new NativeSessionAdapter(overrides, {
    ...(raw.credentials !== undefined ? { credentials: raw.credentials } : {}),
    ...(owns ? { ownClient: true } : {}),
    ...(raw.gateway !== undefined ? { gateway: raw.gateway } : {}),
  });
}

/**
 * US-003: the handler's cancel-grace deps — qualified tool name -> its declared
 * grace, for every provider tool that declares one, and no key at all when
 * none does. A tool absent from the map is abandoned the moment the turn
 * aborts, which is the behaviour every non-grace tool keeps.
 */
function cancelGraceDeps(providerTools: ResolvedProviderTools | undefined): {
  readonly cancelGraceByTool?: ReadonlyMap<string, number>;
} {
  const graces = new Map<string, number>();
  for (const tool of providerTools?.tools ?? []) {
    if (tool.cancelGraceMs !== undefined) graces.set(tool.name, tool.cancelGraceMs);
  }
  return graces.size > 0 ? { cancelGraceByTool: graces } : {};
}

function checkResumeModel(doc: TranscriptDoc, sessionId: string, model: string): void {
  const resuming = transcriptModelIdentity(model);
  if (doc.model !== undefined && doc.model !== resuming) {
    throw new AgentSessionError(
      `Session "${sessionId}" was written by model "${doc.model}"; resume it with that model, not "${resuming}"`,
      "AGENT_SESSION_MODEL_MISMATCH",
      { sessionId },
    );
  }
}

/**
 * US-003: the caller's validated command environment options, in the shape
 * `buildSessionToolSupport` takes — no key at all for an option the caller
 * left out. A helper rather than two spreads inline because `openNative` sits
 * at its complexity limit.
 */
function commandEnvOptions(raw: NativeBackendOptions): {
  readonly commandEnv?: Readonly<Record<string, string>>;
  readonly stripEnvVars?: readonly string[];
} {
  return {
    ...(raw.commandEnv !== undefined ? { commandEnv: raw.commandEnv } : {}),
    ...(raw.stripEnvVars !== undefined ? { stripEnvVars: raw.stripEnvVars } : {}),
  };
}

async function resolveSessionProviders(
  raw: NativeBackendOptions,
  ctx: BackendOpenContext,
  tracker: TodoStalenessTracker | undefined,
): Promise<ResolvedProviderTools | undefined> {
  if (ctx.profile === "none" || (raw.toolProviders === undefined && raw.todo !== true)) return undefined;
  const emit: BackendOpenContext["emit"] =
    tracker === undefined
      ? ctx.emit
      : (body) => {
          tracker.observe(body);
          ctx.emit?.(body);
        };
  return resolveProviderTools(
    [...(raw.todo === true ? [createTodoProvider(emit)] : []), ...(raw.toolProviders ?? [])],
    SESSION_STAGE,
    ctx.workdir,
    raw.allowedTools !== undefined ? { admits: providerAdmits(raw.allowedTools) } : undefined,
  );
}

async function openNative(
  resolved: ResolvedNativeOptions,
  ctx: BackendOpenContext,
  tmp?: SessionTmp,
): Promise<OpenedBackend> {
  const raw = resolved.raw;
  if (ctx.resume !== undefined && raw.carryHistoryAcrossModels !== true)
    checkResumeModel(ctx.resume.doc, ctx.sessionId, raw.model);
  const {
    bashApproval: profileMode,
    allowUnsandboxed,
    allowUnsandboxedCommands,
  } = nativeProfileRules(ctx.profile, raw);
  const posture = nativePostureRules(ctx.profile, raw);
  const protectedPaths = {
    ...defaultProtectedPaths(raw.credentials !== undefined),
    ...raw.hostPorts?.protectedPaths,
  };
  const { launcher, sandbox } = await resolveSessionLauncher({
    profile: ctx.profile,
    root: ctx.workdir,
    protectedPaths,
    bashApproval: profileMode,
    allowUnsandboxed,
    config: posture.sandbox,
    webExposure: raw.hostPorts?.webExposure,
    tmp,
  });
  const bashApproval = effectiveBashApproval(profileMode, posture.askWhenSandboxDown, sandbox.kind);
  const tentative = raw.todo === true && ctx.profile !== "none";
  const seeded = tentative
    ? createTodoStalenessTracker(todoListFromHistory(ctx.resume?.doc.messages ?? []))
    : undefined;
  const providerTools = await resolveSessionProviders(raw, ctx, seeded);
  // The notice would point at a tool the model cannot call when allowedTools filtered it out.
  const tracker = providerTools?.tools.some((tool) => tool.name === "nax-todo__todo") ? seeded : undefined;
  for (const failure of providerTools?.failures ?? []) {
    getLogger().warn("session", "Tool provider skipped", { sessionId: ctx.sessionId, ...failure });
  }
  for (const tool of ctx.tools) {
    if (providerTools?.providerIdByTool.has(tool.name)) {
      throw new AgentSessionError(
        `Embedder tool "${tool.name}" conflicts with a provider tool`,
        "AGENT_SESSION_TOOL_NAME_RESERVED",
        { tool: tool.name },
      );
    }
  }
  let callId: string | undefined;
  const { support, grants } = buildSessionToolSupport({
    profile: ctx.profile,
    root: ctx.workdir,
    sessionName: ctx.sessionId,
    ...(providerTools !== undefined ? { providerTools } : {}),
    ...(raw.allowedTools !== undefined ? { allowedTools: raw.allowedTools } : {}),
    protectedPaths,
    bashApproval,
    launcher,
    // US-005 (B2): the session's config, so its masked names stay stripped even
    // when no launcher carries the masking plan.
    sandboxConfig: posture.sandbox,
    // US-003: the caller's validated command environment and strip list reach
    // the session's Bash tool — the only tool through which it runs a command.
    ...commandEnvOptions(raw),
    askResolver: createSessionAskResolver(createSessionAskLink({ port: ctx.asks, currentCallId: () => callId })),
    interceptor: raw.hostPorts?.commandInterceptor,
    askRules: posture.askRules,
    denyRules: posture.denyRules,
    askOnUnsandboxed: posture.askOnUnsandboxed,
    askDiscoveredTools: posture.askDiscoveredTools,
    commandShadow: raw.hostPorts?.commandShadow,
    // US-012: the session's own web-exposure guard, so a flagged call reaches
    // THIS session's ask port rather than a subagent's or nobody's.
    webExposure: raw.hostPorts?.webExposure,
    ...backgroundToolOptions(raw.hostPorts),
    // US-003: the profile's validated opt-in, so an interactive "full" session
    // can offer Bash's per-call escape without turning the sandbox off.
    ...(allowUnsandboxedCommands ? { unsandboxedCommands: true } : {}),
  });
  const interactionHandler = createSessionInteractionHandler({
    sessionId: ctx.sessionId,
    runtime: support.runtime,
    unavailableTools: new Set(
      (support.declaredTools ?? []).filter((name) => !support.tools.some((tool) => tool.name === name)),
    ),
    unavailableToolReason: raw.hostPorts?.unavailableToolReason,
    embedderTools: new Map(ctx.tools.map((tool) => [tool.name, tool])),
    asks: ctx.asks,
    turnSignal: ctx.turnSignal,
    ...cancelGraceDeps(providerTools),
    setCurrentCallId: (id) => {
      callId = id;
    },
  });
  const adapter = createAdapter(raw);
  const handle = await adapter.openSession(ctx.sessionId, {
    agentName: NATIVE_AGENT,
    workdir: ctx.workdir,
    instructionProtectedPaths: protectedPaths,
    instructionFileName: raw.instructionFileName,
    ...(support.providerInstructions !== undefined ? { providerInstructions: support.providerInstructions } : {}),
    resolvedPermissions: { mode: "default", toolGrants: grants, bashApproval },
    modelDef: { provider: resolved.provider, model: raw.model },
    ...nativeTurnTimeout(ctx.turnTimeoutSeconds),
    transcriptStore: ctx.transcriptStore,
    retainOnClose: true,
    resume: ctx.resume !== undefined,
    spinBreaker: DEFAULT_SPIN_BREAKER_SETTINGS,
    transportRetry: SESSION_TRANSPORT_RETRY,
    compaction: resolveCompaction(raw.compaction),
    ...(raw.carryHistoryAcrossModels === true ? { carryHistoryAcrossModels: true } : {}),
    ...(ctx.instructions !== undefined && ctx.instructions !== "" ? { systemPrompt: ctx.instructions } : {}),
  });
  const codingTools = [...support.tools, ...ctx.tools.map(embedderToolDescriptor)];
  const loopHandlerContext = {
    sessionName: ctx.sessionId,
    workdir: ctx.workdir,
    model: raw.model,
    provider: resolved.provider,
    ...(raw.loopHandlerRole !== undefined ? { role: raw.loopHandlerRole } : {}),
  };
  return {
    adapter,
    handle,
    acceptsImages: () => adapter.imageInput(handle),
    runCommand: async ({ command, callId, signal }) => {
      try {
        const response = await interactionHandler.onInteraction({
          kind: "coding-tool",
          name: "Bash",
          input: { command },
          toolCallId: callId,
          signal,
        });
        if (response === null) return { content: "Bash is not available in this session", isError: true };
        return { content: response.answer, isError: response.denied !== undefined };
      } catch (error) {
        return { content: errorMessage(error), isError: true };
      }
    },
    info: { kind: NATIVE_BACKEND_KIND, capabilities: {}, sandbox },
    // US-001: nax owns the conversation here, so a turn can take a steer at its
    // next round boundary. The ACP backend declares nothing — its protocol has
    // no mid-turn user input.
    steerable: true,
    // US-002: the history is nax's own transcript, so it can be compacted without
    // a turn. The ACP backend implements neither this nor `steerable`: the agent
    // on the other side of the protocol owns the conversation.
    compact: (request) => adapter.compactHistory(handle, request),
    turnOpts: () => ({
      interactionHandler,
      codingTools,
      loopHandlerContext,
      ...(tracker !== undefined
        ? { loopHandlers: [...(raw.loopHandlers ?? []), tracker.entry] }
        : raw.loopHandlers !== undefined
          ? { loopHandlers: raw.loopHandlers }
          : {}),
    }),
    // Native owns no per-session resource beyond the adapter, which
    // closeSession (the facade's step before this) already releases. US-001:
    // what is left is the tool work this session already admitted, so close
    // drains it — within MAX_CANCEL_GRACE_MS — instead of resolving early and
    // letting a write or an edit land after the session closed.
    close: () => interactionHandler.close(),
  };
}

/** nax#3262: the opened backend holds the session's temp folder, and gives it up on close or a failed open. */
async function openWithTmp(resolved: ResolvedNativeOptions, ctx: BackendOpenContext): Promise<OpenedBackend> {
  if (!profileRunsCommands(ctx.profile)) return openNative(resolved, ctx);
  const tmp = sessionTmpFor(ctx.sessionId);
  const release = () => releaseSessionTmp(tmp, resolved.raw.keepTmpUntilExit === true);
  holdSessionTmp(tmp);
  try {
    const opened = await openNative(resolved, ctx, tmp);
    return {
      ...opened,
      close: async () => {
        try {
          await opened.close();
        } finally {
          await release();
        }
      },
    };
  } catch (err) {
    await release();
    throw err;
  }
}

export function nativeBackend(options: NativeBackendOptions): SessionBackend {
  const resolved = parseNativeBackendOptions(options);
  return {
    kind: NATIVE_BACKEND_KIND,
    open: (ctx) => openWithTmp(resolved, ctx),
  };
}
