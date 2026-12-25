# SPEC: Command environment for native sessions, and an additive strip list

## Summary

Give the host of a native agent session two controls over the environment of the commands the agent runs: extra variables to add, and names to remove. Separately, give nax config an additive list of names to strip, which the global, project, project-local, profile and CLI layers can each extend and which no later layer can empty by setting the key, so a host can hide a variable from agent commands and quality gates without replacing nax's default `quality.stripEnvVars` list.

## Motivation

A native session opened through `nativeBackend` runs its Bash commands with the whole environment of the process that hosts it. `NativeBackendOptions` has no way to add a variable for those commands or to keep one out; only the ACP backend has an `env` option. A host that needs to hand a project variable to the agent's commands, or to keep one of its own variables away from them, cannot.

In a `nax run`, `quality.stripEnvVars` already removes names from agent commands and quality gates, but nax merges config arrays by replacing them. A profile or project layer that sets `quality.stripEnvVars` to add one name drops nax's default list and every lower layer's entries. There is no way to add a name safely.

## Design

### Approach (US-001, US-002, US-003, US-004, US-005)

Two independent mechanisms, one per package.

**nax-agent.** The Bash tool gains a `commandEnv` option. `nativeBackend` gains `commandEnv` and `stripEnvVars` options, validates them when the session opens, and passes them to the session's Bash tool. Bash is the only tool through which a session opened by `nativeBackend` runs a command.

**nax.** `quality.extraStripEnvVars` is a new config key. The config merger combines it across layers instead of replacing it, and the config loader appends it to the resolved `quality.stripEnvVars`. Every existing reader of `quality.stripEnvVars` therefore sees the extra names with no change of its own.

### Environment order for one Bash command (US-001)

The child's environment is built in this order; a later step wins over an earlier one for the same name:

1. The hosting process's environment.
2. Every name in the tool's `stripEnvVars` is removed.
3. `AGENT=1` is added by the existing rule in `agentOutputOverlay` (not added when `AGENT` is stripped, or when `CLAUDECODE`, `REPL_ID` or `AGENT` is present in the hosting process's environment).
4. Every `commandEnv` entry is set.

Steps 3 and 4 form the one `env` record the tool passes to the launcher or to `runArgv`; step 2 is the `stripEnvVars` list passed beside it. When steps 3 and 4 produce no entry, no `env` key is passed at all, as today.

The same environment applies to a foreground command, a background command, a sandboxed command and a command run with `unsandboxed: true`.

### Session options (US-002, US-003)

```ts
nativeBackend({
  model: "anthropic/claude-sonnet-5-6",
  commandEnv: { EXAMPLE_REGION: "eu-west-1" },
  stripEnvVars: ["HOST_ONLY_TOKEN"],
});
```

Rules, checked when the options are parsed:

- A `commandEnv` name and a `stripEnvVars` entry are environment variable names: a letter or underscore, then letters, digits or underscores.
- A `commandEnv` value is a string. An empty string is allowed.
- `commandEnv` names refused: `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP`, `NODE_OPTIONS`, and any name starting `NAX_`.
- A name may not be in both `commandEnv` and `stripEnvVars`.
- A `commandEnv` name may not equal the `name` of a `sandbox.credentials.maskedEnv` entry of the same options.
- Both options apply to the profiles `ask`, `full` and `review` only, like `bashApproval`. The profile rule looks at whether the option is present, not at whether it is empty: an empty `commandEnv` object on the profile `read` is refused.
- On an allowed profile, an empty `commandEnv` object and an empty `stripEnvVars` list are accepted and change nothing.

Every refusal is an `AgentSessionError` with code `AGENT_SESSION_INVALID_OPTIONS`, like every other invalid option. Its message names the option and the offending variable name, and never a `commandEnv` value. The name rules therefore carry their own messages; the schema library's default message for a failed pattern does not name the entry.

The session's Bash tool receives, as `stripEnvVars`, the names of the session's masked variables followed by the host's `stripEnvVars` entries, without duplicates.

### Additive strip list (US-004, US-005)

```json
{
  "quality": {
    "extraStripEnvVars": ["HOST_ONLY_TOKEN"]
  }
}
```

- `quality.extraStripEnvVars` is a list of non-empty strings and defaults to an empty list.
- Merging a layer that sets it yields the lower layers' entries followed by the layer's entries that are not already present.
- A layer that sets it to `null` does not remove it: the lower layers' entries stay.
- After validation, the resolved `quality.stripEnvVars` is its merged value followed by every `quality.extraStripEnvVars` entry not already in it. `quality.extraStripEnvVars` itself keeps its merged value.
- The append runs at both exits that validate a merged config: `parseMergedConfig` for a root config and `validatePackageConfig` for a per-package config. A layer that replaces `quality.stripEnvVars` therefore still ends with every extra name in it.
- A per-package `config.json` cannot add names: `mergePackageConfig` takes the whole strip configuration from the root config, as it does for `quality.stripEnvVars` today. Every extra name of the root config is in every package's resolved `quality.stripEnvVars`, because the root list is already appended when the package config is built and `validatePackageConfig` appends it again after any per-package profile layer.

### Integration: symbols this feature changes (US-001, US-002, US-003, US-004, US-005)

The baseline is given only to locate the code. Implement the target.

#### Bash tool, `packages/nax-agent/src/tools/bash.ts` (US-001)

- Baseline: `BashToolOptions` has `stripEnvVars` and no `commandEnv`; `launchIntercepted` passes `agentOutputOverlay(opts.stripEnvVars ?? [])` as `env` when it is defined.
- Target: `BashToolOptions` gains `readonly commandEnv?: Readonly<Record<string, string>>`. `launchIntercepted` passes as `env` the `agentOutputOverlay` result with every `commandEnv` entry set over it, and passes no `env` key when that record has no entry.

#### Coding tool support, `packages/nax-agent/src/coding-tools/coding-tool-support.ts` and `packages/nax-agent/src/coding-tools/coding-tool-extras.ts` (US-001)

- Baseline: the argument object of `buildCodingToolSupport` has `stripEnvVars` and no `commandEnv`; `coding-tool-extras.ts` passes `stripEnvVars` to `createBashTool`.
- Target: the argument object of `buildCodingToolSupport` gains `commandEnv?: Readonly<Record<string, string>>`, forwarded through `coding-tool-extras.ts` to `createBashTool` as `commandEnv`. `createRunCommandTool` is not given it. `buildCodingToolSupport` sits at its recorded complexity baseline, so the forward adds no new branch there: pass the argument straight through, and let the Bash tool treat an absent and an empty record alike.

#### Native backend options, `packages/nax-agent/src/session/native-backend-options.ts` (US-002)

- Baseline: `NativeBackendOptions` has neither `commandEnv` nor `stripEnvVars`; `OptionsSchema` is a strict object, so either key is refused as unrecognised.
- Target: `NativeBackendOptions` gains `readonly commandEnv?: Readonly<Record<string, string>>` and `readonly stripEnvVars?: readonly string[]`. `parseNativeBackendOptions` applies the name, value, refused-name and conflict rules in § Session options. `nativeProfileRules` applies the profile rule.

#### Session tool support, `packages/nax-agent/src/session/session-tool-support.ts` (US-003)

- Baseline: `SessionToolSupportArgs` has neither option; `buildSessionToolSupport` passes the masked variable names as `stripEnvVars` when there is at least one.
- Target: `SessionToolSupportArgs` gains `readonly commandEnv?: Readonly<Record<string, string>>` and `readonly stripEnvVars?: readonly string[]`. `buildSessionToolSupport` passes to `buildCodingToolSupport` the masked names followed by `stripEnvVars`, without duplicates, when that list has at least one entry, and passes `commandEnv` when it has at least one entry.

#### Native backend, `packages/nax-agent/src/session/native-backend.ts` (US-003)

- Baseline: `openNative` passes neither option to `buildSessionToolSupport`.
- Target: `openNative` passes `raw.commandEnv` and `raw.stripEnvVars` to `buildSessionToolSupport`.

#### Quality config schema, `packages/nax/src/config/schemas-execution.ts`, `packages/nax/src/config/schemas.ts` and `packages/nax/src/config/runtime-types.ts` (US-004)

- Baseline: `QualityConfigSchema` and the `QualityConfig` interface have `stripEnvVars` and no `extraStripEnvVars`; the whole-object default of `quality` in `schemas.ts` is a literal without it.
- Target: `QualityConfigSchema` gains `extraStripEnvVars: z.array(z.string().min(1)).default([])`; `QualityConfig` gains `extraStripEnvVars: string[]`; the whole-object default literal of `quality` gains `extraStripEnvVars: []`, because a whole-object default returns its literal as given.

#### Config merger, `packages/nax/src/config/merger.ts` (US-004)

- Baseline: `applyOverrideKey` removes a key whose override is `null` and replaces a key whose override is an array, at every path.
- Target: at the path `quality.extraStripEnvVars` only, an array override yields the base array's entries followed by the override's entries not already present, and a `null` override leaves the base value unchanged. Every other path behaves as before.

#### Config descriptions, `packages/nax/src/cli/config-descriptions.ts` (US-004)

- Baseline: the description table has `"quality.stripEnvVars"` and no entry for the new key.
- Target: the table gains `"quality.extraStripEnvVars"` with a one-line description saying the names are added to `quality.stripEnvVars` from every layer.

#### Config validation exits, `packages/nax/src/config/loader.ts` and `packages/nax/src/config/package-layer.ts` (US-005)

- Baseline: `parseMergedConfig(merged)` returns the schema's parsed data; `validatePackageConfig(rawMerged, packageDir, profileChain, warnDedupe)` returns the schema's parsed data.
- Target: each returns the parsed data passed through `foldExtraStripEnvVars`.

### Integration: symbols this feature only reads (US-001, US-002, US-003, US-004, US-005)

- `agentOutputOverlay(strippedVars)` and `_agentOutputEnvDeps.processEnv` in `packages/nax-agent/src/internal/agent-output-env.ts`.
- `_bashToolDeps.runArgv` in `packages/nax-agent/src/tools/bash.ts` and `_argvExecDeps.spawn` in `packages/nax-agent/src/internal/argv-exec.ts`, the seams through which a test observes the environment a command was given.
- `CommandLauncher.run(req)` and `LaunchRequest` (`env`, `stripEnvVars`, `unwrapped`) in `packages/nax-agent/src/sandbox/types.ts`.
- `AgentSessionError` in `packages/nax-agent/src/session/agent-session-errors.ts`.
- `createAgentSession` and `nativeBackend` from the package's public entry, and the scripted provider in `packages/nax-agent/test/helpers/`, the way `packages/nax-agent/test/unit/session/native-backend-posture.test.ts` opens a session and drives one tool call, with `stubSessionSandboxDeps(_sessionSandboxDeps)` so the session opens on a host without a usable sandbox.
- `deepMergeConfig(base, override)` in `packages/nax/src/config/merger.ts`.
- `NaxConfigSchema` and `DEFAULT_CONFIG` from `packages/nax/src/config`.
- `loadConfig(startDir, cliOverrides)` in `packages/nax/src/config/loader.ts`.
- Patterns to mirror: the `invalid(message, context)` helper and the profile checks of `nativeProfileRules` for option errors; `isSelectorPath` in `merger.ts` for a path-specific merge rule.

### New module (US-005)

`packages/nax/src/config/strip-env-fold.ts`:

```ts
/** Append every quality.extraStripEnvVars entry that quality.stripEnvVars lacks. Never mutates its input. */
export function foldExtraStripEnvVars(config: NaxConfig): NaxConfig;
```

### Failure Handling (US-002, US-005)

| Failure | Behaviour |
|---|---|
| An invalid `commandEnv` or `stripEnvVars` option | `parseNativeBackendOptions` or `nativeProfileRules` throws `AgentSessionError` with code `AGENT_SESSION_INVALID_OPTIONS`; no session opens |
| `quality.extraStripEnvVars` is not a list of non-empty strings after merging | config loading fails with the existing `CONFIG_SCHEMA_INVALID` error naming `quality.extraStripEnvVars` |

## Out of Scope

- Masking a `commandEnv` value from the command is not part of this feature; a command given a variable can read and print it. A value the command must use but not see belongs in `sandbox.credentials.maskedEnv`.
- Scrubbing a `commandEnv` value from command output, transcripts or tool audit records is not part of this feature.
- `RunCommand` does not receive `commandEnv`; a session opened by `nativeBackend` does not offer that tool.
- The Git and GitCommit tools, tool providers and MCP servers do not receive `commandEnv` and are not affected by the session's `stripEnvVars`.
- The ACP backend's `env` option and the ACP server are not changed.
- A `nax run` does not gain a config key for extra command variables; `commandEnv` is a `nativeBackend` option only.
- Environment variable names are compared exactly; treating names as case-insensitive on Windows for the refused-name and conflict rules is not part of this feature.
- `quality.stripEnvVars` keeps replacing across layers exactly as today, and its warning for a layer that changes it is not changed.
- `quality.extraStripEnvVars` gets no warning when a layer adds to it.
- A per-package `config.json` (`.nax/mono/<package>/config.json`) adding names through `quality.extraStripEnvVars` is not supported, and `mergePackageConfig` is not changed.
- A per-package profile is not a supported place for `quality.extraStripEnvVars`. Its entries take effect on the `loadConfigForWorkdir` path and not on the `loadPackageOverrideWithConfig` path; this feature neither aligns the two paths nor adds a criterion for either.
- A layer that sets the whole `quality` block to `null` still removes it, including the lower layers' `quality.extraStripEnvVars`; only a `null` on the key itself is ignored.
- User-facing documentation of `commandEnv`, `stripEnvVars` and `quality.extraStripEnvVars` is a manual follow-up and is not written by this run.
- Do not add any export to `packages/nax-agent/src/index.ts` or `packages/nax-agent/src/internal.ts`; `NativeBackendOptions` is already exported and no new name is needed.
- US-001 only: validation of `commandEnv` names and values is not done by the Bash tool; the tool sets what it is given.

## Stories

### US-001: Command environment on the Bash tool

Workdir: `packages/nax-agent`

No dependencies.

Add `commandEnv` to `BashToolOptions` and to the argument object of `buildCodingToolSupport`, forwarded to `createBashTool`. Build the command's `env` record in the order given in Design § Environment order for one Bash command.

### US-002: Validate the command environment and strip options of the native backend

Workdir: `packages/nax-agent`

No dependencies.

Add `commandEnv` and `stripEnvVars` to `NativeBackendOptions` and apply the rules in Design § Session options in `parseNativeBackendOptions` and `nativeProfileRules`. This story does not pass the options on to any tool.

### US-003: Pass the session options to the session's Bash tool

Workdir: `packages/nax-agent`

Depends on US-001, US-002

Add `commandEnv` and `stripEnvVars` to `SessionToolSupportArgs`, and pass them from `openNative` through `buildSessionToolSupport` to `buildCodingToolSupport`.

### US-004: The `quality.extraStripEnvVars` key and its merge rule

Workdir: `packages/nax`

No dependencies.

Add `quality.extraStripEnvVars` to the schema, the `QualityConfig` type, the whole-object default and the config descriptions, and make the config merger combine it across layers as described in Design § Additive strip list.

### US-005: Append the extra names to the resolved strip list

Workdir: `packages/nax`

Depends on US-004

Add `foldExtraStripEnvVars` and apply it at both config validation exits, so the resolved `quality.stripEnvVars` always holds every `quality.extraStripEnvVars` entry.

### Context Files

**US-001**

- `packages/nax-agent/src/tools/bash.ts`
- `packages/nax-agent/src/coding-tools/coding-tool-support.ts`
- `packages/nax-agent/src/coding-tools/coding-tool-extras.ts`
- `packages/nax-agent/src/internal/agent-output-env.ts`
- `packages/nax-agent/test/unit/tools/bash-sandbox.test.ts`

**US-002**

- `packages/nax-agent/src/session/native-backend-options.ts`
- `packages/nax-agent/src/config/schemas-sandbox.ts`
- `packages/nax-agent/test/unit/session/native-backend-options.test.ts`

**US-003**

- `packages/nax-agent/src/session/native-backend.ts`
- `packages/nax-agent/src/session/session-tool-support.ts`
- `packages/nax-agent/src/session/native-backend-options.ts`
- `packages/nax-agent/test/unit/session/native-backend-posture.test.ts`
- `packages/nax-agent/test/unit/session/session-tool-support.test.ts`

**US-004**

- `packages/nax/src/config/schemas-execution.ts`
- `packages/nax/src/config/schemas.ts`
- `packages/nax/src/config/runtime-types.ts`
- `packages/nax/src/config/merger.ts`
- `packages/nax/src/cli/config-descriptions.ts`

**US-005**

- `packages/nax/src/config/loader.ts`
- `packages/nax/src/config/package-layer.ts`
- `packages/nax/src/config/schemas-execution.ts`
- `packages/nax/test/unit/config/loader-project-local.test.ts`

### Creates

**US-001**

- `packages/nax-agent/test/unit/tools/bash-command-env.test.ts`

**US-002**

- `packages/nax-agent/test/unit/session/native-backend-options-command-env.test.ts`

**US-003**

- `packages/nax-agent/test/unit/session/native-backend-command-env.test.ts`

**US-004**

- `packages/nax/test/unit/config/merger-extra-strip-env-vars.test.ts`

**US-005**

- `packages/nax/src/config/strip-env-fold.ts`
- `packages/nax/test/unit/config/strip-env-fold.test.ts`

### Modifies

None. Every new option and key is optional or defaults to empty. A Bash tool built without `commandEnv` passes the same `env` and `stripEnvVars` as today, so no existing Bash, launcher or session test changes its expectation. `NativeBackendOptions` gains fields but no exported name, so `packages/nax-agent/api/nax-agent.api.txt` does not change. The config merger changes one path that no existing config or test sets, and a config without `quality.extraStripEnvVars` resolves to the same `quality.stripEnvVars` as today.

### Seams

- US-001 produces the `commandEnv` argument of `buildCodingToolSupport`. US-003 consumes it in `buildSessionToolSupport`, entered through `createAgentSession` with a `nativeBackend` and one Bash tool call.
- US-002 produces the `commandEnv` and `stripEnvVars` fields of `NativeBackendOptions`. US-003 consumes them in `openNative`, entered through `createAgentSession`.
- US-004 produces the `quality.extraStripEnvVars` field of the parsed config. US-005 consumes it in `foldExtraStripEnvVars`, entered through `loadConfig` and through `validatePackageConfig`.

## Acceptance Criteria

### US-001

- [unit] A Bash tool created with `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` and no launcher, run with the command `true` while `_bashToolDeps.runArgv` is replaced by a double, calls the double with an `env` whose `EXAMPLE_REGION` is `"eu-west-1"`.
- [unit] A Bash tool created with `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` and a launcher double, run with the command `true`, calls `launcher.run` with a request whose `env.EXAMPLE_REGION` is `"eu-west-1"`.
- [unit] With `_agentOutputEnvDeps.processEnv` returning an empty object, a Bash tool created with `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` passes an `env` equal to `{ AGENT: "1", EXAMPLE_REGION: "eu-west-1" }`.
- [unit] With `_agentOutputEnvDeps.processEnv` returning an empty object, a Bash tool created with `commandEnv` `{ AGENT: "0" }` passes an `env` whose `AGENT` is `"0"`.
- [unit] With `_agentOutputEnvDeps.processEnv` returning `{ CLAUDECODE: "1" }`, a Bash tool created with `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` passes an `env` equal to `{ EXAMPLE_REGION: "eu-west-1" }`.
- [unit] With `_agentOutputEnvDeps.processEnv` returning `{ CLAUDECODE: "1" }`, a Bash tool created with `commandEnv` `{}` calls `_bashToolDeps.runArgv` with an options object that has no `env` property.
- [unit] With `_agentOutputEnvDeps.processEnv` returning an empty object, a Bash tool created with no `commandEnv` passes an `env` equal to `{ AGENT: "1" }`.
- [unit] A Bash tool created with `stripEnvVars` `["EXAMPLE_REGION"]` and `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` passes `stripEnvVars` equal to `["EXAMPLE_REGION"]` and an `env` whose `EXAMPLE_REGION` is `"eu-west-1"`.
- [unit] A Bash tool created with `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }`, a launcher double and `unsandboxedCommands` true, run with the arguments `{ command: "true", unsandboxed: true }`, calls `launcher.run` with a request whose `unwrapped` is true and whose `env.EXAMPLE_REGION` is `"eu-west-1"`.
- [unit] A Bash tool created with `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` and a background port double, run with arguments that ask for a background start, calls `_bashToolDeps.runArgv` with an `env` whose `EXAMPLE_REGION` is `"eu-west-1"`.
- [unit] The Bash tool of the support returned by `buildCodingToolSupport` called with `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` and Bash declared and granted, run through `support.runtime.callTool("Bash", { command: "true" })` while `_argvExecDeps.spawn` is replaced by a double, spawns with an environment whose `EXAMPLE_REGION` is `"eu-west-1"`.
- [unit] The same `buildCodingToolSupport` call without `commandEnv` spawns with an environment that has no `EXAMPLE_REGION` when the hosting process has none.
- [integration] A Bash tool created with `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` and no launcher, run with the command `printf %s "$EXAMPLE_REGION"` against the real shell, returns a result whose output is `eu-west-1`.
- [unit] A Bash tool created with `commandEnv` `{ EXAMPLE_REGION: "value-7f3a" }`, run with the command `true` while `_bashToolDeps.runArgv` is replaced by a double that returns empty output, returns a result whose JSON form has no occurrence of `value-7f3a`.
- [unit] With a logger double installed, the same run makes no logger call with an argument whose JSON form includes `value-7f3a`.

### US-002

- [unit] `parseNativeBackendOptions` called with a valid `model`, `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` and `stripEnvVars` `["HOST_ONLY_TOKEN"]` returns an object whose `raw` is the caller's own object.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{}` and `stripEnvVars` `[]` does not throw.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ EXAMPLE_REGION: "" }` does not throw.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ "1BAD": "x" }` throws an `AgentSessionError` whose code is `AGENT_SESSION_INVALID_OPTIONS`.
- [unit] The error thrown for `commandEnv` `{ "1BAD": "x" }` has a message that includes `1BAD`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ EXAMPLE_REGION: 5 }` throws an `AgentSessionError` whose message includes `commandEnv`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ PATH: "/x" }` throws an `AgentSessionError` whose message includes `PATH`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ HOME: "/x" }` throws an `AgentSessionError` whose message includes `HOME`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ TMPDIR: "/x" }` throws an `AgentSessionError` whose message includes `TMPDIR`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ TMP: "/x" }` throws an `AgentSessionError` whose message includes `TMP`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ TEMP: "/x" }` throws an `AgentSessionError` whose message includes `TEMP`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ NODE_OPTIONS: "--x" }` throws an `AgentSessionError` whose message includes `NODE_OPTIONS`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ NAX_EXAMPLE: "x" }` throws an `AgentSessionError` whose message includes `NAX_EXAMPLE`.
- [unit] `parseNativeBackendOptions` called with `stripEnvVars` `["BAD NAME"]` throws an `AgentSessionError` whose message includes `BAD NAME`.
- [unit] The error thrown for `stripEnvVars` `["BAD NAME"]` has a context `path` that starts with `backend.stripEnvVars`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` and `stripEnvVars` `["EXAMPLE_REGION"]` throws an `AgentSessionError` whose message includes `EXAMPLE_REGION`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ EXAMPLE_API_KEY: "x" }` and a `sandbox` whose `credentials.maskedEnv` holds an entry named `EXAMPLE_API_KEY` throws an `AgentSessionError` whose message includes `maskedEnv`.
- [unit] `parseNativeBackendOptions` called with `commandEnv` `{ PATH: "value-7f3a" }` throws an error whose message has no occurrence of `value-7f3a`.
- [unit] The context of that error, in JSON form, has no occurrence of `value-7f3a`.
- [unit] `nativeProfileRules` called with the profile `read` and options holding `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }` throws an `AgentSessionError` whose context `path` is `backend.commandEnv`.
- [unit] `nativeProfileRules` called with the profile `read` and options holding `commandEnv` `{}` throws an `AgentSessionError` whose context `path` is `backend.commandEnv`.
- [unit] `nativeProfileRules` called with the profile `none` and options holding `stripEnvVars` `["HOST_ONLY_TOKEN"]` throws an `AgentSessionError` whose context `path` is `backend.stripEnvVars`.
- [unit] `nativeProfileRules` called with the profile `review` and options holding both `commandEnv` and `stripEnvVars` does not throw.
- [integration] Calling `createAgentSession` with the profile `read` and `nativeBackend({ model, commandEnv: { EXAMPLE_REGION: "eu-west-1" } })` rejects with an `AgentSessionError` whose code is `AGENT_SESSION_INVALID_OPTIONS`.

### US-003

- [unit] The Bash tool of the support returned by `buildSessionToolSupport` called with the profile `full` and `commandEnv` `{ EXAMPLE_REGION: "eu-west-1" }`, run through `support.runtime.callTool("Bash", { command: "true" })` while `_argvExecDeps.spawn` is replaced by a double, spawns with an environment whose `EXAMPLE_REGION` is `"eu-west-1"`.
- [unit] The Bash tool of the support returned by `buildSessionToolSupport` called with the profile `full` and `stripEnvVars` `["HOST_ONLY_TOKEN"]`, run the same way while the hosting process environment holds `HOST_ONLY_TOKEN`, spawns with an environment that has no `HOST_ONLY_TOKEN`.
- [unit] `buildSessionToolSupport` called with a sandbox config whose `credentials.maskedEnv` holds an entry named `EXAMPLE_API_KEY` and with `stripEnvVars` `["HOST_ONLY_TOKEN", "EXAMPLE_API_KEY"]`, with `buildCodingToolSupport` observed through a spy, passes `stripEnvVars` equal to `["EXAMPLE_API_KEY", "HOST_ONLY_TOKEN"]`.
- [unit] `buildSessionToolSupport` called with neither option and a sandbox config with no `credentials`, with `buildCodingToolSupport` observed through a spy, passes an argument object that has no `stripEnvVars` property.
- [unit] `buildSessionToolSupport` called with `commandEnv` `{}` and `stripEnvVars` `[]` and a sandbox config with no `credentials`, with `buildCodingToolSupport` observed through a spy, passes an argument object that has no `stripEnvVars` property.
- [unit] The argument object passed in that call has no `commandEnv` property.
- [integration] With `stubSessionSandboxDeps(_sessionSandboxDeps)` applied, a session opened with `createAgentSession` and `nativeBackend({ model, bashApproval: "raw", commandEnv: { EXAMPLE_REGION: "eu-west-1" } })` on the profile `full`, with the scripted provider issuing one Bash tool call and `_argvExecDeps.spawn` replaced by a double, spawns that command with an environment whose `EXAMPLE_REGION` is `"eu-west-1"`.
- [integration] With `stubSessionSandboxDeps(_sessionSandboxDeps)` applied, a session opened with `createAgentSession` and `nativeBackend({ model, bashApproval: "raw", stripEnvVars: ["HOST_ONLY_TOKEN"] })` on the profile `full`, with the scripted provider issuing one Bash tool call and `_argvExecDeps.spawn` replaced by a double while the hosting process environment holds `HOST_ONLY_TOKEN`, spawns that command with an environment that has no `HOST_ONLY_TOKEN`.

### US-004

- [unit] `QualityConfigSchema.parse({})` returns an object whose `extraStripEnvVars` is an empty array.
- [unit] `NaxConfigSchema.parse({})` returns an object whose `quality.extraStripEnvVars` is an empty array.
- [unit] `QualityConfigSchema.parse({ extraStripEnvVars: ["HOST_ONLY_TOKEN"] })` returns an object whose `extraStripEnvVars` is `["HOST_ONLY_TOKEN"]`.
- [unit] Parsing `{ extraStripEnvVars: [""] }` with `QualityConfigSchema` fails with an issue whose path starts with `extraStripEnvVars`.
- [unit] Parsing `{ extraStripEnvVars: "HOST_ONLY_TOKEN" }` with `QualityConfigSchema` fails with an issue whose path is `extraStripEnvVars`.
- [unit] `deepMergeConfig({ quality: { extraStripEnvVars: ["A", "B"] } }, { quality: { extraStripEnvVars: ["B", "C"] } })` returns an object whose `quality.extraStripEnvVars` is `["A", "B", "C"]`.
- [unit] `deepMergeConfig({ quality: {} }, { quality: { extraStripEnvVars: ["A", "A"] } })` returns an object whose `quality.extraStripEnvVars` is `["A"]`.
- [unit] `deepMergeConfig({ quality: { extraStripEnvVars: ["A"] } }, { quality: { extraStripEnvVars: [] } })` returns an object whose `quality.extraStripEnvVars` is `["A"]`.
- [unit] `deepMergeConfig({ quality: { extraStripEnvVars: ["A"] } }, { quality: { extraStripEnvVars: null } })` returns an object whose `quality.extraStripEnvVars` is `["A"]`.
- [unit] `deepMergeConfig({ quality: { extraStripEnvVars: ["A"] } }, { quality: { extraStripEnvVars: ["B"] } })` leaves the first argument's `quality.extraStripEnvVars` equal to `["A"]`.
- [unit] `deepMergeConfig({ quality: { stripEnvVars: ["A"] } }, { quality: { stripEnvVars: ["B"] } })` returns an object whose `quality.stripEnvVars` is `["B"]`.
- [unit] `deepMergeConfig({ quality: { stripEnvVars: ["A"] } }, { quality: { stripEnvVars: null } })` returns an object whose `quality` has no `stripEnvVars` property.
- [unit] `deepMergeConfig({ other: { extraStripEnvVars: ["A"] } }, { other: { extraStripEnvVars: ["B"] } })` returns an object whose `other.extraStripEnvVars` is `["B"]`.
- [unit] The config description table exported by `packages/nax/src/cli/config-descriptions.ts` has a non-empty string under the key `quality.extraStripEnvVars`.

### US-005

- [unit] `foldExtraStripEnvVars` called with a config whose `quality.stripEnvVars` is `["A"]` and whose `quality.extraStripEnvVars` is `["B", "A", "C"]` returns a config whose `quality.stripEnvVars` is `["A", "B", "C"]`.
- [unit] The config returned by that call has `quality.extraStripEnvVars` equal to `["B", "A", "C"]`.
- [unit] That call leaves its argument's `quality.stripEnvVars` equal to `["A"]`.
- [unit] `foldExtraStripEnvVars` called with a config whose `quality.extraStripEnvVars` is empty returns a config whose `quality.stripEnvVars` equals its argument's.
- [unit] `foldExtraStripEnvVars` called with a config whose `quality.stripEnvVars` is empty and whose `quality.extraStripEnvVars` is `["B"]` returns a config whose `quality.stripEnvVars` is `["B"]`.
- [unit] `parseMergedConfig` called with `DEFAULT_CONFIG` merged with `{ quality: { extraStripEnvVars: ["HOST_ONLY_TOKEN"] } }` returns a config whose `quality.stripEnvVars` holds every entry of `DEFAULT_CONFIG.quality.stripEnvVars` in the same order, followed by `HOST_ONLY_TOKEN`.
- [unit] `parseMergedConfig` called with `DEFAULT_CONFIG` merged with `{ quality: { stripEnvVars: [], extraStripEnvVars: ["HOST_ONLY_TOKEN"] } }` returns a config whose `quality.stripEnvVars` is `["HOST_ONLY_TOKEN"]`.
- [unit] `validatePackageConfig` called with a raw merged config whose `quality.stripEnvVars` is `["A"]` and whose `quality.extraStripEnvVars` is `["B"]`, an empty profile chain and a fresh warning deduper, returns a config whose `quality.stripEnvVars` is `["A", "B"]`.
- [integration] `loadConfig` called on a temporary project whose `.nax/config.json` sets `quality.extraStripEnvVars` to `["HOST_ONLY_TOKEN"]` resolves to a config whose `quality.stripEnvVars` includes `GITHUB_TOKEN` and `HOST_ONLY_TOKEN`.
- [integration] `loadConfig` called on a temporary project whose `.nax/config.json` sets `quality.extraStripEnvVars` to `["PROJECT_ONLY"]`, with CLI overrides `{ quality: { extraStripEnvVars: ["CLI_ONLY"] } }`, resolves to a config whose `quality.stripEnvVars` includes both `PROJECT_ONLY` and `CLI_ONLY`.
- [integration] `loadConfig` called on a temporary project whose `.nax/config.json` sets `quality.extraStripEnvVars` to `["PROJECT_ONLY"]`, with CLI overrides `{ quality: { stripEnvVars: ["CLI_REPLACED"] } }`, resolves to a config whose `quality.stripEnvVars` is `["CLI_REPLACED", "PROJECT_ONLY"]`.
- [integration] `loadConfig` called on a temporary project whose `.nax/config.json` sets `quality.extraStripEnvVars` to `[7]` rejects with an error whose code is `CONFIG_SCHEMA_INVALID` and whose message includes `quality.extraStripEnvVars`.
