/**
 * Zod Schema Definitions
 *
 * Runtime validation schemas for nax configuration.
 * Sub-schemas are extracted into schemas-*.ts files.
 */

import {
  DEFAULT_BASH_APPROVAL_MODE,
  DEFAULT_INSTRUCTION_FILE_NAME,
  DEFAULT_SANDBOX_CONFIG,
} from "@nathapp/nax-agent/internal";
import { z } from "zod";
import { DEFAULT_AGENT_NAME, DEFAULT_AGENT_PROTOCOL, DEFAULT_MODEL_MAPS } from "./agent-defaults";
import { RESERVED_PROJECT_NAMES } from "./paths";
import type { ModelsConfig } from "./schema-types";
import { classifyModelSelector } from "./schema-types";
import {
  DEFAULT_AGENT_ACP_SHELL_SANDBOX_CONFIG,
  DEFAULT_AGENT_GEMINI_ACP_CONFIG,
  DEFAULT_AGENT_OPENCODE_ACP_CONFIG,
} from "./schemas-acp-agents";
import { AdvisorConfigObjectSchema } from "./schemas-advisor";
import { AuthConfigSchema } from "./schemas-auth";
import { BotConfigSchema } from "./schemas-bot";
import { ChatConfigSchema, validateChatCompaction } from "./schemas-chat";
import { ContextConfigSchema } from "./schemas-context";
import {
  AutoModeConfigSchema,
  AutoRouteConfigSchema,
  CommandInterceptorConfigSchema,
  ConstitutionConfigSchema,
  ExecutionConfigSchema,
  InstallConfigSchema,
  QualityConfigSchema,
  RectificationConfigSchema,
  RegressionGateConfigSchema,
  StallDetectionConfigSchema,
  TddConfigSchema,
} from "./schemas-execution";
import { ForgeConfigSchema } from "./schemas-forge";
import {
  AgentConfigSchema,
  type AgentRoutingProfile,
  DEFAULT_AGENT_CODEX_ACP_CONFIG,
  DEFAULT_AGENT_IDLE_WATCHDOG_CONFIG,
  DEFAULT_AGENT_TIMEOUT_RETRY_CONFIG,
  GenerateConfigSchema,
  InteractionConfigSchema,
  PlanConfigSchema,
  PluginConfigEntrySchema,
  PrecheckConfigSchema,
  ProjectProfileSchema,
  RoutingConfigSchema,
} from "./schemas-infra";
import { McpConfigSchema } from "./schemas-mcp";
import { MemoryConfigSchema, validateMemoryProvider } from "./schemas-memory";
import { ConfiguredModelSchema, ModelMapSchema } from "./schemas-model";
import { validateConfiguredModelTierDeclarations } from "./schemas-model-selectors";
import { validateProtocolGate } from "./schemas-protocol-gate";
import { ReportersConfigSchema } from "./schemas-reporters";
import { ResourcesConfigSchema } from "./schemas-resources";
import {
  AdversarialReviewConfigSchema,
  FixReviewConfigSchema,
  ReviewConfigSchema,
  SemanticReviewConfigSchema,
} from "./schemas-review";
import { DEFAULT_FLOOR_FLAGS } from "./schemas-router";
import { WorkflowConfigObjectSchema } from "./schemas-workflow";

export type { AuthConfig } from "./schemas-auth";
export { AuthConfigSchema } from "./schemas-auth";
export { ContextConfigSchema, ContextV2ConfigSchema } from "./schemas-context";
// Re-export named schemas consumed by other modules (via config/schema.ts barrel)
export { PlanConfigSchema } from "./schemas-infra";
export { McpConfigSchema } from "./schemas-mcp";
export {
  AdversarialReviewConfigSchema,
  FixReviewConfigSchema,
  SemanticReviewConfigSchema,
} from "./schemas-review";

/** The tier a profile target names, or undefined for a model pin — classified exactly as dispatch does (nax#2571). */
function profileTargetTier(
  models: ModelsConfig,
  target: AgentRoutingProfile["target"],
  defaultAgent: string,
): string | undefined {
  if ("tier" in target) return target.tier;
  const selected = classifyModelSelector(models, target.agent, target.model, defaultAgent);
  return selected.kind === "tier" ? selected.tier : undefined;
}

export const NaxConfigSchema = z
  .object({
    auth: AuthConfigSchema.optional(),
    name: z
      .string()
      .default("")
      .refine((v) => v === "" || /^[a-z0-9_-]+$/.test(v), {
        message: "name must contain only lowercase letters, digits, hyphens, and underscores",
      })
      .refine((v) => v === "" || (!v.startsWith(".") && !v.startsWith("_")), {
        message: "name must not start with '.' or '_'",
      })
      .superRefine((v, ctx) => {
        if (RESERVED_PROJECT_NAMES.includes(v)) {
          ctx.addIssue({ code: "custom", message: `name '${v}' is reserved` });
        }
      })
      .refine((v) => v === "" || v.length <= 64, {
        message: "name must be at most 64 characters",
      }),
    outputDir: z
      .string()
      .optional()
      .refine((v) => v === undefined || v.startsWith("/") || v.startsWith("~/"), {
        message: "outputDir must be absolute or start with ~/",
      }),
    version: z.number().default(1),
    // US-001: optional, with no default — an absent block stays absent so
    // `DEFAULT_CONFIG` never claims a forge nobody declared.
    forge: ForgeConfigSchema.optional(),
    models: ModelMapSchema.default(structuredClone(DEFAULT_MODEL_MAPS)),
    autoMode: AutoModeConfigSchema.default({
      complexityRouting: {
        simple: "fast",
        medium: "balanced",
        complex: "powerful",
        expert: "powerful",
      },
      escalation: {
        enabled: true,
        tierOrder: [
          { tier: "fast", attempts: 2 },
          { tier: "balanced", attempts: 2 },
          { tier: "powerful", attempts: 2 },
        ],
        escalateEntireBatch: true,
        resetMode: "initial",
      },
    }),
    autoRoute: AutoRouteConfigSchema.default({
      enabled: false,
      minSamples: 8,
      upgrade: { escalationRate: 0.3, mismatchRate: 0.25 },
      downgrade: { firstPassRate: 0.9, escalationRate: 0.05 },
    }),
    routing: RoutingConfigSchema.default({
      strategy: "keyword",
      llm: {
        model: "fast",
        fallbackToKeywords: true,
        cacheDecisions: true,
        mode: "hybrid",
      },
      agents: { enabled: true, profiles: [] },
      router: { mode: "off", precedence: "router", timeoutMs: 5_000 },
      classifier: {
        mode: "off",
        precedence: "classifier",
        timeoutMs: 5_000,
        minConfidence: 0.5,
        fallbackLevel: 2,
        floorFlags: [...DEFAULT_FLOOR_FLAGS],
        thresholds: { level2At: 1, level3At: 2 },
      },
    }),
    execution: ExecutionConfigSchema.default({
      mode: "workflow",
      iterationDelayMs: 2000,
      costLimit: 30.0,
      sessionTimeoutSeconds: 3600,
      maxStoriesPerFeature: 500,
      // BUG-20 — derived, not hand-written (same rationale as `context` below):
      // a literal here would drift from RectificationConfigSchema's own
      // per-field defaults, as it already had (fullSuiteTimeoutSeconds: 300
      // here vs. 120 in the inner schema).
      rectification: RectificationConfigSchema.parse({}),
      // BUG-20 — derived, not hand-written; same rationale (timeoutSeconds
      // drifted to 300 here vs. 120 in RegressionGateConfigSchema).
      regressionGate: RegressionGateConfigSchema.parse({}),
      contextProviderTokenBudget: 2000,
      permissionProfile: "unrestricted",
      // BUG-20 — derived, not hand-written; see DEFAULT_BASH_APPROVAL_MODE.
      bashApproval: DEFAULT_BASH_APPROVAL_MODE,
      // BUG-20 — derived, not hand-written (same rationale as `bashApproval`
      // above): a literal here would shadow the field's own default and leave
      // `execution.approvalTimeout` undefined from NaxConfigSchema.parse({}).
      approvalTimeout: ExecutionConfigSchema.shape.approvalTimeout.parse(undefined),
      // BUG-20 -- derived, not hand-written (same rationale as `bashApproval`).
      sandbox: DEFAULT_SANDBOX_CONFIG,
      smartTestRunner: true,
      // BUG-20 — derived, not hand-written (same rationale as `rectification`
      // above): a literal here would shadow CommandInterceptorConfigSchema's
      // own defaults and leave `execution.commandInterceptor` missing from
      // NaxConfigSchema.parse({}) / DEFAULT_CONFIG.
      commandInterceptor: CommandInterceptorConfigSchema.parse({}),
      // BUG-20 — derived, not hand-written (same rationale as `bashApproval`
      // above): a literal here would shadow the field's own default and leave
      // `execution.preRun` undefined from NaxConfigSchema.parse({}).
      preRun: ExecutionConfigSchema.shape.preRun.parse(undefined),
      // Derived (same rationale): the literal default is not parsed, and the chat merges over it.
      compaction: ExecutionConfigSchema.shape.compaction.parse(undefined),
    } as unknown as Parameters<typeof ExecutionConfigSchema.default>[0]),
    install: InstallConfigSchema.default({ allowScripts: false }),
    quality: QualityConfigSchema.default({
      scopeTestThreshold: 10,
      commands: {},
      lintOutput: {
        format: "auto",
      },
      // US-002 — derived, not hand-written (same rationale as `rectification`
      // above): a whole-object Zod default returns its literal as given, so a
      // literal without this key would leave `quality.stallDetection` absent
      // from NaxConfigSchema.parse({}) even though the field declares a
      // default. The numbers live once, in DEFAULT_GATE_STALL_POLICY.
      stallDetection: StallDetectionConfigSchema.parse({}),
      forceExit: false,
      detectOpenHandles: true,
      detectOpenHandlesRetries: 1,
      gracePeriodMs: 5000,
      drainTimeoutMs: 2000,
      shell: "/bin/sh",
      stripEnvVars: [
        "GITLAB_ACCESS_TOKEN",
        "GITHUB_TOKEN",
        "GITHUB_ACCESS_TOKEN",
        "GH_TOKEN",
        "CI_GIT_TOKEN",
        "CI_JOB_TOKEN",
        "BITBUCKET_ACCESS_TOKEN",
        "NPM_TOKEN",
        "NPM_AUTH_TOKEN",
        "YARN_NPM_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "COHERE_API_KEY",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GCLOUD_SERVICE_KEY",
        "AZURE_CLIENT_SECRET",
        "AZURE_TENANT_ID",
        "TELEGRAM_BOT_TOKEN",
        "SLACK_TOKEN",
        "SLACK_WEBHOOK_URL",
        "SENTRY_AUTH_TOKEN",
        "DATADOG_API_KEY",
        "GITLAB_TOKEN",
        "GH_ENTERPRISE_TOKEN",
        "GITHUB_ENTERPRISE_TOKEN",
      ],
    }),
    tdd: TddConfigSchema.default({
      strategy: "auto",
      greenfieldDetection: true,
    }),
    constitution: ConstitutionConfigSchema.default({
      enabled: true,
      path: "constitution.md",
      maxTokens: 2000,
    }),
    review: ReviewConfigSchema.default({
      enabled: true,
      checks: ["typecheck", "lint"],
      commands: {},
      audit: { enabled: false },
      blockingThreshold: "error",
      // US-001 — scoped fix-review config, derived from the schema's own
      // defaults (SSOT) so it cannot drift from FixReviewConfigSchema.
      fixReview: FixReviewConfigSchema.parse({}),

      pluginMode: "observational",
      // Derived from the schema's own defaults (SSOT, issue #1338 / #1666) so new
      // SemanticReviewConfigSchema fields flow in
      // automatically instead of being hand-copied here — a hand-copied literal
      // silently stops matching the schema's OUTPUT type the moment a new
      // required (`.default()`-ed) field is added, since `.default()`'s value
      // argument must satisfy the full output shape.
      semantic: {
        ...SemanticReviewConfigSchema.parse({}),
        excludePatterns: [
          ":!test/",
          ":!tests/",
          ":!*_test.go",
          ":!*.test.ts",
          ":!*.spec.ts",
          ":!**/__tests__/",
          ":!.nax/",
          ":!.nax-pids",
        ],
      },
      // Derived from the schema's own defaults (SSOT, issue #1338) so new
      // AdversarialReviewConfigSchema fields flow in automatically instead of
      // being hand-copied here. `substantiation` is schema-optional (no
      // `.default()`), so it is spread in explicitly to keep the default shape
      // identical; consumers treat an absent value the same via `?? true` / `?? 5`.
      adversarial: {
        ...AdversarialReviewConfigSchema.parse({}),
        substantiation: {
          requote: true,
          maxRequotes: 5,
        },
      },
    }),
    plan: PlanConfigSchema.default({
      model: "balanced",
      timeoutSeconds: 600,
      specGuard: false,
    }),
    // Derived, not hand-written. Zod does not re-parse a `.default()` value, so a
    // literal here would shadow every inner `.default()` in ContextConfigSchema —
    // any field added there but forgotten here would be missing from
    // `NaxConfigSchema.parse({})` (and therefore from DEFAULT_CONFIG) while still
    // resolving correctly when the operator supplies the parent partially. That
    // asymmetry is invisible to a green suite. Re-parsing keeps one source of truth.
    context: ContextConfigSchema.default(() => ContextConfigSchema.parse({})),
    plugins: z.array(PluginConfigEntrySchema).optional(),
    disabledPlugins: z.array(z.string()).optional(),
    interaction: InteractionConfigSchema.optional().default({
      plugin: "cli",
      config: {},
      // No top-level `fallback` (BUG-48 / D-9) — see the matching comment on
      // InteractionConfigSchema.defaults.fallback in schemas-infra.ts.
      defaults: {
        timeout: 600000,
        chatAskFallbackMs: 60000,
        chatTaskNoticeTurns: 0,
      },
      triggers: {
        "security-review": true,
        "cost-warning": true,
      },
    }),
    agent: AgentConfigSchema.optional().default({
      protocol: DEFAULT_AGENT_PROTOCOL,
      default: DEFAULT_AGENT_NAME,
      maxInteractionTurns: 20,
      modelAliases: {},
      promptAudit: { enabled: false },
      usageAudit: { enabled: false },
      transcriptAudit: { enabled: false, maxRetained: 200 },
      fallback: { enabled: false, map: {}, maxHopsPerStory: 2, onQualityFailure: false, rebuildContext: true },
      acp: {
        promptRetries: 0,
        trackedSpawnDeadlineMs: 10_000,
        trackedSpawnStartupDeadlineMs: 30_000,
        codex: { ...DEFAULT_AGENT_CODEX_ACP_CONFIG },
        opencode: { ...DEFAULT_AGENT_OPENCODE_ACP_CONFIG },
        gemini: { ...DEFAULT_AGENT_GEMINI_ACP_CONFIG },
        shellSandbox: { ...DEFAULT_AGENT_ACP_SHELL_SANDBOX_CONFIG },
      },
      native: {
        instructionFileName: DEFAULT_INSTRUCTION_FILE_NAME,
        transportRetry: { maxAttempts: 3, baseDelayMs: 2000 },
        catalogOverrides: [],
      },
      idleWatchdog: DEFAULT_AGENT_IDLE_WATCHDOG_CONFIG,
      timeoutRetry: DEFAULT_AGENT_TIMEOUT_RETRY_CONFIG,
      spinBreaker: {
        enabled: true,
        nudgeAfterRepeats: 25,
        maxNudges: 3,
        stopAfterRepeats: 50,
        recentKeyWindow: 64,
        stopAfterSameKeyRepeats: 12,
      },
    }),
    precheck: PrecheckConfigSchema.optional().default({
      storySizeGate: {
        enabled: true,
        maxAcCount: 10,
        maxDescriptionLength: 3000,
        maxBulletPoints: 12,
        action: "block",
        maxReplanAttempts: 3,
      },
    }),
    generate: GenerateConfigSchema.optional(),
    project: ProjectProfileSchema.optional(),
    autoPr: z
      .object({
        enabled: z.boolean().default(false),
        draft: z.boolean().default(true),
      })
      .optional()
      .default({ enabled: false, draft: true }),
    finish: z
      .object({
        enabled: z.boolean().default(false),
        /** Deprecated, ignored (A4): the PR body's "What changed" now comes from the branch review. */
        narrative: z.boolean().default(true),
        /**
         * How the repo's own PR/MR template is honoured.
         *
         * `merge` (default) treats the template as shape: headings the body
         * can fill keep their wording, headings it cannot are dropped, and
         * content with no matching heading is appended under nax's own.
         * `strict` keeps the unfillable headings, empty, for repos whose CI
         * asserts a set of headings exists. `ignore` skips the template.
         *
         * Never appends the template verbatim -- that shipped an unfilled
         * form below a filled one (#1504).
         */
        prBody: z
          .object({
            template: z.enum(["merge", "strict", "ignore"]).default("merge"),
            /**
             * Template heading -> body-section key, layered over the defaults
             * in `src/forge/template-merge.ts`. Matched case- and
             * punctuation-insensitively; an empty value suppresses a default
             * alias. Known keys: `unresolved`, `narrative`, `stories`, `advisor`,
             * `rounds`, `verification`, `outOfScope`.
             */
            sectionMap: z.record(z.string(), z.string()).default({}),
          })
          .default({ template: "merge", sectionMap: {} }),
        /**
         * Per-step model selection, resolved by `resolveConfiguredModel` the
         * same way every other operation's is. null falls through to
         * `callOp`'s own default ("balanced").
         */
        reviewers: z
          .object({
            spec: ConfiguredModelSchema.nullable().default(null),
            quality: ConfiguredModelSchema.nullable().default(null),
            /** Deprecated, ignored (A4). */
            narrative: ConfiguredModelSchema.nullable().default(null),
            fix: ConfiguredModelSchema.nullable().default(null),
          })
          .default({ spec: null, quality: null, narrative: null, fix: null }),
        escalate: z.object({ telegram: z.boolean().default(true) }).default({ telegram: true }),
        notify: z
          .object({ mode: z.enum(["draft", "escalation", "always", "off"]).default("draft") })
          .default({ mode: "draft" }),
        /**
         * Cross-run idempotency (#1674 part 1). `on-change` (default) skips
         * the phase entirely when the ledger's `branch`/`headSha` match the
         * current branch/HEAD and the recorded status is terminal — a
         * re-run at the same commit can only repeat side effects, never do
         * new work. `always` bypasses the ledger, matching pre-ledger
         * behaviour, for repos that want every run to redrive finish.
         */
        rerun: z.enum(["on-change", "always"]).default("on-change"),
        // Wall-clock caps. Every one bounds work the phase awaits; without
        // them a hung gate stalls the run's completion phase, which has no
        // timeout of its own.
        timeouts: z
          .object({
            /** Per acceptance-test group. */
            acceptanceMs: z.number().int().positive().default(600_000),
            /** Per quality gate (build / typecheck / lint / test). */
            gateMs: z.number().int().positive().default(900_000),
            /** Whole-phase backstop, enforced as an AbortSignal (finish A: 3 h). */
            flowMs: z.number().int().positive().default(10_800_000),
            /** Per review lens call (finish A). */
            reviewMs: z.number().int().positive().default(900_000),
            /** Per fix session (finish A). */
            fixMs: z.number().int().positive().default(1_200_000),
          })
          .default({ acceptanceMs: 600_000, gateMs: 900_000, flowMs: 10_800_000, reviewMs: 900_000, fixMs: 1_200_000 }),
      })
      .default({
        enabled: false,
        narrative: true,
        prBody: { template: "merge", sectionMap: {} },
        reviewers: { spec: null, quality: null, narrative: null, fix: null },
        escalate: { telegram: true },
        notify: { mode: "draft" },
        rerun: "on-change",
        timeouts: { acceptanceMs: 600_000, gateMs: 900_000, flowMs: 10_800_000, reviewMs: 900_000, fixMs: 1_200_000 },
      }),
    // A1 advisor. `.prefault({})` so every nested default applies (Zod 4).
    advisor: AdvisorConfigObjectSchema.prefault({}),
    // A5 workflow mode. Read only when execution.mode === "workflow".
    workflow: WorkflowConfigObjectSchema.prefault({}),
    bot: BotConfigSchema.prefault({}),
    // US-005 (#2931): optional chat workflow settings. No root default — `parse({})` has no `chat`
    // key, so DEFAULT_CONFIG is unchanged until the operator opts in.
    chat: ChatConfigSchema.optional(),
    // Derived, not hand-written — same reason as `context:` above: a literal
    // default here would shadow every inner `.default()` in McpConfigSchema.
    mcp: McpConfigSchema.default(() => McpConfigSchema.parse({})),
    // Same derivation as `mcp:` — a literal default would shadow every inner `.default()`.
    memory: MemoryConfigSchema.default(() => MemoryConfigSchema.parse({})),
    resources: ResourcesConfigSchema.default(() => ResourcesConfigSchema.parse({})),
    reporters: ReportersConfigSchema,
    profile: z.string().default("default"),
    profileChain: z.array(z.string()).default([]),
  })
  .refine((data) => data.version === 1, {
    message: "Invalid version: expected 1",
    path: ["version"],
  })
  .superRefine((data, ctx) => {
    // Cross-section: each tierOrder rung's agent (when set) must exist in config.models
    const tierOrder = data.autoMode?.escalation?.tierOrder ?? [];
    const knownAgents = Object.keys(data.models ?? {});
    for (const [i, rung] of tierOrder.entries()) {
      if (rung.agent === undefined) continue;
      if (!knownAgents.includes(rung.agent)) {
        ctx.addIssue({
          code: "custom",
          path: ["autoMode", "escalation", "tierOrder", i, "agent"],
          message: `Agent "${rung.agent}" is not defined in config.models (known: ${knownAgents.join(", ")})`,
        });
      } else {
        const agentTiers = data.models?.[rung.agent] ?? {};
        if (!(rung.tier in agentTiers)) {
          ctx.addIssue({
            code: "custom",
            path: ["autoMode", "escalation", "tierOrder", i, "tier"],
            message: `Tier "${rung.tier}" is not defined for agent "${rung.agent}" in config.models`,
          });
        }
      }
    }
    // Profile↔ladder binding: every profile whose target names a tier must map to a rung in tierOrder
    const profiles = data.routing.agents?.profiles ?? [];
    for (const [pi, profile] of profiles.entries()) {
      const pAgent = profile.target.agent;
      // Plan C (spec §4): a target that names a tier must bind to a rung; a target that names a
      // literal model is a pin — exempt from binding, and exempt from tier escalation.
      const targetTier = profileTargetTier(
        data.models ?? {},
        profile.target,
        data.agent?.default ?? DEFAULT_AGENT_NAME,
      );
      const namesTier = targetTier !== undefined;
      const hasMatchingRung = tierOrder.some((r) => r.tier === targetTier && r.agent === pAgent);
      if (namesTier && !hasMatchingRung) {
        ctx.addIssue({
          code: "custom",
          path: ["routing", "agents", "profiles", pi, "target"],
          message: `Profile "${profile.id}" target (${pAgent}@${targetTier}) has no matching rung in autoMode.escalation.tierOrder — escalation from this profile has no defined path. To fix: agent-qualify the ladder by adding a rung { "tier": "${targetTier}", "agent": "${pAgent}", "attempts": <n> } (and an agent on every other rung) to autoMode.escalation.tierOrder.`,
        });
      }
      // Cross-section: profile target agent must exist in config.models
      if (!knownAgents.includes(pAgent)) {
        ctx.addIssue({
          code: "custom",
          path: ["routing", "agents", "profiles", pi, "target", "agent"],
          message: `Profile "${profile.id}" target agent "${pAgent}" is not defined in config.models`,
        });
      }
    }
    // Cross-section: the protocol gate decides which agents `models` may name,
    // and what shape a native model id must take. See schemas-protocol-gate.ts.
    validateProtocolGate(data, ctx);
    validateConfiguredModelTierDeclarations(data, ctx);
    validateMemoryProvider(data, ctx);
    validateChatCompaction(data, ctx);
  });
