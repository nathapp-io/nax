# Releasing nax

The four published packages share one version and release together:
`@nathapp/nax-ai`, `@nathapp/nax-agent`, `@nathapp/nax-agent-acp` and `@nathapp/nax`.
One PR bumps them all and one `vX.Y.Z` tag stages them all on npm, where a
maintainer approves them. Releases are
maintainer-initiated only, and every tag push needs its own approval.

## Prepare

On clean, up-to-date main, from the repo root:

```sh
bun run release --dry-run patch
bun run release patch
```

The command accepts `patch`, `minor`, `major`, `canary`, `promote`, or an explicit
`X.Y.Z` / `X.Y.Z-canary.N` above the current version. It sets every package's
version, pins `@nathapp/nax-ai` to it in nax and nax-agent, dates the
`## [Unreleased]` notes in the nax-agent and nax-agent-acp changelogs (a package
with no notes gets a "No changes" entry), refreshes `bun.lock`, and opens a PR from
`release/vX.Y.Z`. It never tags.

`check:lockstep` (part of nax's `check:all`) fails any commit whose packages
disagree on the version, or whose nax-ai pins differ from it. Never bump one
package alone.

## Publish

After the PR merges, on clean main:

```sh
bun run release --dry-run tag
bun run release tag
```

The command then reads `origin` once: it refuses when `origin` already holds
`vX.Y.Z`, and it refuses unless `origin/main` is the commit it is about to tag, so
a local commit that was never pushed cannot be released. It re-reads `main` once
the push is confirmed and refuses if it moved meanwhile, and it creates and
delivers the tag at exactly the confirmed commit. If the tag push itself
fails, rerunning `bun run release tag` on the same clean `main` pushes the
existing local tag instead of refusing it.

`.github/workflows/release.yml` then runs:

1. `resolve`: validates the tag and runs `check-lockstep.ts --expect=<version>`.
2. One job per package, in dependency order: nax-ai, nax-agent, nax-agent-acp, nax.
   Each runs the package's gates and stages the package with provenance
   (`npm stage publish`). A version already on npm is skipped. A stage that waits
   for approval is not on npm, and the same version cannot be staged twice: after a
   failure re-run only the failed jobs, or approve or reject the pending stages
   before dispatching the workflow with the tag.
3. `github-release`: one GitHub Release for the tag. Its body is the nax-agent and
   nax-agent-acp changelog sections followed by generated notes. Stable releases
   notify Telegram.

Stable versions publish under `latest` and `-canary.N` versions under `canary`.

## Approve the npm stages

CI's OIDC token can stage but never approve. Once the four package jobs are green, a
maintainer logged in to npm with 2FA approves the stages, dependencies first:

```sh
npm stage list @nathapp/nax-ai          # then nax-agent, nax-agent-acp, nax
npm stage view <stage-id>               # optional: version, tag, provenance
npm stage approve <stage-id>            # once per package
```

The order matters: nax and nax-agent pin the exact nax-ai version, and nax-agent-acp
names the nax-agent one, so an install fails while a dependency is not approved yet. npm
can take some minutes to show an approved version. The GitHub Release and the Telegram
message do not wait for the approval, so approve soon after the run.

To drop a bad release, `npm stage reject <stage-id>` for each package: nothing of it was
published.

## Trusted publishing

Every package publishes through npm trusted publishing (OIDC), with no token. Each
package's npm settings must list this trusted publisher, allowed to stage only (no
direct publish):

| Field | Value |
|---|---|
| Organization | `nathapp-io` |
| Repository | `nax` |
| Workflow filename | `release.yml` |
| Environment | `npm` |

## History

Before 0.84.0 each package had its own version, release script and tag prefix
(`nax-ai-v*`, `nax-agent-v*`, `nax-agent-acp-v*`, and `v*` for nax). Those tags
cannot be re-dispatched: the workflow only accepts lockstep tags. nax-agent's 0.1.0
and nax-agent-acp's 0.3.0 first publishes were manual. Their records are in git
history of `packages/nax-agent/RELEASING.md` and `packages/nax-agent-acp/RELEASING.md`.
