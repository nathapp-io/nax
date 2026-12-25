# SPEC: Masked environment variables for sandboxed commands

## Summary

Let a project name environment variables whose real value an agent-authored command must be able to *use* but never *see*. A sandboxed command gets a per-session dummy value in the variable; the sandbox's own proxy swaps in the real value only on HTTPS requests to the hosts listed for that variable. nax fetches the real value from the configured exec credential helper, never writes it to config or logs, and holds it in its own process environment only for one synchronous step while a command is being wrapped.

## Motivation

Today a command an agent runs can only use a secret if the secret is in its environment, where the model can print it, write it to a file, or be tricked into sending it elsewhere. `quality.stripEnvVars` removes a secret entirely, which protects it but makes it unusable.

The sandbox runtime nax already pins (`@anthropic-ai/sandbox-runtime` 0.0.77) can mask an environment variable and inject the real value on egress, but nax never switches this on: `createSrtBackend` passes only a network and a filesystem config.

Two proof runs on macOS with the pinned runtime established the behaviour this spec relies on:

- with a network allow-list, the command and a full environment dump see only the dummy, a listed host receives the real value in a request header, and any other allowed host receives the dummy;
- with an open network (nax's default, `network.allowedDomains` absent) nothing is substituted, because the runtime starts its proxy only when an allow-list is set;
- the proxy substitutes only when the config given to `SandboxManager.initialize` contains a `credentials` block; an empty `{ envVars: [] }` block is enough, and without one a listed host receives the dummy;
- the runtime reads the real value from the hosting process's own environment, and on macOS and Linux it does so synchronously inside the `wrapWithSandboxArgv` call, before that call's first suspension. Setting the variable, calling `wrapWithSandboxArgv` without awaiting it, restoring the variable, and only then awaiting the returned promise still delivers the real value to the listed host;
- the wrapper argv the runtime returns mentions the variable name and holds the dummy, never the real value.

## Design

### Approach (US-003, US-004, US-005)

One mechanism: the runtime's whole-value environment masking. No output scrubbing and no command wrapping is added; both can be defeated by a command that transforms the value, and the runtime's egress substitution cannot.

The runtime can only be given the real value through the hosting process's environment. nax therefore uses a **synchronous window**: it sets the variable, calls `wrapWithSandboxArgv` without awaiting, restores the variable to what it was, and then awaits the returned promise. No other code in the process runs between the set and the restore, so no other child process nax starts can inherit the value, and two wrap calls can never overlap. Outside that step the value lives only in the secret source's in-memory lease and in the runtime's own registry.

If a future runtime moved its read after a suspension, masking would silently stop: the variable would simply be absent for the command. The launcher detects this by looking in the returned wrapper argv for the runtime's own assignment of the dummy to that variable, and records the variable as withheld when it is not there. The command's own text may mention the variable name, so the name alone proves nothing.

### Configuration (US-001)

A new optional key under `execution.sandbox`:

```json
{
  "execution": {
    "sandbox": {
      "network": { "allowedDomains": ["api.example.com", "registry.npmjs.org"] },
      "credentials": {
        "maskedEnv": [{ "name": "EXAMPLE_API_KEY", "injectHosts": ["api.example.com"] }]
      }
    }
  }
}
```

- `credentials` is optional. When it is absent the parsed config has no `credentials` key, and the sandbox behaves exactly as it does today.
- `credentials.maskedEnv` is a list with at least one entry.
- `name` is an environment variable name: a letter or underscore, then letters, digits or underscores.
- Names refused: `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP`, `NODE_OPTIONS`, and any name starting `NAX_`.
- A name may appear once.
- `injectHosts` has at least one entry. Each entry is a bare host name: no scheme, no path, no port, no whitespace, no `*`.
- When `network.allowedDomains` is present, every `injectHosts` entry must equal one of its entries exactly.

### Integration: symbols this feature changes (US-001, US-002, US-003, US-004, US-005)

The baseline is given only to locate the code. Implement the target.

#### Sandbox config schema, `packages/nax-agent/src/config/schemas-sandbox.ts` (US-001)

- Baseline: `SandboxConfigSchema` is `z.object({ enabled, backend, filesystem, network })`.
- Target: `SandboxConfigSchema` is `z.object({ enabled, backend, filesystem, network, credentials })` where `credentials` is `z.object({ maskedEnv: z.array(MaskedEnvEntrySchema).min(1) }).optional()`, with the cross-field rules above applied by a `superRefine` on the whole object. `MaskedEnvEntrySchema` and the type `MaskedEnvEntry = { name: string; injectHosts: string[] }` are exported from the same file.

#### Helper protocol, `packages/nax-agent/src/native/credentials/helper-protocol.ts` (US-002)

- Baseline: `requestLine(providerId: string): string` is the only request builder.
- Target: `requestLine` is unchanged, and a second builder `secretRequestLine(name: string): string` returns the JSON line `{"version":1,"secret":"<name>"}` followed by a newline. `parseReply` is unchanged and is used for both requests: a secret is returned in the existing credential reply shape (`kind` `"api-key"`, the value in `key`).

#### Helper process, `packages/nax-agent/src/native/credentials/helper-process.ts` (US-002)

- Baseline: `runHelper(command: readonly string[], providerId: string, timeoutMs: number): Promise<HelperProcessResult>` builds the request from `providerId`.
- Target: `runHelper(command: readonly string[], request: HelperRequest, timeoutMs: number): Promise<HelperProcessResult>` where `HelperRequest = { kind: "provider"; providerId: string } | { kind: "secret"; name: string }`, exported from the same file. A `provider` request writes `requestLine(providerId)`; a `secret` request writes `secretRequestLine(name)`. The one existing caller, `createExecCredentialSource` in `exec-source.ts`, passes `{ kind: "provider", providerId }`.

#### Sandbox types, `packages/nax-agent/src/sandbox/types.ts` (US-003, US-004)

- Baseline: `SandboxWrapRequest` is `{ command, shell, policy, cwd, root?, commandId }`; `SandboxRecord` is `{ backend, wrapped, reason?, denialHint?, argv? }`.
- Target: `SandboxWrapRequest` gains `readonly maskedEnv?: readonly ResolvedMaskedEnv[]` with `ResolvedMaskedEnv = { readonly name: string; readonly value: string; readonly injectHosts: readonly string[] }`. `SandboxRecord` gains `readonly maskedEnv?: readonly MaskedEnvOutcome[]` with `MaskedEnvOutcome = { readonly name: string; readonly status: "masked" | "withheld"; readonly reason?: MaskedEnvWithheldReason }` and `MaskedEnvWithheldReason = "open-network" | "no-helper" | "declined" | "helper-failed" | "not-sandboxed" | "not-applied" | "unsupported-platform"`. `SandboxRecord.maskedEnv` never carries a value.

#### Sandbox backend, `packages/nax-agent/src/sandbox/srt-backend.ts` (US-003)

- Baseline: `createSrtBackend(network: SandboxConfig["network"]): SandboxBackend`; the config given to `SandboxManager.initialize` is `{ network, filesystem }`; `wrap` awaits `wrapWithSandboxArgv(...)` directly with `customConfig(policy, root)`; `_srtBackendDeps` has no environment accessor.
- Target: `createSrtBackend(network: SandboxConfig["network"], credentials?: SandboxConfig["credentials"]): SandboxBackend`. `_srtBackendDeps` gains `env: (): Record<string, string | undefined> => process.env`; the window reads and writes only through it, and its default must return `process.env` itself, because that is the object the runtime reads. When `credentials` is present and `network.allowedDomains` is present, the config given to `SandboxManager.initialize` also carries `network.tlsTerminate` as an empty object and `credentials` equal to `{ envVars: [] }`, and `updateNetwork` keeps both. When a wrap request carries a non-empty `maskedEnv`, the per-command config also carries `credentials: { envVars: [{ name, mode: "mask", injectHosts }] }`, one entry per resolved variable, and the call is made inside the synchronous window described in § Synchronous window.

#### Backend registry, `packages/nax-agent/src/sandbox/registry.ts` (US-003)

- Baseline: `_sandboxRegistryDeps.createBackend(network)`; `sandboxBackendFor(config)` passes the network only.
- Target: `_sandboxRegistryDeps.createBackend(network, credentials)`; `sandboxBackendFor(config)` passes `config.credentials` as the second argument.

#### Command launcher, `packages/nax-agent/src/sandbox/launcher.ts` (US-004, US-005)

- Baseline: `CommandLauncherOptions` has no masked-variable plan; `runWrapped` calls `backend.wrap({ command, shell, policy, cwd, root, commandId })`; `runUnwrapped` and `runWrapped` pass `req.stripEnvVars` and `req.env` to `runArgv` unchanged.
- Target: `CommandLauncherOptions` gains `readonly maskedEnv?: MaskedEnvPlan` where `MaskedEnvPlan = { readonly entries: readonly MaskedEnvEntry[]; readonly source?: SecretSource; readonly forcedReason?: MaskedEnvWithheldReason }`, exported from the same file. With a plan, every launch, wrapped or not, passes `req.stripEnvVars` plus every plan name as `stripEnvVars` to `runArgv`, and passes `req.env` with every plan name removed. `runWrapped` decides the outcomes in § Resolution and outcomes and passes the resolved variables to `backend.wrap` as `maskedEnv`.

#### Session sandbox, `packages/nax-agent/src/coding-tools/coding-tool-sandbox.ts` (US-005)

- Baseline: `resolveSessionSandbox(args)` takes no secret source, `_sessionSandboxDeps` has no secret source, and every `createCommandLauncher` call omits a plan.
- Target: `resolveSessionSandbox(args)` accepts `readonly secretSource?: SecretSource`. `_sessionSandboxDeps` gains `secretSource: defaultSecretSource`. When `args.config?.credentials` is present, every `createCommandLauncher` call in this function passes a `maskedEnv` plan whose `entries` are `args.config.credentials.maskedEnv`; its `source` is `args.secretSource` when given and otherwise the result of awaiting `_sessionSandboxDeps.secretSource()`; and its `forcedReason` is `"unsupported-platform"` when `_sessionSandboxDeps.platform()` returns `"win32"`.

### Integration: symbols this feature only reads (US-002, US-003, US-004, US-005)

- `parseReply(stdout: string): ParsedReply` and `Lease = { key: string; expiresAt?: number; account?: string }` in `packages/nax-agent/src/native/credentials/helper-protocol.ts`.
- `LEASE_FRESHNESS_MS = 60_000` in `packages/nax-agent/src/native/credentials/exec-source.ts`.
- `_execSourceDeps.spawn` in `packages/nax-agent/src/native/credentials/helper-process.ts`, the seam through which a test replaces the helper process.
- `credentialsConfig().readAuthConfig()` from `#src/infra/index`, which resolves to the parsed `auth` config (`{ source: "file" | "exec"; exec?: { command: string[]; timeoutMs: number }; onChange }`). `credentialsConfig()` throws when the host has not configured credentials.
- `SandboxManager.initialize(runtimeConfig)`, `SandboxManager.updateConfig(runtimeConfig)` and `SandboxManager.wrapWithSandboxArgv(command, binShell, customConfig, abortSignal, cwd, options)` from `@anthropic-ai/sandbox-runtime`. `srt-backend.ts` stays the only importer of that package.
- `_sessionSandboxDeps.platform()` in `packages/nax-agent/src/coding-tools/coding-tool-sandbox.ts`.
- Patterns to mirror: the `_deps` injection objects (`_srtBackendDeps`, `_launcherDeps`, `_execSourceDeps`, `_sessionSandboxDeps`) and `createExecCredentialSource` for lease caching and for never logging a key.

### Secret source (US-002)

A new module `packages/nax-agent/src/native/credentials/secret-source.ts`:

```ts
export type SecretRead =
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "declined" }
  | { readonly kind: "failed"; readonly detail: string };

export interface SecretSource {
  read(name: string): Promise<SecretRead>;
}

export interface ExecSecretSourceOptions {
  readonly command: readonly string[];
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export function createExecSecretSource(options: ExecSecretSourceOptions): SecretSource;

export interface AuthConfigReader {
  (): Promise<{ source: "file" | "exec"; exec?: { command: string[]; timeoutMs: number } }>;
}

/** The source a session uses when its host supplies none. */
export function defaultSecretSource(readAuth?: AuthConfigReader): Promise<SecretSource | undefined>;
```

- `read` never throws for a helper problem; it returns `failed` with a detail that names the problem and never contains helper stdout.
- A value is cached per name. A cached value with no `expiresAt` is reused for the life of the source. A cached value whose `expiresAt` is less than `LEASE_FRESHNESS_MS` after the source's `now()` is not reused: the helper is asked again.
- A `declined` or `failed` result is not cached.
- The value is never passed to a logger.
- `defaultSecretSource` calls `readAuth`, which defaults to `() => credentialsConfig().readAuthConfig()`. When the auth config has `source` `"exec"` and an `exec` block, it resolves to `createExecSecretSource({ command: exec.command, timeoutMs: exec.timeoutMs })`. When `source` is `"file"`, or when `readAuth` throws or rejects, it resolves to `undefined`.

### Synchronous window (US-003)

When a wrap request carries a non-empty `maskedEnv`, the backend does these steps with no suspension between the first and the last:

1. For each variable, remember whether its name is present in `_srtBackendDeps.env()` and its value.
2. Set each name to its real value in `_srtBackendDeps.env()`.
3. Call `wrapWithSandboxArgv(...)` and keep the returned promise without awaiting it.
4. Restore each name to what step 1 remembered: delete it if it was absent, otherwise set the remembered value.

It then awaits the promise from step 3. If step 3 throws synchronously, step 4 still runs before the error propagates. Any awaiting the backend needs for its own start-up (`initialize`, root excludes) happens before step 1.

### Resolution and outcomes (US-004)

For each plan entry, in configured order, a wrapped launch decides one outcome:

| Condition, first match wins | Outcome | In the command's environment |
|---|---|---|
| The plan has a `forcedReason` | withheld, that reason | variable absent |
| The launcher's network is open | withheld, `open-network` | variable absent |
| The plan has no `source` | withheld, `no-helper` | variable absent |
| The source returns `declined` | withheld, `declined` | variable absent |
| The source returns `failed` | withheld, `helper-failed` | variable absent |
| The source returns a value, and the argv returned by `backend.wrap` has no dummy assignment for the variable | withheld, `not-applied` | variable absent |
| The source returns a value, and the returned argv has a dummy assignment for the variable | masked | the runtime's dummy value |

A **dummy assignment** for a variable is, in any one element of the argv, the variable name, then one or more characters that are each `=`, whitespace, `'` or `"`, then the text `fake_value_`. The runtime writes `NAME=fake_value_…` on macOS and `--setenv NAME fake_value_…` on Linux. `launcher.ts` exports the prefix as `MASK_DUMMY_PREFIX = "fake_value_"`.

A launch that does not go through the sandbox wrapper (launcher state `disabled` or `unavailable`, or a request with `unwrapped: true`) records every plan entry as withheld with `not-sandboxed` and does not call the source.

The source is not called for an entry whose outcome is decided by one of the first three rows.

A withheld variable never stops the command from running. A launcher with no plan returns results with no `sandbox.maskedEnv` property.

### Failure Handling (US-002, US-003, US-004)

| Failure | Behaviour |
|---|---|
| Helper cannot be started, exits non-zero, times out, or exceeds the stdout cap | `read` returns `failed`; the launch records `helper-failed` and runs the command without the variable |
| Helper reply is malformed | `read` returns `failed`; same as above |
| `wrapWithSandboxArgv` throws synchronously or its promise rejects | every masked name is already restored in the backend's environment when `backend.wrap` rejects |
| The first withheld outcome for a name on one launcher | one warning is logged with stage `sandbox`, the variable name and the reason, and never the value; later withheld outcomes for the same name on the same launcher log nothing |

## Out of Scope

- Scrubbing a masked value from command output or from HTTP response bodies is not part of this feature. A listed host that echoes the credential back in its response returns the real value to the command.
- Substituting the real value in a request URL or in a plain `http://` request is not part of this feature; the runtime substitutes in headers and bodies of HTTPS requests only.
- Masking for a session with an open network is not supported; the variable is withheld. nax does not add a network allow-list on the project's behalf.
- Masking credential files (`credentials.files` in the runtime) is not part of this feature.
- Structured masking (`extract`), JWT masking (`decode`) and AWS key pairs in the runtime are not part of this feature; only whole-value masking is wired.
- Backends that run their own shell (ACP agents) do not receive masked variables; `SessionSandbox` and `sessionSandboxFrom` are not changed.
- Windows is not supported: on `win32` every configured variable is withheld, because the runtime suspends before it reads the environment there.
- Do not bump `@anthropic-ai/sandbox-runtime`; the feature is built on the pinned 0.0.77.
- Do not change `requestLine`, `parseReply`, `REQUEST_VERSION` or the behaviour of `createExecCredentialSource`; existing helpers and provider credentials behave exactly as before.
- Commands nax runs outside nax-agent's command launcher (quality gates, test commands, baseline capture, pre-run steps) are not changed by this feature. They never see a value nax fetched from the helper. A variable with a masked name that was already exported in the shell nax was started from is passed to them as it is today.
- The sandbox backend is created once per process from the first session's sandbox config. A later session in the same process with a different `credentials` setting does not change the backend's start-up config; this feature does not rebuild the backend.
- User-facing documentation of `execution.sandbox.credentials.maskedEnv` is a manual follow-up and is not written by this run.
- US-003 only: do not add `ResolvedMaskedEnv`, `MaskedEnvOutcome` or `MaskedEnvWithheldReason` to the barrel `packages/nax-agent/src/sandbox/index.ts`; other modules import them from `types.ts`. The barrel feeds the package's export snapshot, which this story is not authorised to change.
- US-004 only: do not add `MaskedEnvPlan` or `MASK_DUMMY_PREFIX` to the barrel `packages/nax-agent/src/sandbox/index.ts`; other modules import them from `launcher.ts`. The barrel feeds the package's export snapshot, which this story is not authorised to change.
- US-005 only: do not add any export to the barrel `packages/nax-agent/src/sandbox/index.ts`; import `MaskedEnvPlan` from `launcher.ts`. The barrel feeds the package's export snapshot, which this story is not authorised to change.
- US-003 only: expiry of a value while a long command is running is not handled; the runtime holds the value it was given at wrap time for that command.

## Stories

### US-001: Config schema for masked variables

Workdir: `packages/nax-agent`

No dependencies.

Add the optional `credentials.maskedEnv` key to `SandboxConfigSchema` with the validation rules in Design § Configuration. Export `MaskedEnvEntrySchema` and `MaskedEnvEntry`.

### US-002: Named-secret request to the exec helper

Workdir: `packages/nax-agent`

No dependencies.

Add `secretRequestLine`, change `runHelper` to take a `HelperRequest` and update its one caller, and add `createExecSecretSource` and `defaultSecretSource` in a new `secret-source.ts`. Export `createExecSecretSource`, `defaultSecretSource`, `SecretSource` and `SecretRead` from `packages/nax-agent/src/native/credentials/index.ts`.

### US-003: Masking in the sandbox backend

Workdir: `packages/nax-agent`

Depends on US-001

Extend the sandbox types, `createSrtBackend` and the registry as described in Design § Integration, including the start-up config and the synchronous window.

### US-004: Resolve and record masked variables in the launcher

Workdir: `packages/nax-agent`

Depends on US-001, US-002, US-003

Add the masked-variable plan to the command launcher, decide and record the outcome for each entry, and keep masked names out of every launch's environment.

### US-005: Wire masked variables through the session sandbox

Workdir: `packages/nax-agent`

Depends on US-001, US-002, US-004

Make `resolveSessionSandbox` build the plan from the session's sandbox config and pass it to every launcher it creates, with the secret source and the platform rule described in Design § Integration.

### Context Files

**US-001**

- `packages/nax-agent/src/config/schemas-sandbox.ts`

**US-002**

- `packages/nax-agent/src/native/credentials/helper-protocol.ts`
- `packages/nax-agent/src/native/credentials/helper-process.ts`
- `packages/nax-agent/src/native/credentials/exec-source.ts`
- `packages/nax-agent/src/native/credentials/index.ts`

**US-003**

- `packages/nax-agent/src/sandbox/srt-backend.ts`
- `packages/nax-agent/src/sandbox/types.ts`
- `packages/nax-agent/src/sandbox/registry.ts`
- `packages/nax-agent/src/config/schemas-sandbox.ts`

**US-004**

- `packages/nax-agent/src/sandbox/launcher.ts`
- `packages/nax-agent/src/sandbox/types.ts`
- `packages/nax-agent/src/config/schemas-sandbox.ts`
- `packages/nax-agent/src/native/credentials/secret-source.ts` — created by US-002, consumed here

**US-005**

- `packages/nax-agent/src/coding-tools/coding-tool-sandbox.ts`
- `packages/nax-agent/src/sandbox/launcher.ts`
- `packages/nax-agent/src/native/credentials/secret-source.ts` — created by US-002, consumed here

### Creates

**US-001**

- `packages/nax-agent/test/unit/config/schemas-sandbox-masked-env.test.ts`

**US-002**

- `packages/nax-agent/src/native/credentials/secret-source.ts`
- `packages/nax-agent/test/unit/native/credentials/secret-source.test.ts`

**US-003**

- `packages/nax-agent/test/unit/sandbox/srt-backend-masked-env.test.ts`

**US-004**

- `packages/nax-agent/test/unit/sandbox/launcher-masked-env.test.ts`

**US-005**

- `packages/nax-agent/test/unit/coding-tools/coding-tool-sandbox-masked-env.test.ts`

### Modifies

**US-001**

- `packages/nax-agent/api/nax-agent.api.txt` is the committed snapshot of the package's exported names. The packaging public-surface unit test and the check:api gate fail when the package's exports and this snapshot differ. The package's internal entry re-exports everything from the sandbox schema module, so this story's new exports MaskedEnvEntrySchema and MaskedEnvEntry must be added to the snapshot. Regenerate it by running "bun run api:update" from the nax-agent package directory; the only lines that may change are the ones for those two names.

**US-002**

- `packages/nax-agent/api/nax-agent.api.txt` is the committed snapshot of the package's exported names. The packaging public-surface unit test and the check:api gate fail when the package's exports and this snapshot differ. The package's internal entry re-exports everything from the credentials index module, so this story's new exports createExecSecretSource, defaultSecretSource, SecretSource and SecretRead must be added to the snapshot. Regenerate it by running "bun run api:update" from the nax-agent package directory; the only lines that may change are the ones for those four names.

No other existing file needs to change. `credentials` is optional, so `SandboxConfigSchema.parse({})` returns the same object as today and every existing full `SandboxConfig` literal still type-checks. No existing test calls `runHelper` directly; `exec-source.test.ts` drives real helper processes and observes only the request line, which is unchanged for providers. `registry.test.ts` records only the first argument of `createBackend`, which is unchanged. A launcher constructed without a plan passes the same `stripEnvVars` and `env` to `runArgv` as today.

### Seams

- US-001 produces `MaskedEnvEntry` and the parsed `credentials.maskedEnv` list. US-003 consumes `config.credentials` in `sandboxBackendFor`; US-005 consumes the entries in `resolveSessionSandbox`.
- US-002 produces `SecretSource`, `createExecSecretSource` and `defaultSecretSource`. US-004 consumes `SecretSource.read` in the launcher's wrapped path, entered through `CommandLauncher.run`. US-005 consumes `defaultSecretSource` through `_sessionSandboxDeps.secretSource`, entered through `resolveSessionSandbox`.
- US-004 produces `MaskedEnvPlan` on `CommandLauncherOptions`. US-005 consumes it in every `createCommandLauncher` call of `resolveSessionSandbox`.
- US-003 produces the `maskedEnv` field of `SandboxWrapRequest`. US-004 consumes it by calling `backend.wrap`, entered through `CommandLauncher.run`.

## Acceptance Criteria

### US-001

- [unit] Parsing an empty object with `SandboxConfigSchema` yields an object that has no `credentials` property.
- [unit] Parsing `{ network: { allowedDomains: ["api.example.com"] }, credentials: { maskedEnv: [{ name: "EXAMPLE_API_KEY", injectHosts: ["api.example.com"] }] } }` succeeds and returns that entry unchanged in `credentials.maskedEnv`.
- [unit] Parsing `{ credentials: { maskedEnv: [] } }` fails with an issue whose path ends in `maskedEnv`.
- [unit] Parsing a `maskedEnv` entry whose `name` is `"1BAD"` fails with an issue whose path ends in `name`.
- [unit] Parsing a `maskedEnv` entry whose `name` is `"NAX_TOKEN"` fails with an issue whose message includes `NAX_`.
- [unit] Parsing a `maskedEnv` entry whose `name` is `"PATH"` fails with an issue whose message includes `PATH`.
- [unit] Parsing a `maskedEnv` entry whose `name` is `"HOME"` fails with an issue whose message includes `HOME`.
- [unit] Parsing a `maskedEnv` entry whose `name` is `"TMPDIR"` fails with an issue whose message includes `TMPDIR`.
- [unit] Parsing a `maskedEnv` entry whose `name` is `"TMP"` fails with an issue whose message includes `TMP`.
- [unit] Parsing a `maskedEnv` entry whose `name` is `"TEMP"` fails with an issue whose message includes `TEMP`.
- [unit] Parsing a `maskedEnv` entry whose `name` is `"NODE_OPTIONS"` fails with an issue whose message includes `NODE_OPTIONS`.
- [unit] Parsing a `maskedEnv` list holding two entries with the same `name` fails with an issue whose message names the duplicated name.
- [unit] Parsing a `maskedEnv` entry whose `injectHosts` is an empty array fails with an issue whose path ends in `injectHosts`.
- [unit] Parsing a `maskedEnv` entry whose `injectHosts` is `["https://api.example.com"]` fails with an issue whose message says the entry must be a bare host name.
- [unit] Parsing a `maskedEnv` entry whose `injectHosts` is `["api.example.com/v1"]` fails with an issue whose message says the entry must be a bare host name.
- [unit] Parsing a `maskedEnv` entry whose `injectHosts` is `["api.example.com:8443"]` fails with an issue whose message says the entry must be a bare host name.
- [unit] Parsing a `maskedEnv` entry whose `injectHosts` is `["api example.com"]` fails with an issue whose message says the entry must be a bare host name.
- [unit] Parsing a `maskedEnv` entry whose `injectHosts` is `["*.example.com"]` fails with an issue whose message says the entry must be a bare host name.
- [unit] Parsing a config whose `network.allowedDomains` is `["registry.npmjs.org"]` and whose `maskedEnv` entry lists `injectHosts` `["api.example.com"]` fails with an issue whose message names `api.example.com` and `allowedDomains`.
- [unit] Parsing a config with no `network.allowedDomains` and a valid `maskedEnv` entry succeeds.
- [unit] `MaskedEnvEntrySchema` is importable from `packages/nax-agent/src/config/schemas-sandbox.ts` and parsing `{ name: "A_KEY", injectHosts: ["a.example.com"] }` with it succeeds.

### US-002

- [unit] `secretRequestLine("EXAMPLE_API_KEY")` returns a string that ends with a newline and whose JSON content is exactly `{ version: 1, secret: "EXAMPLE_API_KEY" }`.
- [unit] Calling `runHelper` with `{ kind: "secret", name: "EXAMPLE_API_KEY" }`, with `_execSourceDeps.spawn` replaced by a double, writes `secretRequestLine("EXAMPLE_API_KEY")` to the double's stdin and then ends stdin.
- [unit] Calling `runHelper` with `{ kind: "provider", providerId: "anthropic" }`, with `_execSourceDeps.spawn` replaced by a double, writes `requestLine("anthropic")` to the double's stdin.
- [unit] `createExecCredentialSource({ command }).read("anthropic")`, with a spawn double that replies with a valid credential, returns `{ kind: "api-key", key }` for that reply.
- [unit] `createExecSecretSource({ command }).read("EXAMPLE_API_KEY")`, with a spawn double that exits 0 with `{"version":1,"kind":"api-key","key":"s3cret"}`, returns `{ kind: "value", value: "s3cret" }`.
- [unit] `read` with a spawn double that exits 0 with `{"version":1,"decline":true}` returns `{ kind: "declined" }`.
- [unit] `read` with a spawn double that exits with code 3 returns an object whose `kind` is `"failed"` and does not throw.
- [unit] `read` with a spawn double that exits 0 with stdout `not json s3cret` returns an object whose `kind` is `"failed"` and whose `detail` has no occurrence of `s3cret`.
- [unit] `read` with `timeoutMs` 1000 and a spawn double that never answers returns an object whose `kind` is `"failed"` once the timer captured through `_execSourceDeps.setTimeout` fires, and does not throw.
- [unit] Two `read("EXAMPLE_API_KEY")` calls on one source, with a spawn double that replies with a value and no `expiresAt`, call the spawn double once.
- [unit] Two `read("EXAMPLE_API_KEY")` calls on one source, with a first reply whose `expiresAt` is 30 seconds after the current time, call the spawn double twice.
- [unit] Two `read("EXAMPLE_API_KEY")` calls on one source, with a first reply whose `expiresAt` is 10 minutes after the current time, call the spawn double once.
- [unit] A `read` that returns `declined` followed by a second `read` of the same name calls the spawn double twice.
- [unit] With a logger double installed, a `read` that returns the value `s3cret` makes no logger call with an argument that includes `s3cret`.
- [unit] `defaultSecretSource` called with a reader that resolves to `{ source: "exec", exec: { command: ["helper"], timeoutMs: 5000 } }` resolves to a source whose `read("EXAMPLE_API_KEY")` calls the spawn double with argv `["helper", "get"]`.
- [unit] `defaultSecretSource` called with a reader that resolves to `{ source: "file" }` resolves to `undefined`.
- [unit] `defaultSecretSource` called with a reader that throws resolves to `undefined`.
- [unit] `createExecSecretSource` and `defaultSecretSource` are importable from `packages/nax-agent/src/native/credentials/index.ts` and each is a function.

**Out of scope:**

- Replay protection, rate limiting and authentication of the helper are the helper's own concern; nax starts the configured command and trusts its reply, as it does for provider credentials today.

### US-003

- [unit] `sandboxBackendFor(config)` calls `_sandboxRegistryDeps.createBackend` with `config.credentials` as its second argument.
- [unit] Calling the default `_sandboxRegistryDeps.createBackend` with a network holding `allowedDomains` `["api.example.com"]` and a `credentials` holding one `maskedEnv` entry, with `_srtBackendDeps.load` replaced by a runtime double, returns a backend whose first `wrap` passes a config to `SandboxManager.initialize` whose `credentials` equals `{ envVars: [] }`.
- [unit] The default `_srtBackendDeps.env()` returns the very same object as `process.env`.
- [unit] A backend created with `allowedDomains` `["api.example.com"]` and a `credentials` holding one `maskedEnv` entry passes a config to `SandboxManager.initialize` whose `network.tlsTerminate` is an empty object.
- [unit] The same backend passes a config to `SandboxManager.initialize` whose `credentials` equals `{ envVars: [] }`.
- [unit] A backend created with `allowedDomains` `["api.example.com"]` and no `credentials` passes a config to `SandboxManager.initialize` that has neither a `credentials` key nor a `network.tlsTerminate` key.
- [unit] A backend created with no `allowedDomains` and a `credentials` holding one `maskedEnv` entry passes a config to `SandboxManager.initialize` that has neither a `credentials` key nor a `network.tlsTerminate` key.
- [unit] After `updateNetwork(["api.example.com", "b.example.com"])` on an initialised backend created with an allow-list and a `credentials`, the config passed to `SandboxManager.updateConfig` has `network.tlsTerminate` as an empty object and `credentials` equal to `{ envVars: [] }`.
- [unit] `backend.wrap` with `maskedEnv` `[{ name: "EXAMPLE_API_KEY", value: "s3cret", injectHosts: ["api.example.com"] }]` calls `wrapWithSandboxArgv` with a per-command config whose `credentials.envVars` equals `[{ name: "EXAMPLE_API_KEY", mode: "mask", injectHosts: ["api.example.com"] }]`.
- [unit] `backend.wrap` with no `maskedEnv` calls `wrapWithSandboxArgv` with a per-command config that has no `credentials` key.
- [unit] At the moment the `wrapWithSandboxArgv` double is called for the masked request above, the object returned by `_srtBackendDeps.env()` holds `EXAMPLE_API_KEY` equal to `s3cret`.
- [unit] With a `wrapWithSandboxArgv` double that returns a promise the test has not yet resolved, and `EXAMPLE_API_KEY` absent from the `_srtBackendDeps.env()` object beforehand, `EXAMPLE_API_KEY` is absent from that object once the double has been called and while its promise is still pending.
- [unit] With the same pending double and `EXAMPLE_API_KEY` equal to `outer` in the `_srtBackendDeps.env()` object beforehand, `EXAMPLE_API_KEY` equals `outer` in that object once the double has been called and while its promise is still pending.
- [unit] When the `wrapWithSandboxArgv` double throws synchronously for the masked request, `backend.wrap` rejects and `EXAMPLE_API_KEY` is absent from the `_srtBackendDeps.env()` object.
- [unit] When the `wrapWithSandboxArgv` double returns a promise that rejects for the masked request, `backend.wrap` rejects and `EXAMPLE_API_KEY` is absent from the `_srtBackendDeps.env()` object.
- [unit] Two `backend.wrap` calls started without awaiting the first, one masking `EXAMPLE_API_KEY` as `first` and the other as `second`, each reach a pending `wrapWithSandboxArgv` double that observed its own call's value in the `_srtBackendDeps.env()` object at the moment it was called.
- [unit] After both of those doubles have been called and while both promises are still pending, `EXAMPLE_API_KEY` is absent from the `_srtBackendDeps.env()` object.

### US-004

- [unit] `CommandLauncher.run` on an available launcher whose network is a list, with a plan whose source returns `{ kind: "value", value: "s3cret" }` and a `backend.wrap` double returning `["sh", "-c", "env EXAMPLE_API_KEY=fake_value_1 cmd"]`, calls `backend.wrap` with `maskedEnv` equal to `[{ name: "EXAMPLE_API_KEY", value: "s3cret", injectHosts: ["api.example.com"] }]`.
- [unit] That same run returns a result whose `sandbox.maskedEnv` equals `[{ name: "EXAMPLE_API_KEY", status: "masked" }]`.
- [unit] The same run with a `backend.wrap` double returning `["sh", "-c", "curl -H $EXAMPLE_API_KEY https://api.example.com"]` returns `sandbox.maskedEnv` equal to `[{ name: "EXAMPLE_API_KEY", status: "withheld", reason: "not-applied" }]`.
- [unit] The same run with a `backend.wrap` double returning `["bwrap", "--setenv EXAMPLE_API_KEY fake_value_1 cmd"]` returns `sandbox.maskedEnv` equal to `[{ name: "EXAMPLE_API_KEY", status: "masked" }]`.
- [unit] `CommandLauncher.run` on an available launcher whose network is `"open"` returns `sandbox.maskedEnv` equal to `[{ name: "EXAMPLE_API_KEY", status: "withheld", reason: "open-network" }]`.
- [unit] That open-network run makes no call to the source's `read`.
- [unit] That open-network run calls `backend.wrap` with a request that has no `maskedEnv` property.
- [unit] `CommandLauncher.run` on an available launcher whose network is a list, with a plan that has entries and no `source`, returns `sandbox.maskedEnv` with status `withheld` and reason `no-helper`.
- [unit] `CommandLauncher.run` with a plan whose `forcedReason` is `"unsupported-platform"` returns `sandbox.maskedEnv` with status `withheld` and reason `unsupported-platform`.
- [unit] That forced-reason run makes no call to the source's `read`.
- [unit] `CommandLauncher.run` whose source returns `{ kind: "declined" }` returns `sandbox.maskedEnv` with status `withheld` and reason `declined`.
- [unit] `CommandLauncher.run` whose source returns `{ kind: "declined" }` calls `runArgv` once.
- [unit] `CommandLauncher.run` whose source returns `{ kind: "failed", detail: "x" }` returns `sandbox.maskedEnv` with status `withheld` and reason `helper-failed`.
- [unit] `CommandLauncher.run` with `unwrapped: true` and a plan returns `sandbox.maskedEnv` with status `withheld` and reason `not-sandboxed`.
- [unit] That `unwrapped: true` run makes no call to the source's `read`.
- [unit] `CommandLauncher.run` on a launcher whose state is `unavailable`, with a plan, returns `sandbox.maskedEnv` with status `withheld` and reason `not-sandboxed`.
- [unit] `CommandLauncher.run` on a launcher whose state is `disabled`, with a plan, calls `runArgv` with a `stripEnvVars` list that includes `EXAMPLE_API_KEY`.
- [unit] `CommandLauncher.run` on an available launcher with a masked outcome and a request whose `stripEnvVars` is `["OTHER_TOKEN"]` calls `runArgv` with a `stripEnvVars` list that includes both `OTHER_TOKEN` and `EXAMPLE_API_KEY`.
- [unit] `CommandLauncher.run` with a plan and a request whose `env` is `{ EXAMPLE_API_KEY: "leak", KEEP: "1" }` calls `runArgv` with an `env` equal to `{ KEEP: "1" }`.
- [unit] `CommandLauncher.run` on a launcher with no plan returns a result whose `sandbox` has no `maskedEnv` property.
- [unit] Two wrapped runs on one launcher whose source returns `declined` for `EXAMPLE_API_KEY` produce exactly one logger warning whose fields include `EXAMPLE_API_KEY` and `declined`.
- [unit] With a logger double installed and a source returning `s3cret`, a wrapped run makes no logger call with an argument that includes `s3cret`.
- [unit] With a source returning `s3cret`, the `sandbox.maskedEnv` of the returned result serialises to JSON with no occurrence of `s3cret`.
**Out of scope:**

- Whether a host actually receives the real value is the runtime's behaviour, established by the proof runs recorded in Motivation; these criteria pin what nax passes to the runtime and what it records.

### US-005

- [integration] `resolveSessionSandbox` with a config holding an allow-list and one `maskedEnv` entry, a probe double reporting available, and an injected `secretSource` double, returns a launcher whose `run` calls that double's `read` with `EXAMPLE_API_KEY`.
- [integration] `resolveSessionSandbox` with the same config and no `secretSource` argument, with `_sessionSandboxDeps.secretSource` replaced by a function resolving to a double, returns a launcher whose `run` calls that double's `read` with `EXAMPLE_API_KEY`.
- [integration] `resolveSessionSandbox` with the same config, `enabled` false, returns a launcher whose `run` calls `runArgv` with a `stripEnvVars` list that includes `EXAMPLE_API_KEY`.
- [integration] `resolveSessionSandbox` with the same config and a probe double reporting unavailable returns a launcher whose `run` result has `sandbox.maskedEnv` with reason `not-sandboxed`.
- [integration] `resolveSessionSandbox` with the same config and `_sessionSandboxDeps.platform` returning `"win32"` returns a launcher whose `run` result has `sandbox.maskedEnv` with reason `unsupported-platform`.
- [integration] `resolveSessionSandbox` with a config that has no `credentials` returns a launcher whose `run` result has no `sandbox.maskedEnv` property.
- [unit] The default `_sessionSandboxDeps.secretSource` is the very same function as `defaultSecretSource`.
