# nax Roadmap

> **Authoritative source** for planned work and the shipped history summary.
> Release notes: git tags (`git tag`) and [`packages/nax/CHANGELOG.md`](../packages/nax/CHANGELOG.md) (the changelog is current only to 0.51.2; newer releases are described by their tags and merged PRs).
> Design records: [`docs/adr/`](adr/) and [`docs/specs/`](specs/).

---

## Current status (2026-12-08)

- **Released:** v0.96.2 (stable, 2026-12-08). `@nathapp/nax-ai`, `@nathapp/nax-agent`, `@nathapp/nax-agent-acp` and `@nathapp/nax` share one version and release together.
- **Execution mode:** workflow is the only mode ([guide](guides/workflow-mode.md), [ADR-034](adr/ADR-034-workflow-execution-mode.md)). Pipeline mode was removed in v0.91.8; `execution.mode: "pipeline"` fails the config load with `CONFIG_PIPELINE_MODE_REMOVED`.
- **Interactive agent:** `nax chat` is a terminal coding agent over the native session that can also start and follow `nax plan`, `nax run` and `nax bot` jobs ([guide](guides/chat.md)).
- **Stable is not yet 1.0.0.** The packages are versioned in lockstep and will move to 1.0.0 together.

---

## Shipped

### Recent milestones

| Release | Date | Theme |
|:--------|:-----|:------|
| v0.96.x | 2026-12-05 to 12-08 | MCP: SDK v2, SSE transport, resource tools, `@server:uri` mentions, prompts as `/server:prompt` commands, OAuth sign-in (`nax mcp login`). Todo tool. `chat.compaction` as an override over `execution.compaction`. `workflow.prBase` / `nax run --pr-base`. Chat transcript and picker polish |
| v0.95.x | 2026-12-01 to 12-04 | Public `@nathapp/nax-agent/web` and `@nathapp/nax-agent/mcp` entries for embedding hosts. Per-machine `config.local.json` layers. Classifier model settings. Memory compaction replies bounded |
| v0.94.x | 2026-11-27 to 11-30 | Chat web search and fetch, choice asks, tool result cards. Memory compaction. Headless-only `nax run`. Sandbox placeholders. Run-integrity and session-memory fixes from a whole-repo review |
| v0.93.0 | 2026-11-24 | Fixes from a whole-repo review: workflow verification, chat, ACP sessions |
| v0.92.x | 2026-11-11 to 11-23 | Background subagents and live shell output in chat. Model aliases. Bot convergence, finding origin and reviewed-head tracking. Branch review of the whole diff. Shell completion (`nax completion`) |
| v0.91.x | 2026-10-20 to 11-10 | `nax chat`: skills and plugin loader, MCP servers, subagents, image attachments, `@` file mentions. Memory store with a koda provider. `nax agents run`. Agent hooks. Pipeline mode removed (v0.91.8) |
| v0.90.x | 2026-10-17 to 10-19 | Lazy rules delivery. ACP shell sandbox, read-only ACP reviewers for Codex, Cursor, Gemini, OpenCode and Pi. Story-router hook |
| v0.89.0 | 2026-10-17 | `nax workflow status`, `record` and `promote`. `nax gates run`. Re-login recovery for provider auth |
| v0.88.0 | 2026-10-16 | Workflow mode is the default; pipeline mode deprecated. Configurable branch-fix rounds and a final-gate repair pass. Sandboxed Bash for reviewers and ACP Claude implementers. Workflow publish integrity and pre-release hardening. CI time cut |
| v0.87.1 | 2026-10-12 | Config reads gated on a secret scan (writes stay refused). Native session transcripts archived on close. ACP MCP tool delivery |
| v0.87.0 | 2026-10-11 | Finish rebuilt as a branch review that always opens a PR, with no escalation and honest stop reporting |
| v0.86.0 | 2026-10-10 | Advisor rules on judgment calls instead of stopping the run (A1) |
| v0.85.x | 2026-10-09 to 10-10 | Shared MCP connection layer in `@nathapp/nax-agent/mcp`. Compacted conversational sessions by default. Zed walkthrough for the ACP server |
| v0.84.0 | 2026-10-09 | `nax-agent` ACP server: session persistence, settings switch, login and terminal auth methods. Lockstep versioning starts |
| v0.83.6 | 2026-10-08 | ACP SDK transport replaces the acpx transport for `nax run` |
| v0.83.x | 2026-09-30 to 10-08 | ACP SDK adapter behind `agent.acp.transport`. First published `@nathapp/nax-agent` (2026-10-03) and `@nathapp/nax-agent-acp` (2026-10-06) packages |

### Earlier milestones

Releases from v0.52 to v0.80 are recorded in git tags and in the merged PRs for those tags; the milestones below are the ones still referenced by the current docs.

| Release | Date | Theme |
|:--------|:-----|:------|
| v0.51.x | 2026-03-21 to 03-22 | Last release covered by the CHANGELOG |
| v0.49.0 | 2026-03-18 | Per-package config override for monorepos (`.nax/mono/<pkg>/config.json`) |
| v0.47.0 | 2026-03-17 | Monorepo workdir support: per-story working directory, per-package context |
| v0.44.0 | 2026-03-16 | ACP session lifecycle |
| v0.40.0 | 2026-03-12 | Acceptance test pipeline |
| v0.39.0 | 2026-03-12 | Init enhancement (auto-detect, context generation) |
| v0.36.0 | 2026-03-10 | Multi-agent adapters |
| v0.35.0 | 2026-03-09 | Agent abstraction layer |
| v0.34.0 | 2026-03-09 | Run lifecycle hooks and smart regression |
| v0.33.0 | 2026-03-09 | Story decomposer (`nax plan --decompose`) |
| v0.25.0 | 2026-03-07 | Trigger completion (interaction triggers) |
| v0.24.0 | 2026-03-07 | Central run registry |
| v0.23.0 | 2026-03-07 | Status file consolidation |
| v0.22.1 | 2026-03-07 | Pipeline re-architecture |
| v0.20.0 | 2026-03-06 | Verification architecture v2 |
| v0.18.0 | 2026-03-03 | Orchestration quality |
| v0.17.0 | 2026-03-02 | Config management |

### Items from the earlier backlog that have shipped

- **Scoped permissions** — `execution.permissions` per-stage `allow` / `deny` / `ask` rules and the `scoped` permission profile. See [Permissions](guides/permissions.md).
- **Pipeline removal** — pipeline mode, its stages and its commands (`nax accept`, `nax prompts`) were removed in v0.91.8. Workflow mode is the only execution mode.
- **Cost view across features and agents** — `nax cost --by feature,model` (also `stage`, `role`, `project`, `run`, `story`) groups the per-call cost ledger. See [Cost ledger](guides/cost-ledger.md).
- **CI speed** — nax CI job time was cut (#2560, in v0.88.0): duplicate suite runs dropped and tests confined for parallel execution.

---

## Planned

- **Plan mode in `nax chat`** — a read-only planning mode that proposes a plan for approval before any edit (the todo tool shipped in v0.96.0).
- **Rewind and session fork in `nax chat`** — return to an earlier point of a session, or branch a new session from it.
- **Claude Code hooks** — Claude Code plugin hooks are listed in chat but not executed; nax runs its own `.nax/hooks.json`.
- **OS sandbox on Ubuntu 26.04** — blocked upstream by the AppArmor bwrap profile ([#2866](https://github.com/nathapp-io/nax/issues/2866)); CI is pinned to Ubuntu 24.04.
- **Auto-decompose oversized stories** — `nax plan --decompose <storyId>` is manual today. Offer or perform decomposition automatically when the precheck story-size gate triggers.
- **Fire plugin hooks on plan failure** — load plugins before the plan phase and emit `onRunEnd` with a failure status when `nax run --plan` fails.
- **`nax diagnose --ai`** — an LLM-assisted diagnostics command. No CLI command exists yet.
- **VitePress documentation site** — full CLI reference hosted as a standalone docs site. The docs are Markdown in `docs/` only.

---

## Versioning

- All four published packages share one version (lockstep). Never bump one package alone.
- From the repo root: `bun run release <patch|minor|major|canary|promote|X.Y.Z>` opens one release PR that bumps them all. `bun run release tag` pushes `vX.Y.Z`, and `release.yml` publishes in order: nax-ai, nax-agent, nax-agent-acp, nax.
- Canary: `vX.Y.Z-canary.N`, published under the `canary` npm tag. Stable: published under `latest`.
- Releases are maintainer-initiated. See [`RELEASING.md`](../RELEASING.md).
