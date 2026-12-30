---
title: Configuration
description: How to configure nax
---

## Configuration

Config is layered — project overrides global:

| File | Scope |
|:-----|:------|
| `~/.nax/config.json` | Global (all projects) |
| `~/.nax/config.local.json` | Global, this machine only — deep-merged over `~/.nax/config.json` |
| `.nax/config.json` | Project-level override |
| `.nax/config.local.json` | Project-level, this machine only — deep-merged over `.nax/config.json` |
| `.nax/mono/<package>/config.json` | Per-package override (monorepos) |

The authoritative source is the Zod schema (`packages/nax/src/config/schemas*.ts`); `DEFAULT_CONFIG` is `NaxConfigSchema.parse({})`. Most keys have a schema default. A few are unset until you add them (`project`, `plugins`, `disabledPlugins`, `generate`). Run `nax config --explain` to see the merged result with field descriptions.

**A project's `.env` and `bunfig.toml`.** The `nax` command starts without the `.env` and `bunfig.toml` of the directory you run it in, so a checkout cannot run code or set variables before you trust it. A provider key kept in a project's `.env` is not seen: store it with `nax auth login`, export it in your shell, or put it in a profile's `.env`. Your project's own `bun` commands still read both files; a test command that is not a Bun program must load `.env` itself.

**Sharing `~/.nax` across machines.** If `~/.nax` is a synced repo, put per-machine settings (an `auth.exec.command` with absolute paths, local cost limits) in `~/.nax/config.local.json` and keep that file out of version control. The global dir is never treated as a project: running nax from a directory under `$HOME` with no nearer `.nax/config.json` loads `~/.nax` once, as the global layer.

**Per-machine project settings.** A committed `.nax/config.json` has to work on every machine and in CI, so a setting true of only one of them belongs in `.nax/config.local.json` — the project-level counterpart of `~/.nax/config.local.json`, deep-merged over `.nax/config.json` for this checkout on this machine. nax gitignores it (`nax init` writes the entry into `.gitignore`, and every run reconciles it into the checkout's own `.git/info/exclude`, so an already-initialised repo is covered without a tracked diff), so never commit it — and nax only ever reads it, so write it by hand. Within the layer order it beats `.nax/config.json` and loses to the profile chain, CLI overrides and a per-package `.nax/mono/<package>/config.json` (merged on top of the root config, local file included). It is read only when `.nax/config.json` exists in the same `.nax/`, and a worktree reads only its own `.nax/`. It may also set `profile`: a local `profile` beats `.nax/config.json`'s, `--profile` and `NAX_PROFILE` still beat both, and `"default"` counts as unset and falls through. The case this exists for is an MCP server the repo commits as a portable stdio entry that one developer runs as a local daemon — a committed `url` would break every other machine and CI:

```json
// .nax/config.json — committed
{ "mcp": { "servers": { "docs": { "command": "npx", "args": ["docs-mcp"] } } } }
```

```json
// .nax/config.local.json — this machine only, never committed
{ "mcp": { "servers": { "docs": { "command": null, "args": null, "url": "http://127.0.0.1:7419/mcp" } } } }
```

`null` deletes a key instead of merging it, so the second file turns the committed stdio server into an HTTP one (its `args` then falls back to the schema default `[]`, which an HTTP server ignores anyway). The two forms cannot be held at once: a server left with both a `command` and a `url` fails the load with `set exactly one of command or url`. `null` deletes the same way on any key, at any depth.

Some blocks are restricted by layer:

- **Root-only** (a package config or package profile that sets them is ignored, and the root value applies): `execution.mode`, `execution.bashApproval`, `execution.approvalTimeout`, `execution.sandbox`, `execution.commandSafety`, `advisor` and `workflow` ([ADR-031](../adr/ADR-031-root-scoped-command-safety-config.md)).
- **Yours in a profile of the same name**: when `~/.nax/profiles/<name>.json` sets `execution.sandbox`, `execution.bashApproval`, `execution.commandSafety`, `execution.permissionProfile`, `execution.permissions`, `agent.acp.shellSandbox`, `agent.acp.codex.fullMode`, `agent.acp.codex.isolateHome`, `agent.acp.gemini.isolateHome` or `agent.acp.opencode.isolateConfig`, the project's `.nax/profiles/<name>.json` and `<name>.env` cannot change that setting; a value in the project's profile is ignored with a warning. With `execution.bashApproval` or `execution.permissionProfile` set, that includes `bashApproval` and `allow` inside a stage of the project profile's `execution.permissions`; with one of the `agent.acp` settings set, it includes the `env` of every model in the project's profile. Every other key of the project's files still wins, and `.nax/config.json` still fills in what your profile leaves out, inside these blocks too.
- **Global-only** (`~/.nax/config.json` or `~/.nax/config.local.json` only; a `.nax/config.json`, `.nax/config.local.json`, profile or package value fails the load): `auth`. Profiles (`profile`, `--profile`, `NAX_PROFILE`) overlay on top — see `nax config profile` in the [CLI reference](cli-reference.md).

**Key options:**

```json
{
  "execution": {
    "costLimit": 30
  },
  "tdd": {
    "strategy": "auto"
  },
  "routing": {
    "strategy": "keyword"
  },
  "quality": {
    "commands": {
      "test": "bun test test/ --timeout=60000",
      "testScoped": "bun test --timeout=60000 {{files}}",
      "lint": "bun run lint",
      "typecheck": "bun x tsc --noEmit"
    }
  }
}
```

### Top-Level Sections

| Section | Key defaults | Purpose |
|:--------|:-------------|:--------|
| `name` / `outputDir` | `""` / `~/.nax/<name>` | Project identity for the output registry (name falls back to the directory name) |
| `models` | `claude`: `haiku`/`sonnet`/`opus`; `native`: `anthropic/claude-haiku-4-5` / `claude-sonnet-5` / `claude-opus-5-5` | Per-agent `fast`/`balanced`/`powerful` model map |
| `agent` | `protocol: "hybrid"`, `default: "native"` | Agent selection, fallback, ACP/native transport, idle watchdog — [below](#agent-configuration) |
| `autoMode` | `complexityRouting`: simple→fast, medium→balanced, complex/expert→powerful; `escalation.enabled: true`, 2 attempts per tier | Tier routing and escalation (fast → balanced → powerful) |
| `autoRoute` | `enabled: false`, `minSamples: 8` | Adjust complexity→tier mapping from run history (see `nax routing calibrate`) |
| `routing` | `strategy: "keyword"` | Story classification — [below](#routing) |
| `execution` | `mode: "workflow"`, `costLimit: 30`, `sessionTimeoutSeconds: 3600`, `permissionProfile: "unrestricted"` | Run cost limit, regression gate, permissions, sandbox. `mode` accepts only `workflow` — [below](#execution-mode) |
| `auth` | unset | Global-only credential source for the `native` agent (`source`: `file`/`exec`, `onChange`: `warn`/`refuse`). See [CLI reference](cli-reference.md) (`nax auth`) |
| `advisor` | `enabled: false`, every caller off, `model: "powerful"`, `memory: "stateless"` | Advisor rules on judgment calls instead of stopping the run — [below](#advisor) |
| `workflow` | `publish: "pr"`, `maxFixRounds: 5`, `maxBranchFixRounds: 2`, `finalGateRepairRounds: 1`, `preflight: true`, `interruptRetry: { maxAttempts: 1, budgetMultiplier: 0.5 }` | Workflow-mode loop, fix rounds, step-limit continues, publish and CI wait — [below](#workflow) |
| `quality` | `commands: {}`, `shell: "/bin/sh"` | Project lint/typecheck/test commands and gates |
| `tdd` | `strategy: "auto"` | Stored test strategy used by routing — [options](#tdd-strategy-options) |
| `review` | `enabled: true`, `checks: ["typecheck", "lint"]`, `pluginMode: "observational"` | Review checks (`typecheck`, `lint`, `test`, `build`, `semantic`, `adversarial`) |
| `plan` | `model: "balanced"`, `mode` unset (→ `single`), `timeoutSeconds: 600` | `nax plan` — `mode` is `single` or `refine`; the retired `debate`/`pipeline` modes are rejected at load |
| `context` | `v2.enabled: false`, `fileInjection: "disabled"` | Context engine — see [Context engine](context-engine.md) |
| `constitution` | `enabled: true`, `path: "constitution.md"`, `maxTokens: 2000` | Constitution injected into prompts |
| `interaction` | `plugin: "cli"`, `defaults.timeout: 600000` | Interaction triggers/plugins — see [Triggers](triggers.md) |
| `precheck` | `storySizeGate.enabled: true`, `action: "block"` | Pre-run checks and the story-size gate |
| `autoPr` | `enabled: false`, `draft: true` | Open a (draft) PR after a run |
| `finish` | `enabled: false` | Autonomous finish — [below](#autonomous-finish-finish) |
| `mcp` | `servers: {}` | MCP servers the native agent may call — [below](#mcp-servers) |
| `reporters` | `webhook.enabled: false`, `otel.enabled: false` | Built-in webhook / OpenTelemetry reporters |
| `install` | `allowScripts: false` | Dependency-install script policy |
| `project` | unset (auto-detected) | Language/type overrides — [below](#project-language--type) |
| `plugins` / `disabledPlugins` / `generate` | unset | Plugin entries, `nax generate` agent list. Lifecycle hooks are **not** read from `config.json` — they load from `.nax/hooks.json` / `~/.nax/hooks.json` (see [Hooks](hooks.md)) |
| `profile` | `"default"` | Active config profile |

---

### Execution Mode

```json
{
  "execution": {
    "mode": "workflow"
  }
}
```

| Value | Behaviour |
|:------|:----------|
| `"workflow"` | **Default** (since 0.88.0). Runs the workflow loop: a story loop with advisor rulings, a branch review, final gates with a repair round, configurable branch-fix rounds, a draft PR that is promoted to ready, and a CI wait. Issues to close are taken from `Closes: #n` lines in the spec. |

`execution.mode` is root-only and `"workflow"` is the only accepted value (and the default). `"pipeline"` is rejected at config load (`CONFIG_PIPELINE_MODE_REMOVED`), as is `execution.maxIterations`. See [Workflow mode](workflow-mode.md) for how the loop works.

---

### Agent Configuration

<a name="agent-configuration"></a>

The `agent` block is the canonical source of truth for agent selection and availability fallback (ADR-012). It consolidates three legacy configs (`autoMode.defaultAgent`, `autoMode.fallbackOrder`, `context.v2.fallback`) into a single shape.

```json
{
  "agent": {
    "protocol": "hybrid",
    "default": "native",
    "maxInteractionTurns": 20,
    "fallback": {
      "enabled": true,
      "map": {
        "claude": ["codex", "opencode"],
        "codex": ["claude"]
      },
      "maxHopsPerStory": 2,
      "rebuildContext": true,
      "onQualityFailure": false
    }
  }
}
```

| Key | Default | Description |
|:----|:--------|:------------|
| `agent.protocol` | `"hybrid"` | Transport protocol — `"acp"` (ACP agents via `@nathapp/nax-agent-acp`), `"native"` (nax drives the model directly), or `"hybrid"` (both). A capability gate, not a router. `"acp"` requires `agent.default` to name an ACP agent such as `"claude"`. |
| `agent.modelAliases` | `{}` | Name-to-model-id map. A config refers to an alias as `@name` or `@name[effort]` anywhere a model id goes — [Model aliases](#model-aliases) below. |
| `agent.default` | `"native"` | Primary agent. The built-in `models.native` map (`anthropic/claude-haiku-4-5` / `claude-sonnet-5` / `claude-opus-5-5`) backs it, so the native agent needs Anthropic credentials unless you override the map. Read via `resolveDefaultAgent(config)` / `ctx.agentManager.getDefault()`. |
| `agent.maxInteractionTurns` | `20` | Max turns per agent session. |
| `agent.fallback.enabled` | `false` | Master switch for availability fallback (auth / rate-limit / service-down). |
| `agent.fallback.map` | `{}` | Keyed map — `{ primary: [next, ...] }`. Walked by `AgentManager.nextCandidate()`. |
| `agent.fallback.maxHopsPerStory` | `2` | Swap ceiling per story. Prevents runaway swap loops. |
| `agent.fallback.rebuildContext` | `true` | Call `ContextOrchestrator.rebuildForAgent()` on swap so the new agent sees a re-rendered bundle. |
| `agent.fallback.onQualityFailure` | `false` | Also swap on review / verify reject, not just availability. Use with care — often masks real regressions. |
| `agent.idleWatchdog` | `enabled: true`, `mode: "warn-then-cancel"`, `idleTimeoutSeconds: 900` | Cancels a session that stops producing activity (`mode`: `off`/`observe`/`warn-then-cancel`/`cancel`). |
| `agent.spinBreaker` | `enabled: true`, `nudgeAfterRepeats: 25`, `stopAfterRepeats: 50` | Nudges, then stops, an agent repeating the same tool call. |
| `agent.timeoutRetry` | `maxAttempts: 1`, `budgetMultiplier: 0.5` | Same-agent retry after a wall-clock timeout. The retry's session timeout is the prior one scaled by `budgetMultiplier`. |
| `agent.promptAudit` | `enabled: false` | Writes every ACP prompt to a file (default dir `<workdir>/.nax/prompt-audit/`). |
| `agent.usageAudit` | `enabled: false` | Writes every agent round trip's usage to a file (default dir `<outputDir>/usage`). |
| `agent.transcriptAudit` | `enabled: false`, `maxRetained: 200` | Archives each native session transcript on close, keeping the newest `maxRetained` per feature. `dir` must be absolute (default `<outputDir>/transcript-audit`). |
| `agent.acp.shellSandbox` | `{ mode: "auto", pi: { extensions: "user" }, opencode: { projectConfig: "disable" }, cursor: { onUnwrapped: "rules" } }` | Per-command shell sandbox for opencode, Cursor and pi under `review`. `mode: "off"` or an unavailable sandbox keeps deny-or-Bash-rule behavior (operator allowances run unsandboxed). `pi.extensions: "none"` disables user extensions; `opencode.projectConfig: "keep"` opts opencode out; `cursor.onUnwrapped: "deny"` refuses a changed/missing wrapper instead of falling back to rules. Only shell commands are isolated, not other tools or the agent process. See [controls and limitations](permissions.md#shell-sandbox-under-review). |
| `agent.acp.promptRetries` | `0` | ACP only. Retries a prompt on a transient fault inside nax's ACP turn loop, only when the failed attempt produced no output; backoff `min(1000 * 2^n, 10000)` ms. |
| `agent.acp.codex.fullMode` | `"workspace-write"` | codex only. What codex's `full` profile means: `"workspace-write"` runs codex inside its own OS sandbox and nax approves every escalation codex requests, `"agent-full-access"` removes the sandbox and the requests. Injected as `INITIAL_AGENT_MODE` on every codex session. The narrower profiles are unaffected — `permissionProfile: "safe"` (`read`) and the sandboxed reviewer (`review`) still switch codex to its `read-only` mode. |
| `agent.acp.codex.isolateHome` | `false` | codex only. Give the session its own codex home (`~/.nax/acp/codex-home`) and point `CODEX_HOME` at it, so the operator's `~/.codex/config.toml` — hooks, MCP servers, plugins — stays out of the session. It shares exactly one file, `auth.json`, symlinked back to the operator's codex home, so a token refresh in either home is seen by both. Nothing else is copied. An operator's own `CODEX_HOME` in the model's `env` wins. |
| `agent.acp.opencode.isolateConfig` | `false` | opencode only. Point the session at an empty nax-owned config dir (`~/.nax/acp/opencode-config`) via `OPENCODE_CONFIG_DIR`, so the operator's own `~/.config/opencode` — plugins (code that runs inside the opencode process), MCP servers, agents and providers — stays out of the session. Nothing is copied into it, and credentials still load: opencode keeps them in its data dir, not its config dir. An operator's own `OPENCODE_CONFIG_DIR` in the model's `env` wins, and no dir is created for it. Off by default, because an isolated config dir also hides a provider that is only defined in the operator's config. |
| `agent.acp.gemini.isolateHome` | `false` | gemini only. Point the session at a nax-owned gemini home (`~/.nax/acp/gemini-home`) via `GEMINI_CLI_HOME`, so the operator's own gemini config — saved "Always Allow" approvals in `policies/auto-saved.toml`, user policies, installed extensions and MCP servers — stays out of the session. The isolated home links exactly two files back, `oauth_creds.json` and `gemini-credentials.json`, so a credential refreshed in either home is seen by both, and its `settings.json` carries only `security.auth.selectedType`, the field that says *which* stored credential to use. Nothing else is copied. An operator's own `GEMINI_CLI_HOME` in the model's `env` wins, and nax then prepares nothing. Off by default. |
| `agent.native.transportRetry.maxAttempts` | `3` | Native only. Total attempts for one round trip when the provider stalls or reports itself overloaded. `1` disables retry. |
| `agent.native.transportRetry.baseDelayMs` | `2000` | Native only. Equal-jitter exponential backoff base, capped by the turn's remaining budget. |
| `agent.native.catalogOverrides` | `[]` | Native only. Explicit catalog entries for model ids newer than the bundled pi-ai snapshot. Provider-scoped; each entry is a **complete** record — `id`, `protocol`, `contextWindow`, optional `maxTokens`, `supportsTools`, `thinkingLevels`, and `pricing` in nax-ai's `input`/`output`/`cacheRead`/`cacheWrite` per-1M vocabulary. An entry may also carry provider-wide `baseUrl` and `headers` (nax#2019) — see the warning below. Applied below every pin route (tier entries, literal `{agent, model}` pins, fallback rungs). The client is built once per process, so keep one list. See [nax-ai surface](../architecture/nax-ai-surface.md#context-window). |

**Native gateway.** `agent.native.gateway` routes native-provider requests through one gateway. If `providers` is omitted, every provider is routed, `openai-codex` included; the gateway must have an account for each provider you use, which for `openai-codex` is a ChatGPT sign-in. Once `providers` is set, it is an allowlist: list every provider you want routed; the others go direct with their local credentials. To keep `openai-codex` direct, list the providers you want routed without it. Up to v0.96.27 `openai-codex` always went direct.

```json
{
  "agent": {
    "native": {
      "gateway": {
        "url": "https://gateway.example",
        "providers": ["anthropic", "openai-codex"]
      }
    }
  }
}
```

The gateway authenticates with the credential id `gateway` (`nax auth import`) or the `NAX_GATEWAY_KEY` environment variable; routed requests use that key instead of the provider's local credential. Keep the gateway URL on HTTPS except for loopback. Set `fallback: "direct"` to send a routed request to its provider when the gateway cannot be reached; a rejected gateway key or a reached gateway limit never triggers direct fallback. Direct requests need nax's own credential for each provider, and the gateway does not count them. For the providers in `models.native`, `nax precheck` warns when one has none; a provider whose catalog override sets `baseUrl`, `authEnv` or `headers` is not checked.

**Scope — what this controls.** Only the *availability* retry layer (auth / 429 / service down). Transport retries (broken socket, stale session) stay on the same agent inside the adapter. Agent-internal retries (a stalled stream or a 502/503 inside one call) stay on the same agent too, in the spawned agent process on ACP and in the native turn loop on native — see `agent.acp.promptRetries` and `agent.native.transportRetry` above. Payload-shape retries (JSON parse fail) stay on the same agent inside the caller. See [Agents — How fallback works](agents.md#how-fallback-works) for the full split.

**codex launch settings (US-002).** codex is the one ACP agent whose `full`
profile is configurable, and the one whose own config directory leaks into a nax
session. Both are set through two environment variables nax injects on the model
def it hands the agent process (the `opencode` block beside them is documented
below):

```json
"agent": {
  "acp": {
    "promptRetries": 0,
    "codex": { "fullMode": "workspace-write", "isolateHome": false },
    "opencode": { "isolateConfig": false },
    "gemini": { "isolateHome": false }
  }
}
```

- `codex.fullMode` (default `"workspace-write"`) chooses what `full` means.
  `"workspace-write"` leaves codex inside its own OS sandbox and has nax approve
  each escalation codex requests; `"agent-full-access"` runs codex with no
  sandbox and no requests. It is injected as `INITIAL_AGENT_MODE` on **every**
  codex session, whatever the profile — but a narrower profile still switches
  codex to its `read-only` mode afterwards, so this setting never widens
  `permissionProfile: "safe"` or the sandboxed reviewer.
- `codex.isolateHome` (default `false`) gives the session its own codex home at
  `~/.nax/acp/codex-home` and points `CODEX_HOME` at it, so the operator's
  `~/.codex/config.toml` — hooks, MCP servers, plugins — does not reach the
  session. It shares exactly one file back: `auth.json`, symlinked to the
  operator's own codex home, so a token refresh in either home is visible to
  both. No other codex config is copied. If the home cannot be prepared, nax logs
  one warning and the session runs on the operator's codex home rather than
  failing to open.
- An operator's own `CODEX_HOME` / `INITIAL_AGENT_MODE` in
  `models.<agent>.<tier>.env` wins over both keys — a pinned value is a
  deliberate override.

**opencode launch settings (US-002).** opencode loads the operator's global
config directory (`~/.config/opencode`): plugins — code that runs inside the
opencode process — plus MCP servers, agents and provider definitions. A nax
session inherits all of it unless `OPENCODE_CONFIG_DIR` points somewhere else.

- `opencode.isolateConfig` (default `false`) points it at an empty nax-owned
  directory, `~/.nax/acp/opencode-config`, so none of the operator's opencode
  config reaches the session. The directory is created once and reused; **nothing
  is ever written into it**, and none of the operator's config is copied or
  translated — so a provider defined only in the operator's config is *not*
  available to an isolated session. That is why this is off by default.
- Credentials are unaffected: opencode keeps them in its data dir, not its config
  dir, so an isolated session still authenticates.
- An operator's own `OPENCODE_CONFIG_DIR` in `models.<agent>.<tier>.env` wins —
  a pinned value is a deliberate override, and nax then creates no directory.
- If the directory cannot be created, nax logs one warning and the session runs
  on the operator's own opencode config rather than failing to open.

**gemini launch settings (US-002).** gemini reads its whole user-scoped config
from one home (`GEMINI_CLI_HOME`, default `~`): `settings.json`, its policy
files (`policies/auto-saved.toml` holds every "Always Allow" the operator ever
granted), installed extensions, MCP servers and skills. Those policy tiers are
ranked, and the operator's user tier outranks the default tier a nax `read`
session relies on — so the operator's own approvals can loosen a read-only nax
session.

- `gemini.isolateHome` (default `false`) points `GEMINI_CLI_HOME` at
  `~/.nax/acp/gemini-home`, which borrows exactly two files from the operator's
  home — `oauth_creds.json` (Google login) and `gemini-credentials.json` (stored
  key), symlinked so a credential refreshed in either home is seen by both — and
  writes a `settings.json` carrying only `security.auth.selectedType`, the field
  that tells gemini *which* stored credential to use. No policies, extensions,
  MCP servers, skills or history are copied or translated, so no operator
  approval reaches the session. (gemini's file keychain derives its key from the
  host and user, not the file's path, so the linked credential still decrypts.)
- If the operator's `settings.json` cannot be parsed, no isolated `settings.json`
  is written and gemini falls back to its own auth default — `GEMINI_API_KEY`
  from the environment.
- An operator's own `GEMINI_CLI_HOME` in `models.<agent>.<tier>.env` wins — a
  pinned value is a deliberate override, and nax then prepares nothing.
- If the home cannot be prepared, nax logs one warning and the session runs on
  the operator's own gemini home rather than failing to open.

**ACP permission rules.** What `execution.permissionProfile` and `execution.permissions.<stage>.allow / deny / ask`
mean for an ACP agent — which rules are translated into the agent's own config, how a shell command
under the reviewer (`review`) profile is decided, and what an agent's own configuration can still
override — is in [Permissions — ACP agents](permissions.md#acp-agents).

**Declaring a model newer than the catalog (nax#1982).** When the provider's model
exists on models.dev but not in nax's pinned `@earendil-works/pi-ai` snapshot, name
it explicitly rather than waiting on a dependency bump:

```json
"agent": {
  "native": {
    "catalogOverrides": [{
      "provider": "opencode-go",
      "models": [{
        "id": "deepseek-flash",
        "protocol": "openai-completions",
        "contextWindow": 1000000,
        "maxTokens": 384000,
        "supportsTools": true,
        "thinkingLevels": ["off", "low", "medium", "high"],
        "pricing": { "input": 0.15, "output": 0.6, "cacheRead": 0.003, "cacheWrite": 0 }
      }]
    }]
  }
}
```

Every value is operator-declared and complete: a wrong `contextWindow` or rate is
your declaration, visible in config, rather than an id that cannot be named at all.
`maxTokens` is optional — the output ceiling. When omitted, nax-ai inherits the
ceiling of the bundled sibling model it synthesises the entry from, which can be
smaller than the new model's real one, so a higher-output model should state it.
The override must amend a provider the bundled catalog already carries and use a
protocol that provider already has a model on; an entry that tries to introduce a
new provider fails with a clear error when the first request lazily constructs the
protocol, before any provider request is sent.

**Redirecting a provider to a proxy or gateway (nax#2019).** An override entry may
also carry provider-wide `baseUrl` and `headers`:

```json
"catalogOverrides": [{
  "provider": "openrouter",
  "baseUrl": "http://127.0.0.1:8080/v1",
  "headers": { "X-Route": "pinned" },
  "models": [{ "...": "as above" }]
}]
```

Three things about these two fields differ from everything else in the block, and
each has bitten someone:

- **They are PROVIDER-wide, not per model**, despite sitting beside a model list.
  A `baseUrl` redirects *every* model of that provider, **including ones from the
  bundled catalog that the override does not mention**. Declaring one throwaway
  model id is enough to reroute a model you actually dispatch. Put either field on
  a `models[]` entry and the load fails — that spelling is rejected on purpose.
- **`headers` REPLACES, it does not merge.** nax-ai applies
  `override.headers ?? provider.headers`, so adding one diagnostic header deletes
  every header the bundled provider carried. There is no merge syntax; omit the
  key to leave them alone. An empty `{}` is rejected, because it would read as
  "this provider now has no headers" rather than as a no-op.
- **A redirect carries your credential.** Auth is resolved from the provider *name*
  with no reference to the destination host, so the stored credential for that
  provider is sent to whatever `baseUrl` names. Therefore `baseUrl` must be `https`
  unless it is loopback (`localhost`, `127.0.0.1`, `[::1]`) or you explicitly set
  `allowInsecureHttp: true`. Remote plaintext sends credentials unencrypted and
  triggers an additional warning. A URL embedding `user:password@` is always rejected. A precheck
  warning names the provider and the host on every run that has a redirect
  configured — if you see one you did not intend, treat the config as untrusted.
  Remember `.nax/config.json` is usually committed, so a redirect can arrive with
  a cloned repo or a pull request.

`headers` values are masked in `nax config` and `nax config profile show`; header
names and `baseUrl` stay readable so a misrouted request is still diagnosable.

**Custom native providers.** Declare a new provider with its endpoint and complete
model record, rather than borrowing an unrelated provider's identity:

```json
{
  "agent": {
    "native": {
      "catalogOverrides": [{
        "provider": "strata",
        "baseUrl": "http://192.168.1.175:8080/v1",
        "authEnv": "STRATA_API_KEY",
        "allowInsecureHttp": true,
        "models": [{
          "id": "qwen3.8-flash",
          "protocol": "openai-completions",
          "contextWindow": 131072,
          "maxTokens": 32768,
          "supportsTools": true,
          "thinkingLevels": ["off", "low", "medium", "high"],
          "thinkingFormat": "openrouter",
          "thinkingBudgetField": "reasoning_budget_tokens",
          "thinkingBudgets": { "low": 2048, "medium": 6144, "high": 16384 },
          "pricing": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        }]
      }]
    }
  }
}
```

Set `STRATA_API_KEY` outside config; `authEnv` is the variable's **name**, never
its secret value. A stored credential for `strata` takes precedence. Precheck
warns if the variable is unset or empty and names the host that receives its
value as a bearer credential. Review project-level overrides before running:
a config can redirect a secret-holding variable to an arbitrary host.
`allowInsecureHttp` is an explicit acceptance of unencrypted remote traffic;
it does not permit embedded URL credentials or non-HTTP schemes, and has no
effect for HTTPS or loopback. Prefer HTTPS whenever the server supports it.
The example's zero pricing is illustrative; set your actual rates.

**Selecting a thinking wire format (nax#2696).** A model entry may set
`thinkingFormat` to select how its thinking levels are sent on
`protocol: "openai-completions"`. Allowed values are `openai`, `qwen`,
`qwen-chat-template`, `deepseek`, `zai`, and `openrouter`, using the backend's existing formats.
`openrouter` sends `reasoning: {effort: "none"}` at `off` and the declared positive
level names as effort values.
Unknown values fail config validation; declaring the field on another protocol
fails client construction with the model id and protocol.
An `openai` declaration is also rejected if the inherited provider settings
disable `reasoning_effort`, which would silently suppress thinking controls.
Omit it to keep the provider's existing format. It is per model, so different
models behind one gateway can use different formats, independently of
`openRouterRouting`. An explicit format uses the declared positive level names
for effort fields, replacing the borrowed provider's level translations.

For a self-hosted llama.cpp, vLLM or SGLang server running a Qwen reasoning model,
use `qwen-chat-template` when the server honours
`chat_template_kwargs.enable_thinking`. The borrowed provider still supplies
transport and authentication; `thinkingFormat` selects the thinking fields:

```json
"catalogOverrides": [{
  "provider": "together",
  "baseUrl": "http://127.0.0.1:18080/v1",
  "models": [{
    "id": "local-qwen",
    "protocol": "openai-completions",
    "contextWindow": 262144,
    "maxTokens": 32768,
    "supportsTools": true,
    "thinkingLevels": ["off", "low", "medium", "high"],
    "thinkingFormat": "qwen-chat-template",
    "pricing": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
  }]
}]
```

With this format, `off` (or an unset thinking level) sends
`chat_template_kwargs.enable_thinking: false`; a positive level sends `true`.
The format toggles thinking rather than assigning a separate budget to each
positive level. Other request compatibility settings remain inherited from the
provider.

**Per-level thinking token budgets (nax#2770).** The Strata example above
sets separate thinking budgets on its model declaration. Lowering `maxTokens`
is not a substitute: it caps thinking and the answer together and can truncate
answers or tool calls.

- `thinkingBudgetField` names the top-level request field the endpoint reads.
  It must match `^[a-z][a-z0-9_]{0,63}$`. Names vary by server: Strata uses
  `reasoning_budget_tokens`, vLLM `thinking_token_budget`, Qwen/SGLang
  `thinking_budget`, and llama.cpp `thinking_budget_tokens`. Use the name your
  endpoint supports; nax-ai rejects collisions with its reserved request fields
  when the native client is built.
- `thinkingBudgets` is a non-empty, strict object with optional `minimal`, `low`,
  `medium`, and `high` keys, each a positive integer token count. It requires
  `thinkingBudgetField`. Each key must appear in the model's `thinkingLevels`,
  except `high` is also accepted when `xhigh` or `max` is declared: both use the
  `high` budget. `xhigh` and `max` are not budget object keys.
- A field-only declaration is valid. Undeclared budgets use pi-ai's defaults:
  `minimal` 1024, `low` 2048, `medium` 8192, `high` 16384. Both settings are
  `openai-completions` only; nax-ai owns the protocol check at client construction.
- At `off`, or without a requested thinking level, no budget field is sent.
  Otherwise pi-ai resolves the declared budget (or default), then clamps it to
  leave at least 1024 answer tokens: `min(budget, ceiling - 1024)`. The ceiling
  is `max_tokens ?? max_completion_tokens ?? model.maxTokens`, with request
  tokens filled from the context-clamped `maxTokens`. If the clamped budget is
  not positive, no budget field is sent.

These are model declarations, not per-request or per-role budget overrides.
Choose a level via the existing model suffix (for example,
`strata/qwen3.8-flash[low]`) for roles needing different thinking budgets.
Omit both settings to preserve existing behavior.

**Pinning OpenRouter routing (nax#2191).** A model entry may declare an
OpenRouter-compatible routing block — the same `provider` payload pi sends from
its `openai-completions` adapter. Snake_case keys are the wire field names and
pass through unmapped:

```json
"catalogOverrides": [{
  "provider": "openrouter",
  "models": [{
    "id": "deepseek-v4-flash-latest",
    "protocol": "openai-completions",
    "contextWindow": 1000000,
    "supportsTools": true,
    "thinkingLevels": ["off", "low", "medium", "high"],
    "pricing": { "input": 0.05, "output": 0.1, "cacheRead": 0.005, "cacheWrite": 0 },
    "openRouterRouting": { "sort": "latency", "quantizations": ["fp8"] }
  }]
}]
```

Three things about routing declarations that are easy to miss:

- **Routing reaches the wire only on `protocol: "openai-completions"`.** pi
  sends `compat.openRouterRouting` from that adapter and from no other, so
  declaring routing on a non-OpenAI-completions entry is rejected at the
  protocol layer. OpenRouter serves models on both APIs, so the protocol on
  the override is what gates it.
- **`sort: "latency"` / `"throughput"` pair with `quantizations`.** Default
  routing for a slug is overwhelmingly a single quantization from a single
  endpoint; a sort change can otherwise pick a lower-precision endpoint that
  the call site never intended. When you want a different quantization but
  don't care about latency, leave `sort` unset and let `quantizations` do the
  filtering — the `sort` lever is the one that can pick a different endpoint.
- **Routing changes break run-to-run comparability.** Two runs at the same
  model id but different `openRouterRouting` may hit different providers with
  different latency, throughput, and quantization. Baseline and exit-run
  comparisons should keep routing fixed across arms. A/B-comparing models
  should pin `quantizations` to remove that axis entirely.

For the full list of routing keys, including throughput and latency targets, see
[OpenRouter routing](openrouter-routing.md).

An empty `openRouterRouting: {}` is rejected at config load — the protocol
check is truthiness, not emptiness, and a `provider: {}` body would reach
the wire as a request field that says nothing. Omit the key to leave routing
unset. An unknown key (e.g. a `quantizaton` typo) is also rejected; the
override schema is `.strict()`, so the error surfaces at load with the same
shape as any other validation failure.

Select it with an ordinary `{ agent, model }` pin — native reads provider and model
from the model **string**, so the declared id is the whole address:

```json
"review": { "semantic": { "model": { "agent": "native", "model": "opencode-go/deepseek-flash" } } }
```

**How a selector is read.** There are two object spellings, and each says
which one it is:

| Shape | Meaning |
|:------|:--------|
| `{ "agent": "claude", "tier": "powerful" }` | The `powerful` tier of `claude`. An optional `"effort"` (`{ "agent": "claude", "tier": "powerful", "effort": "high" }`) replaces any effort the tier entry carries. |
| `{ "agent": "claude", "model": "openai-codex/gpt-6.1-sol" }` | The model id `openai-codex/gpt-6.1-sol` of `claude`, dispatched as written. |

A `{ agent, tier }` selector's tier must be declared by that agent in `models`,
at every site, `agent.fallback.map` rungs included. The default agent's tier of the
same name is not borrowed: declare `models.<agent>.<tier>`. (A bare tier string such
as `"powerful"` still falls back to the default agent.) A `tier` may not carry an
`[effort]` suffix — write `"effort"` instead, or on a routing profile target or
fallback rung remove the suffix. A selector may not hold both `tier` and `model`,
nor `effort` beside `model`; a routing profile target and a fallback rung accept no
`effort` at all, because a ladder rung carries none.

**A `model` that names a tier is refused at load.** Older configs spell a tier in
`model` — `{ "agent": "claude", "model": "powerful" }`. Releases up to v0.96.20
converted that with a warning; now the config fails to load, and the error gives the
path and the spelling to write: `{ "agent": "claude", "tier": "powerful" }`, with
`"effort": "high"` for `"powerful[high]"`. Run `nax config migrate` to list such
selectors and `nax config migrate --write` to rewrite them; it works on a config that
no longer loads. A tier that only a profile declares is reported, not rewritten: declare
it in the config that names it too. If you meant a model id that happens to match one of the agent's tier
names, write it with its provider prefix or rename the tier.

`haiku`, `sonnet` and `opus` are model ids, not tier aliases (nax#2571):
`{ "agent": "claude", "model": "opus[medium]" }` runs opus at medium effort
whatever `models.claude.powerful` holds. On any agent other than `claude` the
three names are unrecognised ids and log a warning (for `plan.model`, an
unrecognised id falls back to the default `balanced` model instead).

A model id is a pin, and pins behave differently from tiers: a pinned routing
profile does not escalate up the tier ladder, and an op pinned to a model swaps
to its fallback agent at `balanced`. A config that relied on `opus` meaning
`powerful` for escalation should name the tier. Use a
literal model id to keep an effort on a routing profile target or fallback rung.

**A higher layer replaces the lower layer's choice.** When a higher config
layer sets `tier` or `model` on a selector a lower layer wrote, the lower
layer's `model`, `tier` and `effort` are dropped before the merge — its effort
belonged to the choice it was written with — and the higher layer's choice
stands. A higher layer that sets only `agent` leaves the lower layer's choice
and effort intact.

#### Model aliases

`agent.modelAliases` names a model id once, and a config refers to it with an explicit
`@` prefix anywhere a model id goes: `"@sol"` or `"@sol[high]"` (nax#2977). A model
upgrade then becomes one edit to the alias value instead of one edit per profile.

```json
{
  "agent": {
    "modelAliases": {
      "sol": "openai-codex/gpt-6.1-sol"
    }
  },
  "models": {
    "native": {
      "powerful": "@sol[medium]"
    }
  },
  "bot": {
    "models": {
      "review": { "agent": "native", "model": "@sol[high]" }
    }
  }
}
```

`models.native.powerful` is still the `powerful` tier — escalation and default-agent
fallback included — and dispatches `openai-codex/gpt-6.1-sol[medium]`. `bot.models.review`
is a pin on the same id at `high` effort, exactly as if the literal id had been written.
`agent.modelAliases` stays the only alias map: there is no `models.aliases` key, because
`models` is parsed as `Record<agentName, Record<tierName, ModelEntry>>`, so
`models.aliases.sol` would load as an agent named `aliases` with a tier named `sol`.

**Where a reference is expanded.** Three positions, and no others:

| Position | Example |
|:---------|:--------|
| A per-agent tier entry, written as a string | `"models": { "native": { "powerful": "@sol[medium]" } }` |
| The `model` field of a per-agent tier entry | `"models": { "native": { "powerful": { "provider": "openai-codex", "model": "@sol" } } }` |
| The `model` field of a `{ "agent": …, "model": … }` selector, at any depth, including inside arrays | `plan.model`, `routing.llm.model`, `review.semantic.model`, `review.adversarial.model`, `review.fixReview.model`, `advisor.model`, `advisor.fallbackModels[]`, `bot.models.*`, `workflow.models.*`, `finish.reviewers.*`, and an `agent.fallback.map` rung written as `{ agent, model }` |

Two subtrees are never walked: `routing.agents` (its `profiles[].target` is a tier field,
so an `@` there is refused rather than expanded — see the failure table) and `chat` (its
`chat.workflow.*` model fields take no references). The legacy flat `models` shape — a
`models.<tier>` `ModelDef` with no agent level — is not walked either, and an `@` there
fails only at dispatch. The same is true of an `agent.fallback.map` rung written as a bare
agent name or as `{ agent, tier }`: only a `{ agent, model }` rung takes a reference. Only a
string that starts with `@` is a reference, so a value such as an npm scope (`@nathapp/…`)
elsewhere in the config is untouched.

**A tier is not an alias.** A tier is a per-agent role; an alias is one literal model id.

| | Tier | Alias |
|:---|:---|:---|
| Where it lives | `models.<agent>.<tier>` — `fast` / `balanced` / `powerful` per agent | `agent.modelAliases.<name>` — one name to one literal id |
| How a reference is written | the bare tier name: `"balanced"`, `{ "agent": "claude", "tier": "powerful" }`, or `@sol` as a *value* inside a tier entry (that entry is still the tier, and its id is the expanded one) | `@name` or `@name[effort]`, only in the three positions above |
| Default-agent fallback | Only for a bare tier string: one the running agent does not define resolves from the default agent's map. `{ agent, tier }` must be declared by that agent | No — an alias is looked up only in `agent.modelAliases`; an unknown name is an error, never a tier lookup |
| Escalation | Yes — `autoMode.escalation` walks fast → balanced → powerful, and a routing profile follows the tier ladder | No — an expanded `{ agent, model }` reference is a pin, dispatched as written; an op pinned to a model swaps to its fallback agent at `balanced` |
| What a value may hold | a model entry: a `provider/model[effort]` string, or a `ModelDef` object with `provider` and `model` (plus optional `pricing`, `contextWindow`, `env`) | one literal `provider/model[effort]` id, or an `acp:` target (agent files only). One level: an alias value is never another alias and never a tier name |

A tier name may not start with `@`, so a reference can never be read as a tier.

**The reference's `[effort]` suffix wins.** With `"sol": "openai-codex/gpt-6.1-sol[medium]"`,
`@sol` dispatches `openai-codex/gpt-6.1-sol[medium]` and `@sol[high]` dispatches
`openai-codex/gpt-6.1-sol[high]` — the reference's suffix replaces any suffix on the alias
value, the same rule a tier selector follows.

**Expansion happens at config load.** The pass runs once on the merged config,
immediately before schema validation: after the global, project, profile and CLI layers
have merged, and again for each per-package overlay. Everything downstream therefore sees
a real id — the runtime dispatches it, run logs and the cost ledger record the expanded id,
the prompt audit shows the expanded id, and `nax config` prints expanded ids, beside the
`agent.modelAliases` map they were expanded from (`--diff` is the exception: it compares the
raw project and global files, so it shows references as written). Because the pass runs after
the merge, a profile that repoints one alias changes every reference in that run.

A per-package layer starts from the already-expanded root config, so an alias a package
layer sets applies only to the references that package layer writes itself; references
inherited from the root keep the root value. `mergePackageConfig` shallow-merges `agent`, so
a package layer that sets `agent.modelAliases` replaces the whole map for that package's own
references.

**`acp:` alias values are for agent files.** An alias value may be an
`acp:<agent>[/<model>]` target; that is how an agent file's `model:` frontmatter selects an
ACP subagent. A config model position cannot use one: with `"r": "acp:codex/gpt-6.1-terra"`,
a `"@r"` reference in config fails at load with
`model alias "r" is an acp: target, usable only from agent files`. Agent-file bare-name
aliases are unaffected.

**Failures at load.** Every expansion error is a `NaxError` with code `MODEL_ALIAS_INVALID`:

| Input | Message text |
|:------|:-------------|
| `@name` where `agent.modelAliases` has no own key `name` | `unknown model alias "name"` |
| an alias value that starts with `@` | `model alias "name" must be a literal model id, not another alias` |
| an alias value that is an `acp:` target, used from a config model position | `model alias "name" is an acp: target, usable only from agent files` |
| an alias value that is neither `provider/model[effort]` nor `acp:` — including a non-string value | `model alias "name" is not a provider/model id` |
| a bare `@`, or `@[high]` (no name) | `empty model alias reference` |
| `@sol[high`, `@sol[]`, `@sol[a][b]`, `@sol[high]x`, `@ sol` | `malformed model alias reference "<ref>"` |
| `agent.modelAliases` missing or not an object | treated as `{}`, so every `@` reference reports `unknown model alias "name"` |
| a string-form selector (`review.semantic.model: "@sol"`, `bot.models.review: "@sol"`) or `routing.agents.profiles[].target.model` | `an @alias is a model id, not a tier; where a model pin is accepted, write { "agent": "<agent>", "model": "<value>" }` |
| a tier key under `models.<agent>` that starts with `@` | `tier names cannot start with "@" (reserved for model aliases)` |
| an alias defined but never referenced, with a bad value | `agent.modelAliases values must be "provider/model" or "acp:<agent>[/<model>]" (agent: claude, codex, cursor), each with an optional [effort] suffix and no whitespace` |

One load collects every bad reference and fails once: the message is one
`<path>: <message>` line per reference (for example
`bot.models.review.model: unknown model alias "nope"`), and `context.paths` lists those
paths. At the per-package site the same error also carries `packageDir` in its context, so
an overlay's bad reference names the package it came from. These errors are raised before
schema validation, so a bad reference is never reported as a schema error; the two
tier/tier-key rows above are schema failures, and surface as `CONFIG_SCHEMA_INVALID` at the
root load and as an invalid-per-package-config error for an overlay.

**A string selector cannot hold a reference.** A string-form selector is a tier name by
definition, so an `@` there is refused rather than resolved — it is never read as a tier:

```json
"review": { "semantic": { "model": "@sol" } }
```

fails at load with `an @alias is a model id, not a tier`. Write the object form instead,
which is a pin where the reference does expand:

```json
"review": { "semantic": { "model": { "agent": "native", "model": "@sol" } } }
```

The same applies to `bot.models.*` and every other `{ agent, model }` position: an `@`
belongs in the object's `model` field, not in place of the object.

**`--model` on the command line.** A `--model` flag arrives after load, so it expands
through the same helper against the loaded config's `agent.modelAliases`. The flag already
takes `agent:model`, so an alias is written `native:@sol` (or `native:@sol[high]`); a bare
`@sol` is refused — the flag names the form to use (`use <agent>:@sol`), as
`BOT_MODEL_INVALID` from `nax bot review` / `nax bot fix` and as `MODEL_ALIAS_INVALID` from
`nax advisor replay`. `nax bot review --model native:@nope` is
refused before any runtime, run log or worktree exists, naming the unknown alias, and
`nax advisor replay --model native:@nope` rejects with `MODEL_ALIAS_INVALID` before the
record loop, so no billed call is made and its `close()` still runs. `nax chat --model` and
`nax agents run --model` keep the bare-name alias lookup agent files use.

**Legacy keys are rejected, not stripped.** `autoMode.defaultAgent`, `autoMode.fallbackOrder`, and `context.v2.fallback` were removed in ADR-012 Phase 6. Loading a config with them throws `NaxError code: CONFIG_LEGACY_AGENT_KEYS` with a migration hint. This is intentional — silently stripping would mask the migration.

---

### Shell Operators in Commands

Quality commands run through a shell (`/bin/sh -c <command>`), so quoting, pipes and operators such as `&&` work. Secret environment variables listed in `quality.stripEnvVars` (tokens and API keys by default) are removed before the command is spawned.

`quality.commands.setup`, which prepares a newly created package, keeps `NPM_TOKEN`, `NPM_AUTH_TOKEN` and `YARN_NPM_AUTH_TOKEN` so an install can read a private registry. Name one in `quality.extraStripEnvVars` (global or root project config, not a package `config.json`) to remove it there too.

An `&&` chain, however, stops at the first failing step and hides every failure after it:

```json
"typecheck": "bun run build && bun run typecheck"
```

nax still runs such a chain, but logs a one-line warning at config load naming the affected key and pointing at the list form below, which runs every step and reports every failure in one invocation.

---

### List Form — Multiple Commands per Gate

Every entry under `quality.commands` (`test`, `typecheck`, `lint`, `lintScoped`, `build`, `coverage`, `testScoped`, `setup`, `e2e`, `e2eSetup`) accepts **either shape**:

| Shape | Example | Behavior |
|:------|:--------|:---------|
| String | `"typecheck": "bun x tsc --noEmit"` | Runs once. |
| List of strings | `"typecheck": ["bun x tsc --noEmit", "bun x tsc --noEmit -p tsconfig.test.json"]` | Runs every entry, in order. |

**Why:** a gate that legitimately needs more than one command — checking a second `tsconfig`, linting several source roots with different tool invocations, running both `mypy` and `ruff` — used to be forced into an `&&` chain (which stops at the first failure, per the section above) or a wrapper script outside nax's own config. The list form is the real fix, not a workaround: it is a first-class part of `quality.commands`, not a `package.json`/`Makefile` indirection.

**Run-all-and-aggregate semantics:**

- Every entry runs, **even after an earlier entry fails.** The whole point of the list form is that one command's failure does not hide the next command's failure — the two `&&`-chain problems (stops early, only shows the first error) are exactly what this fixes.
- Entries run **sequentially**, not in parallel — they typically share a working directory and, for typecheck/build tools, an incremental build cache, so concurrent runs would race.
- The results are folded into a **single** `QualityCommandResult` via `aggregateResults()`: `success` is true only if every entry succeeded, `exitCode` is the first failing entry's exit code (or `0`), and `output` concatenates every entry's own output under an `=== <entry command> (exit <code>) ===` header — so a single `typecheck` (or `lint`) invocation reports every failing entry, not just the first.
- **Each entry gets the full timeout configured for that call site** — `runQualityCommand`'s own `timeoutMs` option, which defaults to 120 seconds when the caller doesn't override it — not divided across entries. A three-entry list can therefore take up to 3x as long in the worst case as a one-entry list; size the list and the timeout accordingly.

**Worked examples, one per ecosystem:**

TypeScript — separate `tsconfig.json` (src) and `tsconfig.test.json` (tests), so one `tsc` invocation can't see both:

```json
"quality": {
  "commands": {
    "typecheck": ["bun x tsc --noEmit", "bun x tsc --noEmit -p tsconfig.test.json"],
    "lint": ["bun x biome check --error-on-warnings src/ bin/ test/", "bun run check:all"]
  }
}
```

Python — a type checker and a linter are two separate tools, each previously requiring its own agent round trip to discover:

```json
"quality": {
  "commands": {
    "typecheck": ["mypy .", "pyright ."],
    "lint": ["ruff check .", "black --check ."]
  }
}
```

Go — `go vet` catches a different class of problem than `go build`, and a repo may run a separate linter on top of both:

```json
"quality": {
  "commands": {
    "typecheck": ["go build ./...", "go vet ./..."],
    "lint": ["golangci-lint run", "gofmt -l ."]
  }
}
```

Rust — `cargo check` is the fast compile-only pass, `clippy` is the separate lint pass, and a workspace with multiple crates may need both run against more than one target:

```json
"quality": {
  "commands": {
    "typecheck": ["cargo check --workspace", "cargo check --workspace --tests"],
    "lint": ["cargo clippy --workspace -- -D warnings", "cargo fmt --check"]
  }
}
```

---

### Scoped Test Command

By default, nax runs scoped tests (per-story verification) by giving the discovered test files to the `test` command: they replace its last path argument (`bun test test/`), or are appended when it has none. The program itself is never replaced.

Use `testScoped` to define the exact scoped test command with a `{{files}}` placeholder:

| Runner | `test` | `testScoped` |
|:-------|:-------|:-------------|
| Bun | `bun test test/ --timeout=60000` | `bun test --timeout=60000 {{files}}` |
| Jest | `npx jest` | `npx jest -- {{files}}` |
| pytest | `pytest tests/` | `pytest {{files}}` |
| go | `go test ./...` | `go test {{files}}` |

If `testScoped` is not configured, nax falls back to a heuristic that replaces the last path-like token in the `test` command. **Recommended:** always configure `testScoped` explicitly to avoid surprises, above all when `test` is a script of your own: one that ignores its arguments runs the whole suite as the scoped step, and again as the full-suite gate.

`cargo test` takes a test name, not a file, so it has no `testScoped` with `{{files}}`. Leave it out: nax then runs the full suite in place of the scoped tests. The same holds for a `test` list with a cargo entry, for a pipeline, and for a chain in which another command than `cd`, `source`, `export` or `set` stands beside the runner.

**TDD strategy options:** <a name="tdd-strategy-options"></a>

| Value | Behaviour |
|:------|:----------|
| `auto` | nax decides based on complexity and title/tags — security/public-api or `expert`→`three-session-tdd`, `complex`→`three-session-tdd-lite`, `simple`/`medium`→`tdd-simple` |
| `strict` | Always use `three-session-tdd` (strictest — all stories) |
| `lite` | Always use `three-session-tdd-lite` |
| `simple` | Always use `tdd-simple` (one session writes the tests, then the code). `"tdd-simple"` is accepted as an alias |
| `off` | No TDD — tests written after implementation (`test-after`) |

In workflow mode these values only set the story's stored `routing.testStrategy`; one implementer session runs regardless ([Workflow mode](workflow-mode.md)).

---

### Routing

Controls how nax classifies story complexity and selects model tier + test strategy.

```json
{
  "routing": {
    "strategy": "keyword"
  }
}
```

**Routing strategy options:** <a name="routing-strategy-options"></a>

| Value | Behaviour |
|:------|:----------|
| `"keyword"` | **Default.** Fast, free, deterministic — classifies by keywords in title/description/tags. No API calls. |
| `"llm"` | Uses the configured LLM to classify complexity. Better accuracy for ambiguous stories. Requires an agent to be configured. |

**Priority order (regardless of strategy):**

1. **PRD routing (always wins)** — if a story has `routing.complexity` and `routing.testStrategy` set in `prd.json`, all other routing is skipped
2. **Plugin routers** — registered plugins can override routing per-story
3. **Strategy fallback** — keyword or LLM depending on `routing.strategy`

> **In practice, PRD routing always wins.** `nax plan` generates `routing.complexity`, `routing.testStrategy`, and `routing.reasoning` for every story in the PRD. Since `resolveRouting()` returns early when these fields are present, the plugin → LLM → keyword chain only fires for hand-written PRDs that omit routing fields. To let a plugin pick the starting agent profile of planned stories too, enable the story router (`routing.router`, off by default); see the [Story Router guide](story-router.md).

**Per-story routing in PRD (set by `nax plan`):**

```json
{
  "userStories": [
    {
      "id": "US-001",
      "routing": {
        "complexity": "complex",
        "testStrategy": "three-session-tdd",
        "reasoning": "security-critical: auth, jwt"
      }
    }
  ]
}
```

You can manually edit these fields in `prd.json` to override the plan agent's routing decisions before running `nax run`.

**Fallback routing (for hand-written PRDs without routing fields):**

The `routing.strategy` config controls how stories are classified when PRD routing is absent:

```json
{
  "routing": {
    "strategy": "keyword"
  }
}
```

**Opting into LLM fallback routing:**

```json
{
  "routing": {
    "strategy": "llm",
    "llm": {
      "model": "fast",
      "fallbackToKeywords": true,
      "cacheDecisions": true,
      "mode": "hybrid"
    }
  }
}
```

The `llm` values shown are the defaults. `llm.mode` is `one-shot`, `per-story` or `hybrid`.

> **Note:** LLM routing requires an agent (e.g. `claude`) to be installed and configured. It makes real API calls, which incur cost and latency. For CI or contributor environments, prefer `"keyword"`.

---

### Project Language & Type

Auto-detects your project's language, type, test framework, and lint tool from manifest files. All fields are optional — omit a field to let nax detect it.

```json
{
  "project": {
    "language": "typescript",
    "type": "api",
    "testFramework": "vitest",
    "lintTool": "biome"
  }
}
```

| Field | Auto-detected from | Values |
|:------|:-------------------|:-------|
| `language` | `go.mod`, `Cargo.toml`, `pyproject.toml`, `package.json` | `typescript`, `javascript`, `go`, `rust`, `python` (config also accepts `ruby`, `java`, `kotlin`, `php`) |
| `type` | `package.json` `workspaces`, deps, `bin` field | `monorepo`, `web`, `api`, `cli`, `tui` |
| `testFramework` | Language + dev dependencies | `go-test`, `cargo-test`, `pytest`, `vitest`, `jest` |
| `lintTool` | Language + config files | `golangci-lint`, `clippy`, `ruff`, `biome`, `eslint` |

**Explicit config overrides auto-detection.** Only the fields you set are locked; others are still auto-detected.

See [Language & Project-Type Awareness](language-awareness.md) for full details.

---

### Semantic Review Diff Mode

Controls how the production diff is provided to the semantic reviewer:

```json
{
  "review": {
    "semantic": {
      "diffMode": "ref",
      "resetRefOnRerun": false
    }
  }
}
```

| Value | Behaviour |
|:------|:----------|
| `"ref"` (default) | Reviewer self-serves via git tools. No diff cap. Better for large changes and multi-tier retries. |
| `"embedded"` | Diff is inlined in the prompt (~50KB cap). Simple, but can lose context in large stories. |

`resetRefOnRerun`: when `true`, clears `storyGitRef` on re-run so it is re-captured fresh. Default: `false`. `diffMode` is not read by the workflow story review; `resetRefOnRerun` is (see [Semantic Review](semantic-review.md)).

---

### Adversarial Review

LLM-based adversarial code review that asks "Where does this break?" rather than "Does this satisfy the ACs?":

```json
{
  "review": {
    "checks": ["typecheck", "lint", "semantic", "adversarial"],
    "adversarial": {
      "model": "balanced",
      "diffMode": "ref",
      "rules": [],
      "timeoutMs": 600000
    }
  }
}
```

| Key | Default | Description |
|:----|:--------|:-----------|
| `model` | `"balanced"` | Tier label (`"fast"`, `"balanced"`, `"powerful"`), a `{ agent, tier, effort? }` tier selector, or a `{ agent, model }` pin. The old `modelTier` key is migrated to `model` with a deprecation warning (same for `review.semantic`) |
| `diffMode` | `"ref"` | How the diff is provided: `"embedded"` (inlined, ~50KB cap) or `"ref"` (self-serve via git tools, no cap) |
| `rules` | `[]` | Project-specific rules passed verbatim to the adversarial prompt |
| `timeoutMs` | `600000` | Session timeout in milliseconds (600s matches semantic review timeout) |
| `excludePatterns` | unset | Git pathspec patterns to exclude from the diff. Unset derives them from `testFilePatterns` + noise dirs (adversarial sees test files); any explicit value, including `[]`, is used as-is |

The workflow story review does not read these keys; see [Semantic Review](semantic-review.md).

---

### Session Error Retries

Controls how many times a failed agent session is retried on the same agent (hop retry policy):

```json
{
  "execution": {
    "sessionErrorMaxRetries": 1,
    "sessionErrorRetryableMaxRetries": 3
  }
}
```

| Field | Default | Description |
|:------|:--------|:------------|
| `sessionErrorMaxRetries` | `1` | Retries for non-retryable session errors (stale/locked), 0–5 |
| `sessionErrorRetryableMaxRetries` | `3` | Retries for retryable errors (queue disconnect) |

See [Retry strategy](retry-strategy.md) for how these interact with fallback and escalation.

---

### Pre-Run Steps

Agent sessions run inside the OS sandbox, so they cannot start the services a test suite needs (a test database, a fixture server). `execution.preRun` lists setup commands that nax runs on the host instead, once per run, before the run-start baseline and before any story is dispatched:

```json
{
  "execution": {
    "preRun": [
      { "command": "docker compose -f docker-compose.test.yml up -d --wait", "timeoutSeconds": 180 },
      { "command": "./scripts/seed-test-db.sh" }
    ]
  }
}
```

| Key | Default | Description |
|:----|:--------|:------------|
| `preRun` | `[]` | Steps run in order, each awaited before the next. Empty = no-op |
| `preRun[].command` | — | Non-empty string, run with `/bin/sh -c` from the run workdir (repo root). Shell features (pipes, redirects, env substitution) work |
| `preRun[].timeoutSeconds` | `300` | Positive integer. A step still running at the limit counts as failed |

Behaviour:

- **Fail-closed.** The first step that exits non-zero or times out stops the run with `PRE_RUN_FAILED` (`Pre-run step failed: <command> (exit <code>)` or `(timed out after <n>s)`). Later steps do not run, the run status is `failed`, and no baseline or story runs. There are no retries.
- **Trust-gated.** The project must be trusted (`nax trust add`); an untrusted project fails with `PROJECT_UNTRUSTED` before the command is spawned. This is the same trust boundary as `quality.commands`.
- **Runs on resume.** Workflow mode runs the steps, and `nax resume` runs them again, so write them to be idempotent (`up -d --wait`, `CREATE ... IF NOT EXISTS`).
- **Skipped on `--dry-run`.**
- **Logged** at stage `execution` with `storyId: "_run"`: `Pre-run step completed` (info: `command`, `exitCode`, `durationMs`) or `Pre-run step failed` (error: `command`, `timedOut`, `exitCode` or, on a timeout, `timeoutSeconds`, `durationMs`, and `outputTail`, the last 2000 characters of output).

Lifecycle hooks such as `on-start` ([Hooks](hooks.md)) are unchanged. Use `preRun`, not a hook, for setup the run depends on: a failing step stops the run before any work is measured or attempted.

---

### Regression Gate and Agent Test-Run Timeout

The regression gate runs the full test suite. Its budget is `execution.regressionGate`:

```json
{
  "execution": {
    "regressionGate": {
      "enabled": true,
      "timeoutSeconds": 600,
      "acceptOnTimeout": true
    }
  }
}
```

| Key | Default | Description |
|:----|:--------|:------------|
| `enabled` | `true` | Master switch for the regression gate |
| `timeoutSeconds` | `600` | Per-run budget for the full suite, 10–3600 |
| `acceptOnTimeout` | `true` | Makes the gate op report a timeout as `passed-on-timeout` rather than `timeout`. Workflow mode treats both as a red gate (`src/workflow/gates.ts`), so a suite that hit its timeout is never accepted as a pass |

The same budget is the hard timeout for a suite-running command the agent runs itself (its `RunCommand` tool, for example a full test run). The agent is therefore never held to a shorter limit than the gate that judges its work (nax#2536). See [Regression gate](regression-gate.md).

### Build Command

The `build` command is used by the review stage to catch compilation or build errors that typecheck alone might miss.

```json
{
  "quality": {
    "commands": {
      "build": "bun run build"
    }
  }
}
```

Add `"build"` to `review.checks` to include it in the review pipeline:

```json
{
  "review": {
    "checks": ["typecheck", "lint", "build"]
  }
}
```

See [Semantic Review](semantic-review.md) for the behavioral review check.

---

### Rectification Budget

`execution.rectification.maxAttemptsTotal` (default `12`, 1-50) is the per-story retry and stall bound. The story selector and the executor read it to decide when a story has had enough attempts. `execution.rectification.fullSuiteTimeoutSeconds` is read by the gate timeout resolver (`src/quality/gate-timeout.ts`). Every other `execution.rectification.*` key and all of `quality.autofix` are removed (see [Removed Keys](#removed-keys)).

```json
{
  "execution": {
    "rectification": {
      "maxAttemptsTotal": 12
    }
  }
}
```

---

### Removed Keys

<a name="removed-keys"></a>

Keys that only configured pipeline mode (or were never read) are removed. A config that still sets one loads, drops the key and warns `Config key "<path>" has been removed — <hint>. Remove it from your config.` `execution.mode: "pipeline"`, `execution.maxIterations` and the legacy rectification keys (`quality.autofix.maxTotalAttempts`, `quality.autofix.rethinkAtAttempt`, `quality.autofix.urgencyAtAttempt`, `execution.rectification.maxRetries`, `execution.regressionGate.maxRectificationAttempts`) still fail config load.

| Section | Removed keys |
|:--------|:-------------|
| `acceptance` | the whole section |
| `curator` | the whole section (existing `~/.nax/global/curator` data may be deleted) |
| `autoMode` | `enabled` |
| `tdd` | `maxRetries`, `sessionTiers`, `verifierTimeoutSeconds`, `testWriterAllowedPaths`, `testWriterCommitHooks`, `rollbackOnFailure` |
| `quality` | `testing`, `commands.lintFix`, `commands.lintFixScoped`, `commands.formatFix`, `commands.formatFixScoped`, `typecheckOutput`, `autofix` |
| `review` | `nonBlockingFix`, `adversarial.nonBlockingFix`, `parseRetryMaxAttempts`, `conflictDetection`, `semantic.demandInspectionTrail`, `semantic.acRegroundOnDrop`, `semantic.recurrenceDemotion`, `adversarial.demandInspectionTrail`, `adversarial.acRegroundOnDrop`, `adversarial.recurrenceDemotion`, `adversarial.parallel`, `adversarial.maxConcurrentSessions`, `commands.lintFix`, `commands.lintFixScoped`, `commands.formatFix`, `commands.formatFixScoped` |
| `optimizer` | the whole section |
| `prompts` | `behavioralGuardrails`, `overrides` |
| `plan` | `outputPath` |
| `routing` | `llm.timeoutMs`, `agents.strategy` |
| `hooks` | the whole section (lifecycle hooks load from `.nax/hooks.json`) |
| `execution` | `rectification.enabled`, `rectification.maxAttemptsPerStrategy`, `rectification.maxFailureSummaryChars`, `rectification.abortOnIncreasingFailures`, `rectification.consecutiveIncreasesToBail`, `rectification.abortOnNoProgress`, `rectification.consecutiveNoProgressToBail`, `rectification.storyScopedFixBudget`, `rectification.rethinkAtAttempt`, `rectification.urgencyAtAttempt`, `rectification.repoScopedFallback`, `flakeDetection`, `mutationCheck`, `commandInterceptor.provider`, `verificationTimeoutSeconds` (use `regressionGate.timeoutSeconds`), `regressionGate.mode`, `storyIsolation`, `worktreeDependencies` |

Also stripped with a warning: `execution.rectification.escalateOnExhaustion`, `tdd.autoVerifyIsolation`, `tdd.autoApproveVerifier`, `review.gateLLMChecksOnMechanicalPass`, `debate`, `plan.citationThreshold` and `plan.criticModel`.

---

### Autonomous Finish (`finish`)

After a **successful** run on a feature branch, nax can drive the whole finish
ritual as an in-process post-run phase (no subprocess, no external flow file).
It runs the acceptance gate, opens a draft PR, then reviews the whole branch
with two read-only JSON reviews in parallel (a spec lens and a branch-quality
lens). Findings from both are merged and fixed in one shared loop, followed by
an acceptance re-check and the repo-root quality gates. A pure resolver then
turns the end-of-run facts into `ready` or `draft`, and the PR is finalized
accordingly. The phase never escalates and never merges: it always ends with a
PR, ready when everything is clean and draft (with an "Unresolved" section and a
notification) when anything is left open.

```
draft PR -> acceptance -> review loop (spec || branch) -> acceptance re-check -> repo gates -> resolution -> finalize PR
```

**Opt-in — off by default:**

```json
{
  "finish": {
    "enabled": true,
    "reviewers": { "spec": "balanced", "quality": "balanced" },
    "escalate": { "telegram": true },
    "notify": { "mode": "draft" },
    "rerun": "on-change",
    "timeouts": { "acceptanceMs": 600000, "gateMs": 900000, "reviewMs": 900000, "fixMs": 1200000, "flowMs": 10800000 }
  }
}
```

| Key | Default | Meaning |
|:---|:---|:---|
| `enabled` | `false` | Master gate. Finish never fires unless this is true. |
| `prBody.template` | `"merge"` | How the repo's own PR/MR template is honoured: `merge` fills matching headings and drops the rest, `strict` keeps unfillable headings empty, `ignore` skips the template entirely. |
| `prBody.sectionMap` | `{}` | Template heading → body-section key overrides, layered over the defaults in `src/forge/template-merge.ts`. Known keys: `narrative`, `stories`, `verification`, `rounds`, `outOfScope`, `unresolved`, `advisor`. |
| `reviewers.spec` / `reviewers.quality` / `reviewers.fix` | `null` | `spec` drives the spec review, `quality` drives the branch review (which also supplies the PR title and summary). A model tier name (e.g. `"balanced"`), a `{ agent, tier, effort? }` tier selector, or a `{ agent, model }` pin, resolved the same way every other operation's model is. `null` falls through to the op's own default. |
| `escalate.telegram` | `true` | Whether draft and failed results are sent to Telegram (subject to `notify.mode`). Telegram needs `interaction.plugin: "telegram"` or `NAX_TELEGRAM_TOKEN` + `NAX_TELEGRAM_CHAT_ID`; with no credentials, or with this set to `false`, nothing is sent and the PR itself (draft, with its Unresolved section) is the report. Clean outcomes reported by `notify.mode: "always"` are not affected. |
| `notify.mode` | `"draft"` | `draft` notifies when the PR ends up draft or the phase fails; `always` also reports clean outcomes; `off` disables notifications. `escalation` is a deprecated alias for `draft`. |
| `rerun` | `"on-change"` | Cross-run idempotency. `on-change` skips the whole phase when the finish ledger's branch/HEAD already match a terminal outcome (opened/promoted/already-ready/draft/local-only/nothing-to-finish) from a previous run — a re-run on an unchanged branch costs one `git rev-parse`, not a repeat of every review and gate. `always` bypasses the ledger and re-runs the phase every time, matching pre-ledger behaviour. |
| `timeouts.acceptanceMs` | 10 min | Cap per acceptance-test group. |
| `timeouts.gateMs` | 15 min | Cap per quality gate (build / typecheck / lint / test). |
| `timeouts.reviewMs` | 15 min | Cap per review lens call. A lens that hits it, or answers after it, counts as missing for that round. |
| `timeouts.fixMs` | 20 min | Cap per fix session. The session is interrupted, writes a handoff note, and its edits are set aside for the next attempt; they are never committed. |
| `timeouts.flowMs` | 3 h | Whole-phase backstop. When it fires, the current step stops and finish ends as a draft PR. |
| `timeouts.stepMs` | — | Removed. A value is migrated to `reviewMs` and `fixMs` with a warning. |

**It runs only when** the run succeeded (no failed or paused stories, at least
one completed), HEAD is not `main`/`master`, and `enabled` is true.

**Requirements:** `quality.commands` should be configured, because the phase
runs those commands at the repo root as its final gate. With none configured the
gates cannot verify anything, so the resolver ends the run as a draft rather
than a ready PR. `gh` or `glab` must be authenticated for the PR/MR step; a
missing or unauthenticated forge CLI at finalize ends as `failed` with the CLI
error as the reason.

**Deprecated keys:** `finish.narrative` and `finish.reviewers.narrative` are
still accepted but ignored (one deprecation warning is logged); the branch
review now supplies the PR summary. `notify.mode: "escalation"` is accepted as
an alias for `draft`.

**What it does with what it finds:**

| Outcome | Action |
|:---|:---|
| Everything green: no open findings, acceptance green or not configured, all gates green, no missing review, no unreviewed fix commits | Promotes the draft PR (or opens a **ready** PR/MR). Never merges. |
| Findings with a clear recommended fix | Applies them in one shared loop (at most 3 review rounds), re-runs acceptance, then the gates. Acceptance and gate fixes are capped at 3 attempts each. A later review round with both lenses present closes a finding it does not raise again (state `cleared`), including one the fixer rejected or left without a disposition; findings from a stopped fix stay `set-aside` and keep the PR draft until a re-applied attempt commits, which releases them to the normal flow. An advisor `approve` is downgraded to a draft while any set-aside work exists or a set-aside's worktree restore failed. |
| Anything left open: unresolved findings, red or unverified acceptance or gates, a review that returned no verdict, fix commits made after the last review, set-aside work (including a set-aside whose worktree restore failed, even when everything else is green), or the `flowMs` deadline | Commits and pushes what it fixed, keeps the PR **draft**, writes an "Unresolved" section into the body and notifies per `notify.mode`. |
| The feature has no PRD, or its PRD yields zero acceptance groups, while acceptance is enabled | Acceptance cannot be verified ("nothing ran is not a pass"), so the PR ends **draft** with acceptance reported as unverified. Disable acceptance for the feature if there is genuinely nothing to run. |
| The `flowMs` deadline or an unexpected error interrupts the run | Still ends in a draft PR carrying the reason. Any half-finished fix is set aside as a patch under `finish-audit/<feature>/<runId>.handoff-<n>/` and listed in the PR under "Set aside"; it is not committed. |
| Branch has no commits ahead of base | Reports `nothing-to-finish` and stops. |
| Branch/HEAD already match a terminal outcome from a previous finish (`rerun: "on-change"`, the default) | Skips the phase entirely, logs it, and records `status: "skipped"` - see `rerun` above. |
| The branch's PR/MR is already **merged** | Reports `nothing-to-finish` with `reason: "pr-merged"` and stops, rather than reviewing, committing onto a merged branch and rewriting the merged PR's body. |
| The branch's PR/MR is **closed without being merged** | Ends as `failed` before anything runs: it does not commit or push, because pushing to a closed PR's branch can recreate a head branch the forge deleted when the human closed it. Reopening the PR is not a decision the fix loop makes on its own. |

A draft or deadline result **is** recorded in the finish ledger, so with
`rerun: "on-change"` the phase will not run again at the same HEAD; push a new
commit (or set `rerun: "always"`) to get another pass. A `failed` result is not
ledgered and is retried on the next run.

Both forge checks fail open: no PR yet, an unauthenticated or missing `gh` /
`glab`, an undetected forge, a CLI that cannot be spawned, and any response
that is not a JSON object all leave the phase running as normal. A missed
check costs one redundant finish run; a wrong one would abandon a branch that
still had work to finish.

The phase's audit trail — one line per fix round, plus the terminal state — is
written to `~/.nax/<project>/finish-audit/<feature>/`, beside `prompt-audit/`
and `review-audit/`. That directory also holds `last.json`, the cross-run
ledger `rerun: "on-change"` reads on entry: the most recent terminal result's
branch, HEAD sha, status and PR url.

**Migrating from `finish.autoFlow`:** the old acpx-subprocess flow was removed
along with `flowPath` and `defaultAgent` — those two keys, plus `model`, are
now pure no-ops and only produce a deprecation warning if still present. Move
your keys from `finish.autoFlow.*` up to `finish.*`; `reviewers.*` used to
take acpx profile names and now takes a model tier or `{ agent, model }`
object, so a leftover profile-name string is mapped to `null` (falling back
to the default model selection) rather than rejected.

The interactive, approval-gated `nax-finish` skill still exists for manual
finishes — this is the autonomous path, not a replacement.

### Advisor

<a name="advisor"></a>

The advisor (`advisor` block) rules on judgment calls that would otherwise stop a run, instead of
stopping it. It is off by default. Each caller runs only when the master switch `enabled` and its own
flag are both on.

```json
{
  "advisor": {
    "enabled": true,
    "model": "powerful",
    "fallbackModels": [],
    "memory": "stateless",
    "callers": {
      "finishJudgment": true,
      "fixCycleGiveUp": false,
      "uncategorisedFailure": false,
      "finishApproval": false
    },
    "maxRulingsPerStory": 2,
    "notify": { "headsUp": true }
  }
}
```

| Key | Default | Description |
|:----|:--------|:------------|
| `enabled` | `false` | Master switch |
| `model` | `"powerful"` | Tier name, `{ agent, tier, effort? }` tier selector or `{ agent, model }` pin used for rulings |
| `fallbackModels` | `[]` | Tried in order after `model` fails (quota, error, timeout, unparseable answer) |
| `memory` | `"stateless"` | `stateless` or `warm` |
| `callers.finishJudgment` / `fixCycleGiveUp` / `uncategorisedFailure` / `finishApproval` | all `false` | Which decision points consult the advisor |
| `maxRulingsPerStory` | `2` | Rulings allowed per story (judgment rulings of kinds 2 and 3) |
| `notify.headsUp` | `true` | Heads-up notification when the advisor flags a decision |
| `timeoutMs` | unset | Optional per-call timeout in milliseconds |

`advisor` is root-only. The `nax advisor` commands (`list`, `label`, `replay`, `import-finish`) inspect and replay its decisions. See [CLI reference](cli-reference.md#nax-advisor).

### Workflow

<a name="workflow"></a>

The `workflow` block configures workflow mode, the only execution mode. It is root-only.

```json
{
  "workflow": {
    "models": {
      "storyReview": "balanced",
      "branchReview": "powerful",
      "branchFix": "balanced"
    },
    "maxFixRounds": 5,
    "maxBranchFixRounds": 2,
    "finalGateRepairRounds": 1,
    "preflight": true,
    "publish": "pr",
    "interruptRetry": {
      "maxAttempts": 1,
      "budgetMultiplier": 0.5
    },
    "itemPublish": {
      "writeGapMs": 1000,
      "retryBackoffMs": 60000,
      "maxRetries": 2,
      "maxWaitMs": 300000
    },
    "timeouts": {
      "implementMs": 3600000,
      "fixMs": 3600000,
      "reportMs": 600000,
      "reviewMs": 1800000,
      "ciWaitMs": 1200000,
      "ciPollMs": 30000
    }
  }
}
```

| Key | Default | Description |
|:----|:--------|:------------|
| `models.storyReview` | unset | Per-story review model. Unset falls back to `review.semantic.model` |
| `models.branchReview` | unset | Branch review model. Unset falls back to `finish.reviewers.quality` |
| `models.branchFix` | unset | Branch fix model. Unset falls back to `finish.reviewers.fix` |
| `maxFixRounds` | `5` | Max review-fix rounds per story (minimum 1) |
| `maxBranchFixRounds` | `2` | Max branch-fix rounds after the feature's branch review. `0` skips the branch fix |
| `finalGateRepairRounds` | `1` | Max repair rounds when the final repo gates turn red after a branch fix. `0` publishes the red gates without repair |
| `preflight` | `true` | Run the workflow preflight checks before implementing |
| `interruptRetry.maxAttempts` | `1` | Max continue turns after an implementer turn hits its step limit (minimum 0). `0` turns the continue off |
| `interruptRetry.budgetMultiplier` | `0.5` | Each continue turn's budget as a fraction of the limit that was hit; greater than 0 and at most 1 |
| `itemPublish.writeGapMs` | `1000` | Milliseconds to wait before every item-thread write except the first of the publish (minimum 0). Bounds how fast a publish may post |
| `itemPublish.retryBackoffMs` | `60000` | Milliseconds to wait before retrying an item-thread write the forge rejected with a rate limit or an HTTP 422 (minimum 0). No other error is retried |
| `itemPublish.maxRetries` | `2` | Retries per item-thread write after such a rejection (minimum 0); `0` retries nothing |
| `itemPublish.maxWaitMs` | `300000` | Total milliseconds of pacing one publish may spend on gaps and back-offs (minimum 0). A paced write whose wait would exceed it is refused; the item index write is always still tried |
| `publish` | `"pr"` | `pr`: push, open or promote the PR, and wait for CI. `push`: push and wait for CI, but open no PR. `none`: push nothing and stay local. nax never merges |
| `ci.mode` | `"per-push"` | CI behavior: `per-push` keeps the existing wait after pushes; `final` starts and waits for CI once on the final PR/MR head when CI is the last readiness blocker. See [CI once on the final head](workflow-mode.md#ci-once-on-the-final-head). |
| `ci.dispatchWorkflow` | unset | GitHub only. Workflow file to dispatch for final-head CI (for example, `ci.yml`); required when `ci.mode` is `final` on GitHub. |
| `prBase` | unset | PR/MR target branch instead of the forge default. Must already exist locally as `origin/<branch>`; nax does not fetch it. |
| `timeouts.implementMs` | `3600000` | Timeout for the implement phase |
| `timeouts.fixMs` | `3600000` | Timeout for each fix phase |
| `timeouts.reportMs` | `600000` | Timeout for the turn that asks a warm session to write a missing `report.md` |
| `timeouts.reviewMs` | `1800000` | Timeout for each review phase |
| `timeouts.ciWaitMs` | `1200000` | Max time to wait for CI |
| `timeouts.ciPollMs` | `30000` | Interval between CI status polls |

Issues the PR closes come from `Closes: #n` lines in the spec. See [CLI reference](cli-reference.md) for `nax run`, and [Autonomous finish](#autonomous-finish-finish) for the older finish phase.

---

## Bash Approval, Sandbox and Command Safety

Four `execution.*` keys decide how agent-run shell commands are approved, sandboxed and
classified. They are **root-only** (as is `execution.mode`) — a package config or package profile that sets one is
ignored, and the root config's value always applies
([ADR-031](../adr/ADR-031-root-scoped-command-safety-config.md)).

| Key | Default | Description |
|:----|:--------|:------------|
| `execution.bashApproval` | `"raw"` | How agent Bash commands are approved: `raw` (screened only), `gated` (policy decides), or `escalate` (a human decides on ask). |
| `execution.approvalTimeout` | `600000` | Milliseconds an interactive permission prompt waits before denying (30000-3600000). |
| `execution.sandbox` | on | OS sandbox for agent-authored commands. When it is unavailable, `raw` Bash refuses with a reason; opt out with `execution.sandbox.enabled: false`. |
| `execution.commandSafety` | absent (off) | Shadow command classifier; observes every command, decides nothing. |

**`execution.sandbox`** wraps agent-authored Bash and `RunCommand` exec commands:

| Key | Default | Description |
|:----|:--------|:------------|
| `enabled` | `true` | Master switch |
| `backend` | `"srt"` | The only backend today |
| `filesystem.allowWrite` | `[]` | Extra write roots (`~` expanded, relative paths resolve against the story root). Listing a top-level `.nax/` entry such as `.nax/rules` lets agents write it; `.nax/features`, `.nax/config.json`, `.nax/config.local.json` and `.nax/mono` stay closed |
| `filesystem.allowSharedTmp` | `false` | By default temp writes are confined to this run's temp root (`/tmp/nax/<runId>/...`, where `$TMPDIR` points; native sessions of `nax chat`, `nax agents run` and embedders each get their own, `/tmp/nax/session-<hex>/...`); `true` re-grants the system temp dir and `/tmp` |
| `filesystem.denyRead` | `[]` | Extra read denies |
| `network.allowedDomains` | unset | Unset = unrestricted network; `[]` = no network; a list = allow-list |

Sandbox paths must be literal — glob characters (`* ? [ ] { }`) are rejected at load.

**`execution.commandSafety.shadow`** points at a classifier endpoint:

| Key | Default | Description |
|:----|:--------|:------------|
| `url` | — (required) | `http`/`https` URL; must be loopback (`127.0.0.1`, `[::1]`, `localhost`) unless `allowRemote` |
| `timeoutMs` | `3000` | 200–30000 |
| `authEnv` | `"NAX_COMMAND_SAFETY_AUTH"` | *Name* of the environment variable holding the auth token — no secret is stored in config |
| `allowRemote` | `false` | Accept a non-loopback URL |

Remembered approvals (from `escalate` prompts and `ask` rules) are managed with `nax approvals list` / `nax approvals rm`. See [Approvals](approvals.md), [Bash tool](bash-tool.md) and [ADR-030](../adr/ADR-030-bash-approval-modes.md).

The exception is the permissions map: `permissions.<stage>.bashApproval` stays per-package and
overrides the root posture for one stage — the documented way to make a package stricter than
root. See [Permissions](permissions.md) for how the mode feeds rule resolution.

**Warning:** `execution.commandSafety.shadow.allowRemote` allows a non-loopback classifier URL,
which sends every agent command verbatim off-host. Leave it `false` unless you accept that.

## MCP Servers

The `mcp` block declares external MCP servers whose tools the `native` agent may call. The block is
`.strict()` — an unknown key fails the load rather than being stripped.

```json
{
  "mcp": {
    "servers": {
      "codegraph": {
        "command": "codegraph-mcp",
        "args": ["--stdio"],
        "stages": ["run", "review"],
        "allowedTools": ["search"]
      }
    }
  }
}
```

| Key | Default | Description |
|:----|:--------|:------------|
| `servers.<id>` | — | Server id: lowercase `[a-z0-9][a-z0-9_-]*`, no `__` (it namespaces tool names) |
| `command` / `args` / `env` | — / `[]` / `{}` | How to launch the server |
| `instructions` | unset | Text given to the agent about this server, appended after any instructions the server reports itself. `{workdir}` is replaced with the working directory |
| `stages` | `[]` | Pipeline stages it attaches to (`plan`, `run`, `setup`, `verify`, `review`, `complete`, or `"*"`). Exact, not inherited: a server is visible only in the stages listed, so `run` does not reach review/verify sessions |
| `allowedTools` | unset | Unset = every locked tool is grantable |
| `timeoutMs` | `60000` | Per-call ceiling |
| `enabled` | `true` | Kill switch that does not invalidate the lock |

Pin each server's advertised tools with `nax mcp lock` (writes `.nax/mcp-lock.json`), or
`nax mcp lock --global` for a user-level lock at `~/.nax/mcp-lock.json` that applies to every
project without its own lock. A project lock fully overrides the global one. See
[MCP and interception](mcp-and-interception.md#the-lockfile).
