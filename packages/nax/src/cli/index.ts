/**
 * CLI Utilities
 */

export {
  _advisorCliDeps,
  type AdvisorCliDeps,
  advisorLabelCommand,
  advisorListCommand,
  registerAdvisorCommand,
} from "./advisor";
export { agentsListCommand } from "./agents";
export {
  type AgentsRunCommandDeps,
  type AgentsRunOptions,
  agentsRunCommand,
  registerAgentsRunCommand,
} from "./agents-run";
export {
  _approvalsCliDeps,
  type ApprovalsListOptions,
  type ApprovalsRmOptions,
  approvalsListCommand,
  approvalsRmCommand,
  registerApprovalsCommand,
  resolveApprovalsFile,
} from "./approvals";
export { formatEntryBlock, formatRemovedLine, formatTrustLine, toListJson } from "./approvals-format";
export {
  _cliAuthDeps,
  authImportCommand,
  authListCommand,
  authLoginCommand,
  authRmCommand,
} from "./auth";
export {
  _botCliDeps,
  type BotCliDeps,
  type BotFixOptions,
  type BotReviewOptions,
  botFixCommand,
  botReviewCommand,
  registerBotCommand,
} from "./bot";
export {
  _chatCommandDeps,
  type ChatCommandDeps,
  type ChatCommandOptions,
  chatCommand,
  registerChatCommand,
} from "./chat";
export {
  _completionCliDeps,
  type CompletionCliDeps,
  type CompletionShell,
  type CompletionSources,
  completeWords,
  completionScript,
  listFeatureNames,
  listProfileNames,
  registerCompletionCommand,
  SUPPORTED_SHELLS,
} from "./completion";
export {
  type ConfigCommandOptions,
  type ConfigJsonOptions,
  type ConfigJsonReport,
  configCommand,
  configJsonCommand,
} from "./config";
export { FIELD_DESCRIPTIONS } from "./config-descriptions";
export { type ConfigDisplayActionOptions, configDisplayAction } from "./config-display-action";
export {
  _configMigrateDeps,
  type ConfigMigrateDeps,
  type ConfigMigrateOptions,
  configMigrateCommand,
  registerConfigMigrateCommand,
} from "./config-migrate";
export {
  _confirmDeps,
  type ConfirmChannel,
  type ConfirmDefault,
  type ConfirmOptions,
  type ConfirmStdin,
  promptForConfirmation,
} from "./confirm";
export {
  _effectivenessEvalDeps,
  type ContextInspectOptions,
  contextInspectCommand,
  type EffectivenessEvalOptions,
  effectivenessEvalCommand,
  formatEffectivenessError,
  formatEffectivenessReport,
} from "./context";
export {
  _contextFragmentsDeps,
  type FragmentInspectEntry,
  type FragmentsInspectFormatOptions,
  type FragmentsInspectOptions,
  type FragmentsPruneOptions,
  type FragmentsPruneSummary,
  formatFragmentsInspect,
  formatFragmentsPrune,
  fragmentsInspectCommand,
  fragmentsPruneCommand,
  type LoadPRDResult,
  listDependentStoryIds,
} from "./context-fragments";
export {
  _costCliDeps,
  type CostCliDeps,
  type CostCommandOptions,
  costCommand,
  registerCostCommand,
} from "./cost";
export {
  _costLedgerQueryDeps,
  COST_GROUP_KEYS,
  type CostGroupKey,
  type CostGroupRow,
  type CostLedgerQueryDeps,
  type CostLedgerReport,
  type CostQuery,
  type CostTotals,
  listCostLedgerFiles,
  listProjectOutputDirs,
  queryCostLedger,
  resolveCostWindow,
} from "./cost-ledger-query";
export type {
  FeatureSpecResolveOptions,
  ResolveResult,
  ResolveStatus,
  SpecSource,
  SpecSourceKind,
} from "./features-resolve";
export { resolveFeatureSpec } from "./features-resolve";
export {
  _gatesCliDeps,
  type GateReportEntry,
  type GatesCliDeps,
  type GatesRunOptions,
  type GatesRunReport,
  gatesRunCommand,
  registerGatesCommand,
} from "./gates";
export { type GenerateCommandOptions, generateCommand } from "./generate";
export { type InitOptions, initCommand } from "./init";
export {
  type MemoryListOptions,
  type MemoryNoteListing,
  memoryListCommand,
  memoryStatusCommand,
  registerMemoryCommand,
} from "./memory";
export {
  _memoryAdminDeps,
  type MemoryLinkOptions,
  memoryLinkCommand,
  memoryResetCommand,
  registerMemoryAdminCommands,
} from "./memory-admin";
export {
  _memoryCliDeps,
  cliMemoryLogger,
  type MemoryCliContext,
  type MemoryCliDeps,
  type MemoryCliOptions,
  memoryContext,
  memoryDefaultDir,
  memoryDisabledError,
  NOTE_SCOPES,
  NOTE_TYPES,
  openMemoryHost,
  parseNoteScope,
  parseNoteType,
  withMemoryErrors,
  withMemoryHost,
} from "./memory-cli-deps";
export {
  _memoryCompactCliDeps,
  type MemoryCompactCliDeps,
  type MemoryCompactOptions,
  type MemoryUndoOptions,
  memoryCompactCommand,
  memoryUndoCommand,
  registerMemoryCompactCommands,
} from "./memory-compact";
export {
  _memoryMirrorsCliDeps,
  type MemoryMirrorsCliDeps,
  type MemoryMirrorsOptions,
  memoryMirrorsCommand,
  registerMemoryMirrorsCommand,
} from "./memory-mirrors";
export {
  type MemoryShowOptions,
  memoryShowCommand,
  memorySyncCommand,
  registerMemoryReadCommands,
} from "./memory-read";
export {
  type MemoryApproveOptions,
  type MemoryForgetOptions,
  type MemorySaveOptions,
  memoryApproveCommand,
  memoryForgetCommand,
  memorySaveCommand,
  registerMemoryWriteCommands,
} from "./memory-write";
export type { PlanCommandOptions } from "./plan";
export { _planDeps, planCommand, resolvePlanMode } from "./plan";
export { planDecomposeCommand, runReplanLoop } from "./plan-decompose";
export { buildPackageSummary, buildSourceRootsSection } from "./plan-helpers";
export { createPlanRuntime, DEFAULT_TIMEOUT_SECONDS, detectProjectName } from "./plan-runtime";
export { pluginsListCommand } from "./plugins";
export { type PublishOnlyRunFlags, publishOnlyRefusal } from "./publish-only-refusal";
export { resolveRunProfileOverride } from "./resolve-run-profile";
export {
  _routingCalibrateDeps,
  parseMinSamplesFlag,
  type RoutingCalibrateDeps,
  type RoutingCalibrateOptions,
  type RoutingCalibrateResult,
  routingCalibrateCommand,
  runRoutingCalibrateCli,
} from "./routing-calibrate";
export {
  _rulesCLIDeps,
  type MigrationOutcome,
  neutralizeContent,
  type RulesExportOptions,
  type RulesLintOptions,
  type RulesMigrateOptions,
  rulesExportCommand,
  rulesLintCommand,
  rulesMigrateCommand,
  translateLegacyFrontmatter,
  withReviewNotice,
} from "./rules";
export {
  _rulesLintDeps,
  CANONICAL_RULE_GLOB_EXCLUDE_SEGMENTS,
  collectCanonicalRuleRoots,
  DEAD_GLOB_SCAN_EXCLUDE_SEGMENTS,
  type GlobMatchResult,
  MAX_CANONICAL_RULE_GLOB_FILES,
  MAX_DEAD_GLOB_SCAN_FILES,
  MAX_DEAD_GLOB_SCAN_TOTAL_ENTRIES,
  type RulesLintOptions as RulesLintOptionsFromLint,
  rulesLintCommand as rulesLintCommandDirect,
} from "./rules-lint";
export {
  type MigrationPlan,
  type MigrationPlanEntry,
  type PlanMigrationOptions,
  planMigration,
} from "./rules-migrate-plan";
export { resolvePublishCliOverride } from "./run-publish-override";
export {
  resolveWorkflowCliOverrides,
  type WorkflowCliFlags,
  type WorkflowCliOverride,
} from "./run-workflow-overrides";
export {
  type RunsListOptions,
  type RunsShowOptions,
  runsListCommand,
  runsShowCommand,
} from "./runs";
export { _sandboxExecDeps, sandboxExecCommand } from "./sandbox-exec";
export {
  _sandboxProbeCmdDeps,
  type SandboxProbeOptions,
  type SandboxProbeReport,
  sandboxProbeCommand,
} from "./sandbox-probe";
export { type SetupOptions, setupCommand } from "./setup";
export { _writeSetupDeps, type WriteSetupConfigResult, writeSetupConfig } from "./setup-write";
export {
  _specLintCommandDeps,
  type SpecLintCommandDeps,
  type SpecLintCommandOptions,
  type SpecLintCommandResult,
  type SpecLintFileReport,
  specLintCommand,
} from "./spec-lint-command";
export {
  type CostReportEmitDeps,
  displayCostMetrics,
  displayFeatureStatus,
  displayLastRunMetrics,
  displayModelEfficiency,
  emitCostReportJson,
  type FeatureStatusOptions,
} from "./status";
export {
  _statusCommandActionDeps,
  _statusViewDeps,
  dispatchStatusView,
  registerStatusCommand,
  runStatusAction,
  type StatusCommandActionDeps,
  type StatusViewDeps,
  type StatusViewOptions,
} from "./status-dispatch";
export {
  _cliTrustDeps,
  registerTrustCommand,
  trustAddCommand,
  trustCheckCommand,
  trustListCommand,
  trustRmCommand,
} from "./trust";
export { _trustGateCliDeps, runTrustGate } from "./trust-gate";
export {
  _workflowCliDeps,
  registerWorkflowCommand,
  type WorkflowCliDeps,
  type WorkflowStatusOptions,
  type WorkflowStatusReport,
  workflowStatusCommand,
} from "./workflow";
export { _workflowForgeDeps, type WorkflowForgeDeps } from "./workflow-forge";
export {
  type PromoteAction,
  type PromoteCheck,
  type WorkflowPromoteOptions,
  type WorkflowPromoteReport,
  workflowPromoteCommand,
} from "./workflow-promote";
export {
  type WorkflowRecordOptions,
  type WorkflowRecordReport,
  workflowRecordCommand,
} from "./workflow-record";
