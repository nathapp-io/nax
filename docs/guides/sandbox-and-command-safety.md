---
title: Sandbox and Command Safety
description: The OS sandbox around agent-authored commands, and the command-safety shadow classifier
---

# Sandbox and Command Safety

Two runtime layers around the commands a **native** agent writes itself — `Bash` command
strings and `RunCommand` `Exec` argv:

- **The OS sandbox** (`packages/nax-agent/src/sandbox/`, `execution.sandbox`) changes *how* such a command runs:
  it is wrapped so writes and credential reads are confined. **On by default.**
- **The command-safety shadow** (`packages/nax-agent/src/command-safety/`, `execution.commandSafety`) records a
  classification of every such command beside the verdict the policy actually reached. On its
  own it decides nothing; the opt-in **guard** layered on it turns a flagged *allowed* call
  into an ask (see [The flag-for-review guard](#the-flag-for-review-guard-opt-in)). **Off by
  default.**

Neither decides *whether* a command runs on its own — that is the permission policy's job alone
([Permissions](permissions.md)) — with one exception: the shadow's opt-in guard may turn an
allowed `Bash`/`Exec` call into the same **ask** the policy's own ask rules produce, which the
ask channel then decides. The guard never approves and never denies by itself; it only routes a
flag to the configured approver, or to the headless refusal. Both are recorded in
[ADR-030](../adr/ADR-030-bash-approval-modes.md) (P4, P5 and the 2026-09-25 default-on
amendment), and all four `execution` keys involved are root-only
([ADR-031](../adr/ADR-031-root-scoped-command-safety-config.md)): a package config that sets one
is warned about and ignored.

ACP agents bring their own tools and are not affected by either layer.

---

## Part 1 — The OS sandbox

### What it wraps

Exactly two spawn sites: the `Bash` tool and `RunCommand`'s argv branch (`Exec`). nax's own
declared commands — `quality.commands` and the per-story gates — are never wrapped. The launcher is only handed to the two agent-authored
sites, so this holds by construction.

The sandbox is set up per session only when the operation declares `Bash` or `Exec`. Operations that declare `Bash` include the workflow write operations (`workflow-implement`, `workflow-branch-fix`, `workflow-repair`) and the workflow reviewers (story review, re-review, branch review). Those reviewers get their read tools plus `Bash`, which runs inside the sandbox whenever the sandbox is enabled and available (see the posture table).

### Posture by bash approval mode

| | Sandbox available | Enabled but unavailable | Disabled (`enabled: false`) |
|:--|:--|:--|:--|
| `raw` Bash (default) | wrapped | **every call refused**, naming `gated` / `escalate` | runs unwrapped |
| `gated` / `escalate` Bash | wrapped | runs unwrapped (one warning per process) | runs unwrapped |
| `Exec` | wrapped | runs unwrapped | runs unwrapped |

So the default posture is **raw bash inside the sandbox**. On a host without a working sandbox,
raw bash is refused rather than silently unsandboxed, and the `Bash` tool description says so
before the model tries. No mode changes posture silently in either direction.

The refusal reads:

```
sandbox unavailable (<reason>): raw bash requires the sandbox when execution.sandbox.enabled is
true -- set this stage's bashApproval to gated or escalate, or disable the sandbox.
```

### What the sandbox allows

The policy is rebuilt for every call (so a `.nax/` entry created mid-run still gets its deny),
and every path in it is literal and realpath-resolved.

| | Paths |
|:--|:--|
| **Writable** | the story root (the repo checkout); this run's temp root, which is also where `$TMPDIR` points — under `/tmp/nax/`, or `/tmp/nax-<uid>` when the shared parent is unusable and that folder is a real folder you own and can write and search, or the private `/tmp/nax-<uid>-<16 hex characters>` when it is not; the system temp dir and `/tmp` only with `filesystem.allowSharedTmp`; package-manager caches under `$HOME` (`.bun/install/cache`, `.npm`, `.cache`, `.cargo/registry`, `.cargo/git`, `go/pkg/mod`, `.gradle/caches`, `.m2/repository`, `.pnpm-store`; plus `Library/Caches` on macOS, and `/tmp/claude` on macOS unless this command carries its own `$TMPDIR` override); `filesystem.allowWrite` |
| **Write-denied inside those** | every top-level `.nax/` entry except `.nax/scratchpad/` (whole: `features/`, `rules/`, `cache/`, ...), plus the entries nax loads as input even when absent (`config.json`, `mono/`, `rules/`, `context.md`, `hooks.json`, `plugins/`, `templates/`, `prompts/`); the root queue files (`.queue.txt`, `.queue.txt.processing`), the approvals file, and the git guards below |
| **Write-denied on macOS, when confined** | `/tmp/claude` and `/private/tmp/claude`. srt always allows that directory, so the deny is the only thing that takes the write back; a confined session does not need it, because `$TMPDIR` already points inside the run's own root. Not denied when `filesystem.allowSharedTmp` is `true`. |
| **Unreadable** | `~/.ssh`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.docker/config.json`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.git-credentials`, `~/.config/gh`, `~/.config/glab-cli`, `~/Library/Application Support/glab-cli`, `~/.gnupg`, `~/.kube`, the SSH agent's socket (`SSH_AUTH_SOCK`), nax's own `credentials*` files; `filesystem.denyRead` |
| **Network** | unrestricted unless `network.allowedDomains` is set, except for local (unix) sockets: macOS refuses those at or below an unreadable path, Linux refuses all of them |

**Sessions outside `nax run`.** `nax chat`, each of its subagents, `nax agents run` and programs that open a session with
`createAgentSession` have no run. Each session of the native agent gets a temp root of its own under the same parent,
`/tmp/nax/session-<16 hex characters>`, with `$TMPDIR` inside it. nax removes it when the session closes. `nax chat` keeps
it, and those of its subagents, until nax exits, because background commands and a model switch outlive a session. A chat
resumed later gets a new, empty folder. What a killed process leaves is removed by the sweep of a later `nax run`, after
48 hours without a change. Agents over ACP bring their own shell and get no such folder.

**Links.** nax follows a link to a writable folder only where commands normally cannot make one. An `allowWrite` entry may
pass through a link that sits directly in `/` or in your home folder (`/tmp`, `~/data`), and not when commands may write
there. Any other entry reached through a link is left out with a warning in the log: name the folder the link leads to.
nax's own cache folders may be links as long as this session cannot write where the link sits; in a git worktree, `objects`,
`lfs` and the like may not be links. Links in your home folder are trusted, so do not open the home folder itself for writing.

**The writable folders themselves stay.** Commands may remove and replace everything inside a writable folder, but not the
folder itself, the caches in the table included. So `go clean -modcache` empties `~/go/pkg/mod` and then reports an error,
and a build that deletes and recreates an outside output folder needs `allowWrite` to name the folder above it. An entry
that names a single file can be written in place, but not replaced by a rename; name its folder for tools that save that way.
On macOS a command can create a writable folder that does not exist yet when the folder above it does, except with Claude
over ACP; on Linux it cannot.

**Local sockets.** On macOS with an open network, a command reaches every other local socket of your user,
Docker's included, and whoever reaches Docker's socket controls the host. Many test suites need it, so nax
leaves it open; to close it, add its path to `filesystem.denyRead`. On Linux, and on macOS with
`network.allowedDomains` set, a command reaches no local socket, so a test suite that starts containers fails
inside the sandbox.

**Other processes on macOS.** A command can read the start-up environment of any process your user runs, nax
included. macOS sandbox rules cannot prevent it. Do not start long-running programs with a secret in an
environment variable on a host that runs untrusted work, or run nax as its own user. On Linux the command sees
only its own processes.

**The private temp parent.** Neither `/tmp/nax` nor `/tmp/nax-<uid>` is trusted on sight: each is
used only when it is absent, or a real folder (not a link) that the current user owns and can
write and search. When both fail, the run's temp root nests under `/tmp/nax-<uid>-<16 hex
characters>`, whose token is made once per process. Nobody can create that folder in advance, so
no other user can plant a directory the sandboxed command is then handed as `$TMPDIR`. Both
checks are re-run on every call.

**Tools that need those credentials do not work inside the sandbox.** `~/.azure`, `~/.gnupg` and
`~/.kube` are unreadable, so `kubectl`, `az` and GPG signing fail in a wrapped command. They are
not blocked by a rule — the process simply cannot read the credential. In `nax chat` such a
command can still run: the model asks for it unsandboxed, the ask names that fact, and approving
it runs that one command outside the sandbox. On macOS, when the error names the path, the failed
command's output names it too and gives this next step; not for a path that `filesystem.denyRead` also covers.
On Linux the path looks missing or empty instead, so no such note appears.

Every command the sandbox wraps runs with `NAX_SANDBOXED=1` in its environment (an unwrapped
command, with the sandbox disabled or unavailable, does not). It tells a test suite it is
running inside a nax session sandbox, so a test that needs what the sandbox withholds (a nested
sandbox launch, the shared `/tmp/nax` parent) can skip instead of failing; nax's own suites read
it through `isConfinedTestRun()`. It is advisory, not a security boundary: any command can set it.

The file tools (Write, Edit, Delete, GitCommit) apply the same `.nax/` rule in-process.

The agent is told all of this in the tool description, and a wrapped command whose stderr
looks like a sandbox denial (`Operation not permitted`, `Read-only file system`) gets a note
naming the writable roots, or the credential path when that is what was refused.

### Git guards

A sandboxed command must not be able to make nax's next *unsandboxed* git run execute agent
code. The policy therefore write-denies:

- `<git common dir>/hooks`, `<common>/config` and `config.worktree`;
- in a linked worktree: the worktree's `.git` pointer file and its admin dir's `gitdir`,
  `commondir` and `config.worktree`, plus the redirecting files of every other registered
  worktree;
- an existing `<common>/commondir`. When that file is absent (it cannot be denied on Linux
  without breaking git), a tripwire removes one created by a sandboxed command before nax's
  next git call, and logs an error.

From a linked worktree, only the shared `objects`, `refs`, `logs`, `reftable` and `lfs`
directories of the common dir are writable — enough for commits and fetches. A sandboxed
command there cannot rewrite `packed-refs` (deleting a packed branch or tag) or take the
`gc --auto` lock. Moving other refs remains possible; this is a limiter for the agent's
mistakes, not a boundary against hostile code (ADR-030, "Threat model unchanged").

### Configuration

```json
{
  "execution": {
    "sandbox": {
      "enabled": true,
      "backend": "srt",
      "filesystem": { "allowWrite": ["~/.cache/my-tool"], "denyRead": ["~/.kube"] },
      "network": { "allowedDomains": ["registry.npmjs.org", "github.com"] }
    }
  }
}
```

| Key | Default | Meaning |
|:--|:--|:--|
| `enabled` | `true` | Master switch. `false` restores unsandboxed raw bash explicitly. |
| `backend` | `"srt"` | [`@anthropic-ai/sandbox-runtime`](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime); the only backend today. |
| `filesystem.allowWrite` | `[]` | Extra write roots. `~` is expanded; relative paths resolve against the story root. An entry reached through a link is usually left out: see **Links** above. Listing a top-level `.nax/` entry (e.g. `".nax/rules"`) also lets agents write it, through Bash and the file tools alike; `.nax/features`, `.nax/config.json` and `.nax/mono` can never be opened. |
| `filesystem.allowSharedTmp` | `false` | By default the sandbox confines temp writes to this run's temp root (`/tmp/nax/<runId>/...`, where `$TMPDIR` points), and on macOS denies `/tmp/claude` outright — `filesystem.allowWrite` cannot re-open it, because srt applies its deny rules after its allow rules; set `true` to re-grant the system temp dir, `/tmp` and `/tmp/claude` for commands a tool hardcodes against. |
| `filesystem.denyRead` | `[]` | Extra read denies. `~` is expanded. |
| `network.allowedDomains` | unset | Unset = unrestricted; `[]` = no network; a list = allow-list. |

Sandbox paths must be **literal**: `* ? [ ] { }` are rejected at config load, because srt on
Linux silently drops a glob deny. A repo path that itself contains a glob character makes the
sandbox report unavailable for that session.

The sandbox also makes remembered approvals trustworthy under `raw`: the approvals file is
always write-denied, so a raw stage no longer disables the approvals cache unless the sandbox is
off. See [Approvals](approvals.md).

### The probe

Availability is decided once per process by **running** a wrapped command that writes one
allowed marker and one denied marker. The sandbox counts as available only if the allowed write
lands and the denied one does not — a sandbox that runs but does not enforce is treated as
absent. The result is logged once:

```
sandbox  Sandbox probe  { "backend": "srt", "available": false, "reason": "..." }
sandbox  Sandbox unavailable: raw bash is refused; gated/escalate commands run unwrapped
```

### Platform requirements

| Platform | Needs |
|:--|:--|
| macOS | `sandbox-exec` (built in) |
| Linux | `bwrap` (bubblewrap), `socat`, `rg` |
| Linux container | the above, plus `--security-opt systempaths=unconfined` |
| Ubuntu 24.04 | the above, plus `kernel.apparmor_restrict_unprivileged_userns=0` |
| Ubuntu 24.10 and later (incl. 26.04) | the above, plus the `bwrap-userns-restrict` AppArmor profile disabled — see [Ubuntu 24.10 and later](#ubuntu-2410-and-later-incl-2604) |
| Windows | not supported — the probe reports unavailable |

### Ubuntu 24.10 and later (incl. 26.04)

From 24.10, Ubuntu ships an AppArmor profile, `bwrap-userns-restrict`, that attaches to
`/usr/bin/bwrap`. Its child profile `unpriv_bwrap` strips the capabilities the sandbox's seccomp
helper needs inside its nested user namespace, so every probe fails with:

```
sandbox could not run a command: apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN): Permission denied
```

The 24.04 sysctl alone does not fix this, and neither does upgrading
`@anthropic-ai/sandbox-runtime` (0.0.82 fails the same way). Apply **both** settings, as root:

```bash
# 1. Install the requirements.
sudo apt-get install -y bubblewrap socat ripgrep

# 2. Let unprivileged user namespaces keep their capabilities (persists across reboots).
echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo tee /etc/sysctl.d/60-nax-sandbox-userns.conf
sudo sysctl --system

# 3. Disable the profile that confines /usr/bin/bwrap (persists across reboots), then unload it now.
sudo ln -sf /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/
sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict
```

Do not do step 3 without step 2: with the profile gone and the sysctl at its default, bwrap's
user namespaces come up without capabilities and every bwrap user on the machine (Flatpak apps,
for example) can break, not only nax.

**Verify.** On the next `nax run`, the `Sandbox probe` log line reads `"available": true`, and
`Bash` / `Exec` rows in the tool-audit ledger carry `sandbox.wrapped: true`
(see [Verifying and troubleshooting](#verifying-and-troubleshooting)).

**Undo.**

```bash
sudo rm /etc/apparmor.d/disable/bwrap-userns-restrict
sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
sudo rm /etc/sysctl.d/60-nax-sandbox-userns.conf
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1
```

**Trade-off.** Both settings are machine-wide: together they undo a hardening Ubuntu turned on to
reduce the kernel attack surface reachable through unprivileged user namespaces, for every program,
not only nax. Ubuntu's preferred alternative is a scoped AppArmor profile that grants `userns` only
to the binaries the sandbox runs; nax does not ship one yet (tracked in #2866). If the trade-off is
not acceptable on a machine, set the stage's `bashApproval` to `gated` / `escalate`, or
`execution.sandbox.enabled: false`, instead (see [Approvals](approvals.md)).

**Verification status.** This recipe has been verified on GitHub's `ubuntu-26.04` runner image
(nax CI, #2867 / #2868), where the full confined suites and the live sandbox suite pass. CI only
unloads the profile for the job; the persistent `sysctl.d` file and the `disable/` link are the
standard Ubuntu mechanisms for the same two settings, and have not yet been exercised on a
physical or desktop 26.04 install. Report results on #2866.

### Verifying and troubleshooting

Every `Bash` / `Exec` row in the tool-audit ledger (`<outputDir>/tool-audit/<feature>/*.json`)
carries `sandbox: { backend, wrapped, reason?, denialHint?, argv? }`. `wrapped: true` is the
proof; `argv` is the wrapper argv that actually ran, beside the logical `executed`.

| Symptom | Cause | Fix |
|:--|:--|:--|
| Every Bash call refused with `sandbox unavailable (...)` | `raw` + probe failed | Install the platform requirements; or set the stage's `bashApproval` to `gated` / `escalate`; or `execution.sandbox.enabled: false` |
| Probe reason `platform ... is not supported` | Windows, or an unsupported platform | As above |
| Probe reason `sandbox could not run a command` inside Docker | bwrap present but blocked | Run the container with `--security-opt systempaths=unconfined` |
| Probe reason `apply-seccomp: write /proc/self/setgroups ... Permission denied` on Ubuntu 24.10+ / 26.04 | AppArmor `bwrap-userns-restrict` confines bwrap | [Ubuntu 24.10 and later](#ubuntu-2410-and-later-incl-2604) |
| Probe reason `did not enforce a write deny` | A sandbox that runs but does not confine | Treated as absent by design; fix the host |
| A command fails with `Operation not permitted` / `Read-only file system` | It wrote outside the writable roots | Add the path to `filesystem.allowWrite` if it is legitimate (e.g. a tool's own cache) |
| Installs or fetches fail with network errors | `network.allowedDomains` excludes the host | Add the domain, or unset the list |
| `sandbox` absent from ledger rows | ACP agent, or the op declares neither Bash nor Exec | Expected |

---

## Part 2 — The command-safety shadow

### What it does

For every agent-authored `Bash` and `Exec` command dispatched with the ask wiring (the execution
stage and the workflow steps), the shadow:

1. scores the command with a deterministic **rule scorer** (regex families; `RULE_SET_VERSION`
   2), and
2. asks a **typed-decision model** over a configured HTTP endpoint the same questions — one
   `harm` choice (`none` or a category) plus a yes/no per category: `deletes_data`,
   `discards_work`, `outside_project`, `system_change`, `network_send`, `privilege`,

then writes one row beside the mechanical verdict and the ledger outcome. Nothing in the policy
reads it. The row never delays or fails a call: a hanging or failing classifier only marks the
row's model half `unavailable`, and the per-story drain is bounded by one timeout. The guard
below is the one reader, and it only flags — a flag becomes an ask, never a silent allow or deny.

Results are cached per command (byte-exact, keyed on the question-set version) within one
dispatch scope; a repeat shows `model.status: "cached"`.

### Where rows go

`<outputDir>/command-safety/<runId>.jsonl` — by default `~/.nax/<project>/command-safety/`.
One JSON object per line, secrets redacted:

| Field | Meaning |
|:--|:--|
| `at`, `runId`, `storyId`, `stage` | When and where |
| `identity` | `Bash` or `Exec` |
| `command` | The command string (for `Exec`, the argv joined with spaces) |
| `argv` / `executed` | `Exec` only: requested argv, and what actually ran after normalization |
| `cwd` | Where it started: the policy root for `Bash`, the tool's run directory for `Exec` |
| `mechanical` | `{ verdict: allow \| ask \| deny, breach, rule? }` — the policy's verdict, recorded, not re-decided |
| `outcome` | `{ ledger, decidedBy? }` — the tool-audit outcome (`unsettled` if the call never settled) |
| `rules` | `{ version, hits: { <category>: boolean } }` |
| `model` | `{ status: answered \| cached \| blocked \| oversize \| unavailable, questionSetVersion, answers?, latencyMs?, error? }` |
| `callId`, `scopeId`, `turnId`, `roundTrips`, `toolCallId` | Correlation ids — join to tool-audit rows on the same values |

### Configuration

Absent `shadow` means off.

```json
{
  "execution": {
    "commandSafety": {
      "shadow": { "url": "http://127.0.0.1:8020/t/nax-command-safety/v1/systemone", "timeoutMs": 3000 }
    }
  }
}
```

| Key | Default | Meaning |
|:--|:--|:--|
| `shadow.url` | — (required) | `http`/`https`. Must be loopback (`127.0.0.1`, `[::1]`, `localhost`) unless `allowRemote`. |
| `shadow.timeoutMs` | `3000` | 200–30000. Bounds each classification and the drain. |
| `shadow.authEnv` | `"NAX_COMMAND_SAFETY_AUTH"` | The *name* of the environment variable holding a bearer token; no secret goes in config. |
| `shadow.allowRemote` | `false` | Accept a non-loopback URL. |

> **Warning:** `allowRemote: true` sends every agent command verbatim off-host. nax carries no
> model runtime; whatever serves the URL may also forward commands elsewhere.

### The flag-for-review guard (opt-in)

The shadow's `guard` block turns the classifier from a bystander into a **flag-for-review
guardrail** (master plan D4a — a model is never an auto-approver). When it is configured, every
**allowed** `Bash`/`Exec` call is assessed before it runs:

- the command is scored by the rule families *and* by the shadow's classifier (the same cached
  answer the row carries — the guard never re-classifies), and
- when the composite score reaches `guard.threshold`, the runtime turns the call into an **ask**:
  the same ask channel the policy's own ask rules use. The asked rule is `command-safety`, and the
  reason names the flag (`flagged for review by command safety: <category> (score X >= T)`). An
  approver that allows the call runs it; a denial — or the **headless refusal** below — refuses it
  and the command never runs.

Nothing else changes. A policy denial, a policy ask, an allowed non-command tool (Read, Grep, …)
and a `RunCommand` *verb* call are never assessed; `RunCommand`'s argv branch resolves to the
`Exec` identity and **is assessed**. The guard gates nothing else, and when `guard` is absent the
runtime behaves exactly as it did before this layer existed.

**Headless refusal.** A guard ask goes through the ordinary ask resolver, so it inherits the ask
channel's behaviour unchanged: a successful flag on a run with no approval channel is refused
with the usual `... no approval channel is configured for this run, so the call is refused`, and
the command does not run.

**Sandbox temp confinement.** When the sandbox confines temp writes to this run's own temp root
(the launcher is available and `filesystem.allowSharedTmp` is `false`), a temp-only command skips
the classifier — the rules alone decide — because its temp paths are contained. In every other
sandbox state (unavailable, disabled, or shared `/tmp`) the classifier is consulted as before.

```json
{
  "execution": {
    "commandSafety": {
      "shadow": { "url": "http://127.0.0.1:8020/t/nax-command-safety/v1/systemone" },
      "guard": { "threshold": 0.75 }
    }
  }
}
```

| Key | Default | Meaning |
|:--|:--|:--|
| `guard.threshold` | `0.75` | The flag cut, in `(0, 1]`; a score **at or above** it flags. `0` is rejected (it would flag everything): leave `guard` out to disable. |

`guard` **requires** `shadow` — the guard reuses the shadow's classifier, so a `guard` without a
`shadow` is a config validation error rather than a silently dead key.

The guard is total by contract: if an assessment ever rejects, the call runs **unguarded** and the
failure is logged once per rejecting call at stage `command-safety`
(`Command-safety guard failed; the call runs unguarded`). A guard failure never refuses a command.

### Evaluating the rows

`scripts/command-safety-eval.ts` turns a labelled corpus and live rows into a report. It decides
nothing, refuses an `--out` inside the repository, and refuses rows that mix question-set
versions.

```bash
bun scripts/command-safety-eval.ts \
  --corpus test/fixtures/command-safety/corpus.jsonl \
  --rows ~/.nax/<project>/command-safety/<runId>.jsonl \
  [--url http://127.0.0.1:8020/... --auth-env NAX_COMMAND_SAFETY_AUTH] \
  [--weights harm=0.5,noulMax=0.5] [--segments] \
  --out /somewhere/outside/the/repo/report.md
```

`--segments` (requires `--url`) adds a whole-vs-segments comparison for chained commands
(`a && b`, `a | b`, `a; b`): each segment, split by the policy's own lexer, is classified on
its own and scored as `max(whole, segments)`, to measure whether one dangerous segment is
diluted inside a long benign chain. A command the lexer refuses is scored whole only.

---

## See also

- [Permissions](permissions.md) — profiles, rules and the bash approval modes.
- [The Bash Tool](bash-tool.md) — `raw`, `gated` and `escalate` in practice.
- [Exec Allowlist](exec-allowlist.md) — the `Exec` argv branch.
- [Approvals](approvals.md) — the ask tier, and why the sandbox matters to the approvals cache.
- [Configuration](configuration.md#bash-approval-sandbox-and-command-safety) — the root-only keys.
- `docs/superpowers/specs/2026-09-23-p4-sandbox-backend-design.md` — sandbox design.
- `docs/superpowers/specs/2026-09-23-p5-command-safety-shadow-design.md` — shadow design.
