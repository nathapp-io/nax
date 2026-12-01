# SPEC: Per-machine project config `.nax/config.local.json`

Closes: #3105

## Summary

Add an optional, uncommitted `<repo>/.nax/config.local.json`. It is deep-merged over `<repo>/.nax/config.json` as part of the project layer: after the global layer, before the profile chain and CLI overrides. It goes through the same rules as the project file, may set `profile`, is gitignored by nax, is treated like `.nax/config.json` by the agent write protection and the config secret scan, and `nax config` shows that it was applied and which keys it set.

## Motivation

Today the only per-machine file, `~/.nax/config.local.json` (#2827), sits in the global layer, so any key the committed project config sets beats it. The only per-machine layer that beats project config is a global profile file, and a profile chosen via `NAX_PROFILE` is dropped as soon as `--profile` is passed. A developer has no standing way to override a committed project setting on their own machine only, for example:

- an MCP server the repo commits as a portable stdio entry (`"command": "npx"`) that one developer runs as a local daemon (`"url": "http://127.0.0.1:<port>/mcp"`); a committed `url` breaks every other machine and CI;
- quality or test commands that use machine-specific tooling or paths;
- agent or model choices only one developer has credentials for.

## Design

### Layer order

Later wins:

1. defaults
2. global `~/.nax/config.json`, with `~/.nax/config.local.json` merged over it (unchanged)
3. project `<repo>/.nax/config.json` (unchanged)
4. **new:** project local `<repo>/.nax/config.local.json`
5. profile chain (unchanged)
6. CLI overrides (unchanged)

A per-package override (`.nax/mono/<pkg>/config.json`, merged by `loadConfigForWorkdir` on top of the root config) still wins over the local file for the keys it sets, because the local file is part of the root config that the package override is merged onto.

The local file is read from the `.nax/` directory `loadConfig` resolved (`projDir`), and only when `config.json` exists in that same directory. This covers both `loadConfig` forms: a project root (where `findProjectDir` already requires `config.json`) and a `.nax/` directory passed directly (where `resolveProjectPaths` does not check, so `applyProjectLocalLayer` checks itself). There is no fallback to another checkout: `nax run` loads config once, from the checkout it is launched in, and stories run in that checkout (`src/execution/lifecycle/gitignore-reconcile.ts` header; `iteration-runner.ts` reloads per-package config from `ctx.workdir`). A developer who runs nax from a separate git worktree they created puts a local file in that worktree.

The local `profile` is read by `resolveProfileNames` from `projectConfigDir(projectRoot)`, the same directory the project `profile` is read from today. When `loadConfig` starts from a subdirectory, the local file's other keys apply (via `findProjectDir`) but its `profile`, like the project file's, is read only when `projectRoot` holds the `.nax/` dir. This matches current project `profile` behaviour and is not changed. The local `profile` is read only when `config.json` exists in that same `.nax/` directory, mirroring `applyProjectLocalLayer`, so a stray local file with no project config selects nothing.

### Integration

Read-only symbols (verified):

- `findProjectDir(startDir: string): string | null` — `packages/nax/src/config/paths/index.ts`; returns the `.nax/` dir holding `config.json`.
- `GLOBAL_LOCAL_CONFIG_FILE = "config.local.json"` — same file.
- `loadJsonFileStrict<T>(path, kind): Promise<T | null>` — `packages/nax/src/utils/json-file.ts`; null when absent, throws `JSON_FILE_PARSE_FAILED` on bad JSON.
- `rejectGlobalOnlyKeys(layerConf, layerName)` — `packages/nax/src/config/global-only-keys.ts`; throws `TRUST_CONFIG_NOT_GLOBAL` / `AUTH_CONFIG_NOT_GLOBAL` / `MEMORY_KODA_CONFIG_NOT_GLOBAL` with `layerName` in the message.
- `resolveEnvVarsWarnOnFailure`, `applyConfigCompatShims`, `rejectPipelineModeKeys`, `warnSecuritySensitiveOverrides`, `deepMergeConfig` (a `null` override deletes the key) — as used by `applyProjectLayer` today.
- `NAX_GITIGNORE_ENTRIES` — `packages/nax/src/utils/gitignore.ts`; consumed unchanged by `nax init` (`src/cli/init.ts`), `WorktreeManager.ensureGitExcludes()` and the run-start `reconcileMainGitignore`, so adding an entry reaches all three.
- `scanConfigSecrets(repoRoot): Promise<ConfigSecretScan>` — `packages/nax/src/config/secret-scan.ts`; private `configPaths(repoRoot)` lists the scanned files.
- `naxOwnedPathsPolicy.configRefusal(root, resolved)` — `packages/nax/src/agents/nax-owned-writes.ts`; returns `NAX_CONFIG_REFUSAL` when `isNaxConfigFile` matches.
- `createConfigReadGatePolicy(base, configReadable)` — `packages/nax/src/agents/config-read-gate.ts`; opens reads of files `isNaxConfigFile` matches when `configReadable`, writes stay refused.

Mutated symbols. The baseline exists only to locate the code; it is never the interface to implement.

- `packages/nax/src/config/paths/index.ts`
  - Target: also exports `PROJECT_LOCAL_CONFIG_FILE = "config.local.json"`.
- `packages/nax/src/config/loader.ts` `loadConfig`
  - Baseline: global layer → `applyProjectLayer` → profile chain → CLI.
  - Target: global layer → `applyProjectLayer` → new private `applyProjectLocalLayer(rawConfig, projDir, ctx)` → profile chain → CLI. `applyProjectLocalLayer` returns `rawConfig` unchanged when `projDir` is null, when `join(projDir, "config.json")` does not exist, or when `join(projDir, PROJECT_LOCAL_CONFIG_FILE)` does not exist. Otherwise it loads the local file with `loadJsonFileStrict` and runs, in order: `rejectGlobalOnlyKeys(conf, "project local config")`, strip `profile`, `resolveEnvVarsWarnOnFailure(..., "project local config")`, `applyConfigCompatShims`, `rejectPipelineModeKeys(..., "project local config")`, `deepMergeConfig`, then `warnSecuritySensitiveOverrides(before, merged, warn, { layerName: "project local", sourceLayerConf: <the shimmed local conf> })`. As with profiles, the SEC-2 warning fires whenever the local file sets a security-sensitive key to a value different from the value before the merge, in either direction.
- `packages/nax/src/config/profile.ts` `resolveProfileNames(cliOptions, env, projectRoot)`
  - Baseline: CLI > `NAX_PROFILE` > project `config.json` `profile` > global `config.json` `profile` > `["default"]`.
  - Target: CLI > `NAX_PROFILE` > project `config.local.json` `profile` > project `config.json` `profile` > global `config.json` `profile` > `["default"]`. A local value that resolves to only `"default"` falls through, the same as the other config sources. The local source is skipped when `<projectConfigDir>/config.json` does not exist.
- `packages/nax/src/agents/nax-owned-writes.ts`
  - Baseline: `NAX_NEVER_OPT_IN = {"config.json", "mono", "features"}`; `NAX_ALWAYS_DENIED_ENTRIES = ["config.json", "mono", "rules", ...]`; `isNaxConfigSegments` matches `.nax/config.json` and `.nax/mono/**/config.json`.
  - Target: `"config.local.json"` is added to `NAX_NEVER_OPT_IN`, and to `NAX_ALWAYS_DENIED_ENTRIES` directly after `"config.json"` (`["config.json", "config.local.json", "mono", ...]`); `isNaxConfigSegments` / `isNaxConfigFile` also match the two-segment `.nax/config.local.json` (same case-fold rule). The mono form stays `config.json` only.
  - `packages/nax-agent/test/helpers/nax-owned-paths.ts` is a verbatim copy of this file (pinned by `packages/nax/test/unit/agents/nax-owned-writes-copy.test.ts`) and gets the same three edits in the same story.
- `packages/nax/src/config/secret-scan.ts` `configPaths`
  - Target: also lists `.nax/config.local.json` when it exists (the result is already sorted by `scanConfigSecrets`).
- `packages/nax/src/utils/gitignore.ts` `NAX_GITIGNORE_ENTRIES`
  - Target: also contains `.nax/config.local.json`.
- `packages/nax/src/cli/config-display.ts` `determineConfigSources(startDir?)`
  - Baseline: `{ global, globalLocal, project }`.
  - Target: `{ global, globalLocal, project, projectLocal }`; `projectLocal` is the path of `<projectDir>/config.local.json` when `findProjectDir` found a project dir and that file exists, else null.
- `packages/nax/src/cli/config-display.ts` `printConfigSources` / `configCommand`
  - Target: `configCommand` reads the local file (with `loadConfigFile` from `config-get.ts`) before printing, and passes its key list to `printConfigSources`. After the `Project config:` line, when `sources.projectLocal` is set, `printConfigSources` prints `<marker> Project local config: <path>` and then `<marker> Project local config sets: <keys>`, where `<keys>` is the comma-and-space-joined list of leaf dotted paths the file sets, sorted by code point. A leaf is a value that is not a plain object (a scalar, an array or `null`); an empty object is listed by its own path. Key names are joined with `.` verbatim (a key containing a dot is not escaped). Only key paths are printed, never values. The `Resolution order: defaults → global → project → CLI overrides` line is unchanged.
- `packages/nax/src/cli/config-get.ts` `loadProjectConfig(startDir?)`
  - Target: returns `config.json` with `config.local.json` deep-merged over it (`config.json` alone when there is no local file; null when there is no project dir), so `nax config --diff` compares the effective project layer against global.
- `packages/nax/src/cli/config-json.ts` `ConfigJsonReport.sources`
  - Target: typed as the return type of `determineConfigSources`, so it carries `globalLocal` and `projectLocal`.

### Approach

The local file is a project-layer file that happens to be unreviewed, so it gets exactly the project file's power and checks, no more. It is applied as its own layer function rather than merged into the project JSON before the checks, so every error and warning names "project local config" and the SEC-2 warning is scoped to keys the local file itself set, the way profiles are handled.

A literal secret in the local file makes `scanConfigSecrets` report not clean, which, as for `.nax/config.json` today, keeps agent reads of all nax config files closed and makes precheck warn. This is intended: the local file is scanned so a secret in it is never opened to an agent.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Local file absent | Load is unchanged from today. |
| Local file is not valid JSON | Load fails with `JSON_FILE_PARSE_FAILED` (strict, same as `.nax/config.json`). |
| Local file sets `auth`, `trust` or `memory.koda.url` / `memory.koda.headers` | Load fails with `AUTH_CONFIG_NOT_GLOBAL` / `TRUST_CONFIG_NOT_GLOBAL` / `MEMORY_KODA_CONFIG_NOT_GLOBAL`; the message names `project local config`. |
| Local file sets `execution.mode: "pipeline"` | Load fails through `rejectPipelineModeKeys`, naming `project local config`. |
| Local file sets a removed legacy value (`routing.strategy: "manual"`) | Remapped by `applyConfigCompatShims` with its warning, same as `.nax/config.json`. |
| Local file references an unset `$VAR` | Same warn-and-continue as `.nax/config.json` (`resolveEnvVarsWarnOnFailure`): the value stays the literal string and the load succeeds. |
| Local file changes a security-sensitive key (`execution.permissionProfile`, `quality.stripEnvVars`) | Warning names layer `project local`; precedence unchanged. |
| Local file sets no security-sensitive key | No SEC-2 warning. |
| Local file exists but `.nax/config.json` does not | Not loaded. |
| An agent tool writes `.nax/config.local.json` | Refused by `configRefusal`, same as `.nax/config.json`; reads follow the config read gate. |
| A sandboxed command writes `.nax/config.local.json` | Denied by the sandbox `denyWrite` list via `NAX_ALWAYS_DENIED_ENTRIES`. |

## Out of Scope

- No per-package local file: `.nax/mono/<pkg>/config.local.json` is not read.
- No fallback to another checkout: when nax runs in a git worktree, the local file is read only from that worktree's own `.nax/`.
- `nax bot` keeps loading the committed base-branch config snapshot (`src/bot/base-config.ts`); the local file is not applied to bot runs.
- Bot head gates (`src/bot/head-gates.ts`) keep reading only the committed `.nax/config.json`.
- `~/.nax/config.local.json` setting `profile` stays ignored by profile resolution; only the project local file gains a `profile` source.
- The local file is not created, edited or migrated by `nax setup`, `nax init`, `nax config profile use` or `nax routing calibrate --apply`; those commands keep reading and writing only `.nax/config.json`, so `nax config profile use` can report a profile that a local `profile` then overrides.
- An agent opt-in via `execution.sandbox.filesystem.allowWrite` cannot open `.nax/config.local.json` for writes.
- The bash refusal message in `packages/nax-agent/src/tools/bash.ts` keeps naming only `.nax/config.json` and `.nax/mono/*/config.json`; the refusal itself covers the local file through the policy.
- The precheck `checkGitignoreCoversNax` pattern list is not extended; existing repos get the entry through `reconcileMainGitignore`'s `.git/info/exclude` reconcile.
- `.nax/rules/config-patterns.md` § Layering Order (and its `.claude/rules/` copy) is updated by hand after the run, since `.nax/` is read-only to the run.

## Stories

### US-001: Load `.nax/config.local.json` as part of the project layer

No dependencies. Workdir: `packages/nax`.

Add `PROJECT_LOCAL_CONFIG_FILE` and the `applyProjectLocalLayer` step in `loadConfig`, per Design § Integration.

### US-002: Read `profile` from the local file

Depends on US-001. Workdir: `packages/nax`.

Add the local `profile` source to `resolveProfileNames`, between `NAX_PROFILE` and the project `config.json`, per Design § Integration.

### US-003: Protect, scan and gitignore the local file

Depends on US-001. Workdir: `packages/nax`.

Add `config.local.json` to the agent write protection (`NAX_NEVER_OPT_IN`, `NAX_ALWAYS_DENIED_ENTRIES` directly after `"config.json"`, `isNaxConfigSegments`), to `scanConfigSecrets`, and `.nax/config.local.json` to `NAX_GITIGNORE_ENTRIES`, using `PROJECT_LOCAL_CONFIG_FILE` from US-001. This story also edits two files under `packages/nax-agent/test/` (the verbatim helper copy and the pinned sandbox deny list), listed in `### Modifies`, because the copy test in `packages/nax` fails until the helper matches. The implementer also runs `packages/nax-agent`'s `test/unit/sandbox/policy-builder.test.ts` in this story, since the `packages/nax` story gate does not run it.

### US-004: Show the local file in `nax config`

Depends on US-001. Workdir: `packages/nax`.

Add `projectLocal` to `determineConfigSources` and `ConfigJsonReport.sources`, the two header lines, and the local merge in `loadProjectConfig`, per Design § Integration.

### US-005: Document the local file in the configuration guide

Depends on US-001, US-002, US-003, US-004. Workdir: `.`.

**No-test:** prose change to the user guide only.

Add `.nax/config.local.json` to the file table and the layer description in `docs/guides/configuration.md`, with the MCP `command` → `url` example from Motivation.

### Context Files

**US-001**

- `packages/nax/src/config/loader.ts` — `applyProjectLayer`, `loadConfig`, `resolveProjectPaths`
- `packages/nax/src/config/paths/index.ts` — `GLOBAL_LOCAL_CONFIG_FILE`, `findProjectDir`
- `packages/nax/test/unit/config/loader-auth-global-only.test.ts` — how layer files are laid out in a temp dir with `NAX_GLOBAL_CONFIG_DIR`
- `packages/nax/test/unit/config/loader-legacy-shim.test.ts` — how config warnings are captured
- `packages/nax/test/unit/config/loader-workdir.test.ts` — `loadConfigForWorkdir` cases and cache clearing

**US-002**

- `packages/nax/src/config/profile.ts` — `resolveProfileNames`, `readProfileChainFromConfig`
- `packages/nax/test/unit/config/profile.test.ts` — existing `resolveProfileNames` cases

**US-003**

- `packages/nax/src/agents/nax-owned-writes.ts` — `NAX_NEVER_OPT_IN`, `NAX_ALWAYS_DENIED_ENTRIES`, `isNaxConfigSegments`, `naxWriteOptIns`, `naxOwnedPathsPolicy`
- `packages/nax/src/agents/config-read-gate.ts` — `createConfigReadGatePolicy`
- `packages/nax/src/config/secret-scan.ts` — `configPaths`
- `packages/nax/src/utils/gitignore.ts` — `NAX_GITIGNORE_ENTRIES`, `patchIgnoreFile`
- `packages/nax-agent/src/sandbox/policy-builder.ts` — how `denyWrite` merges `naxEntries` and `deniedEntries`

**US-004**

- `packages/nax/src/cli/config-display.ts` — `determineConfigSources`, `printConfigSources`, `configCommand`
- `packages/nax/src/cli/config-get.ts` — `loadProjectConfig`, `loadConfigFile`
- `packages/nax/src/cli/config-json.ts` — `ConfigJsonReport`, `configJsonCommand`
- `packages/nax/test/unit/cli/config-display.test.ts` — the `globalLocal` source cases
- `packages/nax/test/integration/cli/cli-config-default-view.test.ts` — how the default view header is driven
- `packages/nax/test/unit/cli/config-json.test.ts` — existing `sources` assertions

**US-005**

- `docs/guides/configuration.md` — the config file table and "Sharing `~/.nax` across machines" paragraph

### Creates

**US-001**

- `packages/nax/test/unit/config/loader-project-local.test.ts` — the loader ACs

### Modifies

**US-001**

None. The new layer is additive; no existing test lays out a `.nax/config.local.json`, so no existing assertion changes.

**US-002**

- `packages/nax/test/unit/config/profile.test.ts` — additive: the local `profile` cases are added beside the existing `resolveProfileNames` cases; no existing assertion changes.

**US-003**

- `packages/nax/test/unit/agents/nax-owned-writes.test.ts` — additive: the local-file cases are added beside the existing root config-file cases; the `deniedEntries` assertion already compares to `NAX_ALWAYS_DENIED_ENTRIES` itself and keeps passing.
- `packages/nax/test/unit/agents/config-read-gate.test.ts` — additive: the local-file read/write gate cases are added; no existing assertion changes.
- `packages/nax/test/unit/config/secret-scan.test.ts` — additive: the local-file cases are added; existing `scan.files` assertions use fixtures without a local file and stay unchanged.
- `packages/nax/test/unit/utils/gitignore.test.ts` — additive: the entry case is added beside the uniqueness check; no existing assertion changes.
- `packages/nax-agent/test/helpers/nax-owned-paths.ts` — verbatim copy of nax's owned-writes source module, pinned by nax's owned-writes copy test; it receives the same three edits (`NAX_NEVER_OPT_IN`, `NAX_ALWAYS_DENIED_ENTRIES`, `isNaxConfigSegments`) so the copy stays identical.
- `packages/nax-agent/test/unit/sandbox/policy-builder.test.ts` — `pinnedDenyWrite()` pins the fixture's exact `denyWrite` list; with the helper's new entry it gains `join(nax, "config.local.json")` directly after `join(nax, "cache")` and before `join(nax, "mono")`, every other entry unchanged.

**US-004**

- `packages/nax/test/unit/cli/config-display.test.ts` — additive: the `projectLocal` source and header-line cases are added beside the `globalLocal` cases; no existing assertion changes.
- `packages/nax/test/unit/cli/config-get.test.ts` — additive: the `loadProjectConfig` local-merge case is added; no existing assertion changes.
- `packages/nax/test/unit/cli/config-json.test.ts` — additive: the `sources.projectLocal` case is added beside the existing `sources.project` cases; no existing assertion changes.

**US-005**

None. The guide is prose; no test pins it.

### Seams

- US-001 -> every config consumer: `loadConfig` applies the local file, proven at `loadConfig` and `loadConfigForWorkdir` (the per-story reload in `iteration-runner.ts`), not at the private layer function.
- US-002 -> `loadConfig`: the local `profile` selects the overlay, proven by `loadConfig` returning the profile file's value.
- US-003 -> agent tools and sandbox: proven at `naxOwnedPathsPolicy.configRefusal` and `createConfigReadGatePolicy`, the policy entry points the coding tools call.
- US-001 -> US-003 / US-004: `PROJECT_LOCAL_CONFIG_FILE` is consumed by the protection, scan and display code, proven by behaviour on a real `.nax/config.local.json` in a temp dir.

## Acceptance Criteria

### US-001

- [unit] `PROJECT_LOCAL_CONFIG_FILE`, imported from `packages/nax/src/config/paths`, equals `"config.local.json"`.
- [unit] With `.nax/config.json` setting `execution.costLimit` to 10 and `.nax/config.local.json` setting it to 25, `loadConfig(projectRoot)` returns `execution.costLimit` 25.
- [unit] With `.nax/config.json` setting `execution.costLimit` 10 and `tdd.strategy` `"auto"`, and `.nax/config.local.json` setting only `execution.costLimit` 25, `loadConfig(projectRoot)` returns `tdd.strategy` `"auto"`.
- [unit] With `.nax/config.json` declaring MCP server `docs` with `command` `"npx"` and `args` `["docs-mcp"]`, and `.nax/config.local.json` setting that server's `command` and `args` to `null` and `url` to `"http://127.0.0.1:7419/mcp"`, `loadConfig(projectRoot)` returns server `docs` with `url` `"http://127.0.0.1:7419/mcp"`.
- [unit] In the same `docs` server case, the returned server `docs` has no `command` key.
- [unit] With the global config setting `execution.costLimit` 10, no `execution` key in `.nax/config.json`, and `.nax/config.local.json` setting `execution.costLimit` 25, `loadConfig(projectRoot)` returns 25.
- [unit] With `.nax/config.local.json` setting `execution.costLimit` 25 and `loadConfig(projectRoot, { profile: "p" })` selecting a project profile file `.nax/profiles/p.json` that sets it to 40, the returned `execution.costLimit` is 40.
- [unit] With `.nax/config.local.json` setting `execution.costLimit` 25, `loadConfig(projectRoot, { execution: { costLimit: 50 } })` returns 50.
- [unit] `loadConfig(projectRoot)` with `.nax/config.local.json` containing an `auth` block throws a `NaxError` with code `AUTH_CONFIG_NOT_GLOBAL`.
- [unit] The `AUTH_CONFIG_NOT_GLOBAL` error from a local `auth` block has a message containing `project local config`.
- [unit] `loadConfig(projectRoot)` with `.nax/config.local.json` containing a `trust` block throws a `NaxError` with code `TRUST_CONFIG_NOT_GLOBAL`.
- [unit] `loadConfig(projectRoot)` with `.nax/config.local.json` setting `memory.koda.url` throws a `NaxError` with code `MEMORY_KODA_CONFIG_NOT_GLOBAL`.
- [unit] `loadConfig(projectRoot)` with `.nax/config.local.json` containing `{ "execution": { "mode": "pipeline" } }` throws an error whose message contains `project local config`.
- [unit] `loadConfig(projectRoot)` with `.nax/config.local.json` containing invalid JSON throws a `NaxError` with code `JSON_FILE_PARSE_FAILED`.
- [unit] With `NAX_TEST_LOCAL_CMD` set to `"bun run test:local"` and `.nax/config.local.json` setting `quality.commands.test` to `"$NAX_TEST_LOCAL_CMD"`, `loadConfig(projectRoot)` returns `quality.commands.test` equal to `"bun run test:local"`.
- [unit] With `NAX_TEST_LOCAL_UNSET` unset and `.nax/config.local.json` setting `quality.commands.test` to `"$NAX_TEST_LOCAL_UNSET"`, `loadConfig(projectRoot)` resolves without throwing.
- [unit] With `.nax/config.local.json` setting `routing.strategy` to `"manual"`, `loadConfig(projectRoot)` returns `routing.strategy` `"keyword"`.
- [unit] With the global config setting `execution.permissionProfile` to `"safe"` and `.nax/config.local.json` setting it to `"unrestricted"`, `loadConfig(projectRoot)` emits a config warning containing `project local` and `execution.permissionProfile`.
- [unit] With the global config setting `execution.permissionProfile` to `"safe"` and `.nax/config.local.json` setting only `execution.costLimit` 25, `loadConfig(projectRoot)` emits no config warning containing `security-sensitive`.
- [unit] With `<dir>/.nax/config.local.json` setting `execution.costLimit` 25 and no `config.json` in `<dir>/.nax` or any parent, `loadConfig(dir)` returns the default `execution.costLimit`.
- [unit] With `<dir>/.nax/config.local.json` setting `execution.costLimit` 25 and no `<dir>/.nax/config.json`, `loadConfig(join(dir, ".nax"))` returns the default `execution.costLimit`.
- [unit] With `.nax/config.json` setting `execution.costLimit` 10, `.nax/config.local.json` setting it to 25, and `.nax/mono/packages/api/config.json` setting it to 60, `loadConfigForWorkdir(<repo>/.nax/config.json, "packages/api")` returns 60.
- [unit] With `.nax/config.json` setting `execution.costLimit` 10, `.nax/config.local.json` setting it to 25, and no package override, `loadConfigForWorkdir(<repo>/.nax/config.json, "packages/api")` returns 25.

### US-002

- [unit] With `.nax/config.json` `profile` `"team"` and `.nax/config.local.json` `profile` `"mine"`, `resolveProfileNames({}, {}, projectRoot)` returns `["mine"]`.
- [unit] With `.nax/config.json` `profile` `"team"` and `.nax/config.local.json` `profile` `"default"`, `resolveProfileNames({}, {}, projectRoot)` returns `["team"]`.
- [unit] With `.nax/config.json` `profile` `"team"` and no `.nax/config.local.json`, `resolveProfileNames({}, {}, projectRoot)` returns `["team"]`.
- [unit] With `.nax/config.local.json` `profile` `"mine"`, `resolveProfileNames({}, { NAX_PROFILE: "envp" }, projectRoot)` returns `["envp"]`.
- [unit] With `.nax/config.local.json` `profile` `"mine"`, `resolveProfileNames({ profile: "clip" }, {}, projectRoot)` returns `["clip"]`.
- [unit] With `.nax/config.local.json` `profile` `"a,b"`, `resolveProfileNames({}, {}, projectRoot)` returns `["a", "b"]`.
- [unit] With `.nax/config.local.json` setting `profile` to `"mine"` and a project profile file `.nax/profiles/mine.json` setting `execution.costLimit` 40, `loadConfig(projectRoot)` returns `execution.costLimit` 40.
- [unit] In the same `"mine"` case, `loadConfig(projectRoot)` returns `profile` `"mine"`.
- [unit] With `.nax/config.local.json` `profile` `"mine"` and no `.nax/config.json`, `resolveProfileNames({}, {}, projectRoot)` returns `["default"]`.

### US-003

- [unit] `isNaxConfigFile(root, join(root, ".nax", "config.local.json"))` returns true.
- [unit] `isNaxConfigFile(root, join(root, ".nax", "mono", "packages", "api", "config.local.json"))` returns false.
- [unit] `naxOwnedPathsPolicy.configRefusal(root, join(root, ".nax", "config.local.json"))` returns a refusal.
- [unit] `createConfigReadGatePolicy(naxOwnedPathsPolicy, true).writeRefusal("Write", ".nax/config.local.json", ctx)` returns a refusal string.
- [unit] `createConfigReadGatePolicy(naxOwnedPathsPolicy, true).writeRefusal("Read", ".nax/config.local.json", ctx)` returns undefined.
- [unit] `createConfigReadGatePolicy(naxOwnedPathsPolicy, false).configRefusal(root, join(root, ".nax", "config.local.json"))` returns a refusal string.
- [unit] `createConfigReadGatePolicy(naxOwnedPathsPolicy, true).configRefusal(root, join(root, ".nax", "config.local.json"))` returns undefined.
- [unit] `NAX_ALWAYS_DENIED_ENTRIES` has `"config.local.json"` at the index directly after `"config.json"`.
- [unit] `naxWriteOptIns(root, [".nax/config.local.json"])` returns an empty set.
- [unit] The `nax-owned-writes-copy` check passes: `packages/nax-agent/test/helpers/nax-owned-paths.ts` normalises to the same text as `packages/nax/src/agents/nax-owned-writes.ts`.
- [unit] `scanConfigSecrets(repoRoot)` with both `.nax/config.json` and `.nax/config.local.json` present returns `files` equal to `[".nax/config.json", ".nax/config.local.json"]`.
- [unit] `scanConfigSecrets(repoRoot)` with `.nax/config.local.json` holding a literal API-key value returns `clean` false.
- [unit] In the same literal-key case, the returned findings include one whose `file` is `.nax/config.local.json`.
- [unit] `scanConfigSecrets(repoRoot)` with only `.nax/config.json` present returns `files` equal to `[".nax/config.json"]`.
- [unit] `NAX_GITIGNORE_ENTRIES` includes `".nax/config.local.json"`.
- [unit] `patchIgnoreFile(gitignorePath, NAX_GITIGNORE_ENTRIES)` on a `.gitignore` without the entry leaves a file with a line equal to `.nax/config.local.json`.

### US-004

- [unit] `determineConfigSources(projectRoot)` returns `projectLocal` equal to `<projectRoot>/.nax/config.local.json` when that file and `.nax/config.json` exist.
- [unit] `determineConfigSources(projectRoot)` returns `projectLocal` null when `.nax/config.local.json` does not exist.
- [unit] `configCommand` in the default view, with `.nax/config.local.json` present, prints a line `// Project local config: <path>` after the `// Project config:` line.
- [unit] `configCommand` in the default view, with `.nax/config.local.json` setting `mcp.servers.docs.command` to `null`, `mcp.servers.docs.args` to `null` and `mcp.servers.docs.url` to a string, prints the line `// Project local config sets: mcp.servers.docs.args, mcp.servers.docs.command, mcp.servers.docs.url`.
- [unit] `configCommand` in the default view, with `.nax/config.local.json` setting `quality.commands.test` to `"bun test --secret-flag"`, prints no line containing `--secret-flag` before the first blank line of output.
- [unit] `configCommand` in the default view, with no `.nax/config.local.json`, prints no line containing `Project local config`.
- [unit] `configCommand` with `explain: true` and `.nax/config.local.json` present prints a line `# Project local config: <path>`.
- [unit] `loadProjectConfig(projectRoot)` with `.nax/config.json` setting `execution.costLimit` 10 and `.nax/config.local.json` setting it to 25 returns `execution.costLimit` 25.
- [unit] `loadProjectConfig(projectRoot)` with `.nax/config.json` setting `tdd.strategy` `"auto"` and `.nax/config.local.json` setting only `execution.costLimit` returns `tdd.strategy` `"auto"`.
- [unit] `configJsonCommand` with `.nax/config.local.json` present prints a JSON report whose `sources.projectLocal` is the file's path.

### US-005

- [review] `docs/guides/configuration.md`, the config file table: has a row for `.nax/config.local.json` stating it is project-level, this machine only, deep-merged over `.nax/config.json`.
- [review] `docs/guides/configuration.md`, below the file table: a paragraph states the local file is gitignored by nax, beats `.nax/config.json`, loses to profiles, CLI overrides and per-package configs, and may set `profile`.
- [review] `docs/guides/configuration.md`, the same paragraph: shows the MCP server `command` → `url` example with `null` deleting keys.
- [review] `docs/guides/configuration.md`, the global-only bullet: lists `.nax/config.local.json` among the layers where `auth` fails the load.
- [review] `docs/guides/configuration.md`, the `filesystem.allowWrite` table row: its list of `.nax/` entries that stay closed includes `.nax/config.local.json`.
