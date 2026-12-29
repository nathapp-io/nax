/**
 * Precheck implementation functions
 *
 * Re-export barrel for backward compatibility.
 * Tier 1 blockers: ./checks-blockers
 * Tier 2 warnings: ./checks-warnings
 */

// Agent checks
export { checkMultiAgentHealth } from "./checks-agents";
// Tier 1 Blockers
export {
  checkAgentCLI,
  checkCanonicalRulesLint,
  checkClaudeCLI,
  checkDependenciesInstalled,
  checkGitRepoExists,
  checkGitUserConfigured,
  checkLintCommand,
  checkPRDValid,
  checkStaleLock,
  checkTestCommand,
  checkTypecheckCommand,
  checkWorkingTreeClean,
} from "./checks-blockers";
export { _configSecretsCheckDeps, checkConfigSecrets } from "./checks-config-secrets";
// Gateway precheck (US-011) — the warnings a configured `agent.native.gateway`
// earns; the model-resolution check composes them.
export { _gatewayCheckDeps, checkGateway } from "./checks-gateway";
// Model-resolution precheck (US-1984) — lives in its own module so the
// resolver seam (`_modelResolutionDeps`) can be injected without touching
// checks-blockers, which is a stable Tier-1 barrel.
export {
  _modelResolutionDeps,
  checkModelResolution,
  collectConfiguredModelPins,
  type ModelResolutionDeps,
} from "./checks-model-resolution";
// Native-credential precheck: the default native tier map's providers must have a credential.
export {
  _nativeCredentialDeps,
  checkGatewayFallbackCredentials,
  checkNativeCredentials,
  describeMissingNativeCredentials,
  findMissingNativeCredentials,
} from "./checks-native-credentials";
// Tier 2 Warnings
export {
  _checkDiskSpaceDeps,
  checkBuildCommandInReviewChecks,
  checkClaudeMdExists,
  checkDiskSpace,
  checkGitignoreCoversNax,
  checkHomeEnvValid,
  checkLanguageTools,
  checkOptionalCommands,
  checkPendingStories,
  parseDiskSpaceOutput,
} from "./checks-warnings";
