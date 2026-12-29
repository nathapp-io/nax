---
title: CLI Reference
description: Complete CLI command reference for nax
---

## CLI Reference

### `nax init`

Initialize nax in your project. Creates the `.nax/` folder structure (and a minimal `~/.nax/` global layer on first use). Idempotent: existing config/context files are kept unless `--force`; `.gitignore` and `.naxignore` are reconciled on every run.

```bash
nax init
```

Creates:
```
.nax/
├── config.json       # Project-level config (stack-detected)
├── context.md        # Project context for `nax generate`
├── constitution.md   # Stack-aware coding constitution
├── hooks/
└── features/         # One folder per feature
```

**Flags:**

| Flag | Description |
|:-----|:------------|
| `-d, --dir <path>` | Project directory |
| `-n, --name <name>` | Project name for the output registry (default: directory name). An explicit name that another checkout already claims fails with a collision — resolve with `nax migrate --reclaim/--merge` |
| `-f, --force` | Overwrite existing files |
| `--package <dir>` | Scaffold a monorepo package context (see below) |

**Monorepo — scaffold a package:**

```bash
nax init --package packages/api
```

Creates `.nax/mono/packages/api/context.md` for per-package agent context.

---

### `nax setup`

Analyze the repo and generate `.nax/config.json` via an LLM call.

```bash
nax setup
nax setup --dry-run
```

| Flag | Description |
|:-----|:------------|
| `-d, --dir <path>` | Project directory |
| `-a, --agent <name>` | Force a specific agent |
| `--fill-scripts` | Add missing quality-gate scripts to `package.json` |
| `--dry-run` | Preview the planned config without writing files |
| `--force` | Overwrite an existing `.nax/config.json` |

---

### `nax migrate`

Recover a project-name collision: `--reclaim <name>` archives `~/.nax/<name>/` so the name is free again, and `--merge <name>` repoints that name's stored identity at the current workdir. With neither flag the command refuses.

```bash
nax migrate --reclaim my-project   # Archive ~/.nax/my-project/ to free the name
nax migrate --merge my-project     # Point the identity for my-project at this workdir
```

| Flag | Description |
|:-----|:------------|
| `-d, --dir <path>` | Project directory |
| `--reclaim <name>` | Archive `~/.nax/<name>/` to free the project name |
| `--merge <name>` | Rewrite the identity for `<name>` to point to this workdir |

---

### `nax features create <name>`

Scaffold a new feature.

```bash
nax features create user-auth
```

Creates `.nax/features/user-auth/spec.md` — fill in the overview, user stories, and acceptance criteria, then run `nax plan` to generate `prd.json`.

### `nax features list`

List all features and their story completion status.

```bash
nax features list
```

### `nax features resolve [name]`

Resolve the feature name and spec source deterministically (useful for scripts and skills).

```bash
nax features resolve user-auth --json
nax features resolve user-auth --json --profile cross-agent
```

Flags: `--json` (machine-readable output), `-d, --dir <path>`, `--profile <name>` (comma-separated or repeated, as for `run` and `plan`). Exit codes: `0` resolved, `2` needs a human decision (ambiguous, missing, or unknown feature), `1` hard error / not a nax repo.

With no name, nax lists the features under `.nax/features/` that have a `prd.json` or `spec.md`. One feature resolves directly. With several, nax picks the one whose `prd.json` `branchName` is the checked-out branch and adds `"matchedBy": "branch"` to the JSON. No match (or a detached HEAD) returns `ambiguous` with every candidate; several features on the same branch return `ambiguous` with just those.

```bash
nax features resolve --json      # on feat/user-auth -> {"status":"ok","featureName":"user-auth","matchedBy":"branch",...}
```

The config is loaded under the same profile chain `nax run` would use: `--profile` > `NAX_PROFILE` > the PRD's `routingProfile`. A project whose config only validates under the profile its PRD was planned with therefore resolves cleanly.

---

### `nax plan -f <name> --from <spec>`

Generate a `prd.json` from a spec file using an LLM. Replaces the removed `nax analyze`. The planning strategy comes from `plan.mode` in config (`single`, the default, or `refine`); the retired `debate`/`pipeline` modes are rejected at config load.

```bash
nax plan -f my-feature --from spec.md
```

**Flags:**

| Flag | Description |
|:-----|:------------|
| `-f, --feature <name>` | Feature name (required) |
| `--from <spec-path>` | Path to spec file (required unless `--decompose` is used) |
| `--auto` / `--one-shot` | Accepted for compatibility; no longer changes behaviour (use `plan.mode`) |
| `-b, --branch <branch>` | Override default branch name |
| `--decompose <storyId>` | Decompose an existing story into sub-stories |
| `--no-spec-lint` | Plan even when the spec declares sections that extract to nothing (see `nax spec lint`) |
| `--profile <name>` | Profile(s) to overlay on config (overrides `config.json` profile). Repeatable and comma-separated for a chain — `--profile a,b` or `--profile a --profile b` — where a later profile overrides an earlier one (`b` over `a` over project + global). Accepts the comma form in `NAX_PROFILE` and `config.json` too. |
| `-d, --dir <path>` | Project directory |

> **Note:** `nax analyze` was removed — use `nax plan` instead.

---

### `nax run -f <name>`

Execute the orchestration loop for a feature.

```bash
nax run -f my-feature
```

**Flags:**

| Flag | Description |
|:-----|:------------|
| `-f, --feature <name>` | Feature name |
| `-a, --agent <name>` | Override the default agent for this run (`native`, `claude`, `codex`, `opencode`, `gemini`, `aider`, `pi`). Mutually exclusive with `--compare` |
| `--compare <agents>` | Bake-off mode: comma-separated contestant agents (e.g. `claude,codex`) |
| `--max-cost <usd>` | Override `execution.costLimit` for this run (per contestant with `--compare`) |
| `--plan` | Run plan phase first (requires `--from`) |
| `--from <spec-path>` | Spec file for `--plan` |
| `--no-spec-lint` | With `--plan`: plan even when the spec fails the extraction-integrity lint |
| `--one-shot` | Accepted for compatibility with `--plan`; no longer changes behaviour |
| `--force` | Overwrite existing `prd.json` when using `--plan` |
| `--schedule <when>` | Defer the run start until `<when>` (`30m`, `1h30m`, `17:00`, `2026-07-02T02:00`) |
| `--fresh` / `--no-resume` | Ignore any existing `checkpoint.jsonl` and re-run every incomplete story from scratch (default: auto-resume) |
| `--dry-run` | Preview story routing without running agents |
| `--headless` | Skip the `--plan` confirmation prompt (every run is headless) |
| `--verbose` | Debug-level logging |
| `--quiet` | Warnings and errors only |
| `--silent` | Errors only |
| `--json` | Raw JSONL output to stdout (for scripting) |
| `--skip-precheck` | Skip precheck validations (advanced users only) |
| `--no-context` | Removed: workflow mode builds its own prompt context |
| `--profile <name>` | Profile(s) to overlay on config (overrides `config.json` profile). Repeatable and comma-separated for a chain — `--profile a,b` or `--profile a --profile b` — where a later profile overrides an earlier one (`b` over `a` over project + global). Accepts the comma form in `NAX_PROFILE` and `config.json` too. |
| `-d, --dir <path>` | Working directory |

Removed with pipeline mode: `nax run -m/--max-iterations` ("workflow mode bounds a run by its stories"), `--parallel` and `--no-batch` ("workflow mode runs stories one at a time"). Each now prints a "was removed" message and exits `1`.

**Examples:**

```bash
# Preview what would run (no agents spawned)
nax run -f user-auth --dry-run

# Plan from spec then run — one command
nax run -f user-auth --plan --from spec.md

# Force a specific agent
nax run -f user-auth --agent opencode

# Bake-off: run the same feature with two agents and compare
nax run -f user-auth --compare claude,codex

# Start at 2am
nax run -f user-auth --schedule 02:00

# Plan from a spec without the confirmation prompt (every run is headless)
nax run -f user-auth --plan --from spec.md --headless

# Raw JSONL for scripting
nax run -f user-auth --json
```

---

### `nax resume -f <name>`

Resume an interrupted run for a feature from its checkpoint (same as `nax run`, which auto-resumes by default).

```bash
nax resume -f my-feature
```

Flags: `-f, --feature <name>` (required), `-d, --dir <path>`.

Removed with pipeline mode: `nax accept` ("workflow mode does not run acceptance tests") and `nax prompts` ("workflow mode does not read prompt templates"). Both remain as stubs that print a "was removed" message and exit `1`.

---

### `nax gates run`

Run the project's own root quality commands — `build`, `typecheck`, `lint`, `test`, `e2e` from `quality.commands` — through the same resolver and runner the workflow and finish phases use, one gate at a time, and report how each one ended.

```bash
nax gates run                             # every configured gate
nax gates run --gate test --gate lint     # only these two
nax gates run --json                      # one machine-readable JSON document
nax gates run -d packages/api             # any directory inside the project
```

| Flag | Description |
|:-----|:------------|
| `-d, --dir <path>` | Any directory inside the project (default: the current directory). The project root is the nearest ancestor holding a `.nax/config.json` |
| `--gate <name>` | Run only this gate; repeatable. One of `build`, `typecheck`, `lint`, `test`, `e2e` |
| `--json` | Print exactly one JSON document to stdout — the report, or `{"error": "<message>"}` when the command fails |

Gates run in a fixed order (`build` → `typecheck` → `lint` → `test` → `e2e`) whatever order the `--gate` flags come in, and a repeated value runs once. Each root gate is identified by its `quality.commands` key, so two keys holding the same command string — `build` and `typecheck` both `tsc --noEmit` — are two gates, and `--gate typecheck` runs it. A red gate does not stop the gates after it. Only the root `quality.commands` are run: package overlay gates are not, and `formatFix`, `formatFixScoped`, `lintFix` and every `*Scoped` command are never run by this command.

**Statuses** — one per gate:

| Status | Meaning |
|:-------|:--------|
| `passed` | The command exited 0 |
| `failed` | The command ran and exited non-zero |
| `not-run` | The shell could not run the command at all: exit 127 (not found), 126 (not executable) or a spawn error. A red bar, but not a failing code under test |
| `timed-out` | The gate hit the gate timeout (15 minutes) and was killed |

A gate with a setup bootstrap (`e2eSetup`, run only for `e2e`) reports `failedPhase: "setup"` when the bootstrap fails, and its `e2e` command is then not run.

**Exit codes:**

| Exit | Meaning |
|:-----|:--------|
| `0` | At least one gate ran and every gate is `passed` |
| `1` | nax could not answer: no nax project at or above `--dir`, an untrusted project, an unreadable trust store, an invalid config, an unknown or unconfigured `--gate`, or any other error. Validation errors occur before any gate runs; an error thrown mid-run can occur after some gates have already finished, and their results are discarded |
| `2` | The gates ran and at least one is `failed`, `not-run` or `timed-out` — or no gate is configured at all, so nothing was verified |

Plain output is one line per gate, then the last 40 lines of every gate that did not pass, then a summary:

```
passed     build      12.3s
not-run    lint       exit=127  0.0s  (command not found or not executable; the gate did not run)

--- lint (last 40 lines) ---
/bin/sh: biome: command not found

gates: 1 passed, 0 failed, 1 not run, 0 timed out
```

The command is mode-independent — it reads config and runs commands, and touches no workflow or PRD state. Like every other command that runs repository-controlled code it is gated by the project trust store, and an untrusted project exits `1` rather than `2`, so a finishing script can tell "nax could not run the gates" from "the gates are red".

---

### `nax workflow`

Read the verdict of a feature's newest workflow run, record a human's rulings for the items the run
left open, and check whether the run's draft PR can be promoted. All three subcommands read the same
tree a workflow-mode run writes — `.nax/features/<feature>/workflow/<runId>/` — and take the same two
global flags:

| Flag | Description |
|:-----|:------------|
| `-f, --feature <name>` | Feature name (required) |
| `-d, --dir <path>` | Project directory (default: the current directory) |
| `--json` | Print exactly one JSON object to stdout — the report, or `{"error": "<message>"}` when the command fails |

Without `--json` an error goes to stderr instead. Exit `1` means nax could not answer.

#### `nax workflow status -f <name>`

Print the verdict of the feature's newest readable run: the outcome, the PR url, and every item the
run still leaves open, with the evidence in full.

For a draft record, or a ready record with open items, a valid PR URL enables a read-only live
check. Matching indexed PR rulings settle items by their full identity (id, kind and issue), and
accepted replies after a ruling reopen them. Confirmed advisor items stay open until answered by a
fix. The report's `source` is `live`; its outcome follows the PR's draft state. CI, reasons and
supplementary items remain the publish-time snapshot. If the forge is unavailable or the PR has no
item index, `source` stays `run-record` and `liveError` explains the fallback (also printed in plain
output). Ready records without open items skip the live check. Status never rewrites the run or
rulings sidecar.

```bash
nax workflow status -f auth
nax workflow status -f auth --json
```

```
auth: draft https://github.com/acme/app/pull/7
- [advisor] D-1 — advisor held: the migration path is unverified
- [story] US-004 — US-004 ended complete-gate-open: red: lint
```

Plain output is the first line `<feature>: <outcome> <url>` — `not published` when the run never
reached publish — then one line per open item, or `No open items.`

**Supplementary items.** Some things a finishing tool rules on are not open items. One is every
trusted advisor decision of the feature that is not already an open item: the decisions nax applied
without asking, and on a ready run the approved finish-approval. A ledger line counts only when its
audit artifact in the project output directory records it. The other is the story loops'
cannot-verify lines from the run ledgers. A cannot-verify line's id is `<storyId>:cv<n>`, numbering
that story's lines from 1 across the feature's runs, oldest first. A later run only appends, so an
id keeps naming its line; deleting a run directory renumbers them.

They are listed after the open items under `Also to verify (not blocking):`, and in `--json` as
`supplementaryItems` (always present, possibly empty). They never change the exit code. `nax
workflow record` accepts rulings that name them, and `nax workflow promote` accepts a sidecar that
holds such rulings but does not require them. A source that cannot be read adds no items and logs a
warning; it never fails the command.

**Exit codes:**

| Exit | Meaning |
|:-----|:--------|
| `0` | The feature is `ready` with nothing open |
| `1` | nax could not answer: invalid feature name, no workflow result for the feature, or a run that never started its feature steps |
| `2` | Anything else — the run is a draft, not published, or still has an open item. A finishing script reads this as "a human is needed" |

#### `nax workflow record -f <name> --decisions <file>`

Validate a human's rulings against the run's open-item ids and write them to the run's decisions
sidecar (`<runId>/decisions-<timestamp>.json`, next to that run's `result.json`).

```bash
nax workflow record -f auth --decisions rulings.json          # record rulings
nax workflow record -f auth --outcome abandoned               # change the outcome only
nax workflow record -f auth --outcome promoted --json         # after the PR is ready
```

`--decisions` names a JSON **array** of entries, not an object:

```json
[
  { "id": "B1", "kind": "finding", "disposition": "fixed", "reason": "retry path fixed", "sha": "a1b2c3d" },
  { "id": "B2", "kind": "finding", "disposition": "waived", "reason": "accepted risk for this release" }
]
```

| Field | Allowed values |
|:------|:---------------|
| `id` | The id of an open item the run listed, or of a supplementary item (`nax workflow status`). An entry of kind `ci` or `minor` may name an id the run did not list (the finishing tool tracks live checks and fix-now minors itself) |
| `kind` | `finding`, `advisor`, `gate`, `ci`, `story`, `cannot-verify`, `minor`, `reason`. A run item of kind `ruling` is an `advisor` entry |
| `disposition` | `fixed`, `waived`, `confirmed`, `overridden`, `verified`. `fixed` requires `sha`; the other four allow none |
| `sha` | 7 to 64 hex characters. Its shape is checked; the commit's existence is not |
| `reason` | One non-empty line |

`--outcome` is one of `pending`, `promoted`, `verified-ready` or `abandoned` and is written to the
sidecar as-is. `promoted` and `verified-ready` claim the PR itself is where it should be, so they are
refused unless the run's record has a PR url, a forge is detected and the forge reports the PR as
**not** a draft. The forge must report a boolean draft flag — `isDraft` on GitHub, `draft` (or
GitLab's older `work_in_progress`) on GitLab; an answer that carries none is a read failure
(`cannot read PR <ref>: the forge reported no <flag> boolean`), never a ready PR. Neither outcome
re-runs the checks `nax workflow promote` makes: recording an outcome is a human's statement, and
those checks gate the writes to the forge.

Everything is validated before the first byte is written, and every refusal leaves the run directory
exactly as it was. Validation order: the feature name; that at least one of `--decisions` and
`--outcome` was given; the outcome's vocabulary; loading the newest run; the decisions file (read,
parsed, and every entry checked against the run's open items); the PR read for `promoted` and
`verified-ready`; and only then the write. A run with no sidecar gets exactly one, created from the
entries; a run with one has the incoming entries merged into it by id — a re-ruled entry replaces
itself in place, keeping its position — and the same file is rewritten. A sidecar the command reads
back is validated as a whole before it is trusted or rewritten: a file that is not a decisions
sidecar, whose entries do not validate, or whose entries name an item the run does not own (except a
supplementary item, or a `ci` or `minor` entry) is refused with `invalid decisions sidecar <path>: <detail>` or
`unknown item <id>; open items: <ids>`, and the file is left byte for byte. `--outcome` alone cannot
create a sidecar: there would be nothing to rule.

Plain output names the file that changed, then lists whatever is still unruled:

```
auth: recorded 1 decision(s) in .nax/features/auth/workflow/r1/decisions-2026-10-13T09-12-00-417Z.json; outcome pending
unruled: B2
```

`--json` prints `{ "feature", "runId", "sidecar", "outcome", "decisions", "unruled" }`, where
`sidecar` is the path relative to `--dir`, `decisions` is the entry count after the write and
`unruled` lists the open item ids the sidecar names no entry for. Unruled items do not change the
exit code.

**Exit codes:** `0` on success, `1` on any refusal — nothing to record, an unknown outcome, an
unreadable or invalid decisions file, an entry naming no open item or the wrong kind, no decisions
sidecar to apply an outcome to, and the `promoted` / `verified-ready` PR refusals.

#### `nax workflow promote -f <name> [--yes]`

Check whether the feature's draft PR can be promoted, and report what stops it when it cannot. The
rules a finishing tool would otherwise re-derive on every run live here: the run must still be a
draft, its PR must still be a draft, every open item must carry a ruling, and the checks on the
pushed head must be green.

```bash
nax workflow promote -f auth             # report the two checks
nax workflow promote -f auth --json
nax workflow promote -f auth --yes       # promote, once every check passes
```

| Flag | Description |
|:-----|:------------|
| `--yes` | Promote the PR once every check passes — the four actions below. Without it `promote` reports the checks and writes nothing, and so does a `--yes` run whose checks fail |

Validation, in order, each refusing with exit `1` and writing nothing: the feature name; the newest
readable run; the record's `outcome` must be `draft`; the record must carry a PR url; a forge must be
detected for `--dir`; and the forge must report the PR as a draft — an already-ready PR is refused,
never promoted twice. The forge must report a boolean draft flag (`isDraft` on GitHub, `draft` or
GitLab's older `work_in_progress` on GitLab); an answer that carries none is a read failure, not a
ready PR. The run's newest decisions sidecar is then validated and its entries checked against the
run's open items — a hand-edited or unowned ruling is refused before any check runs, so it can never
reach the PR body or the evidence comment. `promote` reads the PR but ignores the sidecar's own
outcome, `abandoned` included: the sidecar records what a human decided, not what the forge now holds.

Then both checks run, and neither short-circuits the other:

| Check | Passes when | Fails with |
|:------|:------------|:-----------|
| `items-ruled` | Every open item id of the run's verdict has an entry in the run's newest decisions sidecar — vacuously, when nothing is open | `no ruling recorded for <ids>`, or `no decisions recorded; run nax workflow record` when the run has no sidecar at all |
| `ci-green` | The checks on the pushed head are green | `ci <outcome>: <detail>`. `no-checks`, `pending`, `unavailable`, `failed` and `conflicting` all fail |

The open items come from the run's own verdict, so a `ci` item written at publish time still needs a
ruling even when the checks are green now. `ci-green` reads HEAD (`git rev-parse HEAD`) and binds the
report to it: a green poll for a different commit is `unavailable`, never green. A HEAD that cannot be
read is a `1`, not a check failure.

##### With `--yes`

`--yes` with both checks passing is what promotes. The four actions run in this order, each awaited
before the next starts and stopping at the first forge command that exits non-zero:

| Action | What it does | Skipped when |
|:-------|:-------------|:-------------|
| `tick` | Reads the PR body again immediately before writing — so an edit made while the checks ran is not reverted — ticks every ruled item's checklist line and rewrites the body | No line ticked: no ruled item still has its `- [ ] **<id>**` line in the body |
| `comment` | Posts one evidence comment built from the sidecar's entries | The sidecar has no entries |
| `ready` | Marks the PR ready: `gh pr ready` / `glab mr update --ready` | Never |
| `record` | Rewrites the run's newest decisions sidecar to `outcome: "promoted"` with the PR url, creating an empty-decisions one when the run has none | Never |

`tick` changes only the first line of each matched checklist entry; every other line of the body,
indented continuations included, is written back verbatim. The sidecar's own `outcome` is overwritten
whatever it was, `abandoned` included, and a sidecar the run already has keeps its entries, its
reasons and its file name.

A forge command that fails stops the promotion there: exit `1` with
`promote stopped at <action>: <stderr or exit code>`, the earlier actions already applied. Only the
last action writes the sidecar, so a run that stops earlier leaves its `outcome` as it was, and the
recovery for a failure at `ready` is `nax workflow record --outcome promoted` once the PR really is
ready. A re-run before that ticks idempotently — an already-ticked line is left alone — and posts a
second evidence comment: the actions are not de-duplicated.

Plain output is one line per check, one line per action when `--yes` ran, then the result line:

```
pass  items-ruled
pass  ci-green
tick  done
comment  done
ready  done
record  done
promoted https://github.com/acme/app/pull/7
```

Without `--yes` the action lines do not appear and the result line is the dry run's
`ready to promote; rerun with --yes`.

`--json` prints `{ "feature", "runId", "url", "dryRun", "promoted", "checks", "actions" }`, where
`checks` holds the two checks in the order above with their `passed` flag and their `detail`, and
`actions` holds each action with its `done` / `skipped` status in the order it ran.

**Exit codes:**

| Exit | Meaning |
|:-----|:--------|
| `0` | Both checks passed |
| `1` | nax could not answer: invalid feature name, no workflow result for the feature, a run that never started its feature steps, a record that is not a draft, no PR url, no forge, an already-ready PR, a HEAD that cannot be read, or a `--yes` forge write that failed (`promote stopped at <action>: <detail>`) |
| `2` | A check failed — an open item has no ruling, or CI is not green on the pushed head. Nothing is written, even with `--yes` |

The sidecar is git-ignored and left uncommitted. None of the three subcommands commits, pushes or
waits for CI.

---

### `nax bot review <pr>`

Review a pull request and post findings. `--decisions <path>` feeds a caller decisions file into the
review (`nax bot fix` accepts it for its post-push re-review).

#### `nax bot review <pr> --rulings <path>`

Settle workflow open items on a nax workflow draft PR as if a repository writer had replied on each
item's thread. Without this flag an item is settled only by a thread reply from a user with write
access; a caller that runs nax under an App or bot identity has no such user. The file is the
caller's statement of who ruled and what they ruled.

```json
{
  "version": 1,
  "headSha": "<full PR head the rulings were made against>",
  "rulings": [
    {
      "item": "D-1",
      "key": "w-D-1.1a2b3c4d",
      "ruling": "confirm: read 4f2e1aa store.ts:88; test green",
      "by": "orchestrator:alice",
      "at": "2026-11-04T09:30:00Z"
    }
  ]
}
```

| Field | Rule |
|:------|:-----|
| `headSha` | The PR's current full object ID, either 40 hex characters (SHA-1) or 64 (SHA-256). A mismatch prevents all rulings from being applied |
| `item` | The item id shown in the PR's item index (`D-1`, `B3`, ...) |
| `key` | Optional. The full item key from the index, hash included; a mismatch skips the ruling |
| `ruling` | 1 to 2000 characters. Its first non-empty line uses the same grammar as a thread reply: `fixed <sha>`, `waive: <reason>`, `confirm`, `override: <reason>` or `verified` |
| `by` | 1 to 100 characters, one line. A provenance label shown on the item's thread |
| `at` | ISO-8601 timestamp of the ruling. More than 5 minutes in the future makes the file invalid |

At most 100 rulings, at most one per item, file at most 262,144 bytes. A file that breaks any of
these fails the command with `[bot] Invalid rulings file <path>: <problem>` (code
`BOT_RULINGS_INVALID`); an unreadable path fails with `BOT_RULINGS_READ_FAILED`.

Each applied ruling takes the same recording path as a writer's reply: the same dispositions, the
same `fixed <sha>` check, the same checklist tick, and an echo on the item's thread that names the
source, for example `Recorded: waived — accepted risk (caller ruling by orchestrator:alice)`. Only a
PR carrying the workflow marker and an item index is affected, and never in static mode.

| Situation | Result |
|:----------|:-------|
| PR is untrusted (reviewed without running code) | Whole file ignored, a warning is logged, reported as `ignored: "untrusted-pr"` |
| `headSha` differs from the PR head | Whole file ignored, reported as `ignored: "head-mismatch"` |
| `item` not in the current index | Skipped, `unknown-item` |
| `key` given and different from the index key | Skipped, `stale-key` |
| Item already settled | Skipped, `already-settled`; nothing is re-recorded |
| `key` omitted and two open threads share the `item` id | Skipped, `ambiguous-item`; give the full `key` |
| An authorized writer replied on the item's thread after `at` (any reply, ruling keyword or not) | Writer wins, skipped as `superseded-by-writer`; the reply is read through the normal ruling path |
| The echo could not be posted | Skipped, `echo-failed`; the item stays open |
| The recorder failed before reaching the ruling | Skipped, `recorder-failed`; rulings echoed before the failure stay `applied` |

A caller ruling wins over older writer replies. The review artifact (`bot-review.json`) gains
`callerRulings: { applied: [{ item, disposition }], skipped: [{ item, reason }], ignored? }`, absent
when the flag is not given, and the command prints a line such as
`nax bot review: caller rulings — 2 applied, 1 skipped`.

**Trust.** nax trusts the caller that supplies this file; the caller is responsible for who may rule.
This is the same trust model as `--decisions`. `nax bot fix` does not take `--rulings`: applied
rulings are recorded on the PR's threads, so its re-review reads them there.

---

### `nax precheck -f <name>`

Validate your project is ready to run — checks git, PRD, CLI tools, deps, test/lint/typecheck scripts.

```bash
nax precheck -f my-feature
```

Run this before `nax run` to catch configuration issues early. Add `--json` for machine-readable output; `-d, --dir <path>` selects the project.

### `nax precheck --light`

Environment-only check — validates git, CLI tools, and deps without requiring a PRD or feature directory.

```bash
nax precheck --light
```

Use this **before `nax plan`** to catch blockers (missing tools, git not initialized, etc.) before spending tokens on planning. It runs only the environment tier of checks (the project tier needs a PRD).

---

### `nax doctor`

Alias for `nax precheck --light`: runs the environment tier of checks. The trust gate runs first, so an untrusted project exits before any check runs.

```bash
nax doctor
nax doctor --json
```

Flags: `-d, --dir <path>`, `--json` (machine-readable output).

---

### `nax status -f <name>`

Show live run progress — stories passed, failed, current story, cost so far.

```bash
nax status -f my-feature

# Cost metrics across all runs
nax status --cost

# Last run metrics (requires --cost)
nax status --cost --last

# Per-model efficiency (requires --cost)
nax status --cost --model

# Cost report as JSON (requires --cost)
nax status --cost --json
```

`-d, --dir <path>` selects the project directory.

---

### `nax logs`

Stream logs from the current or last run. Run from your project directory.

```bash
# List all recorded runs
nax logs --list

# Follow current run in real-time
nax logs --follow

# Filter by story
nax logs --story US-003

# Filter by log level
nax logs --level error

# Select a specific run by ID
nax logs --run <runId>

# Raw JSONL output (for scripting)
nax logs --json
```

Short forms: `-f` (`--follow`), `-s` (`--story`), `-l` (`--list`), `-r` (`--run`), `-j` (`--json`); `-d, --dir <path>` selects the project.

---

### `nax replay [run-id]`

Reconstruct a post-mortem timeline for a previous run from its artifacts (latest run when `run-id` is omitted). Failure-focused by default.

```bash
nax replay
nax replay <runId> --all          # Include passed stories
nax replay <runId> -s US-003      # One story only
nax replay <runId> --json
```

---

### `nax generate`

Generate agent config files from `.nax/context.md`. Supports Claude Code, OpenCode, Codex, Cursor, Windsurf, Aider, and Gemini.

```bash
nax generate
```

**Flags:**

| Flag | Description |
|:-----|:------------|
| `-c, --context <path>` | Context file path (default: `.nax/context.md`) |
| `-o, --output <dir>` | Output directory (default: project root) |
| `-d, --dir <path>` | Project directory |
| `-a, --agent <name>` | Generate for a specific agent only (`claude`, `opencode`, `cursor`, `windsurf`, `aider`, `codex`, `gemini`) |
| `--dry-run` | Preview without writing files |
| `--no-auto-inject` | Disable auto-injection of project metadata |
| `--package <dir>` | Generate for a specific monorepo package (e.g. `packages/api`) |
| `--all-packages` | Generate for every package that has a `.nax/mono/<package>/context.md` |

**What it generates:**

| Agent | File |
|:------|:-----|
| Claude Code | `CLAUDE.md` |
| OpenCode | `AGENTS.md` |
| Codex | `codex.md` |
| Cursor | `.cursorrules` |
| Windsurf | `.windsurfrules` |
| Aider | `.aider.conf.yml` |
| Gemini | `GEMINI.md` |

**Workflow:**

1. Create `.nax/context.md` — describe your project's architecture, conventions, and coding standards
2. Run `nax generate` — writes agent config files to the project root (and per-package if configured)
3. Commit the generated files — your agents will automatically pick them up

**Monorepo (per-package):**

```bash
# Generate CLAUDE.md for a single package (other agents via config generate.agents)
nax generate --package packages/api

# Generate for every package with a .nax/mono/<package>/context.md
nax generate --all-packages
```

Each package can have its own context file at `.nax/mono/<package>/context.md` for package-specific agent instructions (created via `nax init --package <package>`).

---

### `nax unlock`

Release a stale `nax.lock` from a crashed process. The holder's liveness is checked first.

```bash
nax unlock                 # Checkout lock + every stale per-feature lock
nax unlock -f my-feature   # Only <outputDir>/features/my-feature/nax.lock
nax unlock --force         # Skip the liveness check
```

---

### `nax runs`

Show all registered runs from the central registry (`~/.nax/runs/`).

```bash
nax runs

# Filter by project
nax runs --project my-project

# Limit to N most recent (default: 20)
nax runs --last 50

# Filter by status (running|completed|failed|crashed|cost-limit)
nax runs --status failed

# Runs for one feature in this project
nax runs list -f my-feature
nax runs show <run-id> -f my-feature
```

---

### `nax approvals list`

List the human-remembered approvals on the project's cache and report
whether the store is currently trusted.

```bash
nax approvals list

# Resolve the store for a specific workdir
nax approvals list -d /path/to/project

# Emit machine-readable JSON
nax approvals list --json
```

**Flags:**

| Flag | Description |
|:-----|:------------|
| `-d, --dir <path>` | Project directory (defaults to the current directory) |
| `--json` | Emit the list as a machine-readable JSON object |

**Output:**

The first two lines name the resolved store file and report cache trust:

```
Approvals store: <path>/approvals.json
Cache: trusted
```

A store that a forge-capable run has touched since shows `Cache: TAINTED`
together with the `since`, `runId`, pid liveness and a one-line note that a
trusted run will discard those entries. The third line is the count of
remembered approvals, followed by one block per entry:

```
<approvalId>  <stage>  <origin>  <approvedAt>  <approvedBy>  naxCommit <naxCommit>
          root <root>
          $ <first command line>
            <second command line>
```

Commands print raw. There is no expiry: entries are removed via `nax approvals rm`.

A missing store prints a single notice on stdout:

```
No remembered approvals at <path>/approvals.json
```

A store whose bytes cannot be parsed warns on stderr (`approvals.json could not
be parsed; the cache reads it as empty`) and prints the same notice on stdout.
A store whose JSON parses but holds array elements that are not approval
entries lists `<n> malformed entries ignored` on stderr and lists the valid
entries on stdout.

`--json` prints one JSON object on stdout with the keys `path`, `state`,
`taint` (null when absent), `droppedMalformed` and `entries`; each entry is
`{ id: approvalId(entry), ...entry }`. `state` is `"missing"`, `"unparseable"`
or `"ok"`. The unparseable body keeps the parse warning on stderr but writes
the JSON body alone.

---

### `nax approvals rm`

Revoke one or more remembered approvals from the project's cache. Every form
goes through the same locked, taint-preserving `removeApprovals` primitive, so
a partial or interrupted revocation cannot leave the cache half-written.

```bash
# Revoke one or more approvals by their 8-character hex id
nax approvals rm <id> [<id>...]

# Revoke every approval for a stage
nax approvals rm --stage execution

# Revoke every remembered approval (with confirmation)
nax approvals rm --all

# Same, skipping the confirmation prompt
nax approvals rm --all --yes
```

**Flags:**

| Flag | Description |
|:-----|:------------|
| `-d, --dir <path>` | Project directory (defaults to the current directory) |
| `--stage <stage>` | Remove every approval for the given stage |
| `--all` | Remove every remembered approval |
| `--yes` | Skip the `--all` confirmation prompt |

**Selectors.** Exactly one of `<id...>`, `--stage <stage>`, or `--all` must be
supplied. Mixing selectors, or supplying none, prints
`Specify exactly one of <id...>, --stage <stage>, --all` on stderr and exits 1.
An id outside the eight-character hex shape prints `Invalid id: <id>` on stderr
and exits 1.

**`--all` flow.** `--all` revokes every remembered approval. The store is read
first; `<store>` below is the resolved `approvals.json` path.

- A missing store or a present store with no entries prints
  `No remembered approvals at <store>` on stdout and exits 0;
  no prompt is shown and no write happens.
- An unparseable store prints
  `approvals.json could not be parsed; not rewriting it` on stderr and exits 1;
  the file is left untouched.
- Otherwise the confirmation gate runs (unless `--yes` was given):
  - Without a TTY and without `--yes`, prints `Aborted` on stderr and exits 1.
  - On a TTY, asks `Remove all remembered approvals?` through
    `promptForConfirmation`; a `false` answer prints `Aborted` on stderr and
    exits 1, a `true` answer revokes every entry.

After a successful `--all` revocation, the store is empty (or absent if it was
created by the run) and one `removed <id>  <stage>  <preview>` line per entry
is written to stdout. If the read dropped malformed array elements while
writing, `<n> malformed entries dropped` is written to stderr.

The `taint` marker is preserved by every form here. Only a trusted run clears
it through `clearApprovalsTaint`; `nax approvals rm` never touches it.

**Store failures.** A `FILE_LOCK_TIMEOUT` (another nax run is mid-write)
prints `a nax run is writing <store>; retry` on stderr and exits 1.
Any other store error prints `Failed to update <store>: <message>` on stderr
and exits 1.

---

### `nax advisor`

Inspect, label and replay advisor decisions (the advisor rules on judgment calls during a workflow run; see [Configuration](configuration.md#advisor)).

```bash
nax advisor list [-f <feature>] [--json]
nax advisor label <id> agree|disagree -f <feature> [--expected <type>] [--unsafe-types <types>] [--note <text>]
nax advisor replay [id] -f <feature> [--model <tier|agent:model>] [--memory stateless|warm] [--eval] [--json]
nax advisor import-finish <result.json> --sha <sha> [--all-findings]
```

- `list` shows decisions, flagged first. `-f` narrows to one feature; without it every feature is listed.
- `label` records a human verdict on one decision for the go-live replay.
- `replay` re-runs recorded advisor questions. This makes billed model calls. `--eval` scores replays against the labels and exits 1 on any unsafe replay.
  Only `--memory stateless` (the default) is supported. `--memory warm` exits 2 with an error before any model call, because each record replays in its own worktree and the advisor session cannot carry context between records ([#2437](https://github.com/nathapp-io/nax/issues/2437)).
- `import-finish` turns a recorded finish escalation (a finish-audit `<runId>.result.json`) into advisor questions for the replay.

`-d, --dir <path>` selects the project for every subcommand.

---

### `nax chat`

Open an interactive chat session with the native agent in the terminal. See [Chat](chat.md) for the screen, slash commands, permission modes and jobs.

```bash
nax chat                         # new session in the current directory
nax chat --resume                # resume the latest session
nax chat --resume <id>           # resume one session by its full id
nax chat --mode full             # start in full mode (default for a new session: guarded)
nax chat --model <provider/model>
nax chat --profile <name>        # repeatable; later profiles override earlier ones
nax chat -d <path>               # working directory
```

---

### `nax agents`

List installed coding agents and which models they support.

```bash
nax agents
```

#### `nax agents run <agent>`

Run one agent from the resource catalog (an agent file such as `.claude/agents/<name>.md`, or a plugin agent by its qualified name) on one task, unattended, and print its result.

```bash
nax agents run spec-reviewer --task "Review .nax/features/x/spec.md"
nax agents run spec-reviewer --task-file task.md      # relative to --dir
nax agents run spec-reviewer --task-file task.md --json --timeout 600
nax agents -d <path> run <agent> --task "..."        # --dir belongs to the parent command
```

| Option | Meaning |
|:--|:--|
| `--task <text>` / `--task-file <path>` | The task. Pass exactly one; an empty task is refused |
| `--model <id>` | Provider/model id, in place of the agent file's model |
| `--profile <name>` | Profile(s) to overlay (repeatable) |
| `--json` | Print one JSON object: `agent`, `model`, `status`, `output`, `deniedAsks`, and `costUsd` when the turn reported a price |
| `--timeout <seconds>` | Abort the run after this many seconds (a positive whole number) |

Nobody is attached to the run, so every approval ask is denied and every question goes unanswered; each is recorded in `deniedAsks` (and, without `--json`, printed to stderr as `[agents run] denied <tool>: …` or `[agents run] unanswered question: …`). A native agent whose file declares no `tools:` line gets read-only tools only; an agent that declares `tools:` gets what it names, guarded by `execution.permissions`. The run attaches no memory, catalog MCP servers, job tools or subagents.

`status` is `completed`, `failed`, `cancelled` (SIGINT/SIGTERM) or `timeout`. Without `--json`, a completed run prints its final text on stdout; any other status prints the error text on stderr. Warnings raised during the run also go to stderr, for example when an unreachable gateway makes requests go direct; stdout holds only the result.

Exit codes: `0` completed, `1` any other run status, `2` a usage, trust or config error before the run starts (for example an untrusted project, an unknown agent, or `--timeout` that is not a positive whole number). The project must already be trusted; the command never prompts.

---

### `nax auth`

Manage provider credentials for the `native` agent. A stored credential takes precedence over an environment variable.

```bash
nax auth login <provider>              # Interactive; --method api-key|oauth skips the prompt
nax auth import                        # Import from pi's ~/.pi/agent/auth.json (--from <path>, --force)
nax auth list [provider...] [--json]
nax auth rm <provider>                 # Local removal only; does not revoke at the provider
```

Credentials are global: `auth` is read only from `~/.nax/config.json` and setting it in a project or package config fails the load.

---

### `nax sandbox exec`

Run one shell command using a versioned sandbox policy file (normally invoked by ACP hooks):

```bash
nax sandbox exec -- <policy-file> <command>
nax sandbox exec -- /tmp/policy.json 'bun test test/unit/example.test.ts'
```

Pass the command as one quoted argument. `--` ends option parsing, including for commands
beginning with `-`. The strict JSON contract is `{ version: 1, home?, stripEnv, policy }`;
`policy` requires string arrays `writeRoots`, `denyWrite`, `denyRead`, and `network` with
optional `allowedDomains` and `allowLocalBinding: true`. Unknown fields at any level fail
closed. Absent `allowedDomains` means open network, unlike an empty list.

The runner restores `home` when present, removes every `stripEnv` variable, uses `/bin/bash`
inside the srt backend, and inherits command stdio. It reads no project config or trust gate
and writes no stdout of its own. Exit status is the command's status, or `128 + signal` when
killed by signal. Missing/unreadable/invalid policy, unavailable sandbox, or wrap failures
print `nax sandbox exec: <reason>` on stderr and exit **126**, without running the command.
SIGINT/SIGTERM are forwarded; SIGKILL cannot be. See [shell sandbox controls and limitations](permissions.md#shell-sandbox-under-review).

### `nax sandbox probe`

Check whether the default `srt` OS sandbox can enforce its write deny on this machine. The command probes afresh and does not read project configuration.

```bash
nax sandbox probe
nax sandbox probe --json
```

Text output is one line:

```
Sandbox (srt, darwin): available
Sandbox (srt, linux): unavailable: <reason>
```

`--json` emits one document with `backend`, `platform`, and `available`; `reason` is present only when unavailable:

```json
{
  "backend": "srt",
  "platform": "linux",
  "available": false,
  "reason": "sandbox could not run a command: exit 1"
}
```

Exit codes: `0` when available, `1` when unavailable.

---

### `nax mcp lock`

Refresh `.nax/mcp-lock.json` from what each configured MCP server (`mcp.servers`) advertises. Connects every enabled server once, at the project root.

```bash
nax mcp lock
nax mcp lock --global    # write ~/.nax/mcp-lock.json instead
```

Flags: `--global` writes the lock to the global config dir (`~/.nax`, or `NAX_GLOBAL_CONFIG_DIR`) and prints `Wrote <path>`. A project lock, when present, fully overrides the global lock. See [MCP and interception](mcp-and-interception.md#global-lock).

A server that refuses the connection because it needs a sign-in prints `<id>: not locked: <reason>` and keeps the entry and `readOnly` grants the previous lock recorded for it, rather than being locked empty.

---

### `nax mcp login <id>`

Sign in to a url (HTTP or SSE) MCP server in the browser with OAuth (authorization code with PKCE) and store the session in `~/.nax/credentials-mcp.json` (mode 0600). Every surface that connects — `nax chat`, `nax run`, `nax mcp lock` and the memory provider — then uses the stored session and refreshes it when the server rejects the access token.

```bash
nax mcp login tracker
```

The command prints the redirect URI (`http://127.0.0.1:<port>/callback`; set `mcp.servers.<id>.oauth.callbackPort` to fix the port for a pre-registered client), prints the authorization URL and opens it in the browser, then waits up to five minutes for the callback. A callback whose `state` is not this sign-in's is answered 400 and ignored. Without `oauth.clientId` the client is registered dynamically. The server id comes from repository config, so the project must be trusted.

It refuses a server that is not configured, a command (stdio) server, and a server whose `headers` already set `Authorization`. A server with `oauth.grant: "client_credentials"` needs no sign-in: the command says so and exits 0. Exit codes: `0` signed in (or nothing to do), `1` refused or failed.

A connection to a server that needs a sign-in nax does not have fails once with `needs sign-in: run nax mcp login <id>`. See [MCP and interception](mcp-and-interception.md) for the `oauth` config block.

### `nax mcp logout <id>`

Delete this machine's stored sign-in for a server. The grant is not revoked at the authorization server. Needs no project or trust; runs from any directory.

```bash
nax mcp logout tracker     # "Signed out of tracker." or "No stored sign-in for tracker."
```

---

### `nax memory`

Manage the memory notes the agent reads and writes. See [Memory](memory.md) for the store, providers and the review flow.

| Command | Purpose |
|:--|:--|
| `nax memory status` | Report what the memory mirror holds |
| `nax memory list` | List saved notes, project notes first, then user notes |
| `nax memory show <slug>` | Print one note |
| `nax memory sync` | Synchronise the mirror with its provider |
| `nax memory save` | Save one note from inline text or a file |
| `nax memory forget <slug>` | Retire one note, recording why |
| `nax memory approve <slug>` | Put a pending note in force |
| `nax memory link <koda-project>` | Link this repository to the koda project that holds its memories |
| `nax memory reset` | Rebuild the project mirror by pulling every note from koda again |
| `nax memory requeue [slug]` | Put undelivered memory writes back in the queue for the next sync |
| `nax memory discard [slug]` | Drop undelivered memory writes for good |
| `nax memory compact` | Retire stale notes and merge overlapping ones, after showing the plan |
| `nax memory undo [id]` | Undo a compaction, restoring the notes it archived |
| `nax memory mirrors` | List the global memory mirrors, and remove the ones holding nothing |

Run `nax memory <command> --help` for each command's options.

---

### `nax cost`

Query the cost ledger (`<project output dir>/cost/*.jsonl`) by date range, across every project or one. Read-only: no LLM call, no writes.

```bash
nax cost --today --by stage
nax cost --since 2026-10-01 --until 2026-10-19 --by project,model
nax cost --here --feature oct19-bundle --by story
nax cost --run <runId> --json
```

Flags:

| Flag | Meaning |
|:-----|:--------|
| `--today` | From 00:00 today. Cannot be combined with `--since` / `--until` |
| `--since YYYY-MM-DD` | From 00:00 of that day (inclusive) |
| `--until YYYY-MM-DD` | Through the end of that day (inclusive). Earlier than `--since` gives an empty report, not an error |
| `--utc` | Read the day boundaries in UTC instead of local time |
| `--by <keys>` | Comma list of group keys, in order: `model`, `stage`, `role`, `project`, `feature`, `run`, `story`. Omitted = total only |
| `--project <name>` | Keep only rows whose project key matches (does not change which projects are scanned) |
| `--here` | Scan only the project at `--dir` instead of every project under `~/.nax` |
| `--feature <name>` / `--run <runId>` | Keep only rows for that feature / run |
| `--json` | Print one `CostLedgerReport` JSON document instead of the table |
| `-d, --dir <path>` | Project directory used by `--here` (default: cwd) |

Output (default):

```
stage   calls  runs     input   output  cacheRead  cacheWrite  costUsd
review     62     7   3915157   182324   19921141      512723    10.54
run        63     7   9339245  1535185  394610425           0     6.68
plan        8     4    447589   112319    9489752        3932     3.00
(none)      3     1     88414    36871   16705024           0     0.09
TOTAL     136    11  13790405  1866699  440726342      516655    20.31
exact $3.85 / estimated $16.46
```

Groups are sorted by cost, highest first; a row missing a group field shows `(none)`. A final `skipped <n> unparseable row(s)` line appears only when some ledger lines could not be parsed. Exit codes: `0` report produced (an empty one included), `1` usage error or ledger read failure (`Error: <message>` on stderr). See [Cost ledger](cost-ledger.md).

---

### `nax routing calibrate`

Propose complexity→tier mapping adjustments from run history.

```bash
nax routing calibrate
nax routing calibrate --apply          # Write the mapping into .nax/config.json
```

Flags: `-d, --dir <path>`, `--apply`, `--json`, `--min-samples <n>` (override the per-band sample floor).

---

### `nax detect`

Detect test-file patterns for the project and optionally persist them.

```bash
nax detect
nax detect --apply
```

Flags: `-d, --dir <path>`, `--apply` (write to `.nax/` configs), `--json`, `--package <dir>` (one package only), `--force` (with `--apply`, overwrite an explicit `testFilePatterns`).

---

### `nax config`

Display the effective merged configuration (global + project layers).

```bash
# Show merged config
nax config

# Show with field descriptions
nax config --explain

# Show only fields where project overrides global
nax config --diff

# Machine-readable JSON
nax config --json
```

**Profiles:**

```bash
nax config profile list            # Available profiles grouped by scope
nax config profile show <name>     # Resolved profile JSON (--unmask shows secrets)
nax config profile use <name>      # Set the active profile ('default' clears it)
nax config profile current         # Active profile name
nax config profile create <name>   # Create an empty profile
```

All `config` subcommands accept `-d, --dir <path>`.

**Migrate old selector spellings:**

```bash
nax config migrate                 # Dry run: show selectors it would rewrite
nax config migrate -d <dir>        # The same, for the project at <dir>
nax config migrate --write         # Rewrite the files in place
```

Rewrites the older `{ "agent": "…", "model": "<tier>" }` selector spelling to
the explicit `{ "agent": "…", "tier": "<tier>" }` shape (adding `"effort"` when
the old `model` carried an `[effort]` suffix) across the global `~/.nax/` files
(`config.json`, `config.local.json`, `profiles/*.json`), the same three under
the project's `.nax/`, every `.nax/mono/<package>/config.json`, and each such
package's `.nax/profiles/*.json`. Only selectors are printed, never other file
content. A selector whose `model` names a declared tier is rewritten; one
naming a model id is left alone and not reported. Other selectors are reported
as `skip` and left unchanged: a tier borrowed from the default agent, a tier
declared only by a `config.local.json`, a value holding `$`, a suffixed tier on
a profile target or fallback rung, or one holding `model` together with `tier`
or `effort`. So are two the command cannot settle from one file: a selector that
sets only `model` and inherits its agent from another file (write `tier` there
instead), and one under the retired `finish.autoFlow` (move it to `finish` first).

The command is a **dry run by default**: it writes nothing and prints the
`rewrite` and `skip` lines plus a summary. Pass `--write` to apply the rewrites;
each rewritten file is saved atomically and keeps its key order, final newline
(or lack of one) and permission mode.

Config load refuses the old spelling, so run this first when a config stops loading
after an upgrade: it reads the raw files and works on a config that does not load.

**Upgrade every nax that shares `~/.nax` before using `--write`:** versions before
v0.96.19 cannot read the `{ "agent": …, "tier": … }` spelling.

Exit codes: `0` when every file was handled, `1` when any file could not be
read, parsed or written (the error is printed on stderr and the other files are
still handled).

---

### `nax context`

Inspect context-engine artifacts.

```bash
nax context inspect US-003 [-f <feature>] [--json]   # Persisted context manifests for a story
nax context fragments inspect -f <feature>           # Fragments + dependent story IDs
nax context fragments prune -f <feature> [storyId]   # Remove fragments (one story, or all)
nax context effectiveness eval -l labels.json [--json]
```

---

### `nax spec lint [paths...]`

Check a spec's machine-extracted sections before `nax plan` spends on it.

```bash
nax spec lint -f my-feature
nax spec lint path/to/spec.md --strict
```

Flags: `-f, --feature <name>` (lint that feature's `spec.md`), `-d, --dir <path>`, `--strict` (fail on every error, not only those that block `nax plan`).

---

### `nax rules`

Manage the canonical rules store (`.nax/rules/`).

```bash
nax rules lint                           # Validate neutrality/frontmatter (root + package overlays)
nax rules export -a claude               # claude → .claude/rules/; codex|gemini|cursor → shim file
nax rules export -a claude --check       # Exit non-zero on drift
nax rules migrate [--force] [--dry-run]  # Legacy CLAUDE.md + .claude/rules/*.md → .nax/rules/
```

---

### `nax plugins list`

List installed plugins.

```bash
nax plugins list
```

---

### `nax completion <shell>`

Print the shell completion script for `bash` or `zsh`. Add the matching line to your shell's startup file, then open a new shell:

```bash
# ~/.zshrc
eval "$(nax completion zsh)"
# ~/.bashrc
eval "$(nax completion bash)"
```

---

### `nax trust`

Inspect and edit the per-folder trust store. nax runs repository-controlled
code — project plugins, context plugin providers, hooks, MCP servers and the
quality / test / setup commands — unsandboxed on this host, so a
folder must be trusted before a gated command will act on it. The store lives
at `<global config dir>/trust.json` (the global config dir is `~/.nax`, or
`$NAX_GLOBAL_CONFIG_DIR` when set), is machine-global rather than per project,
and holds one entry per trusted folder:

```json
{
  "version": 1,
  "folders": [
    { "path": "/home/me/src/api", "addedAt": "2026-09-30T00:00:00.000Z", "via": "cli" }
  ]
}
```

`via` records how the entry was granted: `cli` for `nax trust add`, `prompt`
for an answer given at the entry gate. Every `<path>` is stored absolute and
realpath-normalized (trailing separators removed, symlinked parents resolved),
and a relative argument on the command line resolves against the current
working directory.

**Trust is hierarchical.** An entry for `<dir>` covers `<dir>` and every folder
beneath it, so trusting a parent covers clones and worktrees you create under
it later — no re-granting per checkout. Trusting `/` or your home directory
would therefore cover everything you own; both are refused unless you pass
`--force`. The gate uses the same rule and the same store, and a gated command
in an untrusted project exits 2 with `run: nax trust add <root>`.

```bash
nax trust list
nax trust list --json

nax trust add                 # trust the current directory (prompts)
nax trust add /path/to/project
nax trust add "$PWD" --yes    # unattended: no prompt, no TTY needed
nax trust add / --force       # trust every folder on this machine

nax trust rm /path/to/project

nax trust check               # is the project containing the cwd trusted?
nax trust check /path/to/project --json
```

**Flags:**

| Flag | Command | Description |
|:-----|:--------|:------------|
| `--json` | `list`, `check` | Emit the result as a machine-readable JSON object |
| `--yes` | `add` | Skip the confirmation prompt (required when stdin is not a TTY) |
| `--force` | `add` | Allow a protected folder (`/` or your home directory) |

---

#### `nax trust list`

Print one line per stored entry, in store order. The entry covering the current
directory is marked with `* `; every other entry is indented by two spaces:

```
* /home/me/src/api  (via cli, added 2026-09-30T00:00:00.000Z)
  /home/me/src/web  (via prompt, added 2026-09-29T11:02:14.000Z)
```

With no entries and no file, it prints `No trusted folders (<store path>)` and
exits 0.

`--json` prints one object on stdout — the whole output, so it stays
parseable:

```json
{
  "path": "/home/me/.nax/trust.json",
  "folders": [
    { "path": "/home/me/src/api", "addedAt": "2026-09-30T00:00:00.000Z", "via": "cli" }
  ],
  "coveringCwd": "/home/me/src/api"
}
```

`coveringCwd` is the stored path that covers the current working directory, or
`null`. A store whose bytes cannot be parsed prints
`trust.json could not be parsed: <reason>` on stderr and exits 1 — an
unreadable store is never reported as an empty one.

---

#### `nax trust add [path]`

Trust `path` (default: the current directory) and everything beneath it.
Decisions are taken in this order, and the first one that applies wins:

1. **Protected folder.** `/` or your home directory is refused with
   `Refusing to trust <path>: it covers every project under it. Pass --force to
   trust it anyway.` on stderr, exit 1 — even when a stored entry already
   covers it, and even noninteractively. `--force` skips this step and nothing
   else.
2. **Already covered.** If an entry already covers `path`, nothing is written
   and `Already trusted: <path> is covered by <covering path>` goes to stdout,
   exit 0. No prompt and no TTY are needed for this case, so a CI job that adds
   a path on every run is a no-op after the first.
3. **No TTY, no `--yes`.** `Refusing to trust <path> without confirmation:
   stdin is not a TTY. Pass --yes.` on stderr, exit 1. `nax trust add` never
   relies on a prompt that cannot be answered.
4. **Declined prompt.** On a TTY without `--yes`, the command asks
   `Trust <path> and run its repository-controlled code on this host?`; a `No`
   answer prints `Not trusted.` on stdout and exits 1.
5. **Grant.** The entry is written with `via: "cli"`, `Trusted <path>` is
   printed on stdout and the exit code is 0.

Nothing is written on any path that exits 1. A store that cannot be parsed
reports `trust.json could not be parsed: <reason>` on stderr and exits 1
without touching the file.

---

#### `nax trust rm <path>`

Remove the entry whose path is exactly `<path>`; `Removed <path>` on stdout,
exit 0. Only an exact entry is removed — a descendant of a trusted folder is
not a way to revoke its parent:

```
No trust entry for /home/me/src/api/packages/lib
/home/me/src/api/packages/lib is still trusted through /home/me/src/api
```

Both lines go to stderr and the exit code is 1. Remove the parent explicitly
with `nax trust rm /home/me/src/api` if that is what you mean.

---

#### `nax trust check [path]`

Report whether the project root that `path` (default: the current directory)
belongs to is trusted. The root is the nearest ancestor holding a
`.nax/config.json` — so a subdirectory answers for the project it is in, not
for itself.

```
trusted: /home/me/src/api (covered by /home/me/src/api)
untrusted: /home/me/src/api
```

Exit code 0 when trusted, 1 when not. `--json` prints one object on stdout
instead:

```json
{
  "root": "/home/me/src/api",
  "trusted": true,
  "coveredBy": "/home/me/src/api"
}
```

`trusted` is a boolean, and `coveredBy` is the stored path that covers `root`
or `null` — the exit code still reports 0/1 on a trusted/untrusted root, so a
JSON consumer can read either. An unparseable store exits 1 with
`trust.json could not be parsed: <reason>` on stderr.

---

#### CI recipe

A fresh CI runner has no trust store, so every gated command would exit 2.
Grant trust once at the start of the job — `--yes` removes the prompt, and the
path is already trusted on a warmed cache, which is a no-op exit 0:

```bash
nax trust add "$PWD" --yes
```
