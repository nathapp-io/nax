# SPEC: chat web trust: explain web-exposure asks and let the user grant session-scoped trust

Closes: #3165

## Summary

A `nax chat` session that has read web content (`web__search` or `web__fetch`) asks the person before `git push`, full-network Bash, commands outside the sandbox and commands run with the sandbox off. It asks even in `full` mode (by design, #3049). This feature keeps that defence but makes it legible and workable:

- the ask card's title names the cause (A);
- one transcript notice marks the session becoming exposed (B);
- the footer draws the web marker next to the mode (C); today the mounted footer never draws it at all;
- the card offers "allow commands outside the sandbox for this session" (D);
- the card offers "trust web content until the next web read" and lists the reads being trusted as `title - url` (F).

The trust state lives in `@nathapp/nax-agent`'s `WebExposure` and is enforced by `createWebExposureGuard`, so every embedder gets the same rule. It is persisted in the session meta's `web` field.

## Motivation

On v0.96.5 a full-mode chat stopped for minutes on `Bash command · outside the sandbox` while running a host-side device test suite, and nothing on screen said why full mode asked. The only ask full mode does not auto-approve is a web-exposure ask (`packages/nax/src/chat/ask-controller.ts:260`, `!event.webExposure && (this.mode === "full" || ...)`). The session had no search key, but `web__fetch` needs none, and one fetch exposes the session for its whole life.

Four UI facts hid the cause:

1. `askTitle` (`packages/nax/src/tui/chat/ask-card.ts:137`) appends only `outside the sandbox`.
2. The reason row is an optional body row (`AskCard.tsx`, an approval's `bodyFloor` is 0), so on a phone-sized terminal it collapsed into `3 more lines`.
3. Becoming exposed is silent. The footer's web marker is never drawn: the mounted footer is `fittedFooterModel` (`status-layout.ts`, imported by `ChatApp.tsx:91`), built from `footerSegments` (`footer-segments.ts`), whose `FooterRole` has no web role. `webSpan` (`chat-status.ts:299`) only feeds the legacy `rightLine`, which the screen no longer draws.
4. `canRemember` excludes web-exposure asks, so every later escape asks again.

Some web reads are known-safe to the person (their own site or docs). Today there is no way to say so short of starting a new session.

## Design

### Trust model

Two grants, both chosen by the person on a web-exposure ask card, both scoped to the session:

| Grant | Effect on `assess()` | Ends |
|:---|:---|:---|
| **sandbox escape** (D) | rows `full-network`, `unsandboxed`, `sandbox-off` no longer ask | never (session end) |
| **until next read** (F) | every row except `unseen-url` stops asking | at the next read |

A **read** is exactly a call that reaches `markExposed` today: a successful search (any result count), or a fetch whose page is not `unsupported`. `git-push` and `unseen-url` are never covered by D. F never covers `unseen-url`: trust covers acting on content the person vouched for, not fetching new hosts. A fetch of an unseen URL still asks while trusted, and F is not offered on that ask, because approving the fetch is itself a read and would end the trust at once.

F needs something to vouch for. The card offers it only when it shows at least one read row, and `isTrusted()` is false while `readCount` is 0. A session restored from an earlier build, a fail-closed meta, and a session whose only read was a zero-result search therefore cannot be trusted until a read is recorded and shown.

F vouches only for what the person saw. The card carries the `readCount` it displayed. The grant sets `trustedThrough` to that count, never higher than the current one. If a read landed between drawing and answering, the session is not trusted.

### Exposure state (`packages/nax-agent/src/web/exposure.ts`, `web/types.ts`)

New in `web/types.ts`:

```ts
/** One web result the session read, as the person is shown it. */
export interface WebRead {
  /** The read event this entry belongs to; one search's results share one seq. */
  readonly seq: number;
  readonly tool: "web__search" | "web__fetch";
  readonly title: string;
  readonly url: string;
  /** ISO time of the read. */
  readonly at: string;
}

/** How many read entries a session keeps; past it the oldest entry is dropped. */
export const WEB_READ_CAP = 50;
/** The longest title and URL a read entry stores; longer text is cut at its end. */
export const WEB_READ_TITLE_MAX = 200;
export const WEB_READ_URL_MAX = 2000;

/** The two grants a person can give an exposed session. */
export type WebTrustGrant = "sandbox-escape" | "until-next-read";

/** What `createWebExposure` restores from: a snapshot written by any build, so the trust fields may be absent. */
export type WebExposureRestore = Omit<WebExposureSnapshot, "reads" | "readCount" | "trustedThrough" | "sandboxEscapeAllowed"> &
  Partial<Pick<WebExposureSnapshot, "reads" | "readCount" | "trustedThrough" | "sandboxEscapeAllowed">>;
```

`WebExposureSnapshot` gains four required fields:

- `reads: readonly WebRead[]`: newest last, at most `WEB_READ_CAP`;
- `readCount: number`: the monotonic count of read events;
- `trustedThrough: number | null`: the read count the person vouched for; `null` before any F grant;
- `sandboxEscapeAllowed: boolean`.

`createWebExposure(initial?: WebExposureRestore)` defaults absent fields to `[]`, `0`, `null` and `false`. It keeps only the newest `WEB_READ_CAP` entries of an over-cap restored `reads`. `SessionWebOptions.snapshot` takes `WebExposureRestore`.

`WebExposure` gains:

```ts
/** One read event: readCount += 1; one entry per item (all with the new seq, title/url cut to the max lengths counted in code points); emit once. */
recordRead(tool: WebRead["tool"], items: readonly { readonly title: string; readonly url: string }[], now: Date): void;
/**
 * Apply a person's grant and emit. "until-next-read" sets trustedThrough = min(t, readCount), where t is
 * throughReadCount floored to an integer and clamped to at least 0 (readCount when absent or not finite).
 * No-op (no emit) while not exposed.
 */
grant(grant: WebTrustGrant, throughReadCount?: number): void;
/** True when exposed, readCount > 0, trustedThrough !== null and trustedThrough === readCount. */
isTrusted(): boolean;
/** Entries with seq > (trustedThrough ?? 0), newest last. */
unvouchedReads(): readonly WebRead[];
```

### Recording reads (`web/provider.ts`)

`recordRead` is called **before** `markExposed` at both sites, so a persist triggered by `markExposed`'s emit already carries the read:

- **Search** (`provider.ts:133-136`, today `countSearch`, `recordUrls`, `markExposed`): add `recordRead("web__search", items, fetchedAt)` before `markExposed`, one item per result: its `url`, and its `title` when non-blank after trimming, otherwise the host of its `url` (the same fallback as a fetch). A zero-result search increments `readCount` and records no entry.
- **Fetch** (`provider.ts:221-223`): add `recordRead("web__fetch", [{ title, url: page.url }], fetchedAt)` before `markExposed`. `title` is `page.title` when it is non-blank after trimming, otherwise the host of `page.url`. An `unsupported` page records nothing (it returns before these calls today).

### Guard (`web/guard.ts`)

```ts
export type WebGuardRow = "git-push" | "full-network" | "unsandboxed" | "sandbox-off" | "unseen-url";
```

`WebGuardDecision` gains `readonly row?: WebGuardRow`. It is optional so a host-supplied port that predates rows still type-checks; such an ask offers no grants. `createWebExposureGuard`'s `assess()` always sets it and composes in this order:

1. not exposed: `undefined` (unchanged);
2. compute the row exactly as today (`commandReason`, then `fetchReason`, same order); no row: `undefined` (unchanged);
3. `exposure.isTrusted()` and the row is not `unseen-url`: `undefined`;
4. row is `full-network`, `unsandboxed` or `sandbox-off` and `sandboxEscapeAllowed`: `undefined`;
5. otherwise `{ rule: "web-exposure", row, reason }`, with today's reason text.

`resolveWebAwareAskOutcome` (`tools/runtime-web-guard.ts`) also consults `assess()`. A trusted session's policy asks therefore revert to ordinary asks, which a full-mode host auto-approves. That is intended.

### The row on the ask

- `assessOrFailClosed` (`tools/runtime-web-guard.ts:44-62`) returns `{ reason; row? }`, carrying the port's `row`; the fail-closed answer (the guard threw) has no row.
- `resolveAskOutcome` (`tools/runtime-calltool.ts`) gains `webExposureRow?: WebGuardRow` and copies it onto the `AskRequest`. Both `resolveWebExposureDenial` and `resolveWebAwareAskOutcome` pass the assessed row, so a policy or command-safety ask upgraded to a web-exposure ask carries it too.
- `AskRequest` (`permissions/types.ts`), `ApprovalRequest` (`session/session-backend.ts`) and the `approval_requested` event (`session/agent-session-types.ts`) gain `webExposureRow?: WebGuardRow`.
- `createSessionAskLink` and `askPerson` (`session/session-ask-link.ts`) copy it through, as they do `unsandboxed`.

### Persistence (`session-store/session-meta.ts`, `packages/nax/src/chat/session-web.ts`)

`WebMetaSchema` gains the four fields as **optional**, so metadata from earlier builds stays readable. The new fields are bounded:

- `reads`: `.max(WEB_READ_CAP)`, each `title` `.max(WEB_READ_TITLE_MAX)` and each `url` `.max(WEB_READ_URL_MAX)`;
- `readCount`: a non-negative integer, optional;
- `trustedThrough`: a non-negative integer or `null`, optional (`nullable().optional()`), so the `null` an untrusted session persists parses on resume;
- `sandboxEscapeAllowed`: a boolean, optional.

It also gets one cross-field rule: `trustedThrough` must be `null` or at most `readCount`, and every `reads[].seq` must be at most `readCount`. A `web` value that breaks any of these takes the existing fail-closed path. `failClosedWeb` returns the exposed shape with `reads: []`, `readCount: 0`, `trustedThrough: null` and `sandboxEscapeAllowed: false`.

`sessionWebSnapshot` (nax) copies `reads` into a fresh array, as it does `seenUrls`.

### Live web state in the host (`packages/nax/src/chat/host-wiring.ts`)

The handle's `meta.web` is refreshed only at turn end (`chat-host.ts:486-494`, `turn-runner.ts:55`) and after compaction (`host-steer-compact.ts:148`). An ask card is raised mid-turn, right after the read that exposed the session. `chatHostState` therefore builds the state's `meta` as `{ ...meta, web: sessionWebSnapshot(handle.web, meta.web) }`, the live exposure when the session has web. Every consumer of `ChatHostState.meta.web` (card, footer, notices) sees the read as soon as the host re-renders: on the ask's arrival (`host.asks.onChange`) and on each session event.

### Chat: notices and footer (`tui/chat/use-switch-notices.ts`, `chat-status.ts`)

- **Footer (C).** `FooterRole` (`footer-segments.ts:30`) gains `"web"`. `leftSegments` emits it directly after the `mode` segment, from `webSpan(state)` with its leading separator removed (`unseparated`), so the drawn left side reads `full · web` or `full · web 3 searches`. `status-layout.ts`'s `leftStates` drops the web segment in its own step, after the off-sandbox step and before the mode step, so a narrowing footer loses the model, context, strip, gesture extra and an off sandbox before it loses the marker. A pending quit hint replaces the whole left side, marker included, as it does today. The legacy `chat-status.ts` `rightLine`/`webSpan` stay as they are.
- **Exposure notice (B).** `useSwitchNotices` already compares host state within one `sessionId` and announces nothing on mount or session switch. It now also compares `meta.web`. When `exposedAt` goes from null or absent to set, it appends one notice:

  > This session read web content (<title - url of the newest read>). From now on commands outside the sandbox, git push and full-network Bash ask, even in full mode. Start a new session to clear this.

  With no read entry (a zero-result search) the parenthetical is omitted.
- **Trust-ended notice (F).** When the previous `meta.web` was trusted (`trustedThrough !== null && trustedThrough === readCount`) and the new one has `readCount > trustedThrough`, it appends `web trust ended: <tool> returned new content (<title - url of the newest read>)`.
- Every title and URL from a read passes through `sanitizeText` (`tui/chat/styled-line.tsx`) before it is drawn, in notices and on the card. They are web content and untrusted.

### Chat: controller (`chat/ask-controller.ts`, `chat-host.ts`)

- `AskChoice` gains `"allow_web_escape"` and `"allow_web_until_read"`.
- `ChatAskControllerOptions` gains `trustWeb?: (grant: WebTrustGrant, throughReadCount?: number) => void`.
- `resolve(requestId, choice, throughReadCount?)` takes the new optional third parameter. With a grant choice, on an open `approval_requested` whose `webExposure` is set and whose row admits that choice, it calls `trustWeb` with the grant and `throughReadCount` **before** answering `{ decision: "allow" }`. The escape choice is admitted by the three escape rows. The until-read choice is admitted by every row except `unseen-url`. Any other combination answers allow with no grant, like `allow_once`: no `trustWeb`, no row, or a row that does not admit the choice.
- `ChatHost` passes `trustWeb: (grant, through) => this.handle?.web?.exposure.grant(grant, through)`. A handle without web makes it a no-op. `chat-host.ts` is at 599 of 600 lines, so the wiring must be net-zero, for example by moving the `createChatAskController` options into `host-wiring.ts`.

### Chat: card (`tui/chat/ask-card.ts`, new `tui/chat/ask-card-web.ts`, `AskCard.tsx`)

- **Title (A).** For an approval with `webExposure`, `askTitle` appends ` · web content read` after the existing sandbox note: `Bash command · outside the sandbox · web content read`. The title is in the frame, which is never withheld.
- **Options (D, F).** For an approval with `webExposure` and a `webExposureRow`, the options are, in this order:
  1. `Yes` (`allow_once`)
  2. `Yes, and allow commands outside the sandbox this session` (`allow_web_escape`), only when the row is `full-network`, `unsandboxed` or `sandbox-off`
  3. `Yes, and trust web content until the next web read` (`allow_web_until_read`), only when the row is not `unseen-url` and the card shows at least one read row
  4. `No` (`deny`)

  A web-exposure approval with no row keeps `Yes` / `No`. Every non-web approval keeps today's options.
- **Read rows (F).** `AskCardOptions` gains `webReads?: readonly WebRead[]` (default `[]`) and `webReadCount?: number`. `ChatApp` passes both from `state.meta.web`: `reads` filtered to `seq > (trustedThrough ?? 0)`, and `readCount`. For a web-exposure approval, `askCardModel` returns `AskCardApproval.webReadRows: readonly string[]` and `AskCardApproval.webReadCount`.
  - The rows show the newest `WEB_READ_ROWS` (3) entries, newest last.
  - When there are more, the first row is `+N earlier`.
  - Each row is `<title> - <url>`, sanitised and cropped to the card's inner width. The title is cut at its end with `…` to at most half the width. The URL takes the rest, cut in the middle with `…`, keeping its host and its last path segment.
  - `AskCard.tsx` draws the read rows in the card's **tail**, directly above the options. The tail is never withheld, so a short terminal hides body rows (command, summary, reason) before it hides a read row. The card's `measureAskCard().minimum` grows by exactly the number of read rows drawn (at most 4: three reads and `+N earlier`). A budget below that minimum takes the existing too-small path.
  - Titles are cut by code point, never inside a surrogate pair.
  - When the person picks a grant, `AskCard` passes the model's `webReadCount` as `resolve`'s third argument.
- `ChatApp.tsx` (1641 lines) and `AskCard.tsx` (680 lines) are grandfathered over the 600-line cap and may not grow. Every line added there must be offset in the same file, with the new logic in `ask-card-web.ts`.

### Integration

Read-only symbols (verified on `main` at 516b24b3b):

- `persistSessionWeb` (`packages/nax/src/chat/session-web.ts`) writes `web.exposure.snapshot()` into the stored meta on every exposure change; unchanged.
- `ChatAskController.handle` (`ask-controller.ts:244-268`): the full-mode auto-approve keeps excluding `webExposure` asks, and `canRemember` keeps excluding them; unchanged.
- `PendingAskFallback.prompt` (`packages/nax/src/chat/ask-fallback.ts:62`) sends `event.reason` to the remote interaction chain, so a remote approver already sees the web reason; unchanged.
- The web names are exported from `@nathapp/nax-agent/internal` (`src/web/index.ts`) and `@nathapp/nax-agent/web` (`src/web/public.ts`), not the root entry. nax imports them from `/internal`.

Mutated symbols. The baseline exists only to locate the code; implement the target.

- `WebExposureSnapshot`
  - Baseline: `{ exposedAt; seenUrls; searches }`
  - Target: the baseline plus `reads: readonly WebRead[]; readCount: number; trustedThrough: number | null; sandboxEscapeAllowed: boolean`
- `createWebExposure`
  - Baseline: `(initial?: WebExposureSnapshot) => WebExposure`
  - Target: `(initial?: WebExposureRestore) => WebExposure`
- `WebExposure`
  - Baseline: `isExposed, markExposed, recordUrls, hasSeen, countSearch, snapshot, onChange`
  - Target: the baseline plus `recordRead`, `grant`, `isTrusted`, `unvouchedReads`
- `WebGuardDecision`
  - Baseline: `{ rule: "web-exposure"; reason: string }`
  - Target: `{ rule: "web-exposure"; row?: WebGuardRow; reason: string }`
- `AskRequest`, `ApprovalRequest`, and the `approval_requested` event
  - Baseline: `unsandboxed?: true`, plus `webExposure?: true` on the port and the event
  - Target: the baseline plus `webExposureRow?: WebGuardRow`
- `assessOrFailClosed`
  - Baseline: returns `{ reason } | undefined`
  - Target: returns `{ reason; row?: WebGuardRow } | undefined`
- `resolveAskOutcome`
  - Baseline: params without a row
  - Target: plus `webExposureRow?: WebGuardRow`
- `AskChoice`
  - Baseline: `"allow_once" | "allow_session" | "deny"`
  - Target: the baseline plus `"allow_web_escape" | "allow_web_until_read"`
- `ChatAskController.resolve`
  - Baseline: `(requestId, choice)`
  - Target: `(requestId, choice, throughReadCount?: number)`
- `ChatAskControllerOptions`
  - Target: plus `trustWeb?: (grant: WebTrustGrant, throughReadCount?: number) => void`
- `AskCardOptions`
  - Baseline: `{ canRemember; entries }`
  - Target: plus `webReads?: readonly WebRead[]; webReadCount?: number`
- `AskCardApproval`
  - Target: plus `webReadRows: readonly string[]; webReadCount?: number`
- `FooterRole`
  - Baseline: `"mode" | "gesture" | "gestureExtra" | "sandbox" | "strip" | "model" | "context" | "cost"`
  - Target: the baseline plus `"web"`
- `chatHostState`
  - Baseline: `meta` is the handle's meta
  - Target: `meta.web` is the live exposure snapshot when the handle has web

New names exported from both `@nathapp/nax-agent/internal` (`src/web/index.ts`) and `@nathapp/nax-agent/web` (`src/web/public.ts`):

- `WebRead`, `WebTrustGrant`, `WebExposureRestore`
- `WEB_READ_CAP`, `WEB_READ_TITLE_MAX`, `WEB_READ_URL_MAX`
- `WebGuardRow`

`api/nax-agent.api.txt` (its internal and web entry sections) is regenerated with `bun run api:update`.

### Failure Handling

| Condition | Behaviour |
|:---|:---|
| Stored `web` meta malformed: over-cap `reads`, over-long title or URL, `trustedThrough` or a `reads[].seq` above `readCount` | Fail closed: exposed, no reads, untrusted, no escape grant (`failClosedWeb`). |
| Stored `web` meta from an earlier build (new fields absent) | Parses; restored untrusted, with no escape grant and no reads. |
| Guard throws during `assess` | Unchanged fail-closed ask; it has no `webExposureRow`, so the card offers only `Yes` / `No`. |
| `trustWeb` absent, or the open handle has no web, when the person picks a grant | The ask is answered allow with no grant. |
| A grant choice the row does not admit | Answered allow with no grant. |
| A read lands between the card being drawn and the person choosing F | `trustedThrough` is set to the drawn count, so the session stays untrusted. |
| `grant()` while not exposed | No-op, no emit. |
| `grant("until-next-read", t)` with `t` negative, fractional or not finite | `t` is floored and clamped to 0..readCount (absent or not finite: readCount); the stored value always passes the meta schema. |
| F chosen while `readCount` is 0 | `isTrusted()` stays false; the card does not offer F with no read rows. |

## Out of Scope

- A config switch that turns web-exposure asks off in full mode (#3165 option E) is deferred to a follow-up issue.
- A command or key that resets a session's web exposure is not offered: compaction does not remove fetched text from what the model has seen, so only a new session clears it.
- A grant answers only the ask it was chosen on; other web-exposure asks already open when the grant is given are not auto-resolved.
- The remote interaction chain (Telegram/webhook ask fallback) keeps its allow/deny answer; it does not offer the two grants.
- koda and other embedders get the guard's grant semantics through `WebExposure.grant`, but no koda UI is part of this feature.
- ACP-backed chat sessions have no web tools and are unchanged.
- URLs the person typed (`recordTypedUrls`) are not reads: they do not end trust and do not appear in the read rows.
- While a pending quit hint replaces the footer's left side, the web marker is not drawn, as the mode is not today.
- Per-row trust (granting a single row at a time) is out of scope; D covers exactly the `full-network`, `unsandboxed` and `sandbox-off` rows.

## Stories

### US-001: exposure read list and trust grants

Workdir: packages/nax-agent. No dependencies.

Add `WebRead`, `WebTrustGrant`, `WebExposureRestore` and the read caps to `web/types.ts`. Extend `WebExposureSnapshot` and `createWebExposure` (restore defaults, over-cap eviction) with `recordRead`, `grant`, `isTrusted` and `unvouchedReads`. Export the new names from `src/web/index.ts` and `src/web/public.ts` and regenerate `api/nax-agent.api.txt`.

### US-002: record reads in the web tools and persist the trust state

Workdir: packages/nax-agent. Depends on US-001.

Call `recordRead` before `markExposed` in the search and fetch tools, with the blank-title fallback to the host. Extend `WebMetaSchema` with the four bounded optional fields, the cross-field rule and the extended fail-closed value.

### US-003: guard honours the grants and names its row on the ask

Workdir: packages/nax-agent. Depends on US-001.

Add `WebGuardRow` and `WebGuardDecision.row`. Make `assess()` return `undefined` while trusted, and for the three escape rows after a sandbox-escape grant. Thread the row from both `runtime-web-guard.ts` functions through `resolveAskOutcome`, `AskRequest`, `createSessionAskLink`, `ApprovalRequest` and `askPerson` onto the `approval_requested` event as `webExposureRow`. Export `WebGuardRow` from both web barrels.

### US-004: live web state, drawn footer web marker, exposure and trust-ended notices

Workdir: packages/nax. Depends on US-001.

Make `chatHostState` expose the live exposure snapshot as `meta.web`. Copy `reads` in `sessionWebSnapshot`. Add the `web` footer role after `mode` in `footerSegments` and its drop step in `status-layout.ts`'s `leftStates`, so the mounted footer draws the marker. Extend `useSwitchNotices` with the sanitised exposure notice and trust-ended notice.

### US-005: ask controller grant choices wired to the session's exposure

Workdir: packages/nax. Depends on US-001, US-003.

Add `allow_web_escape` and `allow_web_until_read` to `AskChoice`, the `throughReadCount` parameter to `resolve`, and the `trustWeb` option with its row admission rule. Wire `trustWeb` in `ChatHost` to `web.exposure.grant`, net-zero in `chat-host.ts`.

### US-006: ask card names the cause, offers the grants and lists the reads

Workdir: packages/nax. Depends on US-003, US-004, US-005.

Append ` · web content read` to web-exposure titles. Build the per-row option lists and the sanitised, cropped read rows in `ask-card-web.ts`. Draw the read rows in the card's tail above the options. Pass `webReads` and `webReadCount` from `ChatApp`, and the drawn `webReadCount` into `resolve` on a grant, net-zero in `ChatApp.tsx` and `AskCard.tsx`.

### Context Files

**US-001**

- `packages/nax-agent/src/web/exposure.ts`: the exposure state to extend
- `packages/nax-agent/src/web/types.ts`: snapshot type and caps
- `packages/nax-agent/src/web/index.ts`: the `./internal` web barrel
- `packages/nax-agent/src/web/public.ts`: the `./web` entry

**US-002**

- `packages/nax-agent/src/web/provider.ts`: the two `markExposed` call sites (search `:133-136`, fetch `:221-223`)
- `packages/nax-agent/src/web/fetch-page.ts`: `WebPage.title`, `unsupported`
- `packages/nax-agent/src/session-store/session-meta.ts`: `WebMetaSchema`, `failClosedWeb`, `preprocessWeb`
- `packages/nax-agent/src/web/exposure.ts`: `recordRead` (created by US-001, called here)

**US-003**

- `packages/nax-agent/src/web/guard.ts`: `assess`, `commandReason`, `fetchReason`
- `packages/nax-agent/src/tools/runtime-web-guard.ts`: both functions that turn a decision into an ask
- `packages/nax-agent/src/tools/runtime-calltool.ts`: `resolveAskOutcome` builds the `AskRequest`
- `packages/nax-agent/src/session/session-ask-link.ts`: `createSessionAskLink`, `askPerson`
- `packages/nax-agent/test/integration/session/native-unsandboxed-commands.test.ts`: setup pattern for an unsandboxed Bash call reaching an ask

**US-004**

- `packages/nax/src/chat/host-wiring.ts`: `chatHostState`
- `packages/nax/src/chat/session-web.ts`: `sessionWebSnapshot`
- `packages/nax/src/tui/chat/footer-segments.ts`: `FooterRole`, `leftSegments`, `segmentOf`, `unseparated`
- `packages/nax/src/tui/chat/status-layout.ts`: `leftStates`, `fittedFooterModel` (the mounted footer)
- `packages/nax/src/tui/chat/chat-status.ts`: `webSpan` (reused, unchanged)
- `packages/nax/src/tui/chat/use-switch-notices.ts`: the compare-within-session notice hook
- `packages/nax/src/tui/chat/styled-line.tsx`: `sanitizeText`

**US-005**

- `packages/nax/src/chat/ask-controller.ts`: `AskChoice`, `resolve`, `canRemember`
- `packages/nax/src/chat/chat-host.ts`: controller construction (599/600 lines: net-zero)
- `packages/nax/src/chat/host-wiring.ts`: where the controller options can move
- `packages/nax/test/unit/chat/web/` helpers (`makeChatWebHarness`): a ChatHost with a real `ChatWeb` and a fake session

**US-006**

- `packages/nax/src/tui/chat/ask-card.ts`: `askTitle`, `askOptions`, `askCardModel`, `AskCardOptions`, `AskCardApproval`
- `packages/nax/src/tui/chat/AskCard.tsx`: `approvalParts`, `CardParts.tail`, `chosenOption`, `choose` (680 lines: net-zero)
- `packages/nax/src/tui/chat/ChatApp.tsx`: the `askCardModel` call at `:526-531` (1641 lines: net-zero)
- `packages/nax/src/tui/chat/styled-line.tsx`: `sanitizeText`

### Creates

**US-006**

- `packages/nax/src/tui/chat/ask-card-web.ts`: the per-row grant options and the sanitised, cropped read rows (`+N earlier`), kept out of the files at their line cap

### Modifies

**US-001**

- `packages/nax-agent/test/unit/web/exposure.test.ts`: the closed-world `toEqual({ exposedAt: null, seenUrls: [], searches: 0 })` at lines 20 and 81 pins the pre-change snapshot shape; it gains `reads: []`, `readCount: 0`, `trustedThrough: null`, `sandboxEscapeAllowed: false`.
- `packages/nax-agent/test/unit/web/exposure.test.ts`: "restores the stored snapshot unchanged" (`toEqual(RESTORED)`, line 100) pins a three-field round trip; either `RESTORED` gains the four new fields with non-default values (a full round trip) or the expectation gains the four defaults (an old-shape restore). The invariant is that every stored field comes back unchanged.
- `packages/nax-agent/test/unit/web/exposure.test.ts`: the `onChange` test at line 135 asserts `seen` `toEqual` a three-field snapshot; that snapshot gains `reads: []`, `readCount: 0`, `trustedThrough: null`, `sandboxEscapeAllowed: false`.
- `packages/nax-agent/api/nax-agent.api.txt`: the internal and web entry sections gain `WebRead`, `WebTrustGrant`, `WebExposureRestore`, `WEB_READ_CAP`, `WEB_READ_TITLE_MAX`, `WEB_READ_URL_MAX`; regenerated by `bun run api:update`.

**US-002**

- `packages/nax-agent/test/unit/session-store/session-meta-web.test.ts`: the fail-closed expectation `closed(UPDATED_AT)` pins the three-field fail-closed value; it gains `reads: []`, `readCount: 0`, `trustedThrough: null`, `sandboxEscapeAllowed: false`. The old-shape round trip stays unchanged.

**US-003**

- `packages/nax-agent/api/nax-agent.api.txt`: the internal and web entry sections gain `WebGuardRow`; regenerated by `bun run api:update`.

**US-004**

- `packages/nax/test/unit/chat/web/wiring.test.ts`: "AC-10: the stored meta's web is the exposure the session opens with" asserts `exposure.snapshot()` `toEqual` a three-field literal; the expectation gains `reads: []`, `readCount: 0`, `trustedThrough: null`, `sandboxEscapeAllowed: false` (restore defaults).

**US-005**

None. `AskChoice`, `resolve` and the controller options are only widened, so existing controller tests keep compiling and passing.

**US-006**

- `packages/nax/test/unit/tui/chat/ask-card.test.ts`: option-list equality for approvals pins `Yes` / `Yes, this session` / `No`; every non-web approval keeps that list, and only web-exposure fixtures with a row gain the grant options.

### Seams

- US-003 to US-005 and US-006: `approval_requested.webExposureRow` is produced by the nax-agent runtime and read by the controller (admission) and the card (options).
- US-001 to US-005: `WebExposure.grant` is produced by nax-agent and invoked by `ChatHost` through the controller's `trustWeb`.
- US-001 to US-004: the exposure snapshot's `reads`, `readCount` and `trustedThrough` reach `ChatHostState.meta.web` live through `chatHostState`, consumed by the footer, the notices and (through `ChatApp`) the card.
- US-005 to US-006: `ChatAskController.resolve(requestId, choice, throughReadCount)` is called by `AskCard` with the drawn `webReadCount` on a grant choice.

## Acceptance Criteria

### US-001

- [unit] `createWebExposure().snapshot()` returns `reads` as an empty list and `readCount` 0.
- [unit] `createWebExposure().snapshot()` returns `trustedThrough` null and `sandboxEscapeAllowed` false.
- [unit] `createWebExposure` restored from an input with only `exposedAt`, `seenUrls` and `searches` returns `trustedThrough` null from `snapshot()`.
- [unit] `createWebExposure` restored from an input with `WEB_READ_CAP + 1` read entries keeps only the newest `WEB_READ_CAP` in `snapshot().reads`.
- [unit] `recordRead("web__search", [two items], now)` increments `readCount` by 1.
- [unit] `recordRead("web__search", [two items], now)` appends two entries whose `seq` both equal the new `readCount`.
- [unit] `recordRead` stores each entry with `at` equal to `now` as an ISO string.
- [unit] `recordRead("web__search", [], now)` increments `readCount` by 1 and appends no entry.
- [unit] `recordRead` with a title of `WEB_READ_TITLE_MAX + 1` emoji (each a surrogate pair) stores a title of exactly `WEB_READ_TITLE_MAX` whole emoji.
- [unit] `recordRead` notifies each `onChange` listener exactly once per call.
- [unit] After entries past `WEB_READ_CAP` are recorded, `snapshot().reads` holds exactly `WEB_READ_CAP` entries with the oldest dropped.
- [unit] `grant("until-next-read")` on an exposure exposed with one read recorded makes `isTrusted()` return true.
- [unit] On an exposure exposed with one read recorded, after `grant("until-next-read")` one further `recordRead` makes `isTrusted()` return false.
- [unit] `grant("until-next-read", 1)` on an exposure exposed with two reads recorded (`readCount` 2) leaves `isTrusted()` false.
- [unit] `grant("sandbox-escape")` on an exposed exposure sets `snapshot().sandboxEscapeAllowed` true.
- [unit] `grant` on an exposure that is not exposed leaves `snapshot()` unchanged.
- [unit] `grant("until-next-read")` on an exposed exposure whose `readCount` is 0 leaves `isTrusted()` false.
- [unit] `grant("until-next-read", -3)` on an exposure exposed with `readCount` 2 sets `snapshot().trustedThrough` to 0.
- [unit] `grant("until-next-read", Number.NaN)` on an exposure exposed with `readCount` 2 sets `snapshot().trustedThrough` to 2.
- [unit] `recordRead` with a URL longer than `WEB_READ_URL_MAX` code points stores the URL cut to `WEB_READ_URL_MAX` code points.
- [unit] `unvouchedReads()` returns every entry when `trustedThrough` is null.
- [unit] `unvouchedReads()` after `grant("until-next-read")` and one more `recordRead` returns only the entries of that last read.
- [unit] `WEB_READ_CAP` imported from `@nathapp/nax-agent/web` equals 50.

### US-002

- [integration] Running the web provider's search tool with a stub backend returning two results leaves `exposure.snapshot().reads` holding two entries with the results' `title` and `url` and `tool` `"web__search"`.
- [integration] During the search tool's run, the first `onChange` snapshot in which `exposedAt` is set already holds the read entries.
- [integration] Running the fetch tool with a stubbed `fetchWebPage` returning a page titled `Docs` records one entry with `title` `Docs`, the page URL and `tool` `"web__fetch"`.
- [integration] Running the fetch tool with a stubbed page whose `title` is blank records one entry whose `title` is the host of the page URL.
- [integration] Running the search tool with a stub result whose `title` is blank records an entry whose `title` is the host of the result URL.
- [integration] Running the fetch tool with a stubbed page marked `unsupported` leaves `readCount` unchanged.
- [unit] `MetaSchema` parses a meta whose `web` carries the four new fields with valid values and returns them unchanged.
- [unit] `MetaSchema` parses a meta whose `web` lacks the four new fields without error.
- [unit] `MetaSchema` given a `web` whose `trustedThrough` exceeds its `readCount` returns a `web` with `exposedAt` set and `readCount` 0.
- [unit] The fail-closed `web` returned by `MetaSchema` has `reads` empty, `trustedThrough` null and `sandboxEscapeAllowed` false.
- [unit] `MetaSchema` given a `web` with a `reads` entry whose `seq` exceeds `readCount` returns the fail-closed `web`.
- [unit] `MetaSchema` given a `web` with more than `WEB_READ_CAP` read entries returns the fail-closed `web`.
- [unit] `MetaSchema` given a `web` with a read title longer than `WEB_READ_TITLE_MAX` returns the fail-closed `web`.

### US-003

- [unit] `assess()` on an exposed session for a Bash call with command `git push origin main` returns `row` `"git-push"`.
- [unit] `assess()` on an exposed session for a Bash call with `network` `"full"` returns `row` `"full-network"`.
- [unit] `assess()` on an exposed session for a Bash call with `unsandboxed` true returns `row` `"unsandboxed"`.
- [unit] `assess()` on an exposed session for a Bash call with `sandboxed` false returns `row` `"sandbox-off"`.
- [unit] `assess()` on an exposed session for a `web__fetch` of an unseen URL returns `row` `"unseen-url"`.
- [unit] On an exposure exposed with one read recorded, after `exposure.grant("until-next-read")`, `assess()` returns undefined for a `git push` Bash call.
- [unit] On an exposure exposed with one read recorded, after `exposure.grant("until-next-read")` and one more `exposure.recordRead`, `assess()` returns `row` `"git-push"` for a `git push` Bash call.
- [unit] After `exposure.grant("sandbox-escape")`, `assess()` returns undefined for a Bash call with `unsandboxed` true.
- [unit] After `exposure.grant("sandbox-escape")`, `assess()` returns undefined for a Bash call with `network` `"full"`.
- [unit] After `exposure.grant("sandbox-escape")`, `assess()` returns undefined for a Bash call with `sandboxed` false.
- [unit] After `exposure.grant("sandbox-escape")`, `assess()` returns `row` `"git-push"` for a `git push` Bash call that also sets `unsandboxed` true.
- [unit] After `exposure.grant("sandbox-escape")`, `assess()` returns `row` `"unseen-url"` for a `web__fetch` of an unseen URL.
- [unit] On a trusted exposure (one read recorded, then `grant("until-next-read")`), `assess()` returns `row` `"unseen-url"` for a `web__fetch` of an unseen URL.
- [integration] A native session opened with `profile: "full"`, `bashApproval: "escalate"`, `allowUnsandboxedCommands: true` and `hostPorts.webExposure` set to a guard over an exposed `WebExposure` raises, for a Bash call with `unsandboxed` true, an `approval_requested` event with `webExposure` true and `webExposureRow` `"unsandboxed"`.
- [integration] The same session given a `webExposure` port whose `assess` throws raises an `approval_requested` event with `webExposure` true and no `webExposureRow`.
- [integration] The same session with an `askRules` entry matching `git push origin main` and an untrusted exposed guard raises, for Bash `git push origin main` (a policy ask upgraded through `resolveWebAwareAskOutcome`), an `approval_requested` event with `webExposure` true and `webExposureRow` `"git-push"`.
- [integration] The same session with an `askRules` entry matching `git push origin main`, its exposure given one recorded read and then `grant("until-next-read")`, raises for Bash `git push origin main` an `approval_requested` event whose `webExposure` is absent.
- [unit] `WebGuardRow` imported from `@nathapp/nax-agent/internal` types the value `"git-push"`.

### US-004

- [unit] `chatHostState` for a handle whose `web.exposure` has recorded a read while `handle.meta.web` is still unexposed returns `meta.web` with `exposedAt` set and the read in `reads`.
- [unit] `chatHostState` for a handle without web returns `meta.web` equal to the handle's `meta.web`.
- [unit] `sessionWebSnapshot` returns a `reads` array that is a different instance from the exposure snapshot's and equal to it element by element.
- [unit] `footerSegments` for a state whose `meta.web.exposedAt` is set and `searches` is 3 returns a left side whose segment after `mode` has role `web` and text `web 3 searches`.
- [unit] `footerSegments` for a state with no `meta.web` returns a left side with no `web` role.
- [unit] `footerSegments` with hint `quit` for an exposed state returns a left side with no `web` role.
- [unit] `fittedFooterModel` for an exposed state at a width that forces the model and context to drop still draws `web` on the left side.
- [unit] `fittedFooterModel` for an exposed state at a width that drops the `web` segment still draws the mode.
- [integration] Rendering `ChatApp` with a host whose state is exposed draws a footer row containing `web`.
- [unit] `useSwitchNotices` re-rendered within one `sessionId` from an unexposed `meta.web` to an exposed one whose newest read is titled `Docs` at `https://example.com/docs` appends exactly one notice starting `This session read web content (Docs - https://example.com/docs).`
- [unit] That exposure notice text ends with `Start a new session to clear this.`
- [unit] `useSwitchNotices` re-rendered into an exposed state with no read entries appends the exposure notice without a parenthetical.
- [unit] `useSwitchNotices` mounted on a state that is already exposed appends no notice.
- [unit] `useSwitchNotices` re-rendered across a `sessionId` change into an exposed state appends no exposure notice.
- [unit] `useSwitchNotices` re-rendered from a trusted `meta.web` to one whose `readCount` exceeds `trustedThrough`, newest read a `web__search` titled `Result` at `https://r.example/a`, appends exactly one notice `web trust ended: web__search returned new content (Result - https://r.example/a)`.
- [unit] `useSwitchNotices` re-rendered from an untrusted `meta.web` to one with a higher `readCount` appends no trust-ended notice.
- [unit] An exposure notice for a read whose title contains an ESC control sequence carries the title with that sequence removed.
- [unit] A trust-ended notice for a read whose URL contains an ESC control sequence carries the URL with that sequence removed.

### US-005

- [unit] `ChatAskController.resolve(id, "allow_web_until_read", 4)` on an open web-exposure approval with row `"unsandboxed"` calls `trustWeb` once with `"until-next-read"` and 4.
- [unit] The same resolve answers the request with decision `allow` after `trustWeb` returns.
- [unit] `resolve(id, "allow_web_escape")` on an open web-exposure approval with row `"full-network"` calls `trustWeb` once with `"sandbox-escape"` and answers allow.
- [unit] `resolve(id, "allow_web_escape")` on an open web-exposure approval with row `"git-push"` answers allow and does not call `trustWeb`.
- [unit] `resolve(id, "allow_web_until_read")` on an open web-exposure approval with row `"unseen-url"` answers allow and does not call `trustWeb`.
- [unit] `resolve(id, "allow_web_until_read")` on an approval without `webExposure` answers allow and does not call `trustWeb`.
- [unit] `resolve(id, "allow_web_until_read")` on a controller built without `trustWeb` answers allow.
- [unit] `canRemember` returns false for a web-exposure approval.
- [integration] A `ChatHost` from `makeChatWebHarness` whose session web is exposed, fed a web-exposure `approval_requested` event with row `"unsandboxed"` and then `asks.resolve(requestId, "allow_web_escape")`, leaves `web.exposure.snapshot().sandboxEscapeAllowed` true.
- [integration] The same host resolving with `"allow_web_until_read"` and the current `readCount` leaves `web.exposure.isTrusted()` true.
- [integration] After that `"allow_web_escape"` resolve, `web.guard.assess` for a Bash call with `unsandboxed` true and `sandboxed` true returns undefined.
- [integration] A `ChatHost` whose open handle has no web, resolving a web-exposure approval with `"allow_web_escape"`, answers the request with decision `allow`.

### US-006

- [unit] `askCardModel` for an approval with `webExposure` true and `unsandboxed` true returns title `Bash command · outside the sandbox · web content read`.
- [unit] `askCardModel` for an unsandboxed approval without `webExposure` returns title `Bash command · outside the sandbox`.
- [unit] `askCardModel` for a web-exposure approval with row `"unsandboxed"` and one `webReads` entry returns option choices `allow_once`, `allow_web_escape`, `allow_web_until_read`, `deny` in that order.
- [unit] `askCardModel` for a web-exposure approval with row `"unsandboxed"` and no `webReads` returns option choices `allow_once`, `allow_web_escape`, `deny`.
- [unit] `askCardModel` for a web-exposure approval with row `"git-push"` and one `webReads` entry returns option choices `allow_once`, `allow_web_until_read`, `deny`.
- [unit] `askCardModel` for a web-exposure approval with row `"unseen-url"` returns option choices `allow_once`, `deny`.
- [unit] `askCardModel` for a web-exposure approval with no row returns option choices `allow_once`, `deny`.
- [unit] `askCardModel` for a non-web approval called without `webReads` returns today's options and an empty `webReadRows`.
- [unit] `askCardModel` for a web-exposure approval given 5 `webReads` returns `webReadRows` whose first row is `+2 earlier` followed by the 3 newest reads, newest last.
- [unit] A read row for a title longer than half the inner width cuts the title at its end with `…` to at most half the width.
- [unit] A read row for an over-long URL keeps the URL's host and last path segment with `…` in the middle.
- [unit] A read row for a title containing an ESC control sequence draws the title with that sequence removed.
- [unit] Drawing a web-exposure approval with 3 read rows and a 10-line command at a height that withholds body rows still draws all 3 read rows and every option.
- [unit] `measureAskCard` for a web-exposure approval with 3 read rows returns a `minimum` exactly 3 greater than for the same approval with no read rows.
- [unit] Pressing the key of `Yes, and trust web content until the next web read` on a card whose model `webReadCount` is 4 calls the controller's `resolve` with that request, `"allow_web_until_read"` and 4.
- [unit] `ChatApp` rendering an open web-exposure ask passes the host state's unvouched reads to the card, so the card draws a row for a read recorded after the turn started.
