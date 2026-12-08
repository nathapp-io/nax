# SPEC: MCP prompt and resource-mention rules in @nathapp/nax-agent

## Summary

Move the host-neutral rules behind nax chat's `/server:prompt` commands and `@server:uri` resource mentions from
`packages/nax` into `@nathapp/nax-agent`, exported from the `./mcp` entry, so any embedding host can offer the same
prompts and mentions with the same behaviour. nax chat keeps every public name it has today; its files become thin
wrappers over the moved code, and its existing tests stay unedited as the proof that nothing changed. The moved
pieces are: the prompt argument grammar and usage line, prompt rendering and the `<mcp-prompt>` envelope, the
safe-name check, `@` token finding, the `<nax-mentions>` envelope, the resource-mention grammar and records, the
gate that decides which attached servers may offer prompts and resources, prompt preparation, and a mention
expander that resolves resource tokens and hands every other token to a caller-supplied hook.

## Motivation

nax 2b-i/2b-ii (#3137, #3138) built resource mentions and MCP prompts into nax chat, but the rules live in
`packages/nax` (`src/chat/`, `src/tui/chat/`), which is not a library. An embedding host that runs nax-agent
sessions (a fleet runner that hosts chat threads for a web composer) needs exactly these rules: parse a typed
`/server:prompt a.ts "be strict"`, fetch and flatten the prompt, frame it in the envelope nax's transcript reads,
and expand `@server:uri` against its own pool. Re-implementing them in a host would mean two copies of the same
grammar, limits and refusal wording that drift apart. The web-tools move (`./web`, #3102) set the precedent:
host-neutral code moves down into nax-agent's public surface and nax keeps working through it.

## Design

### Placement

New modules in `packages/nax-agent/src/mcp/`, exported from `packages/nax-agent/src/mcp/index.ts` (the public
`@nathapp/nax-agent/mcp` entry). Their code is the existing nax code moved, with identifiers kept unless this spec
renames them; behaviour is unchanged.

| New nax-agent module | Moved from (packages/nax) | Public names |
|---|---|---|
| `src/mcp/prompt-args.ts` | `src/tui/chat/mcp-prompt-args.ts` | `parsePromptArgs`, `promptUsage`, type `ParsedPromptArgs` |
| `src/mcp/prompt-message.ts` | `src/chat/mcp-prompt-message.ts` | `renderMcpPrompt`, `hasPromptContent`, `buildMcpPromptMessage`, `parseMcpPromptMessage`, `isPromptNameSafe`, types `RenderMcpPromptOptions`, `RenderedMcpPrompt`, `McpPromptEnvelope` |
| `src/mcp/mention-types.ts` | `src/chat/mentions/types.ts` (resource-relevant part) | types `MentionStatus`, `MentionRecord`, `MentionToken`, `ParsedMentionMessage`, `ExpandedMentions`; constants `MENTION_FILE_MAX_CHARS`, `MENTION_TOTAL_MAX_CHARS`, `MENTION_REFUSAL_PREFIX`, `MENTION_TRAILING_PUNCTUATION` |
| `src/mcp/mention-tokens.ts` | `src/chat/mentions/mention-tokens.ts` | `findMentionTokens`, `formatMentionToken` |
| `src/mcp/mention-envelope.ts` | `src/chat/mentions/mention-envelope.ts` | `formatMentionMessage`, `parseMentionMessage` |
| `src/mcp/mention-resources.ts` | `src/chat/mentions/mention-resources.ts` | `resourceMentionOf`, `resourceRecord`, `resourceRefusal`, `lineCount`, type `ResourceMention` |
| `src/mcp/chat-access.ts` | `src/chat/chat-mcp.ts` (`createChatResources`, `createChatPrompts`, `offersBuiltinResource`, `offersOwnTool`) | `createMcpResourceAccess`, `createMcpPromptAccess`, types `McpResourceAccess`, `McpPromptAccess`, `McpAccessInput` |
| `src/mcp/prompt-prepare.ts` | `src/tui/chat/mcp-prompt-send.ts` | `prepareMcpPrompt`, types `McpPromptPrepareInput`, `McpPromptPrepared` |
| `src/mcp/mention-expand.ts` | `src/chat/mentions/mention-expand.ts` (token loop, resource branch, total cap) | `expandMcpMentions`, types `McpMentionExpandOptions`, `MentionTokenHook`, `MentionExpandBudget` |

Stays in nax (host-specific): file mentions (`locate`, boundary, git-ignore, folder listing, file reads, images from
files, `_mentionExpandDeps`), `MENTION_READ_MAX_BYTES`, `MENTION_BINARY_PROBE_BYTES`,
`MENTION_FILE_INDEX_MAX_AGE_MS`, the file-row types, the `@` picker index (`mention-resource-index.ts`,
`mention-files.ts`), the slash menu and prompt index, transcript rows, and `createChatMcp` itself.

### Access objects (US-004)

`McpAccessInput`:

```ts
export interface McpAccessInput {
  /** The attached server ids, in the host's row order. */
  readonly ids: readonly string[];
  /** Each attached server's call timeout; a server id absent here is not attached. */
  readonly servers: Readonly<Record<string, { readonly timeoutMs: number }>>;
  /** The session's tool providers; the gate asks the provider whose `id` is the server id. */
  readonly providers: readonly ToolProvider[];
  readonly pool: McpPool;
}
```

`McpResourceAccess` has exactly the members of today's `ChatMcpResources` (`ids`, `entries`, `read`) and
`McpPromptAccess` exactly those of `ChatMcpPrompts` (`ids`, `entries`, `get`), with the same contracts: resources
are offered when the server's provider offers the built-in tool (`builtin: true`) of that name right now; prompts
when the provider offers at least one tool whose `builtin` is not `true` right now; every failure is absence or the
same refusal text as today (`MCP server "<id>" offers no mentionable resources`, `MCP server "<id>" offers no
prompts to this chat`); prompt `entries` and `get` never reject (the pool accessor is read inside the guard). The resource side keeps
today's exact behaviour, which is looser: it reads `pool.resourceEntries` / `pool.readResource` outside any guard,
`entries` swallows a rejecting listing into `undefined`, and `read` passes a rejecting pool read through to its
caller (the expander turns it into a `refused` record). The gate reads whatever providers the host passes, so a
host that wraps providers (filters tools for a read-only session) gets its filtered view.

### Prompt preparation (US-005)

`prepareMcpPrompt(input: McpPromptPrepareInput): Promise<McpPromptPrepared>` is `prepareMcpPromptSend` moved. Same
order (fresh listing, listed + safe name, argument parse → usage notice, `get`, render under
`MENTION_TOTAL_MAX_CHARS`, envelope), same notices, never rejects.

```ts
export interface McpPromptPrepareInput {
  /** The server the command names, before the first `:`. */
  readonly serverId: string;
  /** The prompt the command names, after the first `:`. */
  readonly prompt: string;
  /** The typed argument line, exactly as typed. */
  readonly rest: string;
  readonly prompts: McpPromptAccess;
  /** The session's workdir, which every prompt call is made against. */
  readonly cwd: string;
  /** The model a refused image's note names. */
  readonly model: string;
  /** Whether the model reads images; a rejection counts as `false`. Asked only when an image part exists. */
  readonly acceptsImages: () => Promise<boolean>;
}
export type McpPromptPrepared =
  | { readonly message: string; readonly images: readonly ImageAttachment[] }
  | { readonly notice: string };
```

### Mention expander (US-006)

```ts
export interface MentionExpandBudget {
  /** Applies the message total cap: the record itself when it fits (and charges it), else a path-only record. */
  capTotal(record: MentionRecord): MentionRecord;
  /** Appends an image the record attached; images keep typed order. */
  addImage(image: ImageAttachment): void;
}
/** Resolves a token that is not a resource mention; undefined leaves it plain text. */
export type MentionTokenHook = (token: MentionToken, budget: MentionExpandBudget) => Promise<MentionRecord | undefined>;
export interface McpMentionExpandOptions {
  readonly workdir: string;
  /** Absent: no token is a resource mention. */
  readonly resources?: McpResourceAccess;
  /** Absent: a non-resource token stays plain text. */
  readonly other?: MentionTokenHook;
}
export function expandMcpMentions(text: string, options: McpMentionExpandOptions): Promise<ExpandedMentions>;
```

Per token in typed order: the resource branch runs first and wins a tie (today's rule); a resource token is
deduplicated by `<server>:<uri>`, read with `maxBytes` `MENTION_FILE_MAX_CHARS`, retried verbatim only when the
stripped read failed and characters were stripped, and its non-refused record goes through the total cap; any
other token goes to `other`. One budget is shared by both branches, so the total cap counts resource and hook
records together. A record over the cap becomes `{ status: "path-only", note: "path only: message too large",
body: "" }` (today's text). A hook that rejects yields a `refused` record for the token's path with note
`not attached: <message>`, and the remaining tokens are still processed; a resource read that rejects yields a
`refused` record the same way; the expander never rejects. The result is today's: `message` =
`formatMentionMessage(text, records)`, `records`, and `images` only when at least one was added.

nax's `expandChatMentions(text, where)` becomes `expandMcpMentions(text, { workdir: where.cwd, resources:
where.resources, other: <nax's file branch> })`, where the file branch keeps `locate`, the realpath dedup, the repo
boundary, the git-ignore check and `contentRecord` (with its own catch, which records `located.path`), and charges
and adds images through the budget.

### Imports inside nax-agent

The moved code imports nothing from packages/nax. Its imports become nax-agent-internal: `ImageAttachment` from
`#src/cost/standard-types`; `validateImageAttachments`, `MAX_IMAGES_PER_MESSAGE`, `MAX_REQUEST_IMAGE_BASE64_CHARS`
from `#src/session/image-input`; `errorMessage` from `#src/infra/errors`; the MCP types and the moved modules
from `#src/mcp/*`; `ToolProvider` from `#src/tools/provider-types`; `McpPool` from `#src/mcp/pool` (both already
imported by `src/mcp/provider.ts`). The `./mcp` entry thereby reaches `#src/session/image-input`, which
`test/unit/mcp/entry-isolation.test.ts` allows (it only forbids the root entry reaching `mcp/`). `Buffer` is
already used in `src/mcp/pool-resources.ts`. No new import cycle: none of the reached modules imports `src/mcp/`.

### Integration

Read (unchanged): `McpPool` (`promptEntries`, `getPrompt` from `pool-prompts.ts`; `resourceEntries`,
`readResource` from `pool-resources.ts`), `ToolProvider`/`ProviderTool.builtin`, `ImageAttachment`,
`validateImageAttachments`, `McpServerCallResult`, `McpPromptResult`, `McpPromptInfo`, `McpPromptArgument`,
`McpPromptAnswer`, `McpResourceList`, `errorMessage`.

Changed. The baselines locate the code only; the targets are the interface to implement.
- `packages/nax-agent/src/mcp/index.ts` — Baseline: exports connection, config, lock, pool and provider names.
  Target: also exports every public name in the Placement table.
- `packages/nax/src/chat/chat-mcp.ts` — Baseline: defines `ChatMcpResources`, `ChatMcpPrompts`,
  `createChatResources`, `createChatPrompts`. Target: `ChatMcpResources` is a type alias of `McpResourceAccess`,
  `ChatMcpPrompts` of `McpPromptAccess`; `createChatMcp` builds `state.resources` with `createMcpResourceAccess` and
  `state.prompts` with `createMcpPromptAccess`, passing `ids`, `attached` as `servers`, `providers` and `pool`.
- `packages/nax/src/chat/mcp-prompt-message.ts` — Target: re-exports the US-002 names from the nax-agent mcp entry.
- `packages/nax/src/tui/chat/mcp-prompt-args.ts` — Target: re-exports `parsePromptArgs`, `promptUsage`,
  `ParsedPromptArgs`.
- `packages/nax/src/tui/chat/mcp-prompt-send.ts` — Target: `prepareMcpPromptSend` is `prepareMcpPrompt`;
  `McpPromptSendInput`/`McpPromptSendResult` alias `McpPromptPrepareInput`/`McpPromptPrepared`.
- `packages/nax/src/chat/mentions/types.ts`, `mention-tokens.ts`, `mention-envelope.ts`, `mention-resources.ts` —
  Target: the moved names are re-exported from the nax-agent mcp entry; nax-only constants and types stay here.
- `packages/nax/src/chat/mentions/mention-expand.ts` — Target: `expandChatMentions` delegates to
  `expandMcpMentions` with nax's file branch as the `other` hook; `MentionWhere` and `_mentionExpandDeps` unchanged.

### Failure Handling

| Case | Behaviour |
|---|---|
| Provider for a server id missing, or its `tools()` rejects | Not offered: `entries` → `undefined`; resource `read` / prompt `get` → the refusal text, no request |
| Prompt side: pool lacks `promptEntries`/`getPrompt`, or the accessor throws | Same as not offered |
| Prompt side: pool `getPrompt` rejects | Access `get` resolves the refusal `MCP server "<id>" offers no prompts to this chat` |
| Resource side: pool listing rejects | `entries` → `undefined` |
| Resource side: pool `readResource` rejects | `read` rejects (today's behaviour); the expander records `refused` with `not attached: <message>` |
| A host-supplied access whose `entries` or `get` rejects | `prepareMcpPrompt` resolves the notice `prompt /<server>:<name> not sent: <first line of the message>` |
| The `other` hook rejects during expansion | `refused` record for that token's path; expansion continues |

## Out of Scope

- File mentions (`@path`) in nax-agent: locating, repo boundary, git-ignore, folder listing, file reads and images from files stay in packages/nax.
- nax's `@` picker index (`createMentionResourceIndex`, `createMentionFileIndex`), the `/` menu prompt index, transcript rows and `createChatMcp` stay in packages/nax.
- Renaming or removing any public name nax chat exports from `@/chat` or `src/tui/chat/*`; every existing nax export keeps its name and meaning.
- Any behaviour change in nax chat or in the moved code: grammar, limits, refusal and notice wording, envelope bytes, gate rules and the resource side's unguarded accessor reads are moved as they are.
- Editing any existing test under packages/nax/test; they must pass unedited. Existing tests under packages/nax-agent/test may change only where a story's Modifies names them.
- Any change outside packages/nax-agent and packages/nax (the ACP package, koda, the website).
- Releasing or versioning packages; the changelog entry goes under Unreleased only.
- Resource templates in mentions, and MCP prompts or mentions inside a steer.
- New nax-agent tests for the image-limit refusal chain, the 200-character refusal-reason cut and the tokenizer's tab and newline handling: these moved behaviours stay pinned by the unedited packages/nax tests that now run through the re-exports.

## Stories

1. **US-001: prompt argument grammar in nax-agent** — `Workdir: packages/nax-agent` — No dependencies.
   `prompt-args.ts` moved in, exported from `./mcp`.
2. **US-002: prompt rendering and envelope in nax-agent** — `Workdir: packages/nax-agent` — No dependencies.
   `prompt-message.ts` moved in (render, content check, envelope, safe name), exported from `./mcp`.
3. **US-003: mention text rules in nax-agent** — `Workdir: packages/nax-agent` — No dependencies.
   `mention-types.ts`, `mention-tokens.ts`, `mention-envelope.ts`, `mention-resources.ts` moved in, exported from `./mcp`.
4. **US-004: prompt and resource access in nax-agent** — `Workdir: packages/nax-agent` — No dependencies.
   `chat-access.ts`: `createMcpResourceAccess`, `createMcpPromptAccess`, exported from `./mcp`.
5. **US-005: prompt preparation in nax-agent** — `Workdir: packages/nax-agent` — Depends on US-001, US-002, US-003, US-004.
   `prompt-prepare.ts`: `prepareMcpPrompt`, exported from `./mcp`.
6. **US-006: mention expander in nax-agent** — `Workdir: packages/nax-agent` — Depends on US-003, US-004.
   `mention-expand.ts`: `expandMcpMentions` with the `other` hook and the shared budget, exported from `./mcp`.
7. **US-007: nax chat on the nax-agent rules** — `Workdir: packages/nax` — Depends on US-001, US-002, US-003, US-004, US-005, US-006.
   The moved nax files become re-exports or delegates; `createChatMcp` and `expandChatMentions` use the nax-agent code.
8. **US-008: docs and changelog** — `Workdir: packages/nax-agent` — Depends on US-004, US-005, US-006.
   README section and CHANGELOG Unreleased entry.

Eight stories, one capability (the moved rules, used by nax chat): the split follows modules, packages and the AC
gate, not independent features.

Paths below are repo-rooted.

### Context Files

**US-001**
- `packages/nax/src/tui/chat/mcp-prompt-args.ts` — the code to move
- `packages/nax/test/unit/tui/chat/mcp-prompt-args.test.ts` — the behaviour the moved parser keeps
- `packages/nax-agent/src/mcp/index.ts` — the entry to export from
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact export list

**US-002**
- `packages/nax/src/chat/mcp-prompt-message.ts` — the code to move
- `packages/nax/test/unit/chat/mcp-prompt-message.test.ts` — the behaviour the moved renderer and envelope keep
- `packages/nax-agent/src/session/image-input.ts` — image limits and validation
- `packages/nax-agent/src/mcp/index.ts` — the entry to export from

**US-003**
- `packages/nax/src/chat/mentions/types.ts` — the vocabulary to split
- `packages/nax/src/chat/mentions/mention-tokens.ts` — the code to move
- `packages/nax/src/chat/mentions/mention-envelope.ts` — the code to move
- `packages/nax/src/chat/mentions/mention-resources.ts` — the code to move
- `packages/nax-agent/src/mcp/index.ts` — the entry to export from

**US-004**
- `packages/nax/src/chat/chat-mcp.ts` — `createChatResources`, `createChatPrompts`, `offersBuiltinResource`, `offersOwnTool`
- `packages/nax-agent/src/mcp/pool-prompts.ts` — `promptEntries`, `getPrompt`
- `packages/nax-agent/src/mcp/pool-resources.ts` — `resourceEntries`, `readResource`
- `packages/nax/test/unit/chat/chat-mcp-prompts.test.ts` — gate behaviour to keep

**US-005**
- `packages/nax/src/tui/chat/mcp-prompt-send.ts` — `prepareMcpPromptSend`
- `packages/nax/test/unit/tui/chat/mcp-prompt-send.test.ts` — preparation behaviour to keep

**US-006**
- `packages/nax/src/chat/mentions/mention-expand.ts` — token loop, `expandResource`, `cappedRecord`, `applyTotalCap`
- `packages/nax/test/unit/chat/mentions/mention-expand-resources.test.ts` — resource mention behaviour to keep

**US-007**
- `packages/nax/src/chat/index.ts` — the `@/chat` exports that must keep their names
- `packages/nax/src/chat/mentions/index.ts` — the mentions barrel
- `packages/nax/test/unit/chat/mentions/mention-expand-limits.test.ts` — cap behaviour that must stay green
- `packages/nax/test/ui/chat/chat-app-mcp-prompts.test.tsx` — screen behaviour that must stay green

**US-008**
- `packages/nax-agent/README.md` — the MCP section to extend
- `packages/nax-agent/CHANGELOG.md` — the Unreleased section

### Creates

**US-001**
- `packages/nax-agent/src/mcp/prompt-args.ts`
- `packages/nax-agent/test/unit/mcp/prompt-args.test.ts`

**US-002**
- `packages/nax-agent/src/mcp/prompt-message.ts`
- `packages/nax-agent/test/unit/mcp/prompt-message.test.ts`

**US-003**
- `packages/nax-agent/src/mcp/mention-types.ts`
- `packages/nax-agent/src/mcp/mention-tokens.ts`
- `packages/nax-agent/src/mcp/mention-envelope.ts`
- `packages/nax-agent/src/mcp/mention-resources.ts`
- `packages/nax-agent/test/unit/mcp/mention-tokens.test.ts`
- `packages/nax-agent/test/unit/mcp/mention-envelope.test.ts`
- `packages/nax-agent/test/unit/mcp/mention-resources.test.ts`

**US-004**
- `packages/nax-agent/src/mcp/chat-access.ts`
- `packages/nax-agent/test/unit/mcp/chat-access.test.ts`

**US-005**
- `packages/nax-agent/src/mcp/prompt-prepare.ts`
- `packages/nax-agent/test/unit/mcp/prompt-prepare.test.ts`

**US-006**
- `packages/nax-agent/src/mcp/mention-expand.ts`
- `packages/nax-agent/test/unit/mcp/mention-expand.test.ts`

**US-007**
- `packages/nax/test/unit/chat/chat-mcp-delegation.test.ts`

**US-008**

None.

### Modifies

**US-001**
- `packages/nax-agent/src/mcp/index.ts` — exports `parsePromptArgs`, `promptUsage` and type `ParsedPromptArgs`; existing exports unchanged.
- `packages/nax-agent/api/nax-agent.api.txt` — regenerated by `bun run api:update` for the new exports.
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact runtime-name list gains `parsePromptArgs` and `promptUsage`; the test title may name prompts; the no-underscore assertion stays.

**US-002**
- `packages/nax-agent/src/mcp/index.ts` — exports the US-002 names; existing exports unchanged.
- `packages/nax-agent/api/nax-agent.api.txt` — regenerated by `bun run api:update` for the new exports.
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact runtime-name list gains `renderMcpPrompt`, `hasPromptContent`, `buildMcpPromptMessage`, `parseMcpPromptMessage` and `isPromptNameSafe`; the no-underscore assertion stays.

**US-003**
- `packages/nax-agent/src/mcp/index.ts` — exports the US-003 names; existing exports unchanged.
- `packages/nax-agent/api/nax-agent.api.txt` — regenerated by `bun run api:update` for the new exports.
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact runtime-name list gains `findMentionTokens`, `formatMentionToken`, `formatMentionMessage`, `parseMentionMessage`, `resourceMentionOf`, `resourceRecord`, `resourceRefusal`, `lineCount`, `MENTION_FILE_MAX_CHARS`, `MENTION_TOTAL_MAX_CHARS`, `MENTION_REFUSAL_PREFIX` and `MENTION_TRAILING_PUNCTUATION`; the no-underscore assertion stays.

**US-004**
- `packages/nax-agent/src/mcp/index.ts` — exports `createMcpResourceAccess`, `createMcpPromptAccess` and their types; existing exports unchanged.
- `packages/nax-agent/api/nax-agent.api.txt` — regenerated by `bun run api:update` for the new exports.
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact runtime-name list gains `createMcpResourceAccess` and `createMcpPromptAccess`; the no-underscore assertion stays.

**US-005**
- `packages/nax-agent/src/mcp/index.ts` — exports `prepareMcpPrompt` and its types; existing exports unchanged.
- `packages/nax-agent/api/nax-agent.api.txt` — regenerated by `bun run api:update` for the new exports.
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact runtime-name list gains `prepareMcpPrompt`; the no-underscore assertion stays.

**US-006**
- `packages/nax-agent/src/mcp/index.ts` — exports `expandMcpMentions` and its types; existing exports unchanged.
- `packages/nax-agent/api/nax-agent.api.txt` — regenerated by `bun run api:update` for the new exports.
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact runtime-name list gains `expandMcpMentions`; the no-underscore assertion stays.

**US-007**
- `packages/nax/src/chat/chat-mcp.ts` — `ChatMcpResources`/`ChatMcpPrompts` become aliases of the nax-agent types and `createChatMcp` builds both handles with `createMcpResourceAccess`/`createMcpPromptAccess`; the local factories are deleted.
- `packages/nax/src/chat/mcp-prompt-message.ts` — the body is replaced by re-exports from the nax-agent mcp entry.
- `packages/nax/src/tui/chat/mcp-prompt-args.ts` — the body is replaced by re-exports from the nax-agent mcp entry.
- `packages/nax/src/tui/chat/mcp-prompt-send.ts` — the body is replaced by `prepareMcpPrompt` re-exported as `prepareMcpPromptSend` and the type aliases.
- `packages/nax/src/chat/mentions/types.ts` — moved types and constants are re-exported from the nax-agent mcp entry; nax-only constants and file-row types stay defined here.
- `packages/nax/src/chat/mentions/mention-tokens.ts` — the body is replaced by re-exports from the nax-agent mcp entry.
- `packages/nax/src/chat/mentions/mention-envelope.ts` — the body is replaced by re-exports from the nax-agent mcp entry.
- `packages/nax/src/chat/mentions/mention-resources.ts` — the body is replaced by re-exports from the nax-agent mcp entry.
- `packages/nax/src/chat/mentions/mention-expand.ts` — `expandChatMentions` delegates to `expandMcpMentions` with the file branch as the hook; the token loop, resource branch and total cap are deleted here.

**US-008**
- `packages/nax-agent/README.md` — adds a section on prompts and resource mentions for hosts.
- `packages/nax-agent/CHANGELOG.md` — adds the Unreleased entry.

### Seams

- US-005 consumes US-001's `parsePromptArgs`/`promptUsage`, US-002's `renderMcpPrompt`/`buildMcpPromptMessage`/`isPromptNameSafe` and US-004's `McpPromptAccess`: its ACs call `prepareMcpPrompt` with a stub access and assert the produced message bytes, notices and the stub's calls.
- US-006 consumes US-003's `findMentionTokens`, `formatMentionMessage`, `resourceMentionOf`, `resourceRecord` and US-004's `McpResourceAccess`: its ACs call `expandMcpMentions` and assert the records, message bytes and the stub's calls.
- US-007 consumes every nax-agent name above: its ACs enter through `createChatMcp`, `expandChatMentions` and the `@/chat` exports, and every existing packages/nax test passes unedited.

## Acceptance Criteria

### US-001 — prompt argument grammar in nax-agent

All names are imported from `@nathapp/nax-agent/mcp`. `review` declares `file` (required) and `focus` (optional).

- `[unit]` `parsePromptArgs("a.ts", review)` returns `{ ok: true, args: { file: "a.ts" } }`.
- `[unit]` `parsePromptArgs("a.ts be very strict", review)` returns `args.focus` equal to `be very strict`.
- `[unit]` `parsePromptArgs('"my file.ts" x', review)` returns `args.file` equal to `my file.ts`.
- `[unit]` `parsePromptArgs("", review)` returns `{ ok: false }`.
- `[unit]` `parsePromptArgs('"" x', review)` returns `args.file` equal to the empty string.
- `[unit]` `parsePromptArgs("extra", [])` returns `{ ok: false }`.
- `[unit]` `parsePromptArgs("   ", [])` returns `{ ok: true, args: {} }`.
- `[unit]` `parsePromptArgs("a b", [{ name: "x", required: true }, { name: "x", required: false }])` returns `{ ok: false }`.
- `[unit]` `parsePromptArgs("v", [{ name: "__proto__", required: true }])` returns an `args` object whose own property `__proto__` is `v`.
- `[unit]` `promptUsage("docs", "review", review)` returns `usage: /docs:review <file> [focus]`.

Build/static gate note (US-001): `bun run typecheck`, `bun run check:api` and `bun run check:all` in `packages/nax-agent`.

### US-002 — prompt rendering and envelope in nax-agent

All names are imported from `@nathapp/nax-agent/mcp`. The image fixture is `{ type: "image", mimeType: "image/png", data: "AAAA" }`.

- `[unit]` `isPromptNameSafe("review")` returns `true`.
- `[unit]` `isPromptNameSafe("a b")` returns `false`.
- `[unit]` `isPromptNameSafe('a"b')` returns `false`.
- `[unit]` `isPromptNameSafe("a\u0007b")` returns `false`.
- `[unit]` `renderMcpPrompt` of two user text messages `A` and `B` returns `body` `A\n\nB`.
- `[unit]` `renderMcpPrompt` of an assistant text message `X` returns `body` `[assistant]\nX`.
- `[unit]` `renderMcpPrompt` of the image fixture with `readsImages: true` returns `body` `[Image #1]`.
- `[unit]` `renderMcpPrompt` of the image fixture with `readsImages: true` returns `images` equal to `[{ mimeType: "image/png", data: "AAAA" }]`.
- `[unit]` `renderMcpPrompt` of the image fixture with `readsImages: false` and `model` `m1` returns `body` `[image content, image/png, not attached: m1 cannot read images]`.
- `[unit]` `renderMcpPrompt` of an audio part of 2 bytes and mime type `audio/wav` returns `body` `[audio content, audio/wav, 2 bytes, not shown]`.
- `[unit]` `hasPromptContent` of one assistant message with empty text returns `false`.
- `[unit]` `parseMcpPromptMessage(buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "B" }))` returns that same envelope.
- `[unit]` an envelope whose `args` ends with `</mcp-prompt>` round-trips through `buildMcpPromptMessage` and `parseMcpPromptMessage` with `args` and `body` unchanged.
- `[unit]` `parseMcpPromptMessage("plain text")` returns `undefined`.

Build/static gate note (US-002): `bun run typecheck`, `bun run check:api` and `bun run check:all` in `packages/nax-agent`.

### US-003 — mention text rules in nax-agent

All names are imported from `@nathapp/nax-agent/mcp`.

- `[unit]` `findMentionTokens("see @docs:mem://a now")` deep-equals `[{ start: 4, end: 17, path: "docs:mem://a", quoted: false }]`.
- `[unit]` `findMentionTokens('@"a b.md"')` deep-equals `[{ start: 0, end: 9, path: "a b.md", quoted: true }]`.
- `[unit]` `findMentionTokens("mail a@b.c")` returns no tokens.
- `[unit]` `findMentionTokens('@ and @"" and @"open')` returns no tokens.
- `[unit]` `formatMentionToken("a b.md")` returns `@"a b.md"`.
- `[unit]` `formatMentionToken("a.md")` returns `@a.md`.
- `[unit]` `formatMentionMessage("hi", [])` returns `hi`.
- `[unit]` `parseMentionMessage(formatMentionMessage("hi", records))` deep-equals `{ text: "hi", records }`, for `records` holding one `cut` record whose body is `x </nax-mentions length="1"> y`.
- `[unit]` a record whose `note` holds `"`, `<`, `>`, `&` and a newline round-trips through `formatMentionMessage` and `parseMentionMessage` with the note unchanged.
- `[unit]` `parseMentionMessage(formatMentionMessage("x </nax-mentions", []))` deep-equals `{ text: "x </nax-mentions", records: [] }`.
- `[unit]` `parseMentionMessage("no envelope")` returns `undefined`.
- `[unit]` `resourceMentionOf` of an unquoted token with path `docs:mem://a.` and ids `["docs"]` returns `{ serverId: "docs", uri: "mem://a", verbatim: "mem://a." }`.
- `[unit]` `resourceMentionOf` of a quoted token with path `docs:mem://a.` and ids `["docs"]` deep-equals `{ serverId: "docs", uri: "mem://a.", verbatim: "mem://a." }`.
- `[unit]` `resourceMentionOf` of a token with path `other:mem://a` and ids `["docs"]` returns `undefined`.
- `[unit]` `resourceMentionOf` of a token with path `docs:` and ids `["docs"]` returns `undefined`.
- `[unit]` `resourceRecord("docs:a", { isError: false, content: "l1\nl2\n", bytesPreTruncation: 6 })` deep-equals `{ path: "docs:a", status: "attached", note: "2 lines", body: "l1\nl2\n" }`.
- `[unit]` `resourceRecord("docs:a", { isError: false, content: "abc", bytesPreTruncation: 10 })` deep-equals `{ path: "docs:a", status: "cut", note: "first 3 of 10 bytes", body: "abc" }`.
- `[unit]` `resourceRecord("docs:a", { isError: true, content: "boom\nmore", bytesPreTruncation: 9 })` deep-equals `{ path: "docs:a", status: "refused", note: "not attached: boom", body: "" }`.
- `[unit]` `resourceRecord("docs:a", { isError: true, content: "", bytesPreTruncation: 0 })` deep-equals `{ path: "docs:a", status: "refused", note: "not attached: no reason given", body: "" }`.
- `[unit]` `MENTION_TOTAL_MAX_CHARS` is `400000`.
- `[unit]` `MENTION_FILE_MAX_CHARS` is `100000`.
- `[unit]` `MENTION_REFUSAL_PREFIX` is `not attached: `.

Build/static gate note (US-003): `bun run typecheck`, `bun run check:api` and `bun run check:all` in `packages/nax-agent`.

### US-004 — prompt and resource access in nax-agent

Unless an AC says otherwise: `input` holds `ids` `["docs"]`, `servers` `{ docs: { timeoutMs: 5000 } }`, a pool stub
whose `promptEntries`, `getPrompt`, `resourceEntries` and `readResource` are spies, and one provider with `id`
`docs` whose `tools()` returns `docs__search` (no `builtin`) plus `docs__list_resources` and `docs__read_resource`
with `localName` `list_resources` / `read_resource` and `builtin: true`.

- `[unit]` `createMcpPromptAccess(input).entries("docs", "/w")` calls the pool's `promptEntries` with `("docs", "/w", { timeoutMs: 5000 })` and resolves its answer.
- `[unit]` with a provider offering only the two built-in tools, `createMcpPromptAccess(input).entries("docs", "/w")` resolves `undefined`.
- `[unit]` with a provider offering only the two built-in tools, `createMcpPromptAccess(input).entries("docs", "/w")` does not call the pool's `promptEntries`.
- `[unit]` with a pool whose `promptEntries` getter throws, `createMcpPromptAccess(input).entries("docs", "/w")` resolves `undefined`.
- `[unit]` `createMcpPromptAccess(input).get("docs", "/w", "review", { file: "a.ts" })` calls the pool's `getPrompt` with `("docs", "/w", "review", { file: "a.ts" }, { timeoutMs: 5000 })`.
- `[unit]` with a provider offering only the two built-in tools, `createMcpPromptAccess(input).get("docs", "/w", "review", {})` resolves `{ ok: false, reason: 'MCP server "docs" offers no prompts to this chat' }`.
- `[unit]` `createMcpPromptAccess(input).get("absent", "/w", "review", {})` resolves `{ ok: false, reason: 'MCP server "absent" offers no prompts to this chat' }`.
- `[unit]` `createMcpPromptAccess(input).get("absent", "/w", "review", {})` calls neither `getPrompt` nor the provider's `tools()`.
- `[unit]` with a pool whose `getPrompt` rejects, `createMcpPromptAccess(input).get("docs", "/w", "review", {})` resolves the `offers no prompts to this chat` refusal.
- `[unit]` `createMcpResourceAccess(input).entries("docs", "/w")` calls the pool's `resourceEntries` with `("docs", "/w", { timeoutMs: 5000 })`.
- `[unit]` `createMcpResourceAccess(input).entries("docs", "/w")` with a `resourceEntries` answering `{ resources: [r1] }` resolves `[r1]`.
- `[unit]` `createMcpResourceAccess(input).entries("docs", "/w")` with a provider whose `tools()` rejects resolves `undefined`.
- `[unit]` `createMcpResourceAccess(input).read("docs", "/w", "mem://a", 10)` calls the pool's `readResource` with `("docs", "/w", "mem://a", { timeoutMs: 5000, maxBytes: 10 })`.
- `[unit]` with a provider whose own tool has `localName` `read_resource` and no `builtin` marker (and no built-in `read_resource`), `createMcpResourceAccess(input).read("docs", "/w", "mem://a", 10)` resolves `isError` `true` with content `MCP server "docs" offers no mentionable resources`.
- `[unit]` in that same case the pool's `readResource` is not called.
- `[unit]` with a pool whose `readResource` rejects with `down`, `createMcpResourceAccess(input).read("docs", "/w", "mem://a", 10)` rejects with `down`.

Build/static gate note (US-004): `bun run typecheck`, `bun run check:api` and `bun run check:all` in `packages/nax-agent`.

### US-005 — prompt preparation in nax-agent

Unless an AC says otherwise: `prompts` is a stub `McpPromptAccess` whose `entries("docs", cwd)` lists `review`
(arguments `file` required, `focus` optional) and whose `get` answers one user text message `R`; the input is
`serverId` `docs`, `prompt` `review`, `rest` `a.ts`, `model` `m1`, and an `acceptsImages` spy answering `true`.

- `[unit]` `prepareMcpPrompt(input)` resolves `message` equal to `buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "R" })`.
- `[unit]` `prepareMcpPrompt(input)` resolves `images` equal to `[]`, and `acceptsImages` is not called.
- `[unit]` `prepareMcpPrompt(input)` calls the stub's `get` with `("docs", cwd, "review", { file: "a.ts" })`.
- `[unit]` with `rest` `""`, `prepareMcpPrompt` resolves `{ notice: "usage: /docs:review <file> [focus]" }`.
- `[unit]` with `rest` `""`, the stub's `get` is not called.
- `[unit]` with `prompt` `nope`, `prepareMcpPrompt` resolves `{ notice: 'prompt /docs:nope not sent: no prompt "nope" on MCP server "docs"' }`.
- `[unit]` with an `entries` answering `undefined`, `prepareMcpPrompt` resolves `{ notice: 'prompt /docs:review not sent: MCP server "docs" listed no prompts' }`.
- `[unit]` with a `get` answering `{ ok: false, reason: "boom\nmore" }`, `prepareMcpPrompt` resolves `{ notice: "prompt /docs:review not sent: boom" }`.
- `[unit]` with a `get` answering a text message of 400001 characters, `prepareMcpPrompt` resolves `{ notice: "prompt /docs:review not sent: the prompt is longer than 400000 characters" }`.
- `[unit]` with a `get` answering one user message of empty text, `prepareMcpPrompt` resolves `{ notice: "prompt /docs:review not sent: the prompt returned no content" }`.
- `[unit]` with an `entries` that rejects with `gone`, `prepareMcpPrompt` resolves `{ notice: "prompt /docs:review not sent: gone" }`.
- `[unit]` with a `get` answering the image part `{ type: "image", mimeType: "image/png", data: "AAAA" }` and an `acceptsImages` that rejects, `prepareMcpPrompt` resolves a `message` whose body holds `[image content, image/png, not attached: m1 cannot read images]` and `images` equal to `[]`.

Build/static gate note (US-005): `bun run typecheck`, `bun run check:api` and `bun run check:all` in `packages/nax-agent`.

### US-006 — mention expander in nax-agent

Unless an AC says otherwise: `resources` is a stub `McpResourceAccess` with `ids` `["docs"]` whose `read` answers
`{ isError: false, content: "hello", bytesPreTruncation: 5 }`; `workdir` is `/w`.

- `[unit]` `expandMcpMentions("see @docs:mem://a", { workdir, resources })` resolves one record with path `docs:mem://a` and status `attached`.
- `[unit]` that same call resolves `message` equal to `formatMentionMessage("see @docs:mem://a", records)` for the resolved records.
- `[unit]` that same call invokes the stub's `read` with `("docs", "/w", "mem://a", 100000)`.
- `[unit]` `expandMcpMentions("@docs:mem://a @docs:mem://a", { workdir, resources })` invokes the stub's `read` once.
- `[unit]` `expandMcpMentions("@docs:mem://a).", { workdir, resources })`, with a `read` answering `isError` `true` for `mem://a` and content `x` for `mem://a).`, resolves one record with path `docs:mem://a).`.
- `[unit]` `expandMcpMentions("@notes.md", { workdir, resources })` with no `other` hook deep-equals `{ message: "@notes.md", records: [] }`.
- `[unit]` `expandMcpMentions("@docs:mem://a", { workdir })` with neither `resources` nor `other` deep-equals `{ message: "@docs:mem://a", records: [] }`.
- `[unit]` `expandMcpMentions("@docs:mem://a @notes.md", { workdir, resources, other })`, with an `other` hook answering an `attached` record for `notes.md`, resolves the records for `docs:mem://a` and `notes.md` in that order.
- `[unit]` `expandMcpMentions("@docs:mem://a @big.md", { workdir, resources, other })`, with a `read` answering 300000 characters (`bytesPreTruncation` 300000) and an `other` hook passing a 200000-character `attached` record through `budget.capTotal`, resolves the `big.md` record with status `path-only`.
- `[unit]` in that same case the `big.md` record's note is `path only: message too large`.
- `[unit]` with an `other` hook that rejects with `nope`, `expandMcpMentions("@x.md", { workdir, other })` resolves one record with path `x.md`, status `refused` and note `not attached: nope`.
- `[unit]` with an `other` hook that calls `budget.addImage` with `{ mimeType: "image/png", data: "AAAA" }`, `expandMcpMentions("@x.png", { workdir, other })` resolves `images` equal to `[{ mimeType: "image/png", data: "AAAA" }]`.
- `[unit]` `expandMcpMentions("see @docs:mem://a", { workdir, resources })` resolves an object with no `images` key.
- `[unit]` with a `read` that rejects with `down`, `expandMcpMentions("@docs:mem://a", { workdir, resources })` resolves one record with status `refused` and note `not attached: down`.

Build/static gate note (US-006): `bun run typecheck`, `bun run check:api` and `bun run check:all` in `packages/nax-agent`.

### US-007 — nax chat on the nax-agent rules

- `[unit]` `renderMcpPrompt`, `buildMcpPromptMessage`, `parseMcpPromptMessage`, `formatMentionMessage`, `parseMentionMessage` and `findMentionTokens` exported from `@/chat` are each the same function object as the export of that name from `@nathapp/nax-agent/mcp`.
- `[unit]` `parsePromptArgs` and `promptUsage` exported from `src/tui/chat/mcp-prompt-args.ts` are each the same function object as the export of that name from `@nathapp/nax-agent/mcp`.
- `[unit]` `prepareMcpPromptSend` exported from `src/tui/chat/mcp-prompt-send.ts` is the same function object as `prepareMcpPrompt` from `@nathapp/nax-agent/mcp`.
- `[integration]` `createChatMcp` with `_chatMcpDeps` returning a pool stub whose `promptEntries` is a spy and providers whose `docs` provider offers one own tool returns `state.prompts`, and `state.prompts.entries("docs", repoRoot)` calls the spy with `("docs", repoRoot, { timeoutMs: <docs server timeoutMs> })`.
- `[integration]` `createChatMcp` with the same stubs but a `docs` provider offering only built-in tools returns `state.prompts` whose `get("docs", repoRoot, "review", {})` resolves `{ ok: false, reason: 'MCP server "docs" offers no prompts to this chat' }`.
- `[integration]` `expandChatMentions("@docs:mem://a @README.md", where)` in a git repo holding `README.md`, with `where.resources` a stub whose `read` answers content `r`, resolves an `attached` record for `docs:mem://a` followed by an `attached` record for `README.md`.
- `[integration]` `expandChatMentions` of four file mentions of 90000 characters each followed by a resource mention whose stub `read` answers 50000 characters resolves the resource record with status `path-only`, proving the total cap is shared across nax's file hook and the resource branch.

Build/static gate note (US-007): `bun run typecheck` and `bun run check:all` in `packages/nax`; every existing test under `packages/nax/test` passes unedited. Removal of the moved bodies is verified by these gates.

### US-008 — docs and changelog

**No-test:** documentation only.

- `[review]` `packages/nax-agent/README.md` has a section on MCP prompts and resource mentions that names `createMcpPromptAccess`, `createMcpResourceAccess`, `prepareMcpPrompt` and `expandMcpMentions` and states that a host passes its own providers to the access objects.
- `[review]` `packages/nax-agent/CHANGELOG.md` under `## [Unreleased]` `### Added` lists the prompt and resource-mention rules exported from `@nathapp/nax-agent/mcp`.
