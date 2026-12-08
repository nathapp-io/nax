/**
 * src/prompts — public barrel
 *
 * All prompt-building code in nax lives under this directory.
 * Other subsystems import from here — never from internal paths
 * (src/prompts/core/*, src/prompts/builders/*).
 */

export { type AdvisorBatchPromptInput, buildAdvisorBatchPrompt } from "./builders/advisor-batch-builder";
export { type AdvisorPromptInput, buildAdvisorPrompt } from "./builders/advisor-builder";
export type { AcpSubagentInstructionsInput, SubagentInstructionsInput } from "./builders/agents-builder";
// Agents prompt builder — agent discovery index, nested-session instructions and ACP subagent instructions.
export {
  BACKGROUND_DEFAULT_SENTENCE,
  buildAcpSubagentInstructions,
  buildAgentsInstructions,
  buildExploreAgentPrompt,
  buildGeneralAgentPrompt,
  buildSubagentInstructions,
  EXPLORE_SENTENCE,
  MAX_AGENTS_INDEX_ENTRIES,
} from "./builders/agents-builder";
export { buildBackgroundTaskNotice, buildBackgroundTasksInstructions } from "./builders/background-builder";
export { type CheckoutStateInput, PINNED_BASE_NOTE, renderCheckoutState } from "./builders/bot-checkout-state-builder";
export { type BotChecksExtractPromptInput, buildBotChecksExtractPrompt } from "./builders/bot-checks-extract-builder";
export { type BotPrFixPromptInput, buildBotPrFixPrompt } from "./builders/bot-pr-fix-builder";
export {
  type BotPrReviewPromptInput,
  type BotSettledRuling,
  buildBotPrReviewPrompt,
  buildBotTriageRetry,
  buildUntrustedRequestIssue,
  COULD_NOT_START_RULE,
  MAX_EARLIER_THREADS,
  MAX_SETTLED_RULINGS,
} from "./builders/bot-pr-review-builder";
export { buildBotRulingReadPrompt } from "./builders/bot-ruling-builder";
export {
  buildChatAcpInstructions,
  buildChatFeatureMessage,
  buildChatHandoff,
  buildChatInstructions,
  type ChatAcpInstructionsInput,
  type ChatFeatureMessageInput,
  type ChatHandoffInput,
  type ChatInstructionsInput,
} from "./builders/chat-builder";
export type { DecomposePromptInput } from "./builders/decompose-builder";
// Decompose prompt builder — prompt assembly for nax plan / decompose operations.
export { buildDecomposePromptSync } from "./builders/decompose-builder";
// US-003 (nax-flow-send) — the fixed guidance the `nax-flow` provider carries.
export { buildFlowInstructions } from "./builders/flow-builder";
export { buildForgeReadInstructions } from "./builders/forge-read-builder";
// Memory prompt builder — the protocol a session follows for the nax-memory tools,
// the ## Memory index section the chat, ACP and subagent builders carry last, the
// read-only index section a session without those tools (the workflow) carries, and
// the parent chat's own compaction protocol (US-004).
export {
  buildMemoryCompactToolInstructions,
  buildMemoryFullNotice,
  buildMemoryReferenceSection,
  buildMemorySection,
  buildMemoryToolInstructions,
  MEMORY_COMPACT_MODEL_FIELD_DESCRIPTION,
  MEMORY_COMPACT_TOOL_DESCRIPTION,
  type MemoryFullNoticeInput,
  memoryReferenceSectionOf,
  memorySectionOf,
} from "./builders/memory-builder";
// US-010 (memory-compaction) — the one-shot compaction prompt: the candidate notes as a
// fenced data block, the repository facts that date them, and the retire/merge reply contract.
export type { MemoryCompactInput } from "./builders/memory-compact-builder";
export { buildMemoryCompactPrompt } from "./builders/memory-compact-builder";
export type { MemoryCompactMergeInput } from "./builders/memory-compact-merge-builder";
export { buildMemoryCompactMergePrompt } from "./builders/memory-compact-merge-builder";
// One-line transcript summaries of the background notices the builders above write.
export { summarizeBackgroundNotice } from "./builders/notice-summary";
export type { OneShotRole } from "./builders/one-shot-builder";
// One-shot prompt builder — escape hatch for structurally trivial prompts.
// Used by router and decomposer.
export { OneShotPromptBuilder } from "./builders/one-shot-builder";
export type { PackageSummary, PlanningPromptParts } from "./builders/plan-builder";
// Plan prompt builder — centralises planning prompt construction.
export { PlanPromptBuilder } from "./builders/plan-builder";
// US-007 (SPEC-lazy-rules-delivery) — the run's project-context override section,
// carried by the story brief and the branch review package.
export { buildProjectContextSection } from "./builders/project-context-builder";
export type { FailureRecord, RectifierTrigger } from "./builders/rectifier-builder";
// Rectifier prompt builder — cross-domain rectification for TDD, verify, and review triggers.
export { CONTRADICTION_ESCAPE_HATCH, RectifierPromptBuilder } from "./builders/rectifier-builder";
export { type ReviewerCommandEntry, reviewerCommandsSection } from "./builders/reviewer-commands-section";
export type { ChangedFileRuleGroup, RuleHold, RulesIndexEntry } from "./builders/rules-index-builder";
// US-003 (SPEC-lazy-rules-delivery) — the rules index section of a workflow brief.
// US-005 and US-006 add the delivered-rule and changed-file sections here.
// US-005 (SPEC-lazy-rules-delivery) — the delivered-rule text a native session
// is handed for a governed file. US-006 — the changed-file rules section a
// review package carries. US-002 (chat-transcript-honesty) — `summarizeRuleHold`
// reads that text back for the chat's held-write card.
export {
  buildChangedFileRulesSection,
  buildRuleDeliveryText,
  buildRulesIndexSection,
  summarizeRuleHold,
  toRulesIndexEntry,
} from "./builders/rules-index-builder";
export { buildRunAskNotice } from "./builders/run-ask-builder";
// Setup prompt builder — LLM-driven nax init config generation.
export { SetupPromptBuilder } from "./builders/setup-builder";
export {
  buildCommandMessage,
  buildSkillInvocationMessage,
  buildSkillsInstructions,
  cleanIndexDescription,
  MAX_SKILLS_INDEX_ENTRIES,
} from "./builders/skills-builder";
export { buildSourceRootsSection } from "./builders/source-roots-builder";
export type { TimeoutRetryInput } from "./builders/timeout-retry-builder";
// Timeout-retry prompt builder — informed retry prompt conditioned on whether the
// working tree changed during the timed-out attempt (US-003).
export { timeoutRetry } from "./builders/timeout-retry-builder";
// A5 workflow mode — story brief and implementer-session prompts (spec §6).
export type { BranchReviewPromptInput } from "./builders/workflow-branch-builder";
export {
  buildBranchDiffPartsNote,
  buildBranchPackageReadingNote,
  buildWorkflowBranchCoverageRetry,
  buildWorkflowBranchFixPrompt,
  buildWorkflowBranchReReviewPrompt,
  buildWorkflowBranchReviewPrompt,
  buildWorkflowBranchVerdictMismatchRetry,
} from "./builders/workflow-branch-builder";
// US-004 (chat-workflow-state) — the fixed "nax loop" section of a chat session.
// US-003 (chat-publish-held-drafts) — the one held-draft item formatter every call site shares.
// US-004 (chat-publish-held-drafts) — the held draft a completion notice guides the agent through.
export type {
  HeldItem,
  JobNoticeHeld,
  JobNoticeInput,
  WorkflowInstructionsInput,
} from "./builders/workflow-builder";
export {
  buildJobNotice,
  buildJobsInstructions,
  buildWorkflowInstructions,
  HELD_ITEMS_NAMED,
  heldItemList,
  heldItemNoun,
} from "./builders/workflow-builder";
// US-004 — the CI repair's own brief, and the rules it must never break.
export {
  buildWorkflowCiRepairPrompt,
  CI_REPAIR_NO_SHORTCUTS_RULE,
  CI_REPAIR_NON_REPRODUCIBLE_OUTCOME,
  CI_REPAIR_STEP_REPRODUCTION_RULE,
} from "./builders/workflow-ci-repair-builder";
export type { WorkflowBriefInput, WorkflowPromptFinding } from "./builders/workflow-implementer-builder";
export {
  buildWorkflowAnswerPrompt,
  buildWorkflowBrief,
  buildWorkflowContinuePrompt,
  buildWorkflowFixPrompt,
  buildWorkflowImplementPrompt,
  buildWorkflowReportPrompt,
  buildWorkflowRestartPrompt,
  FIX_PROTECTED_PATHS_RULE,
  GATE_INTEGRITY_RULE,
  REPAIR_VERIFICATION_RULE,
  WORKFLOW_ARTIFACTS_RULE,
  WORKFLOW_REPLY_CONTRACT,
} from "./builders/workflow-implementer-builder";
// A5 workflow mode — the shared code-quality checklist both reviewer prompts embed (US-001).
export {
  WORKFLOW_BEYOND_DIFF_SECTION,
  WORKFLOW_DESIGN_DECISIONS_ITEM,
  WORKFLOW_ENUMERATION_INSTRUCTION,
  WORKFLOW_QUALITY_CHECKLIST,
} from "./builders/workflow-quality-checklist";
export { buildWorkflowReReviewPrompt } from "./builders/workflow-re-review-builder";
export type { WorkflowStoryGateStates } from "./builders/workflow-story-review-builder";
export {
  buildWorkflowReviewJsonRetry,
  buildWorkflowReviewJsonRetryCondensed,
  buildWorkflowStoryReviewPrompt,
  buildWorkflowVerdictMismatchRetry,
  VERDICT_MISMATCH_SENTENCES,
} from "./builders/workflow-story-review-builder";
export type { ComposeInput } from "./compose";
// Wave 1 composition utilities — slot-ordered assembly and serialisation.
export { composeSections, join } from "./compose";
export type { SchemaDescriptor } from "./core/sections/json-schema";
export type { RoutingCandidate } from "./core/sections/routing-candidates";
// Core types — re-exported for callsites that need them
export type { PromptSection, SectionSlot } from "./core/types";
export { SLOT_ORDER } from "./core/types";
// Out-of-scope section — shared by the story sections.
export { buildOutOfScopeLines } from "./sections";
