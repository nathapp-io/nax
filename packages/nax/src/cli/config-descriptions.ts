/**
 * Configuration Field Descriptions
 *
 * Human-readable descriptions for all configuration fields.
 * Extracted from config-display.ts for better maintainability.
 */

export const FIELD_DESCRIPTIONS: Record<string, string> = {
  // Top-level
  version: "Configuration schema version",
  auth: "Global-only authentication credential source configuration",
  "auth.source": 'Credential source: "file" (default) or "exec" helper',
  "auth.exec": "Exec credential helper settings; nax appends the get operation",
  "auth.exec.command": "Argument vector for the credential helper, executed without a shell",
  "auth.exec.timeoutMs": "Credential helper timeout in milliseconds (1000–60000; default 10000)",
  "auth.onChange": 'Credential-change behavior: "warn" (default) or "refuse"',

  // Models
  models:
    "Per-agent model map defining tier assignments. Maps agent names to their available tiers (fast/balanced/powerful). Example: { claude: { fast: 'haiku', balanced: 'sonnet', powerful: 'opus' } }",
  "models.claude": "Claude agent tier definitions (fast/balanced/powerful)",
  "models.claude.fast": "Fast model for lightweight tasks (e.g., haiku)",
  "models.claude.balanced": "Balanced model for general coding (e.g., sonnet)",
  "models.claude.powerful": "Powerful model for complex tasks (e.g., opus)",

  // Auto mode
  autoMode:
    "Auto mode configuration for agent orchestration. Enables multi-agent routing with model tier selection per task complexity and escalation on failures.",
  "agent.default": "Default agent used when no routing override applies (e.g., 'claude', 'codex', 'gemini').",
  "agent.fallback": "Agent fallback configuration — automatic agent swap on primary failure.",
  "agent.fallback.map":
    'Keyed fallback chain: primary agent → ordered list of candidates to try on availability failure. Example: { "claude": ["codex", "gemini"] }',
  "agent.fallback.enabled": "Enable automatic fallback to candidate agents on primary failure.",
  "agent.fallback.maxHopsPerStory": "Maximum agent swaps per story, shared by all of its operations (default 2).",
  "autoMode.complexityRouting":
    "Model tier routing rules mapped to story complexity levels. Determines which model (fast/balanced/powerful) to use based on task complexity: simple → fast, medium → balanced, complex → powerful, expert → powerful.",
  "autoMode.complexityRouting.simple": "Model tier for simple tasks (low complexity, straightforward changes)",
  "autoMode.complexityRouting.medium": "Model tier for medium tasks (moderate complexity, multi-file changes)",
  "autoMode.complexityRouting.complex": "Model tier for complex tasks (high complexity, architectural decisions)",
  "autoMode.complexityRouting.expert":
    "Model tier for expert tasks (highest complexity, novel problems, design patterns)",
  "autoMode.escalation":
    "Escalation settings for failed stories. When a story fails after max attempts at current tier, escalate to the next tier in tierOrder. Enables progressive use of more powerful models.",
  "autoMode.escalation.enabled": "Enable tier escalation on failure",
  "autoMode.escalation.tierOrder":
    'Ordered tier escalation chain with per-tier attempt budgets. Format: [{"tier": "fast", "attempts": 2}, {"tier": "balanced", "attempts": 2}, {"tier": "powerful", "attempts": 1}]. Allows each tier to attempt fixes before escalating to the next.',
  "autoMode.escalation.escalateEntireBatch":
    "When enabled, escalate all stories in a batch if one fails. When disabled, only the failing story escalates (allows parallel attempts at different tiers).",

  // Routing
  routing: "Model routing strategy configuration",
  "routing.strategy": "Routing strategy: keyword | llm",
  "routing.router.mode": "Story router mode: off (default), shadow (record only), apply (apply per precedence)",
  "routing.router.precedence":
    "In apply mode: router (default) replaces the plan profile; plan preserves an existing plan profile",
  "routing.router.timeoutMs": "Positive integer timeout for one story router call in milliseconds (default 5000)",
  "routing.classifier":
    "Story classifier. Shadow mode only records a starting-rung decision in the PRD; apply mode makes the decision's rung the story's starting tier (fallbacks keep today's routing; escalation is unchanged). When enabled, story title and description are sent to the models named in routing.classifier.model.",
  "routing.classifier.mode":
    "Classifier mode: off (default, nothing runs), shadow (record a decision only), apply (the decision's rung sets each story's starting tier; fallbacks keep today's routing)",
  "routing.classifier.precedence":
    'In apply mode, "classifier" (default) starts every story on the classifier\'s rung; "plan" keeps a planner profile pick (profileModelTier) when the PRD has one',
  "routing.classifier.model":
    'Model used to classify stories, as "provider/model", or an ordered fallback list tried in turn when a model gives no usable answer. Unset means every decision falls back. Story text is sent to these models.',
  "routing.classifier.timeoutMs": "Positive integer timeout for one classify call in milliseconds",
  "routing.classifier.minConfidence":
    "Minimum classifier confidence (0..1); below it the decision uses fallbackLevel and records a low-confidence fallback",
  "routing.classifier.fallbackLevel":
    "Level (1..3) recorded when the classifier is unavailable or not confident enough",
  "routing.classifier.floorFlags":
    'Classifier flags that lift an otherwise level-1 story to level 2: "novel_algorithm" (default) and/or "security_critical"; [] means no floor',
  "routing.classifier.floorAcCount":
    "A story with at least this many acceptance criteria never gets level 1 (it is lifted to level 2); unset means no such floor; fallback decisions are not affected",
  "routing.classifier.thresholds": "Difficulty score cut points that map the classifier score to a level",
  "routing.classifier.thresholds.level2At": "Difficulty score at or above which the decision is level 2",
  "routing.classifier.thresholds.level3At": "Difficulty score at or above which the decision is level 3",
  "routing.llm": "LLM-based routing settings",
  "routing.llm.model":
    'Model selector for routing decisions. Accepts a tier string (for example "fast") or an explicit object like { agent: "codex", model: "gpt-5.4" }.',
  "routing.llm.fallbackToKeywords": "Fall back to keyword routing on LLM failure",
  "routing.llm.cacheDecisions": "Cache routing decisions per story ID",
  "routing.llm.mode": "Routing mode: one-shot | per-story | hybrid",

  // Bot
  bot: "Pull request bot review and fix settings",
  "bot.gateRepairRounds": "Maximum bot gate repair rounds (defaults to 1); zero disables repair",
  "bot.costLimit": "Bot run cost limit in USD (defaults to 5)",
  "bot.blockingTriggers":
    'Finding trigger classes that can hold readiness: "normal", "off-contract", "version-skew", "backend-fault", "own-concurrency", "adversarial" or "manual" (default ["normal", "own-concurrency"]). A critical or important finding whose trigger is outside the set is listed as residual in the review summary instead of opening an inline thread. A collaborator can override the set for one PR with a top-level comment whose first line is "blocking triggers: <class>[, <class>...]"',
  "bot.chainNoticeGeneration":
    "Finding generation at which the fix summary reports that the findings are chasing their own fixes (default 2)",
  "bot.models": "Per-role model overrides for bot commands; --model takes precedence",
  "bot.models.rulings": "Model for interpreting collaborator replies as candidate rulings; defaults to fast",
  "bot.models.checks":
    "Model for extracting check and dependency-install commands from instruction files; defaults to fast",
  "bot.models.review":
    "Bot review model; falls back to workflow.models.branchReview, then finish.reviewers.quality, then the operation default tier",
  "bot.models.fix":
    "Bot fix model; falls back to workflow.models.branchFix, then finish.reviewers.fix, then the operation default tier",

  // Workflow (A5)
  workflow:
    "Workflow mode settings (single implementer + bounded review loop). Read only when execution.mode is workflow. Root-only",
  "workflow.models": "Per-role model overrides for workflow mode",
  "workflow.models.storyReview":
    "Model for the per-story review in workflow mode; unset falls back to review.semantic.model",
  "workflow.models.branchReview":
    "Model for the branch-level review in workflow mode; unset falls back to finish.reviewers.quality",
  "workflow.models.branchFix":
    "Model for branch-level fixes in workflow mode; unset falls back to finish.reviewers.fix",
  "workflow.maxFixRounds":
    "Max review-fix rounds per story in workflow mode (default 5); early rounds reuse the warm implementer session, later rounds start fresh one tier up",
  "workflow.maxBranchFixRounds":
    "Max branch-fix rounds after the feature's branch review in workflow mode (default 2); each round fixes the findings still open or introduced by the last fix, then re-reviews them. 0 skips the branch fix and sends findings to adjudication",
  "workflow.finalGateRepairRounds":
    "Max repair rounds when the final repo gates turn red after a branch fix while the first repo-gate pass was green (default 1); 0 publishes the red gates without a repair",
  "workflow.ciRepairRounds":
    "Max repair rounds when the CI of the published pull request failed (default 1); each round repairs the failed checks, then the gates and the publish run again. 0 publishes the failed CI without a repair",
  "workflow.preflight": "Run the workflow preflight checks before implementing (default true)",
  "workflow.publish":
    'What publishing does after the final gates: "pr" (default) pushes, opens or promotes the PR and waits for CI; "push" pushes and waits for CI but opens no PR (the caller owns the PR); "none" pushes nothing and stays local. Root-only',
  "workflow.prBase": "Branch new pull requests target; unset leaves the forge default branch unchanged",
  "workflow.ci": "When CI runs, and the workflow a final-mode run dispatches",
  "workflow.ci.mode":
    'When CI runs: "per-push" (default) waits for the checks of every push; "final" starts one CI run on the head that is about to be marked ready, so a draft PR spends no CI. A head with no final run reads as deferred and keeps the PR a draft',
  "workflow.ci.dispatchWorkflow":
    "GitHub only: the workflow file name or id that final mode dispatches with workflow_dispatch (for example ci.yml); unset leaves a GitHub final run unavailable, and GitLab never needs it",
  "workflow.timeouts": "Timeouts for workflow mode phases",
  "workflow.timeouts.implementMs": "Timeout for the implement phase in milliseconds (default 3600000)",
  "workflow.timeouts.fixMs": "Timeout for each fix phase in milliseconds (default 3600000)",
  "workflow.timeouts.reportMs":
    "Timeout for the turn that asks a warm session to write its missing report.md, in milliseconds (default 600000)",
  "workflow.timeouts.reviewMs": "Timeout for each review phase in milliseconds (default 1800000)",
  "workflow.timeouts.ciWaitMs": "Max time to wait for CI in milliseconds (default 1200000)",
  "workflow.timeouts.ciPollMs": "Interval between CI status polls in milliseconds (default 30000)",
  "workflow.review": "Review settings: coverageRetries and parallelWithSuite",
  "workflow.review.parallelWithSuite":
    "Run story review beside the full suite (default false); use only when suite outputs are gitignored, because the reviewer tree guard can remove non-ignored files changed during review.",
  "workflow.review.coverageRetries":
    "Coverage re-prompts the branch review gets when its reply leaves a required file unread (default 3); this budget is separate from the JSON-shape retry and stops early once a retry covers no more files. 0 disables it",
  "workflow.itemPublish":
    "Pacing of the post-publish item-thread writes, so a publish of many threads stays under the forge's secondary rate limits",
  "workflow.itemPublish.writeGapMs":
    "Milliseconds to wait before every item-thread write except the first of the publish (default 1000, minimum 0); the gap of the first write is not paid",
  "workflow.itemPublish.retryBackoffMs":
    "Milliseconds to wait before retrying an item-thread write the forge rejected with a rate limit or an HTTP 422 (default 60000, minimum 0); every other error is not retried",
  "workflow.itemPublish.maxRetries":
    "Retries per item-thread write after a retryable rejection (default 2, minimum 0); 0 retries the write once and lets the rejection through, and one write may override it",
  "workflow.itemPublish.maxWaitMs":
    "Total milliseconds of pacing one publish may spend on gaps and back-offs (default 300000, minimum 0); a paced write whose wait would exceed it is refused, while the item index write is always still tried",
  "workflow.interruptRetry":
    "What nax does when an implementer turn hits its step limit: it sends a continue turn on the same warm session, so the work already on disk is not lost",
  "workflow.interruptRetry.maxAttempts":
    "Max continue turns after an interrupted implementer turn (default 1); 0 turns the continue off and nax falls back to auto-committing the dirty tree",
  "workflow.interruptRetry.budgetMultiplier":
    "Budget of each continue turn as a fraction of the limit that was hit, greater than 0 and at most 1 (default 0.5)",
  "advisor.callers.botFixChain":
    "Consult the advisor on each blocking chain finding before nax bot fix runs the fixer: fix, waive or hold (default false)",
  "advisor.fallbackModels":
    "Models tried in order after advisor.model fails (quota, error, timeout, unparseable); default is none",

  // Execution
  execution: "Execution limits and timeouts",
  "execution.mode":
    'Run mode: "workflow" (default) runs the A5 single-implementer review loop configured by `workflow`; "pipeline" (deprecated) runs the per-story pipeline. Root-only',
  "execution.iterationDelayMs": "Delay between iterations in milliseconds",
  "execution.costLimit": "Max cost in USD before pausing execution (override per run with `nax run --max-cost`)",
  "execution.sessionTimeoutSeconds": "Timeout per agent coding session in seconds",
  "execution.maxStoriesPerFeature": "Max stories per feature (prevents memory exhaustion)",
  "execution.contextProviderTokenBudget": "Token budget for plugin context providers",
  "execution.lintCommand": "Lint command override (null=disabled, undefined=auto-detect)",
  "execution.typecheckCommand": "Typecheck command override (null=disabled, undefined=auto-detect)",
  "execution.rectification": "Attempt limits — only maxAttemptsTotal and fullSuiteTimeoutSeconds are read",
  "execution.rectification.maxAttemptsTotal":
    "Total attempt cap per story before human review is requested (default: 12)",
  "execution.rectification.fullSuiteTimeoutSeconds": "Timeout for full test suite run in seconds",
  "execution.regressionGate": "Regression gate settings (full suite after scoped tests)",
  "execution.regressionGate.enabled": "Enable full-suite regression gate",
  "execution.regressionGate.timeoutSeconds": "Timeout for regression run in seconds",
  "execution.commandInterceptor":
    "Route tool commands through an external filter to shrink their output. Off by default.",
  "execution.commandInterceptor.enabled":
    "Master switch for command interception. Off by default: interception changes what the agent sees, so it does not switch on merely because the provider is installed. This is the only switch — there is no CLI flag or env override. Flip it here, run the same story twice, and compare cost-ledger spend to judge whether it earns its place.",
  "execution.commandInterceptor.git.verbs":
    "Git subcommands eligible for interception. Measured values: log and diff. status and blame measured no benefit; show is excluded for changing git's exit code.",
  "execution.commandInterceptor.bash.enabled":
    "Opt-in for the BASH site (US-002). When true, the model-authored Bash string is routed through the provider's `rewrite` before it runs. Requires execution.commandInterceptor.enabled to be true — leaving it false with bash.enabled: true is a config load error.",
  "execution.bashApproval":
    "How agent Bash commands are approved: raw (screened only), gated (policy decides), escalate (a human decides on ask). Root-only (ADR-031)",
  "execution.approvalTimeout":
    "Milliseconds an interactive permission prompt waits before denying (30000-3600000). Root-only (ADR-031)",
  "execution.permissions.<stage>.bashApproval": "Per-stage override of execution.bashApproval; stays per-package",
  "execution.sandbox": "OS sandbox for agent-authored commands. Root-only (ADR-031)",
  "execution.sandbox.enabled": "Run agent Bash/Exec commands inside the OS sandbox",
  "execution.sandbox.backend": "Sandbox backend implementation",
  "execution.sandbox.filesystem": "Filesystem policy additions for the sandbox",
  "execution.sandbox.filesystem.allowWrite": "Extra literal paths the sandbox may write (no glob characters)",
  "execution.sandbox.filesystem.denyRead": "Extra literal paths the sandbox may not read (no glob characters)",
  "execution.sandbox.filesystem.allowSharedTmp":
    "Also grant the shared temp directories (os.tmpdir(), /tmp) to sandboxed commands. Off by default: temp writes stay inside this run's own temp root",
  "execution.sandbox.network": "Network policy for sandboxed commands",
  "execution.sandbox.network.allowedDomains": "Domains sandboxed commands may reach; absent means open",
  "execution.sandbox.network.allowLocalBinding":
    "Allow sandboxed commands to reach loopback ports. Defaults on when allowedDomains is set; set false to keep loopback closed",
  "execution.sandbox.credentials":
    "Environment variables the sandbox masks: a sandboxed command sees a per-command dummy, and the sandbox proxy swaps in the real value only for the hosts listed for that variable",
  "execution.sandbox.credentials.maskedEnv":
    "Masked variables: each name plus the hosts its real value may be sent to. The real value comes from the configured exec credential helper, never from config",
  "execution.commandSafety": "Command classifier: shadow rows, plus the optional flag-for-review guard",
  "execution.commandSafety.shadow": "Classifier endpoint settings; absent means off",
  "execution.commandSafety.shadow.url": "Classifier URL (loopback unless allowRemote)",
  "execution.commandSafety.shadow.model":
    'Classifier model as "provider/model", called with `nax auth login` credentials; set exactly one of url or model, requires allowRemote',
  "execution.commandSafety.shadow.timeoutMs": "Per-command classifier timeout in milliseconds",
  "execution.commandSafety.shadow.authEnv": "Name of the environment variable holding the classifier auth token",
  "execution.commandSafety.shadow.allowRemote":
    "Allow a non-loopback classifier URL. Sends every agent command verbatim off-host",
  "execution.commandSafety.guard": "Opt-in flag-for-review guard; reuses the shadow's classifier",
  "execution.commandSafety.guard.threshold":
    "Rule-or-mean score cut at which the guard flags a command (0, 1]; 0.75 by default",

  // Quality
  quality: "Quality gate configuration",
  "quality.commands": "Custom quality commands",
  "quality.commands.typecheck": "Custom typecheck command",
  "quality.commands.lint": "Custom lint command",
  "quality.commands.coverage": "Custom coverage command",
  "quality.commands.lintScoped": "Scoped lint command template for story-owned files (supports {{files}})",
  "quality.commands.test": "Custom test command",
  "quality.commands.build": "Custom build command",
  "quality.commands.e2e": "Host-side end-to-end journey gate (runs last, outside the agent sandbox)",
  "quality.commands.e2eSetup": "One-time host bootstrap for the e2e gate; never run by an agent",
  "quality.forceExit": "Append --forceExit to test command (prevents hangs)",
  "quality.detectOpenHandles": "Append --detectOpenHandles on timeout",
  "quality.detectOpenHandlesRetries": "Max retries with --detectOpenHandles",
  "quality.gracePeriodMs": "Grace period in ms after SIGTERM before SIGKILL",
  "quality.drainTimeoutMs": "Deadline in ms to drain stdout/stderr after kill",
  "quality.shell": "Shell to use for verification commands",
  "quality.stripEnvVars": "Environment variables to strip during verification",
  "quality.extraStripEnvVars": "Names added to quality.stripEnvVars from every config layer",

  // TDD
  tdd: "Test-driven development configuration",
  "tdd.strategy": 'TDD strategy: auto | strict | lite | off | simple ("tdd-simple" is accepted for simple)',
  "tdd.greenfieldDetection": "Force tdd-simple on projects with no test files",

  // Constitution
  constitution: "Constitution settings (core rules and constraints)",
  "constitution.enabled": "Enable constitution loading and injection",
  "constitution.path": "Path to constitution file (relative to nax/ directory)",
  "constitution.maxTokens": "Maximum tokens allowed for constitution content",
  "constitution.skipGlobal": "Skip loading global constitution",

  // Review
  review: "Review phase configuration",
  "review.enabled": "Enable review phase",
  "review.checks": "List of checks to run (typecheck, lint, test, build, semantic)",
  "review.commands": "Custom commands per check",
  "review.commands.typecheck": "Custom typecheck command for review",
  "review.commands.lint": "Custom lint command for review",
  "review.commands.lintScoped": "Scoped lint command template for review (supports {{files}})",
  "review.commands.test": "Custom test command for review",
  "review.commands.build": "Custom build command for review",
  "review.semantic": "Semantic review configuration (code quality analysis)",
  "review.semantic.model":
    'Model selector for semantic review. Accepts a tier string ("fast" | "balanced" | "powerful") or an explicit object like { agent: "codex", model: "gpt-5.4" }.',
  "review.adversarial.model":
    "Model selector for adversarial review. Accepts a tier string or an explicit { agent, model } pin.",
  "review.semantic.diffMode":
    "How the semantic reviewer accesses the git diff. 'ref' (default) passes only the git ref and file list — the reviewer fetches the full diff via tools. 'embedded' includes the diff in the prompt (truncated at 50KB).",
  "review.semantic.resetRefOnRerun":
    "When true, clears storyGitRef on failed stories during re-run initialization so the ref is re-captured at the next story start. Prevents cross-story diff pollution when multiple stories exhaust all tiers and are re-run. Default: false.",
  "review.semantic.rules": "Custom semantic review rules to enforce",
  "review.semantic.substantiation":
    "Semantic evidence substantiation settings. Controls same-session recovery when a blocking finding's verified quote does not match the file on disk.",
  "review.semantic.substantiation.requote":
    "When true, semantic review asks the same reviewer session for one verbatim 1-3 line quote before downgrading an unmatched blocking finding.",
  "review.semantic.substantiation.maxRequotes":
    "Maximum number of same-session requote turns allowed per semantic review. Keeps worst-case cost bounded when multiple findings need evidence recovery.",

  // Plan
  plan: "Planning phase configuration",
  "plan.model":
    'Model selector for planning. Accepts a tier string or an explicit object like { agent: "codex", model: "gpt-5.4" }.',

  // Context
  context: "Context injection configuration",
  "context.fileInjection":
    "Mode: 'disabled' (default, MCP-aware agents pull context on-demand) | 'keyword' (legacy git-grep injection for non-MCP agents). Set context.fileInjection in config.",
  "context.testCoverage": "Test coverage context settings",
  "context.testCoverage.enabled": "Enable test coverage context injection",
  "context.testCoverage.detail": "Detail level: names-only | names-and-counts | describe-blocks",
  "context.testCoverage.maxTokens": "Max tokens for test summary",
  "context.testCoverage.testDir": "Test directory relative to workdir",
  "context.testCoverage.testPattern": "Glob pattern for test files",
  "context.testCoverage.scopeToStory": "Scope test coverage to story-relevant files only",
  "context.autoDetect": "Auto-detect relevant files settings",
  "context.autoDetect.enabled": "Enable auto-detection of relevant files",
  "context.autoDetect.maxFiles": "Max files to auto-detect",
  "context.autoDetect.traceImports": "Trace imports to find related files",
  "context.rules": "Run-level rules override (root-only: a per-package config cannot change it)",
  "context.rules.delivery":
    'Rule delivery in workflow mode: "index" (default — rules are listed in the brief and their bodies are pushed when a governing file is read or written) or "push" (every rule body is carried in the brief)',
  "context.rules.overrideDir":
    "Rules override directory: absolute or ~/-prefixed, laid out like .nax/rules/. Validated at run start; a missing directory fails the run",
  "context.rules.overrideMode": 'How override rules combine with the repo rules: "merge" (default) or "replace"',
  "context.projectContext":
    "Run-level project-context override file (root-only: a per-package config cannot change it)",
  "context.projectContext.file":
    "Markdown file delivered as project context: absolute or ~/-prefixed, at most 32768 bytes. Validated at run start",
  "context.projectContext.mode": 'How the file combines with the run\'s context: "append" (default) or "replace"',

  // Plugins
  plugins: "Plugin configurations",

  // Interaction
  interaction: "Interaction plugin configuration",
  "interaction.plugin": "Plugin to use for interactions (default: cli)",
  "interaction.config": "Plugin-specific configuration",
  "interaction.defaults": "Default interaction settings",
  "interaction.defaults.timeout": "Default timeout in milliseconds",
  "interaction.defaults.chatAskFallbackMs":
    "Delay in milliseconds before offering a terminal approval to the interaction chain",
  "interaction.defaults.chatTaskNoticeTurns":
    "Ended background-task notices that may wake the chat agent in a row before the user sends a message (0 = no limit)",
  "interaction.defaults.fallback": "Default fallback behavior: continue | skip | escalate | abort",
  "interaction.triggers": "Enable/disable built-in triggers",

  // Precheck
  precheck: "Precheck configuration (run before analysis)",
  "precheck.storySizeGate": "Story size gate settings",
  "precheck.storySizeGate.enabled": "Enable story size gate",
  "precheck.storySizeGate.maxAcCount": "Max acceptance criteria count before flagging",
  "precheck.storySizeGate.maxDescriptionLength": "Max description character length before flagging",
  "precheck.storySizeGate.maxBulletPoints": "Max bullet point count before flagging",
  "precheck.storySizeGate.action":
    "Action when stories exceed size thresholds: 'block' (fail-fast, Tier 1), 'warn' (non-blocking, Tier 2), 'skip' (disable gate)",
  "precheck.storySizeGate.maxReplanAttempts": "Max replan attempts before escalating (default: 3)",

  // Prompts

  // Agent protocol
  agent: "Agent protocol configuration (ACP-003)",
  "agent.protocol": "Protocol for agent communication: 'acp' (default) | 'native' | 'hybrid'",
  "agent.modelAliases":
    'Map of a Claude Code model name to a nax model id or an ACP agent target, e.g. { sonnet: "anthropic/claude-sonnet-5-5", reviewer: "acp:codex/gpt-6.1-terra[high]" }. Each value is either "provider/model" or "acp:<agent>[/<model>]" (agent: claude, codex, cursor), with an optional [effort] suffix. An alias always wins over the models.native tier step. Config model positions reference an alias as @name or @name[effort]; an alias is a model id, never a tier. Default: {}.',
  "agent.acpSubagents":
    'Settings for the ACP subagents a chat session may run, e.g. { profile: "review" }. Omit for the per-agent default; an alias pointing at an acp:<agent> target is what selects the subagent.',
  "agent.acpSubagents.profile":
    "Permissions profile for ACP subagents: 'review' | 'read' | 'ask' | 'full'. Omit to use the profile derived per agent file ('review' and 'read' are read-only).",
  "agent.acp": "ACP agent transport settings (claude, codex, cursor, opencode, gemini, pi)",
  "agent.native.instructionFileName":
    "Repository instruction filename (default: AGENTS.md). Custom Markdown basenames load without AGENTS/CLAUDE fallbacks.",
  "agent.native.gateway":
    "Global-only. Route native provider requests through one gateway, which then sends them on. Store the gateway key with `nax auth import` under the id `gateway`, or set the NAX_GATEWAY_KEY environment variable. This block holds no secret.",
  "agent.native.gateway.url":
    "Gateway base URL. A routed request goes to <url>/p/<provider><path and query>. https, or loopback http; remote plain http requires allowInsecureHttp: true. Credentials in the URL are rejected.",
  "agent.native.gateway.allowInsecureHttp":
    "Explicitly allow a remote plaintext http gateway. WARNING: sends the gateway key unencrypted; inert for https and loopback.",
  "agent.native.gateway.providers":
    "Provider ids to route through the gateway. Omit to route every provider, openai-codex included; the gateway must hold a ChatGPT sign-in for openai-codex. Listing one provider means listing every provider you want routed, the others go direct; the id `gateway` is reserved and never routed.",
  "agent.native.gateway.keyEnv":
    "Environment-variable name holding the gateway key when no stored credential exists (default: NAX_GATEWAY_KEY). Never store the secret value here.",
  "agent.native.gateway.tagHeader":
    "Optional request header carrying the feature/story tag, so gateway traffic can be attributed. Must be an HTTP header token and not a credential header name.",
  "agent.native.gateway.fallback":
    'When the gateway cannot be reached, "direct" sends routed requests to the provider with nax’s own credential. A rejected gateway key or reached gateway limit never falls back.',
  "agent.native.catalogOverrides":
    "Native only. Explicit catalog entries for model ids newer than the bundled pi-ai snapshot, plus optional provider-wide baseUrl/headers.",
  "agent.native.catalogOverrides.baseUrl":
    "Provider-wide endpoint redirect. WARNING: applies to EVERY model of that provider, bundled ones included, and the provider's stored credential is sent to this host. https or loopback http; remote http requires allowInsecureHttp: true. Credentials in the URL are always rejected.",
  "agent.native.catalogOverrides.authEnv":
    "Environment-variable name supplying this provider's bearer credential when no stored credential exists. Precheck warns when unset and names its destination; never store the secret value here.",
  "agent.native.catalogOverrides.allowInsecureHttp":
    "Explicitly allow remote plaintext http endpoints. WARNING: sends this provider's credential unencrypted; inert for https and loopback.",
  "agent.native.catalogOverrides.headers":
    "Provider-wide extra request headers. REPLACES the provider's headers rather than merging; omit the key to leave them unchanged. May carry credentials, so values are masked in this output.",
  "agent.native.catalogOverrides.input":
    'Model input modalities: a non-empty array of "text" and/or "image"; omit to inherit catalog capabilities.',
  "agent.native.catalogOverrides.thinkingFormat":
    "Per-model thinking wire format (openai-completions only). Omit to inherit the provider format; 'openrouter' sends reasoning.effort (including 'none' at off); use 'qwen-chat-template' for self-hosted servers honouring chat_template_kwargs.enable_thinking.",
  "agent.native.catalogOverrides.thinkingBudgetField":
    "Per-model top-level thinking token budget request field (openai-completions only). Lowercase snake_case, up to 64 characters; omit for no separate budget. Reserved request field names are rejected when the native client is built.",
  "agent.native.catalogOverrides.thinkingBudgets":
    "Per-model positive integer token budgets for minimal/low/medium/high; requires thinkingBudgetField and declared thinkingLevels. xhigh and max use high. Missing levels use pi-ai defaults; budgets are clamped to leave 1024 answer tokens. No budget is sent at off or without a requested level.",
  "agent.native.catalogOverrides.openRouterRouting":
    "OpenRouter-compatible provider routing for one model (nax#2191). Snake_case keys are wire field names sent verbatim. Reach the wire only on protocol: 'openai-completions'. Pair `sort: 'latency'|'throughput'` with `quantizations` — default routing is overwhelmingly a single quantization from a single endpoint, and a sort change may otherwise pick a lower-precision one. Routing changes break run-to-run comparability, so keep them fixed across arms.",
  "agent.native.catalogOverrides.openRouterRouting.sort":
    "Routing strategy — 'price' | 'throughput' | 'latency'. Omit to use OpenRouter's default ordering.",
  "agent.native.catalogOverrides.openRouterRouting.quantizations":
    "Filter endpoints to these quantizations (e.g. ['fp8']). The reproducibility lever: one model id can otherwise be served fp4 on one call and fp8 on the next.",
  "agent.maxInteractionTurns":
    "Max turns in multi-turn interaction loop when interactionBridge is active (default: 10)",
  "agent.usageAudit":
    "Usage audit — write every agent round trip's token usage to a file for auditing (nax#2045). The scopeId join key is populated on the native transport only; ACP rows carry no exact ledger/transcript join.",
  "agent.usageAudit.enabled": "Enable per-round-trip usage audit files (default: false)",
  "agent.usageAudit.dir":
    "Directory to write usage audit files into. Absolute path, or relative to workdir (default: <outputDir>/usage, i.e. ~/.nax/<project>/usage unless outputDir overrides it)",
  "agent.transcriptAudit":
    "Transcript audit — archive a redacted copy of every native session's transcript on close, clean or failed (nax#2453). The live transcript is deleted or retained exactly as before.",
  "agent.transcriptAudit.enabled": "Enable the native transcript archive (default: false)",
  "agent.transcriptAudit.dir":
    "Archive root; each feature gets a subdirectory. Must be an absolute path, used as given (default: <outputDir>/transcript-audit, i.e. ~/.nax/<project>/transcript-audit unless outputDir overrides it)",
  "agent.transcriptAudit.maxRetained":
    "Archived transcripts kept per feature directory, oldest pruned first (default: 200)",
  "agent.spinBreaker": "Repetition breaker — ends a turn that repeats tool calls with no progress (nax#2013)",
  "agent.spinBreaker.enabled": "Enable the repetition breaker (default: true)",
  "agent.spinBreaker.nudgeAfterRepeats": "Repeats since the last new call before the first in-band nudge (default: 25)",
  "agent.spinBreaker.maxNudges": "Nudges to spend before the hard stop (default: 3)",
  "agent.spinBreaker.stopAfterRepeats":
    "Repeats since the last new call at which the turn ends, and the raw per-key backstop (default: 50)",
  "agent.spinBreaker.recentKeyWindow": "How many recent distinct calls count as already seen (default: 64)",
  "agent.spinBreaker.stopAfterSameKeyRepeats":
    "Consecutive repeats of the same call whose result is unchanged before the turn ends (default: 12, 0 disables) — closes the laundering hole where one interleaving call lets a loop reset (nax#2047, nax#2120)",
  "agent.spinBreaker.stopAfterNoProgressSeconds":
    "Seconds with no new call key after which a repeat run ends the turn so a slow spin stops as fail-spin before the tool-call-only idle watchdog cancels it as fail-stale (default: half agent.idleWatchdog.toolCallOnlyIdleTimeoutSeconds, 900 when that watchdog is off; 0 disables) (nax#2017)",

  // MCP
  mcp: "External MCP servers the native agent may call tools on (client only; nax is not an MCP server)",
  "mcp.servers":
    "Map of server id to server block. The id is the tool-name namespace: a tool named search_graph on server codebase-memory is advertised as codebase-memory__search_graph",
  "mcp.servers.<id>.command":
    "Executable to spawn for this MCP server (the stdio form; set exactly one of command or url)",
  "mcp.servers.<id>.url":
    'Endpoint of this MCP server (the url form; set exactly one of command or url). It speaks streamable HTTP unless transport is "sse"',
  "mcp.servers.<id>.transport":
    'Wire protocol of a url server: "http" (streamable HTTP, the default) or "sse" (the 2024-11-05 HTTP+SSE transport). Absent means "http"; never set it on a command server',
  "mcp.servers.<id>.headers":
    "Static request headers sent to an HTTP or SSE MCP server, carried literally with no environment-variable expansion (default: {})",
  "mcp.servers.<id>.oauth":
    'OAuth settings for a url server. Nothing here opens a connection at load: the block reaches the transport through the host\'s auth hook. grant picks interactive sign-in ("authorization_code") or machine sign-in ("client_credentials")',
  "mcp.servers.<id>.oauth.grant":
    '"authorization_code" signs a person in through the browser (a public client with PKCE); "client_credentials" is machine sign-in that spends a client secret (default: authorization_code). client_credentials is global-only',
  "mcp.servers.<id>.oauth.clientId":
    "Pre-registered OAuth client id. Omitted means the client registers dynamically at sign-in (default: dynamic registration)",
  "mcp.servers.<id>.oauth.clientSecretEnv":
    "Name of the environment variable holding this server's client secret: client_credentials only, and global-only — honoured only in the global configuration, ~/.nax/config.json or ~/.nax/config.local.json, and never in a project, profile, per-package or CLI layer. The variable's value is never read at config load",
  "mcp.servers.<id>.oauth.issuer":
    "Authorization server issuer URL, e.g. https://as.example; the client secret is sent only to it. client_credentials only, and global-only: belongs in ~/.nax/config.json",
  "mcp.servers.<id>.oauth.scope":
    "Scope requested at sign-in and for client credentials. Omitted means the server's own default scope",
  "mcp.servers.<id>.oauth.callbackPort":
    "Fixed loopback port (1-65535) for the authorization_code sign-in redirect. Omitted means an ephemeral port; callbackPort applies only to authorization_code",
  "mcp.servers.<id>.args": "Arguments passed to the command (default: [])",
  "mcp.servers.<id>.env": "Environment overlaid on the inherited environment for this server (default: {})",
  "mcp.servers.<id>.stages":
    'Pipeline stages this server attaches to, e.g. ["run", "review"]. ["*"] means every stage. Empty (the default) means the server is configured but never advertised. There is no \'implement\' stage - implementation runs under \'run\'',
  "mcp.servers.<id>.allowedTools":
    "Optional narrowing to specific tool names. Omitted means every tool present in .nax/mcp-lock.json is grantable",
  "mcp.servers.<id>.timeoutMs": "Per-call timeout in milliseconds (default: 60000)",
  "mcp.servers.<id>.enabled":
    "Kill switch. false means the server is not connected, not locked and contributes no tools (default: true)",

  // Memory
  memory: "Repository-wide memory the chat surfaces may read and write",
  "memory.enabled":
    "Master switch. false means no memory host, no memory tools, no index section and no sync (default: true)",
  "memory.provider":
    'Where notes live: "local" keeps them in the local mirror, "mcp" keeps them on the MCP server named by memory.mcp, "koda" keeps them in the koda project named by memory.koda (default: local)',
  "memory.koda":
    "The koda project that holds this repository's memories and how to reach it. nax chat and koda threads share one memory with koda as the source of truth; nax keeps a per-project mirror of it",
  "memory.koda.url":
    "koda API root including its global prefix, e.g. https://koda.example/api. Global-only: it belongs in ~/.nax/config.json and cannot be set in a project, profile or per-package config. Plain http is accepted only to a loopback host",
  "memory.koda.project":
    "koda project slug (lowercase letters, digits and dashes) that holds this repository's memories. `nax memory link <koda-project>` writes it into the project config; it is allowed in every config layer",
  "memory.koda.headers":
    'Static request headers carrying the agent key to koda, e.g. {"Authorization": "Bearer <key>"}, sent literally with no environment-variable expansion and no auth credential source. Global-only: belongs in ~/.nax/config.json. `nax config` masks every value',
  "memory.mcp.server":
    'Id of the mcp.servers entry that holds the memories. Must be defined in mcp.servers; used when memory.provider is "mcp"',
  "memory.mcp.tools.search": "Tool the memory server exposes to search memories (default: search_memory)",
  "memory.mcp.tools.add": "Tool the memory server exposes to add a memory (default: add_memories)",
  "memory.mcp.tools.forget":
    "Tool the memory server exposes to delete one memory. No default: it is specific to your server, and memory.mcp.args.id must be set with it",
  "memory.mcp.args.query": "Name of the search tool's query argument (default: query)",
  "memory.mcp.args.text": "Name of the add tool's memory-text argument (default: text)",
  "memory.mcp.args.id":
    "Name of the forget tool's memory-id argument. No default; required when memory.mcp.tools.forget is set",
  "memory.writeMode":
    'How an agent save lands: "direct" writes the note immediately, "proposal" queues it for `nax memory approve` (default: direct)',
  "memory.indexBytes":
    "Byte cap for the memory index injected into the chat prompt, 512..262144 (default: 24576). Notes past the cap are omitted and counted",
  "memory.askOnSave": "Ask before nax-memory__save / nax-memory__forget in a guarded native chat (default: true)",
  "memory.inRun":
    "Give `nax run` a run memory: a start sync, the index in the workflow prompts and the memory tools on run-stage sessions. false turns all three off for runs; chat is unaffected (default: true)",
  "memory.compact":
    "Compaction of a nearly-full index. Holds threshold (the fill that counts as nearly full), model (what plans a compaction) and keepArchives (how many archives survive)",
  "memory.compact.threshold":
    "Index fill at or above which memory counts as nearly full, 0 < threshold <= 1. Fill is the larger of the byte ratio and the line ratio of the rendered index (default: 0.8)",
  "memory.compact.model":
    'Model `nax memory compact` plans a compaction with: a tier name such as "balanced", or { "agent": "<agent>", "model": "<model>" } (default: balanced). A chat compaction runs on the conversation\'s own model instead',
  "memory.compact.keepArchives":
    "How many compaction archives `nax memory compact` keeps, newest first, 1..50 (default: 5)",

  // Resources
  "resources.mcpInRun":
    "Attach MCP servers discovered from Claude Code (user, local, project .mcp.json, plugins) to nax run stages, only those pinned in the MCP lock; configured mcp.servers always win on an id clash. Ignored when resources.claudeCode is false (default: false)",
};
