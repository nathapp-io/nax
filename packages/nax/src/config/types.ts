/**
 * Configuration Type Definitions (Hub)
 *
 * Re-exports all TypeScript interfaces, type aliases, and utility functions
 * for the nax configuration system.
 */

export type {
  AdversarialReviewConfig,
  AgentConfig,
  AutoModeConfig,
  ConstitutionConfig,
  ContextAutoDetectConfig,
  ContextConfig,
  ContextV2Config,
  EscalationEntry,
  ExecutionConfig,
  FeatureContextEngineConfig,
  FinishTimeoutsConfig,
  IdleWatchdogConfig,
  InstallConfig,
  InteractionConfig,
  LlmRoutingConfig,
  McpConfig,
  McpServerConfig,
  McpStage,
  NaxConfig,
  PlanConfig,
  PluginConfigEntry,
  PrecheckConfig,
  ProjectProfile,
  QualityConfig,
  RectificationConfig,
  RegressionGateConfig,
  ReviewConfig,
  RoutingConfig,
  SmartTestRunnerConfig,
  StorySizeGateConfig,
  TddConfig,
  TestCoverageConfig,
} from "./runtime-types";
export type { AutoRouteConfig, AutoRouteDowngradeConfig, AutoRouteUpgradeConfig } from "./runtime-types-auto-route";
export type { BotConfig, BotModelsConfig } from "./runtime-types-bot";
export type {
  ChatAgentChoice,
  ChatBotStepConfig,
  ChatConfig,
  ChatStepConfig,
  ChatWebConfig,
  ChatWebFetchConfig,
  ChatWebSearchConfig,
  ChatWorkflowConfig,
} from "./runtime-types-chat";
export type { MemoryConfig, MemoryMcpConfig } from "./runtime-types-memory";
// Schema types
export type {
  Complexity,
  ComplexityRung,
  ConfigPricing,
  ConfigPricingTier,
  ConfiguredModel,
  ConfiguredModelObject,
  ConfiguredModelTierObject,
  LlmRoutingMode,
  ModelDef,
  ModelEntry,
  ModelMap,
  ModelSelectorClass,
  ModelsConfig,
  ModelTier,
  ResolvedConfiguredModel,
  RoutingStrategyName,
  TddStrategy,
  TestStrategy,
  TierConfig,
} from "./schema-types";
export {
  CLAUDE_MODEL_SHORTHANDS,
  classifyModelSelector,
  configuredModelName,
  isBuiltinModelTier,
  isConfiguredModelTierObject,
  isUnrecognizedLiteralModel,
  modelEntryId,
  resolveConfiguredModel,
  resolveModel,
  resolveModelForAgent,
  resolveTierMembership,
  toPricing,
} from "./schema-types";
// Runtime types
export type { AuthConfig } from "./schemas-auth";
export type { ResourcesConfig } from "./schemas-resources";
