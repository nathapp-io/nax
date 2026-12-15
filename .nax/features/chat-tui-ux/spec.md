# SPEC: Reliable interaction and recovery in nax chat

## Summary
Deliver the 15 findings from the 15 December 2026 chat audit as one change to the existing interactive chat experience in packages/nax. Keep control of decisions with the user, show accurate progress and outcomes, and make every active choice reachable in a small terminal.

## Motivation
In a fresh terminal, delayed discovery leaves a blank screen and late debug output displaces the header. Ctrl+C loses unsent text. Permission controls can grant more than expected. Help can reset a session, a failed turn becomes an unexplained message on resume, and capped pickers hide work. Clipboard, empty states and low contrast make the remaining feedback unreliable.

## Design

### Approach
Keep the existing Ink screen and host. Test the decisions at the keyboard, session event and command boundaries with injected hosts, controlled clocks, deferred promises and captured frames. Simulate signals through injected handlers and capture output in memory without spawning the CLI or sending real signals. Use the existing package gate and scoped test conventions. There is no new package, persistence format or service.

### CLI Behavior
The interactive chat command retains its arguments and trust gate. Example before mounting on an interactive terminal, on stderr, is “Starting chat · Ctrl+C to cancel”. The alternate screen and final session summary use stdout. Exit codes remain 0 on normal completion, 1 on ordinary startup errors and 2 on trust refusal. Startup interrupt uses 130.

### Failure Handling
US-001 distinguishes optional ACP failure from fatal setup. US-002 through US-005 keep ambiguous input reversible. US-006 treats unknown history conservatively. US-007 and US-008 distinguish visibility from availability. US-009 reports transport evidence without claiming success from an unacknowledged escape sequence. No new automatic retries.

### Integration
Locations below are relative to packages/nax/src. Baselines locate the current code only. Implement the targets.

Read-only references include chat/chat-mode.ts for full-mode sandbox posture, chat/ask-controller.ts for web exceptions and the existing session history messages. The agent reopen path restores interrupted status, so ordinary failures cannot be reconstructed from lastTurn alone.

- Baseline: cli/chat.ts chatCommand awaits composition and chatLogger can write debug to stderr. Target: trusted startup owns a temporary progress line and hands terminal ownership to the renderer.
- Baseline: tui/chat/useChatKeys.ts closes on idle interrupt and cycles modes directly. Target: guard pending work and preview widening before committing it. The draft and attachment state live in ChatApp.
- Baseline: tui/chat/AskCard.tsx starts approvals at index zero. Target: neutral focus for each approval request, preserving the separate question and choice paths.
- Baseline: tui/chat/useChatPicker.ts executes Help entries directly. Target: stage disruptive entries and explain activation. Keep the empty catalogue fallback local to the chat command.
- Baseline: tui/chat/session-transcript.ts sessionTranscript builds opening rows from replayHistory. Target: recover the latest known failure by session or show a neutral unanswered turn. Example private state per mounted screen is a map keyed by session ID with a failure category, updated on terminal events and cleared for that session on subsequent success.
- Baseline: tui/chat/picker-model.ts pickerModel derives models from the catalogue and caps feature and job entries. Target: include missing current models, search all feature names before limiting, and window all active jobs.
- Baseline: tui/chat/use-clipboard-feedback.ts immediately counts text and clipboard.ts discards transport results. Target: settle visible feedback from observed outcomes with a per-request generation guard.
- Baseline: tui/chat/theme.ts resolves light palette tokens. Target: readable foreground contrast on supported light surfaces.

## Out of Scope

- Preserve provider authorization, sandbox enforcement, trust policy and web grant rules. This change affects the interaction that requests consent.
- Preserve persisted session schemas, storage locks, credentials and retention. Cross-process recovery is limited to evidence already recorded.
- Keep existing dependencies, CLI flags, provider protocols and terminal transports.
- Exclude changes to discovery timeouts, job scheduling, task execution, agent routing and paid provider access.
- Exclude new global configuration, repository rule edits and operating system clipboard readback.
- US-006 only: Exact failure reconstruction after a restart is deferred because ordinary error outcomes are absent from reopened lastTurn.
- US-009 only: Remote clipboard delivery verification is deferred because OSC 52 writes lack acknowledgements.

## Stories

**US-001: Own startup and terminal diagnostics (H2, M1).** No dependencies. Workdir: `packages/nax`.

**US-002: Protect idle drafts on exit (H1).** No dependencies. Workdir: `packages/nax`.

**US-003: Preview permission widening (H3).** Depends on US-002. Workdir: `packages/nax`.

**US-004: Require deliberate approval (H4).** No dependencies. Workdir: `packages/nax`.

**US-005: Make Help actions and empty skills explicit (M2, L1, L2).** Depends on US-002, US-003. Workdir: `packages/nax`.

**US-006: Recover failed and unanswered turns (M4, M5).** No dependencies. Workdir: `packages/nax`.

**US-007: Discover active models and older features (M3, L3).** Depends on US-003. Workdir: `packages/nax`.

**US-008: Keep running jobs reachable (M6).** Depends on US-007. Workdir: `packages/nax`.

**US-009: Report clipboard outcomes accurately (M7).** No dependencies. Workdir: `packages/nax`.

**US-010: Improve light palette contrast (L4).** No dependencies. Workdir: `packages/nax`.

### Context Files

**US-001**
- `packages/nax/src/cli/chat.ts`
- `packages/nax/src/chat/acp/acp-catalog.ts`
- `packages/nax/src/tui/chat/index.ts`
- `packages/nax/test/unit/cli/chat.test.ts`

**US-002**
- `packages/nax/src/tui/chat/ChatApp.tsx`
- `packages/nax/src/tui/chat/useChatKeys.ts`
- `packages/nax/src/tui/chat/ChatInput.tsx`
- `packages/nax/src/tui/chat/use-image-attach.ts`
- `packages/nax/src/tui/chat/use-clipboard-feedback.ts`

**US-003**
- `packages/nax/src/tui/chat/useChatKeys.ts`
- `packages/nax/src/tui/chat/ChatApp.tsx`
- `packages/nax/src/tui/chat/picker-model.ts`
- `packages/nax/src/tui/chat/Picker.tsx`
- `packages/nax/src/tui/chat/chat-status.ts`

**US-004**
- `packages/nax/src/tui/chat/AskCard.tsx`
- `packages/nax/src/tui/chat/ask-card.ts`
- `packages/nax/src/tui/chat/ask-card-web.ts`
- `packages/nax/src/tui/chat/ChatApp.tsx`

**US-005**
- `packages/nax/src/tui/chat/useChatPicker.ts`
- `packages/nax/src/tui/chat/help-text.ts`
- `packages/nax/src/tui/chat/help-picker.ts`
- `packages/nax/src/tui/chat/slash-commands.ts`
- `packages/nax/src/tui/chat/ChatApp.tsx`

**US-006**
- `packages/nax/src/tui/chat/session-transcript.ts`
- `packages/nax/src/tui/chat/ChatApp.tsx`
- `packages/nax/src/tui/chat/transcript-model.ts`
- `packages/nax/src/tui/chat/turn-stats.ts`
- `packages/nax/src/tui/chat/history-replay.ts`

**US-007**
- `packages/nax/src/tui/chat/picker-model.ts`
- `packages/nax/src/tui/chat/Picker.tsx`
- `packages/nax/src/tui/chat/useChatPicker.ts`
- `packages/nax/src/tui/chat/feature-list.ts`
- `packages/nax/src/chat/recent-models.ts`

**US-008**
- `packages/nax/src/tui/chat/picker-model.ts`
- `packages/nax/src/tui/chat/Picker.tsx`
- `packages/nax/src/tui/chat/useChatPicker.ts`
- `packages/nax/src/tui/chat/job-panel-entries.ts`

**US-009**
- `packages/nax/src/tui/chat/clipboard.ts`
- `packages/nax/src/tui/chat/use-clipboard-feedback.ts`
- `packages/nax/src/tui/chat/ChatApp.tsx`
- `packages/nax/src/tui/chat/chat-status.ts`
- `packages/nax/src/tui/chat/footer-segments.ts`

**US-010**
- `packages/nax/src/tui/chat/theme.ts`
- `packages/nax/src/tui/chat/styled-line.tsx`
- `packages/nax/src/tui/chat/syntax.ts`

### Creates

None. Extend existing modules and test suites.

### Modifies

**US-001**
- `packages/nax/test/unit/cli/chat.test.ts` — Allow a temporary startup SIGINT handler to be registered and released while still verifying exactly one release of each mounted SIGHUP and SIGTERM handler.

**US-003**
- `packages/nax/test/ui/chat/chat-app-session.test.tsx` — Confirm widening before expecting exactly one actual mode notice.
- `packages/nax/test/ui/chat/chat-app-kitty-keys.test.tsx` — Require a confirming Shift+Tab for both encodings before full mode, retaining immediate narrowing.
- `packages/nax/test/ui/chat/effort-keys.test.tsx` — Replace one-press full and two-press reversal with preview, confirm and cancel steps while retaining queued effort merging.
- `packages/nax/test/ui/chat/chat-compact.test.tsx` — Confirm the queued full switch before testing that compaction delays it.
- `packages/nax/test/ui/chat/chat-asks-keys.test.tsx` — Use confirmed full switches for mode warnings, queued reversal, lock, rollback and retry assertions.
- `packages/nax/test/ui/chat/chat-jobs.test.tsx` — Confirm the switch before testing blocked notice delivery during the host lock.
- `packages/nax/test/ui/chat/jobs-opener.test.tsx` — Confirm widening before checking footer exclusion under the switch lock.
- `packages/nax/test/ui/chat/picker.test.tsx` — Replace immediate Shift+Tab widening over a picker with preview followed by confirmation.

**US-004**
- `packages/nax/test/ui/chat/ask-card.test.tsx` — Replace initial Yes pointer and implicit Return grant with neutral focus and explicit selection, preserving numeric and letter shortcuts.
- `packages/nax/test/ui/chat/chat-app-layout.test.tsx` — Replace the initial Yes pointer assertion with neutral approval rows while preserving bounded layout.

**US-005**
- `packages/nax/test/unit/tui/chat/help-text.test.ts` — Update exact key rows for draft quit, permission preview and queue versus history navigation while retaining row order.
- `packages/nax/test/ui/chat/chat-help-overlay-keys.test.tsx` — Replace the final queue-only Up row expectation with queue and history guidance.
- `packages/nax/test/unit/tui/chat/slash-commands-copy.test.ts` — Replace the copy description literal with response index guidance.

**US-007**
- `packages/nax/test/ui/chat/picker.test.tsx` — Reopening with two discovered models and model-a active restores three rows with the override last and an empty query.

**US-008**
- `packages/nax/test/unit/tui/chat/picker-model-jobs.test.ts` — Replace the total 20-entry ceiling for running jobs with complete active reachability and correct ended overflow.

**US-009**
- `packages/nax/test/ui/chat/chat-app-layout.test.tsx` — Replace immediate copied counts and failure success assertions with pending, acknowledged or unconfirmed state and dismissal.
- `packages/nax/test/ui/chat/copy-command.test.tsx` — OSC-only Linux replies and code blocks report requested status while preserving exact OSC payloads.
- `packages/nax/test/unit/tui/chat/clipboard.test.ts` — Replace undefined transport returns with outcome assertions while preserving invocation order and best-effort fallbacks.

**US-010**
- `packages/nax/test/unit/tui/chat/theme.test.ts` — Replace light muted, success and syntaxComment hex expectations with darker accessible values while preserving other tokens.

### Seams

No new cross-story exports. Dependencies order changes to existing keyboard state and picker rendering. Verify through the mounted chat, with host calls captured at the boundary.


## Acceptance Criteria

### US-001

1. [integration] With trust granted and discovery held pending, chatCommand writes “Starting chat · Ctrl+C to cancel” to interactive stderr before discovery settles.
2. [integration] With trust refused, chatCommand exits 2 before any progress announcement.
3. [integration] In chatCommand, during trusted startup before renderer handoff, SIGINT exits with code 130.
4. [integration] In chatCommand, a cancelled startup whose delayed discovery settles never mounts renderChat.
5. [integration] In chatCommand, after handoff, Ctrl+C reaches the mounted ChatApp idle exit handler exactly once.
6. [integration] A fatal setup error from chatCommand exits 1.
7. [integration] On fatal setup failure chatCommand reports its error on stderr after clearing progress.
8. [integration] In chatCommand, during a mounted chat, two late ACP probe debug failures leave captured stderr unchanged with either fallback or initialized logging.
9. [integration] After two late ACP probes fail during chatCommand, an 80×24 terminal capture still shows the project header above the transcript with the footer last.
10. [integration] In chatCommand, opening /model after an unavailable installed ACP offer with a known failure reason shows the affected agent’s availability note.
11. [integration] On normal quit, chatCommand returns success with the session summary on stdout after screen restoration.
12. [integration] After a trusted startup cancellation with an acquired host, chatCommand releases the host exactly once.
13. [integration] In chatCommand, with stderr redirected the startup path emits no transient progress control bytes.
14. [integration] In chatCommand, on normal handoff the progress line is cleared before the first interactive frame.

### US-002

1. [integration] With the composer focused and an idle text draft, first Ctrl+C in ChatApp leaves the full draft editable.
2. [integration] With just a pending image, first Ctrl+C in ChatApp preserves the attachment.
3. [integration] In ChatApp, a guarded exit shows “Ctrl+C again to discard” even at 32×10.
4. [integration] In ChatApp, a second Ctrl+C within two seconds on the unchanged idle draft reaches the existing close path once.
5. [integration] In ChatApp, with active jobs the confirmed discard still honors a refused host close confirmation.
6. [integration] In ChatApp, after Escape cancels the draft-exit warning, the next Ctrl+C starts a new warning.
7. [integration] In ChatApp, after editing the armed draft, the next Ctrl+C starts a new warning.
8. [integration] In ChatApp, at or beyond two seconds the next idle Ctrl+C arms a fresh warning.
9. [integration] With no draft or jobs one idle Ctrl+C closes ChatApp.
10. [integration] In ChatApp, during a running turn with draft text the first Ctrl+C cancels the turn.
11. [integration] In ChatApp, after that turn settles the next Ctrl+C protects the unsent draft.

### US-003

1. [integration] In ChatApp, at 32×10, 42×12 and 80×24 the highlighted /mode full option describes “Fewer prompts” without clipping that phrase.
2. [integration] In ChatApp, at 32×10, 42×12 and 80×24 an available sandbox is shown as “Sandbox on” in the full preview.
3. [integration] In ChatApp, at 32×10, 42×12 and 80×24 an unavailable sandbox is shown as “Outside sandbox” in the full preview.
4. [integration] In ChatApp, with sandbox disabled or ChatHostState.sandbox absent the full preview reads “Sandbox off”.
5. [integration] In ChatApp, the full preview makes the web approval exception readable at 32×10, 42×12 and 80×24, for example “Web may ask”.
6. [integration] In ChatApp, from guarded mode a first Shift+Tab shows a full preview without switching, including Kitty input and when a picker is open.
7. [integration] In ChatApp, a second consecutive Shift+Tab strictly before the two-second deadline while idle calls host.switchTo once with mode full.
8. [integration] In ChatApp, Escape from preview leaves guarded mode active.
9. [integration] In ChatApp, at or beyond two seconds a further Shift+Tab opens a fresh preview.
10. [integration] In ChatApp, an intervening printable key cancels preview before ordinary dispatch.
11. [integration] In ChatApp, from full mode a single Shift+Tab switches directly to guarded.
12. [integration] In ChatApp, during a turn or compaction a lone preview expires without queuing full.
13. [integration] In ChatApp, two consecutive Shift+Tabs strictly before the two-second deadline while busy defer the full switch until settlement.
14. [integration] In ChatApp, a queued effort change and confirmed full switch produce one combined host.switchTo on settlement.
15. [integration] In ChatApp, one further Shift+Tab after confirmed queued full restores the guarded target.
16. [integration] In ChatApp, choosing full with Enter in /mode applies the displayed selection once.
17. [integration] A rejected full switch leaves ChatApp in guarded mode with a retryable error.
18. [integration] In ChatApp, while widening is armed at 32×10, the visible action reads “Shift+Tab again for full”.
19. [integration] In ChatApp, a pending approval takes priority over Shift+Tab, leaving permission mode unchanged.
20. [integration] In ChatApp, Turn settlement before confirmation disarms the pending busy preview.
21. [integration] In ChatApp, after an approval appears during preview and is dismissed, the next Shift+Tab starts a new preview without committing full.

### US-004

1. [integration] A fresh AskCard for an ordinary approval shows no affirmative pointer.
2. [integration] In AskCard, Return before explicit selection leaves an ordinary approval pending.
3. [integration] In AskCard, Return before explicit selection leaves a web exposure approval pending.
4. [integration] In AskCard, when an approval takes focus between draft input and Return, the draft survives unchanged.
5. [integration] In AskCard, Down from neutral then Return grants allow_once for the ordinary approval.
6. [integration] In AskCard, Up from neutral then Return denies the ordinary approval.
7. [integration] In AskCard, Down twice then Return on a rememberable ordinary approval grants allow_session.
8. [integration] In AskCard, Escape on a neutral approval resolves deny.
9. [integration] In AskCard, numeric 1 on a neutral ordinary approval resolves allow_once.
10. [integration] In AskCard, the a shortcut resolves allow_once on a neutral ordinary approval.
11. [integration] In AskCard, the s shortcut leaves a non-rememberable approval pending.
12. [integration] In AskCard, a replacement request ID in the mounted card starts neutral even after the previous selection moved.
13. [integration] In AskCard, typing an answer followed by Return still submits a free-text question.

### US-005

1. [integration] On an ordinary command row /help displays “Enter runs” alongside the Escape hint at 80 columns.
2. [integration] In /help, Enter on /cost in Help displays session cost once.
3. [integration] In /help, the /clear and /quit rows in Help advertise “Enter stages”.
4. [integration] In /help, Return on either disruptive Help row puts its exact command in the editable prompt.
5. [integration] In /help, the first Return on /clear in Help leaves the current session intact.
6. [integration] In /help, the first Return on /quit in Help leaves the host open.
7. [integration] In /help, submitting the staged /clear as a typed command starts a fresh conversation.
8. [integration] In /help, submitting the staged /quit follows ordinary host close confirmation.
9. [integration] In /help, Return on the Keyboard heading dismisses Help without dispatching a command.
10. [integration] In /help, the Up key row in Help explains queued editing before history recall from an empty prompt.
11. [integration] In /help, the Ctrl+C row distinguishes draft discard confirmation from running interruption.
12. [integration] In /help, the Shift+Tab row explains confirming full mode.
13. [integration] In /help, the /copy row explains the optional N with 1 meaning latest.
14. [integration] With no skills or relevant diagnostics, /skills displays “No skills discovered”.
15. [integration] With a discovery diagnostic and no skills, /skills shows the diagnostic instead of the empty fallback.

### US-006

1. [integration] For a top-level errored turn_end with error.code equal to fail-auth, ChatApp shows “Auth failed · /model” as the final visible transcript row at 32×10 with a single-line recalled draft.
2. [integration] In ChatApp, widening the 32×10 fail-auth error frame to 81×24 exposes the original provider error detail.
3. [integration] In ChatApp, a top-level errored turn_end with an error code other than fail-auth or an absent error object shows “Turn failed · Up to edit” at 32×10 for a user prompt.
4. [integration] After /clear and /resume of a session with an errored top-level turn_end within one ChatApp mount, the opening transcript identifies the previous failed turn.
5. [integration] In ChatApp, a later completed turn in a previously failed session supersedes the failure notice on subsequent resume.
6. [integration] In ChatApp, a different saved session with a completed answer opens without the previous session’s error.
7. [integration] In ChatApp, on fresh launch with only a final unanswered user message and unknown outcome, the resumed transcript says “No reply recorded · check /model”.
8. [integration] In ChatApp, an interrupted resume keeps the host interruption notice in preference to the unknown-outcome fallback.
9. [integration] In ChatApp, resuming an empty history draws the normal welcome without an unanswered warning.
10. [integration] In ChatApp, resuming after failure makes zero automatic retries of the user message.
11. [integration] In ChatApp, Up on the empty live composer after fail-auth recalls the original draft.
12. [integration] In ChatApp, a nested subagent failure under a successful parent leaves no parent failure notice on resume.
13. [integration] In ChatApp, a later cancelled or timed_out parent turn supersedes an older failure for the same session.
14. [integration] In ChatApp, a later interrupted turn takes precedence over an older cached failure with the existing host interruption message.

**Out of scope:** Exact failure reconstruction after restart requires additional persisted status.

### US-007

1. [integration] In /model a nonempty current openai/gpt-4o absent from discovery appears once as a current override appended after all recent and discovered rows.
2. [integration] In /model, filtering by gpt-4o finds the active openai/gpt-4o override missing from discovery.
3. [integration] In /model, a current openai/gpt-4o override missing from discovery is labelled “Not discovered”.
4. [integration] In /model, with the current base also in recents and discovery, pickerModel emits just one matching row.
5. [integration] In /model, an empty currentModel adds no synthetic row.
6. [integration] In /model, a non-current recent base missing from discovery stays excluded.
7. [integration] In /feature with 31 specs, typing a unique case-insensitive name fragment of the oldest returns that spec.
8. [integration] In /feature, a query matching 35 features yields the newest 30 matches.
9. [integration] In /feature, clearing the feature filter restores the unfiltered newest 30.
10. [integration] In /feature, a nonmatching feature query displays “No matching features”.
11. [integration] In /feature, Return on the filtered oldest feature loads its own spec once.
12. [integration] Escape while filtered dismisses /feature without sending.

### US-008

1. [integration] In /jobs, for 20 running records pickerModel offers 20 distinct active choices.
2. [integration] For 21 running records the /jobs picker can reach the oldest running ID using paging or arrows.
3. [integration] In /jobs, pressing Return on the oldest of 21 running jobs requests its log by the correct ID.
4. [integration] In /jobs, a 21-active list indicates all 21 running in the picker count.
5. [integration] In /jobs, for 19 running and four ended records pickerModel includes only the newest ended row.
6. [integration] For 19 running and four ended records the /jobs picker reports three ended rows hidden.
7. [integration] In /jobs, with 21 running and two ended the count discloses two hidden ended rows.
8. [integration] In /jobs, for ended records alone, the hidden count includes every row beyond the newest five.
9. [integration] In /jobs, equal start times across running jobs and tasks retain ascending ID order.
10. [integration] In /jobs, a registry warning keeps precedence over counts.
11. [integration] In /jobs, with no records the existing no jobs or tasks note remains visible.
12. [integration] In /jobs, with a single running job, no ended jobs and no warning, pickerModel keeps its count note undefined.

### US-009

1. [integration] In ChatApp, with only OSC 52 available, /copy reports “Copy requested” after writing the response.
2. [integration] In ChatApp, the code-block picker sends only the selected code to the clipboard transport.
3. [integration] In ChatApp, a pending macOS mouse copy shows “Copy requested” before pbcopy settles.
4. [integration] In ChatApp, a zero pbcopy exit confirms “copied 5 chars” for hello.
5. [integration] In ChatApp, a nonzero pbcopy exit with no successful local helper reports “Copy unconfirmed · select text”.
6. [integration] In ChatApp, a rejected pbcopy with no successful local helper reports “Copy unconfirmed · select text”.
7. [integration] In ChatApp, a successful tmux buffer load alone reports “Saved to tmux” without claiming system clipboard delivery.
8. [integration] In ChatApp, a failed tmux load with no other local helper reports “Copy unconfirmed · select text”.
9. [integration] In ChatApp, successful pbcopy takes precedence over a failed tmux load.
10. [integration] In ChatApp, successful tmux plus failed pbcopy reports only the tmux buffer result.
11. [integration] In ChatApp, a subsequent key dismisses feedback even when the earlier helper settles later.
12. [integration] In ChatApp, a subsequent mouse press dismisses feedback even when the earlier helper settles later.
13. [integration] In ChatApp, a slower older helper completion cannot overwrite the newest copy result.
14. [integration] In ChatApp, a throwing OSC writer with no local helper produces the unconfirmed fallback.
15. [integration] In ChatApp, with tmux and macOS available, an OSC write exception still permits both helpers to run in tmux then pbcopy order.
16. [integration] In ChatApp, following an OSC write exception, helper outcomes follow the same precedence as after a successful OSC write, with pbcopy success first, then tmux success, otherwise unconfirmed.

**Out of scope:** OSC 52 remote delivery verification has no acknowledgement channel.

### US-010

1. [unit] With colorLevel 3 and COLORFGBG ending in 15, the resolveChatTheme muted token reaches sRGB contrast of at least 4.5 to 1 on white and each light diffAdd, diffRemove and userBand background.
2. [unit] In resolveChatTheme, with colorLevel 3 and COLORFGBG ending in 15 the success token reaches 4.5 to 1 on white and the light diffAdd, diffRemove and userBand backgrounds.
3. [unit] In resolveChatTheme, with colorLevel 3 and COLORFGBG ending in 15 syntaxComment reaches 4.5 to 1 on white and the light diffAdd, diffRemove and userBand backgrounds.
4. [unit] In resolveChatTheme, the dark truecolor theme retains its existing muted, success and syntaxComment triplet.
5. [unit] In resolveChatTheme, with NO_COLOR set, the unavailable sandbox warning remains readable as text.
