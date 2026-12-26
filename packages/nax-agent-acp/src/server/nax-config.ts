/**
 * The subset of nax's global `config.json` the ACP server reads (S5 spec §6.2,
 * master plan M-3). It is a local reader, not nax's config loader: nax-agent-acp
 * does not depend on nax. Any problem falls back to the defaults with one
 * warning; the server still starts.
 */
import { join } from "node:path";
import {
  type CredentialAuthConfig,
  type CredentialsConfig,
  type NativeBackendOptions,
  type NativeGatewayOptions,
  NativeGatewaySchema,
  nativeBackend,
  SESSION_META_MODES,
} from "@nathapp/nax-agent";
import { z } from "zod";

export type ReadTextFile = (path: string, encoding: "utf8") => Promise<string>;

export type BashApproval = "gated" | "escalate" | "raw";

export const TIERS = ["fast", "balanced", "powerful"] as const;

export interface TierModel {
  readonly tier: (typeof TIERS)[number];
  readonly model: string;
  readonly contextWindow?: number;
}

export interface AgentServerSection {
  readonly defaultMode?: ServerMode;
  readonly bashApproval?: BashApproval;
  readonly sessionsDir?: string;
  readonly mcpConnectTimeoutSeconds?: number;
}

/** `execution.compaction` as nax-agent's native backend takes it; nax-agent validates and applies the defaults. */
export type CompactionSettings = NonNullable<NativeBackendOptions["compaction"]>;

export interface NaxConfigSubset {
  readonly tiers: readonly TierModel[];
  readonly catalogOverrides: readonly Readonly<Record<string, unknown>>[];
  readonly auth: CredentialAuthConfig;
  readonly agentServer: AgentServerSection;
  /** The raw `execution.compaction` object; absent when the file sets none. */
  readonly compaction?: CompactionSettings;
  /** `agent.native.gateway`, validated; config.local.json applied over config.json. */
  readonly gateway?: NativeGatewayOptions;
}

export interface LoadedNaxConfig {
  readonly config: NaxConfigSubset;
  readonly warning?: string;
  /** Set when a gateway is named and the reader cannot honour it: the server must not start. */
  readonly refusal?: string;
}

export const MODES = SESSION_META_MODES;
/** The profiles an ACP server session may run; `review` is a client-side profile (nax#2500). */
export type ServerMode = (typeof MODES)[number];
export const BASH_APPROVALS = ["gated", "escalate", "raw"] as const;

const ModelEntrySchema = z.union([
  z.string().min(1),
  z.object({ model: z.string().min(1), contextWindow: z.number().int().positive().optional() }),
]);

/** nax's AuthConfigSchema (packages/nax/src/config/schemas-auth.ts), same defaults. */
const AuthSchema = z
  .object({
    source: z.enum(["file", "exec"]).default("file"),
    exec: z
      .object({
        command: z.array(z.string().min(1)).min(1),
        timeoutMs: z.number().int().min(1000).max(60000).default(10000),
      })
      .optional(),
    onChange: z.enum(["warn", "refuse"]).default("warn"),
  })
  .superRefine((auth, ctx) => {
    if (auth.source === "exec" && auth.exec === undefined) {
      ctx.addIssue({ code: "custom", path: ["exec"], message: 'exec is required when auth.source is "exec"' });
    }
  });

const SubsetSchema = z.object({
  models: z.object({ native: z.record(z.string(), z.unknown()).optional() }).optional(),
  agent: z
    .object({
      native: z
        .object({
          catalogOverrides: z.array(z.record(z.string(), z.unknown())).optional(),
          gateway: z.unknown().optional(),
        })
        .optional(),
    })
    .optional(),
  auth: AuthSchema.optional(),
  // nax owns the rest of `execution`; only compaction is read, and only when it is there.
  execution: z.unknown().optional(),
  agentServer: z
    .object({
      defaultMode: z.enum(MODES).optional(),
      bashApproval: z.enum(BASH_APPROVALS).optional(),
      sessionsDir: z.string().min(1).optional(),
      mcpConnectTimeoutSeconds: z.number().int().min(1).max(300).optional(),
    })
    .optional(),
});

const DEFAULT_AUTH: CredentialAuthConfig = { source: "file", onChange: "warn" };

export const EMPTY_NAX_CONFIG: NaxConfigSubset = {
  tiers: [],
  catalogOverrides: [],
  auth: DEFAULT_AUTH,
  agentServer: {},
};

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function tiersFrom(native: Readonly<Record<string, unknown>> | undefined): { tiers: TierModel[]; issue?: string } {
  const tiers: TierModel[] = [];
  for (const tier of TIERS) {
    const raw = native?.[tier];
    if (raw === undefined) continue;
    const entry = ModelEntrySchema.safeParse(raw);
    if (!entry.success) return { tiers: [], issue: `models.native.${tier}: ${entry.error.issues[0]?.message}` };
    const value = entry.data;
    tiers.push(
      typeof value === "string"
        ? { tier, model: value }
        : {
            tier,
            model: value.model,
            ...(value.contextWindow !== undefined ? { contextWindow: value.contextWindow } : {}),
          },
    );
  }
  return { tiers };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PROBE_MODEL = "openai/compaction-probe";
const OPTIONS_PREFIX = /^Invalid agent session options: backend\./;

/**
 * The server does not know the compaction rules: nax-agent owns the schema (it
 * is not importable from here). nativeBackend validates its options when it is
 * built and does no I/O, so building one is the check. That is safe because
 * construction is validation-only: it resolves no credentials and loads no
 * catalog, and the probe model need not exist. nax-agent's native-backend test
 * "construction is validation-only" guards this. The error text is the schema's
 * own message, which never echoes the offending value.
 */
function compactionFrom(execution: unknown): { compaction?: CompactionSettings; issue?: string } {
  if (!isPlainRecord(execution) || execution.compaction === undefined) return {};
  const raw = execution.compaction;
  if (!isPlainRecord(raw)) return { issue: "execution.compaction: expected an object" };
  const compaction: CompactionSettings = raw;
  try {
    nativeBackend({ model: PROBE_MODEL, compaction });
  } catch (error) {
    return { issue: message(error).replace(OPTIONS_PREFIX, "execution.") };
  }
  return { compaction };
}

function authFrom(auth: z.infer<typeof AuthSchema> | undefined): CredentialAuthConfig {
  if (auth === undefined) return DEFAULT_AUTH;
  return {
    source: auth.source,
    onChange: auth.onChange,
    ...(auth.exec !== undefined ? { exec: { command: auth.exec.command, timeoutMs: auth.exec.timeoutMs } } : {}),
  };
}

function fallback(path: string, reason: string): LoadedNaxConfig {
  return {
    config: EMPTY_NAX_CONFIG,
    warning: `ignoring ${path}: ${reason}; using built-in defaults (model tiers, auth and agentServer from this file are ignored too)`,
  };
}

type ReadOutcome =
  | { readonly kind: "absent" }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "json"; readonly json: unknown };

async function readJson(path: string, readFile: ReadTextFile): Promise<ReadOutcome> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { kind: "absent" };
    return { kind: "failed", reason: message(error) };
  }
  try {
    return { kind: "json", json: JSON.parse(text) };
  } catch {
    // Not the parser's message: on Node it quotes the offending text, which may hold a key.
    return { kind: "failed", reason: "invalid JSON" };
  }
}

function rawGatewayOf(json: unknown): unknown {
  if (!isPlainRecord(json) || !isPlainRecord(json.agent) || !isPlainRecord(json.agent.native)) return undefined;
  return json.agent.native.gateway;
}

/** Key by key; a value from the local file (an array included) replaces the shared one. */
function mergeGateway(shared: unknown, local: unknown): unknown {
  if (local === undefined) return shared;
  if (isPlainRecord(shared) && isPlainRecord(local)) return { ...shared, ...local };
  return local;
}

function gatewayFrom(raw: unknown): { gateway?: NativeGatewayOptions; issue?: string } {
  if (raw === undefined) return {};
  const parsed = NativeGatewaySchema.safeParse(raw);
  if (parsed.success) return { gateway: parsed.data };
  const issue = parsed.error.issues[0];
  const where = ["agent", "native", "gateway", ...(issue?.path ?? []).map(String)].join(".");
  return { issue: `${where}: ${issue?.message}` };
}

export async function loadNaxConfig(configDir: string, readFile: ReadTextFile): Promise<LoadedNaxConfig> {
  const path = join(configDir, "config.json");
  const localPath = join(configDir, "config.local.json");
  const [main, local] = await Promise.all([readJson(path, readFile), readJson(localPath, readFile)]);
  const localJson = local.kind === "json" ? local.json : undefined;
  const sharedRaw = main.kind === "json" ? rawGatewayOf(main.json) : undefined;
  const localRaw = rawGatewayOf(localJson);
  const named = sharedRaw !== undefined || localRaw !== undefined;
  const stop = (reason: string, file: string): LoadedNaxConfig => {
    const base = fallback(file, reason);
    return named
      ? { ...base, refusal: `refusing to start: ${file}: ${reason}; agent.native.gateway would be ignored` }
      : base;
  };
  if (main.kind === "failed") return stop(main.reason, path);
  if (local.kind === "failed" && sharedRaw !== undefined) return stop(local.reason, localPath);
  if (main.kind === "absent" && localRaw === undefined) return { config: EMPTY_NAX_CONFIG };
  const json = main.kind === "json" ? main.json : {};
  const parsed = SubsetSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return stop(`${issue?.path.join(".")}: ${issue?.message}`, path);
  }
  const { tiers, issue } = tiersFrom(parsed.data.models?.native);
  if (issue !== undefined) return stop(issue, path);
  const compacted = compactionFrom(parsed.data.execution);
  if (compacted.issue !== undefined) return stop(compacted.issue, path);
  const gw = gatewayFrom(mergeGateway(sharedRaw, localRaw));
  if (gw.issue !== undefined) {
    return {
      config: EMPTY_NAX_CONFIG,
      refusal: `refusing to start: invalid agent.native.gateway (${gw.issue})`,
    };
  }
  return {
    config: {
      ...(compacted.compaction !== undefined ? { compaction: compacted.compaction } : {}),
      ...(gw.gateway !== undefined ? { gateway: gw.gateway } : {}),
      tiers,
      catalogOverrides: parsed.data.agent?.native?.catalogOverrides ?? [],
      auth: authFrom(parsed.data.auth),
      agentServer: parsed.data.agentServer ?? {},
    },
  };
}

/** Credentials read from `configDir` with the auth block re-read per call, as nax does (M-3). */
export function credentialsFor(configDir: string, readFile: ReadTextFile): CredentialsConfig {
  return {
    configDir: () => configDir,
    readAuthConfig: async () => (await loadNaxConfig(configDir, readFile)).config.auth,
  };
}
