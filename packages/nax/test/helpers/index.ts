/**
 * Barrel export for test helpers. Import from here in test files:
 *
 * ```ts
 * import { makeMockAgentManager, makeNaxConfig, makeStory } from "@test/helpers";
 * ```
 *
 * See .claude/rules/test-helpers.md for usage guidelines.
 */

export { absentValue, nullValue } from "./absent";
export { makeAdviceDecision, makeAdviceQuestion, writeTrustedDecision } from "./advice";
export { type AgentManagerInternals, agentManagerInternals } from "./agent-manager-internals";
export { makeAgentRegistry } from "./agent-registry";
export { makeAgentResult } from "./agent-result";
export { assertDefined, firstCall } from "./assert-defined";
export { assertCaughtInstanceOf, assertNaxError } from "./assert-nax-error";
export { waitForAsyncCondition } from "./async-condition";
export { makeBotFixDeps, makeBotFixDraftEnv, makeBotFixEnv } from "./bot-fix";
export { makeBotReviewDeps, stampArtifactMtimes } from "./bot-review";
export { makeMockCallContext } from "./call-context";
export { type CallOpStubOptions, DEFAULT_AGENT_ENVELOPE, makeCallOp, makeScriptedCallOp } from "./call-op";
export {
  entryRows as pickerEntryRows,
  frameOf as pickerFrameOf,
  labelOf as pickerLabelOf,
  mount as mountChatPicker,
} from "./chat-picker";
export {
  type AnswerRecord,
  approvalRequestedEvent,
  approvalResolvedEvent,
  CHAT_MODEL,
  forwardedToolCall,
  forwardedToolResult,
  makeAgentCatalog,
  makeAgentResource,
  makeScriptedSession,
  makeSubagentHostHarness,
  questionEvent,
  type ScriptedSession,
  type SubagentHostHarness,
  type SubagentHostOptions,
  textDeltaEvent,
  toolCallEvent,
  toolResultEvent,
  turnEndEvent,
  turnStartEvent,
  usageEvent,
} from "./chat-subagents";
export { fetchChatPage, makeChatWebHarness, WEB_CONTEXT, WEB_NOW } from "./chat-web";
export { type CodexAcpEnvDeps, stubCodexAcpEnvDeps } from "./codex-acp-deps";
export {
  GUARD_HIGH_ANSWER,
  GUARD_LOW_ANSWER,
  GUARD_THRESHOLD,
  type GuardClassifyAnswer,
  type GuardFixture,
  type GuardFixtureOptions,
  makeCommandShadowRecorder,
  makeGuardFixture,
  observedOnly,
  requireGuard,
} from "./command-safety";
export {
  COMPACT_CANDIDATES,
  COMPACT_CONFIG,
  COMPACT_FACTS,
  COMPACT_INDEX,
  COMPACT_INDEX_AFTER,
  COMPACT_PENDING_NOTE,
  COMPACT_PLAN,
  COMPACT_PREVIEW,
  COMPACT_REPO_ROOT,
  COMPACT_RESULT,
  COMPACT_REUSE_PLAN,
  type CompactApplyInput,
  type CompactProjectCalls,
  type CompactProjectHarness,
  type CompactProjectOptions,
  compactNote,
  makeCompactProjectHarness,
} from "./compact-project";
export { opSelector } from "./config-selector";
export {
  _confinedDeps,
  CONFINED_TEST_ENV,
  CONFINED_TEST_TIMEOUT_MS,
  type ConfinedProc,
  confinedSandboxAvailable,
  isConfinedTestRun,
  runConfinedFiles,
  SANDBOX_UNAVAILABLE_EXIT,
  SANDBOXED_ENV,
  USAGE_EXIT,
} from "./confined";
export { answeringStdin } from "./confirm-stdin";
export { withConsoleCapture } from "./console-capture";
export { makeContextBundle, makeContextManifest } from "./context-bundle";
export { type MockContextOrchestrator, makeContextOrchestrator } from "./context-orchestrator";
export { withDepsRestore } from "./deps";
export { type DispatchContextOptions, makeDispatchContext } from "./dispatch-context";
export { fullDescribe, fullTest } from "./env";
export { withEnvVars } from "./env-vars";
export { makeEscalationContext } from "./escalation-context";
export type { FakeAgentManagerOptions } from "./fake-agent-manager";
export { fakeAgentManager } from "./fake-agent-manager";
export type { FakeClock } from "./fake-clock";
export { fakeTimers, makeFakeClock } from "./fake-clock";
export {
  FAKE_OAUTH_TOOL,
  type FakeOAuthRegistration,
  type FakeOAuthRequest,
  type FakeOAuthServer,
  type FakeOAuthServerOptions,
  type FakeOAuthTokenRequest,
  fakeOAuthServer,
} from "./fake-oauth-server";
export type { FakeRunMemory, FakeRunMemoryOptions } from "./fake-run-memory";
export { FAKE_MEMORY_PROVIDER, makeFakeMemoryHost, makeFakeRunMemory } from "./fake-run-memory";
export { makeFinalizeAdvisor, wireFinalize } from "./finalize";
export { makeFinding } from "./finding";
export { waitForFile } from "./fs";
export { type GeminiAcpEnvDeps, stubGeminiAcpEnvDeps } from "./gemini-acp-deps";
export { type GroupKillCall, type GroupKillRecorder, makeGroupKillRecorder, withEmptyGroupProbe } from "./group-kill";
export { type MockInteractionChain, makeInteractionChain } from "./interaction-chain";
export {
  type CLIInternals,
  cliInternals,
  type TelegramInternals,
  telegramInternals,
  type WebhookInternals,
  webhookInternals,
} from "./interaction-internals";
export { type KodaListData, kodaListData } from "./koda-memory-list";
export { makeLinkWithCosts } from "./link-with-costs";
export {
  afterToolPayload,
  beforeCompactionPayload,
  beforeToolPayload,
  beforeTurnEndPayload,
  beforeTurnPayload,
  callAfterTool,
  callBeforeCompaction,
  callBeforeTool,
  callBeforeTurn,
  callBeforeTurnEnd,
  handlerContext,
  loopHandlerEntry,
  outcomeText,
  seedPackage,
  seedPackageRule,
  seedRule,
  toolCall,
  transcriptMessage,
} from "./loop-handlers";
export { type FakeMcpConnection, type FakeMcpConnectionOptions, makeFakeMcpConnection } from "./mcp-fake-connection";
export {
  connectionAt,
  disconnectedEvents,
  fakeMcpConnect,
  liveConnectionFor,
  MCP_CALL_OPTS,
  MCP_EXIT_REASON,
  MCP_REPLAY_SAFE_CALL_OPTS,
  MCP_TEST_SERVERS,
  type McpConnectHarness,
  type McpConnectHarnessOptions,
  type McpDispatch,
  restoreMcpConnectSeam,
  type StdioConfig,
} from "./mcp-pool-harness";
// The stubs `nax memory link` is driven through, shared by the two files that cover it.
export {
  answerProbe,
  at,
  EXPECTED_NEW_CONFIG,
  entriesUnder,
  type FetchCall,
  type FsCalls,
  globalConfig,
  type HostCounts,
  jsonAnswer,
  KODA_HEADERS,
  KODA_URL,
  LINK_CONFIG_PATH,
  LINK_REPO,
  LINK_SLUG,
  LINK_TMP_PATH,
  LINKED_TO_SLUG,
  type LinkFixture,
  type LinkHarness,
  linkConfigPathIn,
  linkedHost,
  MEMORY_ROOT,
  MIRROR_DIR,
  makeLinkHarness,
  mirrorDiscards,
  OTHER_LINKED,
  OTHER_PROJECT,
  probeCalls,
  probeUrlFor,
  projectIn,
  QUARANTINE_DIR,
  RAW_PROJECT,
  RELINK_RECORD_PATH,
  type Rename,
  realAdminDeps,
  restoreSeams,
  runLink,
  type StatefulFs,
  saveSeams,
  statefulFs,
  type TextWrite,
  writtenConfig,
  writtenConfigText,
} from "./memory-admin-link";
export {
  emptyMirror,
  type MirrorsFixture,
  type MirrorsHarness,
  makeMirrorsHarness,
  PROBE_MIRROR,
  PROJECTS_DIR,
  probe,
  runMirrors,
} from "./memory-mirrors";
export { makeAgentAdapter } from "./mock-agent-adapter";
export { createMockAgentManager, makeMockAgentManager } from "./mock-agent-manager";
export { mockFetch } from "./mock-fetch";
export { type LogCall, type MockLogger, makeLogger } from "./mock-logger";
export {
  type DeepPartial,
  makeAdversarialReviewConfig,
  makeConfigSlice,
  makeNaxConfig,
  makeSemanticReviewConfig,
  makeSparseNaxConfig,
  makeStorySizeGateConfig,
} from "./mock-nax-config";
export { makeSessionManager } from "./mock-session-manager";
export { makeInProgressStory, makePendingStory, makePRD, makeStory } from "./mock-story";
export { opModelResolver } from "./op-model";
export { type OpencodeAcpEnvDeps, stubOpencodeAcpEnvDeps } from "./opencode-acp-deps";
export { DEFAULT_TEST_ROUTING, makeTestContext, makeTestPRD, makeTestStory } from "./pipeline-context";
export { makeResolvedTestPatterns } from "./plan-inputs";
export { type MockPluginRegistry, makePluginRegistry } from "./plugin-registry";
export { psCanReportProcessGroup } from "./ps-probe";
export { expectRetryStrategy } from "./retry-strategy";
export { routeByKeywords } from "./route-by-keywords";
export {
  type MockRuntimeOptions,
  makeMockRuntime,
  makeRuntimeWithFakeAgent,
  makeTestRuntime,
  type TestRuntimeOptions,
} from "./runtime";
export { type FakeSandboxMode, makeFakeSandboxBackend } from "./sandbox";
export { makeSequentialExecutionContext } from "./sequential-execution-context";
export {
  type ConfinedSessionOptions,
  type ConfinedSessionSeam,
  type FakeSandboxBackend,
  NON_SHARED_TMPDIR,
  POLICY_BUILT,
  type RunTempRootsArgs,
  type SessionSandboxDepsLike,
  stubSessionSandboxDeps,
  withSessionSandboxSeam,
} from "./session-sandbox-deps";
export {
  type NaxParentFailure,
  type NaxParentKind,
  type NaxParentStat,
  type SessionTmpDepsLike,
  type SessionTmpHostFacts,
  stubSessionTmpDeps,
} from "./session-tmp-deps";
export type { FakeProcSpec, SpawnCall, SpawnResult, SpawnStub } from "./spawn";
export { makeSpawn, makeSpawnResult } from "./spawn";
export { repeatedLinesStream, STALL_REPEAT_LINE, stalledProc } from "./stall-spawn";
export { type MockStatusWriter, makeStatusWriter } from "./status-writer";
export { eventsFromResult, streamFromComplete, withDerivedStream } from "./stream-from-complete";
export { cleanupTempDir, makeTempDir, withTempDir } from "./temp";
export { waitForCondition, withTimeout } from "./timeout";
export type { TimerSpyOptions, TimerSpyResult } from "./timer-spy";
export { withTimerSpy } from "./timer-spy";
export { useUntrustedRegistry } from "./trust";
export { loadTrustModule, type TrustModule, trustFn } from "./trust-module";
export { makeTurnResult } from "./turn-result";
export { withDebugSpy, withInfoSpy, withWarnSpy } from "./warn-spy";
export { makeFeatureContext } from "./workflow-feature-context";
export type { FeatureMachineHarnessOpts, FeatureMachineScript } from "./workflow-feature-machine";
export { featureMachineFixtures, makeDoneStory, makeFeatureMachineHarness } from "./workflow-feature-machine";
export {
  checkOf,
  emittedError,
  emittedJson,
  makePromoteFixture,
  PR_WRITE_ARGV,
  PROMOTE_FEATURE,
  PROMOTE_GREEN,
  PROMOTE_HEAD,
  PROMOTE_HEAD_STDOUT,
  PROMOTE_NOW,
  PROMOTE_REMOTE,
  PROMOTE_RUN_ID,
  PROMOTE_SHA,
  PROMOTE_SIDECAR_NAME,
  PROMOTE_URL,
  type PromoteCheckCall,
  type PromoteCheckOptions,
  type PromoteFixture,
  type PromoteFixtureOptions,
  prWrites,
} from "./workflow-promote-fixture";
export { makeStepContext } from "./workflow-step-context";
export {
  failingReview,
  makeStoryLoopAdvisor,
  makeStoryLoopHarness,
  type ReReviewCall,
  reReviewVerdict,
  type StoryLoopHarness,
  type StoryLoopHarnessOpts,
  type StoryLoopScript,
  storyLoopFixtures,
} from "./workflow-story-loop";
export { recordStoryTrace, type StoryTraceHarness } from "./workflow-story-trace";
export {
  compareWithGolden,
  type FeatureTraceHarness,
  type GoldenOptions,
  normalizeTrace,
  recordFeatureTrace,
  type TraceArtifactEvent,
  type TraceCallEvent,
  type TraceEnd,
  type TraceEvent,
  type TraceLedgerEvent,
  type TraceLogEvent,
  type TraceMachine,
  type TraceReturnEvent,
  type TraceStepEvent,
  type TraceUpdateEvent,
  type WorkflowTrace,
} from "./workflow-trace";
export { type MockWorktreeManager, makeWorktreeManager } from "./worktree-manager";
