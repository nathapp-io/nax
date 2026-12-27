/**
 * nativeBackend's options (S4 spec 5.2): the native half of the facade's
 * createAgentSession options, validated here rather than by the facade. zod
 * checks the shape; the caller's own object is kept as `raw` (zod returns
 * copies, which would break identity for handlers the caller owns).
 */
import { z } from "zod";
import type { BashApprovalMode } from "#src/config/bash-approval";
import { type NativeGatewayOptions, NativeGatewaySchema } from "#src/config/schemas-gateway";
import { SandboxConfigSchema } from "#src/config/schemas-sandbox";
import type { NativeCatalogOverrides } from "#src/native/client";
import type { CredentialSource } from "#src/native/credentials/session-source";
import { parseNativeModel } from "#src/native/models";
import { compactionSettingsSchema } from "#src/native/session/compaction-settings";
import { isInstructionFileName } from "#src/native/session/instruction-file-name";
import type { LoopHandlerSet } from "#src/native/session/loop-events/types";
import type { ToolProvider } from "#src/tools/provider-types";
import { AgentSessionError } from "./agent-session-errors.ts";
import type { AgentSessionHostPorts, AgentSessionProfile } from "./agent-session-types.ts";

export interface NativeBackendOptions {
  readonly model: string;
  /** Static or discovered tool providers attached to this session's profile and stage. */
  readonly toolProviders?: readonly ToolProvider[];
  /** Repository instruction basename; defaults to AGENTS.md. */
  readonly instructionFileName?: string;
  readonly credentials?: CredentialSource;
  readonly catalogOverrides?: NativeCatalogOverrides;
  /** Routes the requests of routed providers through a gateway. */
  readonly gateway?: NativeGatewayOptions;
  readonly loopHandlers?: LoopHandlerSet;
  /** Copied into every turn's loop-handler context as `role` (for example "tui"). */
  readonly loopHandlerRole?: string;
  readonly hostPorts?: AgentSessionHostPorts;
  readonly bashApproval?: BashApprovalMode;
  /** Additional variables supplied to Bash commands in this session. */
  readonly commandEnv?: Readonly<Record<string, string>>;
  /** Host environment names removed from Bash commands in this session. */
  readonly stripEnvVars?: readonly string[];
  /** Ask before a per-call sandbox escape, including under raw; requires allowUnsandboxedCommands. */
  readonly askOnUnsandboxed?: boolean;
  /** Gate Bash when the sandbox is disabled or unavailable at session open. */
  readonly askWhenSandboxDown?: boolean;
  /** Keep provider-designated mutating tool asks outside the ask profile too. */
  readonly askDiscoveredTools?: boolean;
  /** Rule overlays appended to the profile's own permission rules. */
  readonly askRules?: readonly string[];
  readonly denyRules?: readonly string[];
  /** Partial sandbox input, validated here and default-filled at posture resolution. */
  readonly sandbox?: z.input<typeof SandboxConfigSchema>;
  readonly allowUnsandboxed?: boolean;
  /**
   * Keep the session's temp folder (`TMPDIR`) until the process exits instead of removing it on close. For a host
   * that closes and reopens a session, or whose background commands outlive it.
   */
  readonly keepTmpUntilExit?: boolean;
  /** Narrow the declared tools to these names (built-in names, `<provider>__<tool>`, or `<provider>__*`); scratchpad tools are always kept. */
  readonly allowedTools?: readonly string[];
  /**
   * US-001: offer the Bash/Exec tools' `unsandboxed` argument, so a model can ask
   * for one command to run outside the OS sandbox. Refused by the tool-less
   * profiles, which have no shell to unwrap.
   */
  readonly allowUnsandboxedCommands?: boolean;
  /** Keep a resumed or continued conversation when the model differs (ACP server model switch, S5-3). */
  readonly carryHistoryAcrossModels?: boolean;
  /** Advertise the built-in `nax-todo__todo` tool (not for profile "none"); absent or false means no todo tool. */
  readonly todo?: boolean;
  /**
   * Context compaction for the session's history. On by default: a history that
   * crosses `compactAtPercent` of the model's window is summarised (one billed
   * model call) and a context overflow is compacted and retried once. Percentages
   * are of the window; `keepRecentPercent` must sit at least 20 points below
   * `compactAtPercent`. `{ enabled: false }` turns it off.
   * `compactAtTokens` is an optional absolute trigger that wins when it is
   * below the percentage (0 = off); see compactionThreshold.
   */
  readonly compaction?: {
    readonly enabled?: boolean;
    readonly compactAtPercent?: number;
    readonly keepRecentPercent?: number;
    readonly compactAtTokens?: number;
  };
}

export interface ResolvedNativeOptions {
  /** The caller's object, unchanged. */
  readonly raw: NativeBackendOptions;
  readonly provider: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasMethods(names: readonly string[]): (value: unknown) => boolean {
  return (value) => isRecord(value) && names.every((name) => typeof value[name] === "function");
}

const isStringArray = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const OptionsSchema = z.strictObject({
  model: z.string().min(1),
  toolProviders: z
    .custom(
      (value) =>
        Array.isArray(value) &&
        value.every(
          (provider) =>
            isRecord(provider) &&
            typeof provider.id === "string" &&
            (provider.kind === "static" || provider.kind === "discovered") &&
            isStringArray(provider.stages) &&
            typeof provider.tools === "function",
        ),
      "must be an array of tool providers with id, kind, stages and tools()",
    )
    .optional(),
  instructionFileName: z
    .string()
    .refine(
      isInstructionFileName,
      "must be a nonhidden Markdown basename without path separators, colon or control characters",
    )
    .optional(),
  credentials: z
    .custom(
      (value) => isRecord(value) && (value.kind === "memory" || value.kind === "exec"),
      "must be a memory or exec source",
    )
    .optional(),
  catalogOverrides: z.array(z.custom(isRecord, "must be a catalog override object")).optional(),
  gateway: NativeGatewaySchema.optional(),
  loopHandlers: z.array(z.custom(isRecord, "must be a loop handler entry")).optional(),
  loopHandlerRole: z.string().min(1).optional(),
  hostPorts: z
    .strictObject({
      protectedPaths: z
        .custom(
          (value) =>
            isRecord(value) && isStringArray(value.gitExcludePathspecs) && isStringArray(value.gitIgnorePatterns),
          "must be a protected-paths policy with gitExcludePathspecs and gitIgnorePatterns string arrays",
        )
        .optional(),
      commandShadow: z
        .custom(hasMethods(["observe", "settle", "drain"]), "must implement observe, settle and drain")
        .optional(),
      backgroundCommands: z
        .custom(hasMethods(["adopt", "foreground"]), "must implement adopt and foreground")
        .optional(),
      commandInterceptor: z.custom(hasMethods(["intercept"]), "must implement intercept").optional(),
      webExposure: z.custom(hasMethods(["assess"]), "must implement assess").optional(),
      unavailableToolReason: z.custom((value) => typeof value === "function", "must be a function").optional(),
    })
    .optional(),
  bashApproval: z.enum(["raw", "gated", "escalate"]).optional(),
  commandEnv: z
    .custom<Record<string, unknown>>(isRecord, "must be a record of string values")
    .superRefine((value, ctx) => {
      for (const [name, item] of Object.entries(value)) {
        if (typeof item !== "string") {
          ctx.addIssue({ code: "custom", path: [name], message: "must be a string" });
        }
      }
    })
    .optional(),
  stripEnvVars: z.custom(isStringArray, "must be an array of environment variable names").optional(),
  askOnUnsandboxed: z.boolean().optional(),
  askWhenSandboxDown: z.boolean().optional(),
  askDiscoveredTools: z.boolean().optional(),
  askRules: z.array(z.string().min(1)).optional(),
  denyRules: z.array(z.string().min(1)).optional(),
  sandbox: SandboxConfigSchema.optional(),
  allowUnsandboxed: z.boolean().optional(),
  keepTmpUntilExit: z.boolean().optional(),
  allowedTools: z.array(z.string().min(1)).optional(),
  allowUnsandboxedCommands: z.boolean().optional(),
  carryHistoryAcrossModels: z.boolean().optional(),
  todo: z.boolean().optional(),
  compaction: compactionSettingsSchema.optional(),
});

function invalid(message: string, context: Record<string, unknown> = {}): AgentSessionError {
  return new AgentSessionError(`Invalid agent session options: ${message}`, "AGENT_SESSION_INVALID_OPTIONS", context);
}

function checkShape(input: unknown): NativeBackendOptions {
  if (isRecord(input) && isRecord(input.hostPorts) && "runDeclaredCommand" in input.hostPorts) {
    throw invalid("hostPorts.runDeclaredCommand is deferred to a later release", {
      path: "backend.hostPorts.runDeclaredCommand",
    });
  }
  const parsed = OptionsSchema.safeParse(input);
  if (parsed.success) return input as NativeBackendOptions;
  const issue = parsed.error.issues[0];
  const path = issue === undefined || issue.path.length === 0 ? "backend" : `backend.${issue.path.join(".")}`;
  throw invalid(`${path}: ${issue?.message ?? "invalid"}`, { path });
}

function providerOf(model: string): string {
  try {
    return parseNativeModel(model).provider;
  } catch {
    throw invalid(`model: "${model}" is not "provider/model[effort]"`, { path: "backend.model" });
  }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_COMMAND_ENV = new Set(["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "NODE_OPTIONS"]);

export function parseNativeBackendOptions(input: unknown): ResolvedNativeOptions {
  const options = checkShape(input);
  for (const name of Object.keys(options.commandEnv ?? {})) {
    if (!ENV_NAME.test(name))
      throw invalid(`commandEnv has invalid environment variable name ${name}`, { path: "backend.commandEnv", name });
    if (RESERVED_COMMAND_ENV.has(name) || name.startsWith("NAX_")) {
      throw invalid(`commandEnv cannot set reserved environment variable ${name}`, {
        path: "backend.commandEnv",
        name,
      });
    }
    if (options.stripEnvVars?.includes(name))
      throw invalid(`commandEnv variable ${name} also appears in stripEnvVars`, { path: "backend.commandEnv", name });
    if (options.sandbox?.credentials?.maskedEnv?.some((entry) => entry.name === name)) {
      throw invalid(`commandEnv variable ${name} conflicts with sandbox.credentials.maskedEnv`, {
        path: "backend.commandEnv",
        name,
      });
    }
  }
  for (const name of options.stripEnvVars ?? []) {
    if (!ENV_NAME.test(name))
      throw invalid(`stripEnvVars has invalid environment variable name ${name}`, {
        path: `backend.stripEnvVars.${name}`,
        name,
      });
  }
  return { raw: options, provider: providerOf(options.model) };
}

/** The profile's resolved knobs: the validator's answer, consumed as data. */
export interface ResolvedProfileRules {
  readonly bashApproval: BashApprovalMode;
  readonly allowUnsandboxed: boolean;
  readonly allowUnsandboxedCommands: boolean;
}

export function nativeProfileRules(profile: AgentSessionProfile, raw: NativeBackendOptions): ResolvedProfileRules {
  const tools = profile === "full" || profile === "ask" || profile === "review";
  if (!tools && raw.bashApproval !== undefined) {
    throw invalid('bashApproval applies to profiles "ask", "full" and "review" only', { path: "backend.bashApproval" });
  }
  if (!tools && raw.allowUnsandboxed !== undefined) {
    throw invalid('allowUnsandboxed applies to profiles "ask", "full" and "review" only', {
      path: "backend.allowUnsandboxed",
    });
  }
  if (!tools && raw.commandEnv !== undefined) {
    throw invalid('commandEnv applies to profiles "ask", "full" and "review" only', { path: "backend.commandEnv" });
  }
  if (!tools && raw.stripEnvVars !== undefined) {
    throw invalid('stripEnvVars applies to profiles "ask", "full" and "review" only', { path: "backend.stripEnvVars" });
  }
  if (!tools && raw.allowUnsandboxedCommands !== undefined) {
    throw invalid('allowUnsandboxedCommands applies to profiles "ask", "full" and "review" only', {
      path: "backend.allowUnsandboxedCommands",
    });
  }
  const bashApproval = raw.bashApproval ?? "gated";
  if (profile === "ask" && bashApproval !== "gated") {
    throw invalid('profile "ask" requires bashApproval "gated" (other modes run Bash without asking)', {
      path: "backend.bashApproval",
    });
  }
  // Raw never asks, so an unsandboxed fallback under it is the person's own standing
  // decision; escalate has no one to fall back to. Gated and raw are the two that may.
  const fallbackAllowed = bashApproval === "gated" || bashApproval === "raw";
  if (raw.allowUnsandboxed === true && !fallbackAllowed) {
    throw invalid('allowUnsandboxed requires bashApproval "gated" or "raw"', { path: "backend.allowUnsandboxed" });
  }
  return {
    bashApproval,
    allowUnsandboxed: raw.allowUnsandboxed === true,
    allowUnsandboxedCommands: raw.allowUnsandboxedCommands === true,
  };
}
