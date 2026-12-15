# Phase 9 PRD fidelity review

**Verdict** — PASS with one minor context addition. No blockers or major findings.

**Phases run** — 1 of 9 (--phase 9: phases 1-8 skipped by request)

## Phase 9 summary

The final native-codex-ds PRD preserves all 133 behavioral criteria under their original story and ordinal. There are no orphan criteria. Comparison ignores mechanism tags and Markdown backticks. US-003 AC20 has only a capitalization change. US-010 AC5 makes the renderer explicit and uses NO_COLOR=1. This is faithful because the theme resolver supplies colors while the screen renders the unavailable-sandbox text.

All 10 stories target packages/nax and remain pending. All five dependency edges match. All 45 context references exist and survived. All 20 modification entries preserve path and reason under the right story. All seven exclusions survived, including the two story-specific prefixes. No expected files, new cross-story exports, static meta criteria or deletion-only story are required.

**Minor** — US-010 adds existing chat-status.ts and theme.test.ts as context. Both support the contrast and warning checks. Neither is a new file. Keep both.

## Correction and invocation checks

- The model override is last in US-007 AC1. The picker reopen test is authorized independently under US-007.
- US-003 AC4, AC7, AC9 and AC20–21 cover missing sandbox state, timing and invalidation. The mounted ChatApp route reaches useChatKeys, which calls host.switchTo through runControl when unlocked or after finishTurn for the busy path. The preview guard is the new behavior.
- US-006 AC3 and AC12–14 distinguish absent errors, child events and later outcomes. Session restoration relies on known screen evidence or a neutral transcript fallback.
- US-008 AC3 reaches jobs.logTail via the selected live job ID in useChatPicker. The fixture needs a job present in the registry distinct from any task ID. AC12 preserves singleton behavior.
- US-009 AC14–16 cover throwing OSC writers and helper precedence. Copy selection reaches the clipboard through ChatApp and useClipboardFeedback. Tests inject transport results.
- US-001 uses trusted interactive launch with pending discovery for cancellation. US-002 preserves the close guard. US-004 approval resolution and US-005 command staging use existing controller and typed submission boundaries. No new invocation or symbol spelling introduced by the planner breaks these paths.

## Criterion mapping

Each row names the destination in userStories by ID and one-based acceptanceCriteria position.

| Spec | PRD | Result | Spec behavior |
|---|---|---|---|
| US-001 AC1 | US-001 AC1 | Preserved | With trust granted and discovery held pending, chatCommand writes “Starting chat · Ctrl+C to cancel” to interactive stderr before discovery settles. |
| US-001 AC2 | US-001 AC2 | Preserved | With trust refused, chatCommand exits 2 before any progress announcement. |
| US-001 AC3 | US-001 AC3 | Preserved | In chatCommand, during trusted startup before renderer handoff, SIGINT exits with code 130. |
| US-001 AC4 | US-001 AC4 | Preserved | In chatCommand, a cancelled startup whose delayed discovery settles never mounts renderChat. |
| US-001 AC5 | US-001 AC5 | Preserved | In chatCommand, after handoff, Ctrl+C reaches the mounted ChatApp idle exit handler exactly once. |
| US-001 AC6 | US-001 AC6 | Preserved | A fatal setup error from chatCommand exits 1. |
| US-001 AC7 | US-001 AC7 | Preserved | On fatal setup failure chatCommand reports its error on stderr after clearing progress. |
| US-001 AC8 | US-001 AC8 | Preserved | In chatCommand, during a mounted chat, two late ACP probe debug failures leave captured stderr unchanged with either fallback or initialized logging. |
| US-001 AC9 | US-001 AC9 | Preserved | After two late ACP probes fail during chatCommand, an 80×24 terminal capture still shows the project header above the transcript with the footer last. |
| US-001 AC10 | US-001 AC10 | Preserved | In chatCommand, opening /model after an unavailable installed ACP offer with a known failure reason shows the affected agent’s availability note. |
| US-001 AC11 | US-001 AC11 | Preserved | On normal quit, chatCommand returns success with the session summary on stdout after screen restoration. |
| US-001 AC12 | US-001 AC12 | Preserved | After a trusted startup cancellation with an acquired host, chatCommand releases the host exactly once. |
| US-001 AC13 | US-001 AC13 | Preserved | In chatCommand, with stderr redirected the startup path emits no transient progress control bytes. |
| US-001 AC14 | US-001 AC14 | Preserved | In chatCommand, on normal handoff the progress line is cleared before the first interactive frame. |
| US-002 AC1 | US-002 AC1 | Preserved | With the composer focused and an idle text draft, first Ctrl+C in ChatApp leaves the full draft editable. |
| US-002 AC2 | US-002 AC2 | Preserved | With just a pending image, first Ctrl+C in ChatApp preserves the attachment. |
| US-002 AC3 | US-002 AC3 | Preserved | In ChatApp, a guarded exit shows “Ctrl+C again to discard” even at 32×10. |
| US-002 AC4 | US-002 AC4 | Preserved | In ChatApp, a second Ctrl+C within two seconds on the unchanged idle draft reaches the existing close path once. |
| US-002 AC5 | US-002 AC5 | Preserved | In ChatApp, with active jobs the confirmed discard still honors a refused host close confirmation. |
| US-002 AC6 | US-002 AC6 | Preserved | In ChatApp, after Escape cancels the draft-exit warning, the next Ctrl+C starts a new warning. |
| US-002 AC7 | US-002 AC7 | Preserved | In ChatApp, after editing the armed draft, the next Ctrl+C starts a new warning. |
| US-002 AC8 | US-002 AC8 | Preserved | In ChatApp, at or beyond two seconds the next idle Ctrl+C arms a fresh warning. |
| US-002 AC9 | US-002 AC9 | Preserved | With no draft or jobs one idle Ctrl+C closes ChatApp. |
| US-002 AC10 | US-002 AC10 | Preserved | In ChatApp, during a running turn with draft text the first Ctrl+C cancels the turn. |
| US-002 AC11 | US-002 AC11 | Preserved | In ChatApp, after that turn settles the next Ctrl+C protects the unsent draft. |
| US-003 AC1 | US-003 AC1 | Preserved | In ChatApp, at 32×10, 42×12 and 80×24 the highlighted /mode full option describes “Fewer prompts” without clipping that phrase. |
| US-003 AC2 | US-003 AC2 | Preserved | In ChatApp, at 32×10, 42×12 and 80×24 an available sandbox is shown as “Sandbox on” in the full preview. |
| US-003 AC3 | US-003 AC3 | Preserved | In ChatApp, at 32×10, 42×12 and 80×24 an unavailable sandbox is shown as “Outside sandbox” in the full preview. |
| US-003 AC4 | US-003 AC4 | Preserved | In ChatApp, with sandbox disabled or ChatHostState.sandbox absent the full preview reads “Sandbox off”. |
| US-003 AC5 | US-003 AC5 | Preserved | In ChatApp, the full preview makes the web approval exception readable at 32×10, 42×12 and 80×24, for example “Web may ask”. |
| US-003 AC6 | US-003 AC6 | Preserved | In ChatApp, from guarded mode a first Shift+Tab shows a full preview without switching, including Kitty input and when a picker is open. |
| US-003 AC7 | US-003 AC7 | Preserved | In ChatApp, a second consecutive Shift+Tab strictly before the two-second deadline while idle calls host.switchTo once with mode full. |
| US-003 AC8 | US-003 AC8 | Preserved | In ChatApp, Escape from preview leaves guarded mode active. |
| US-003 AC9 | US-003 AC9 | Preserved | In ChatApp, at or beyond two seconds a further Shift+Tab opens a fresh preview. |
| US-003 AC10 | US-003 AC10 | Preserved | In ChatApp, an intervening printable key cancels preview before ordinary dispatch. |
| US-003 AC11 | US-003 AC11 | Preserved | In ChatApp, from full mode a single Shift+Tab switches directly to guarded. |
| US-003 AC12 | US-003 AC12 | Preserved | In ChatApp, during a turn or compaction a lone preview expires without queuing full. |
| US-003 AC13 | US-003 AC13 | Preserved | In ChatApp, two consecutive Shift+Tabs strictly before the two-second deadline while busy defer the full switch until settlement. |
| US-003 AC14 | US-003 AC14 | Preserved | In ChatApp, a queued effort change and confirmed full switch produce one combined host.switchTo on settlement. |
| US-003 AC15 | US-003 AC15 | Preserved | In ChatApp, one further Shift+Tab after confirmed queued full restores the guarded target. |
| US-003 AC16 | US-003 AC16 | Preserved | In ChatApp, choosing full with Enter in /mode applies the displayed selection once. |
| US-003 AC17 | US-003 AC17 | Preserved | A rejected full switch leaves ChatApp in guarded mode with a retryable error. |
| US-003 AC18 | US-003 AC18 | Preserved | In ChatApp, while widening is armed at 32×10, the visible action reads “Shift+Tab again for full”. |
| US-003 AC19 | US-003 AC19 | Preserved | In ChatApp, a pending approval takes priority over Shift+Tab, leaving permission mode unchanged. |
| US-003 AC20 | US-003 AC20 | Preserved | In ChatApp, Turn settlement before confirmation disarms the pending busy preview. |
| US-003 AC21 | US-003 AC21 | Preserved | In ChatApp, after an approval appears during preview and is dismissed, the next Shift+Tab starts a new preview without committing full. |
| US-004 AC1 | US-004 AC1 | Preserved | A fresh AskCard for an ordinary approval shows no affirmative pointer. |
| US-004 AC2 | US-004 AC2 | Preserved | In AskCard, Return before explicit selection leaves an ordinary approval pending. |
| US-004 AC3 | US-004 AC3 | Preserved | In AskCard, Return before explicit selection leaves a web exposure approval pending. |
| US-004 AC4 | US-004 AC4 | Preserved | In AskCard, when an approval takes focus between draft input and Return, the draft survives unchanged. |
| US-004 AC5 | US-004 AC5 | Preserved | In AskCard, Down from neutral then Return grants allow_once for the ordinary approval. |
| US-004 AC6 | US-004 AC6 | Preserved | In AskCard, Up from neutral then Return denies the ordinary approval. |
| US-004 AC7 | US-004 AC7 | Preserved | In AskCard, Down twice then Return on a rememberable ordinary approval grants allow_session. |
| US-004 AC8 | US-004 AC8 | Preserved | In AskCard, Escape on a neutral approval resolves deny. |
| US-004 AC9 | US-004 AC9 | Preserved | In AskCard, numeric 1 on a neutral ordinary approval resolves allow_once. |
| US-004 AC10 | US-004 AC10 | Preserved | In AskCard, the a shortcut resolves allow_once on a neutral ordinary approval. |
| US-004 AC11 | US-004 AC11 | Preserved | In AskCard, the s shortcut leaves a non-rememberable approval pending. |
| US-004 AC12 | US-004 AC12 | Preserved | In AskCard, a replacement request ID in the mounted card starts neutral even after the previous selection moved. |
| US-004 AC13 | US-004 AC13 | Preserved | In AskCard, typing an answer followed by Return still submits a free-text question. |
| US-005 AC1 | US-005 AC1 | Preserved | On an ordinary command row /help displays “Enter runs” alongside the Escape hint at 80 columns. |
| US-005 AC2 | US-005 AC2 | Preserved | In /help, Enter on /cost in Help displays session cost once. |
| US-005 AC3 | US-005 AC3 | Preserved | In /help, the /clear and /quit rows in Help advertise “Enter stages”. |
| US-005 AC4 | US-005 AC4 | Preserved | In /help, Return on either disruptive Help row puts its exact command in the editable prompt. |
| US-005 AC5 | US-005 AC5 | Preserved | In /help, the first Return on /clear in Help leaves the current session intact. |
| US-005 AC6 | US-005 AC6 | Preserved | In /help, the first Return on /quit in Help leaves the host open. |
| US-005 AC7 | US-005 AC7 | Preserved | In /help, submitting the staged /clear as a typed command starts a fresh conversation. |
| US-005 AC8 | US-005 AC8 | Preserved | In /help, submitting the staged /quit follows ordinary host close confirmation. |
| US-005 AC9 | US-005 AC9 | Preserved | In /help, Return on the Keyboard heading dismisses Help without dispatching a command. |
| US-005 AC10 | US-005 AC10 | Preserved | In /help, the Up key row in Help explains queued editing before history recall from an empty prompt. |
| US-005 AC11 | US-005 AC11 | Preserved | In /help, the Ctrl+C row distinguishes draft discard confirmation from running interruption. |
| US-005 AC12 | US-005 AC12 | Preserved | In /help, the Shift+Tab row explains confirming full mode. |
| US-005 AC13 | US-005 AC13 | Preserved | In /help, the /copy row explains the optional N with 1 meaning latest. |
| US-005 AC14 | US-005 AC14 | Preserved | With no skills or relevant diagnostics, /skills displays “No skills discovered”. |
| US-005 AC15 | US-005 AC15 | Preserved | With a discovery diagnostic and no skills, /skills shows the diagnostic instead of the empty fallback. |
| US-006 AC1 | US-006 AC1 | Preserved | For a top-level errored turn_end with error.code equal to fail-auth, ChatApp shows “Auth failed · /model” as the final visible transcript row at 32×10 with a single-line recalled draft. |
| US-006 AC2 | US-006 AC2 | Preserved | In ChatApp, widening the 32×10 fail-auth error frame to 81×24 exposes the original provider error detail. |
| US-006 AC3 | US-006 AC3 | Preserved | In ChatApp, a top-level errored turn_end with an error code other than fail-auth or an absent error object shows “Turn failed · Up to edit” at 32×10 for a user prompt. |
| US-006 AC4 | US-006 AC4 | Preserved | After /clear and /resume of a session with an errored top-level turn_end within one ChatApp mount, the opening transcript identifies the previous failed turn. |
| US-006 AC5 | US-006 AC5 | Preserved | In ChatApp, a later completed turn in a previously failed session supersedes the failure notice on subsequent resume. |
| US-006 AC6 | US-006 AC6 | Preserved | In ChatApp, a different saved session with a completed answer opens without the previous session’s error. |
| US-006 AC7 | US-006 AC7 | Preserved | In ChatApp, on fresh launch with only a final unanswered user message and unknown outcome, the resumed transcript says “No reply recorded · check /model”. |
| US-006 AC8 | US-006 AC8 | Preserved | In ChatApp, an interrupted resume keeps the host interruption notice in preference to the unknown-outcome fallback. |
| US-006 AC9 | US-006 AC9 | Preserved | In ChatApp, resuming an empty history draws the normal welcome without an unanswered warning. |
| US-006 AC10 | US-006 AC10 | Preserved | In ChatApp, resuming after failure makes zero automatic retries of the user message. |
| US-006 AC11 | US-006 AC11 | Preserved | In ChatApp, Up on the empty live composer after fail-auth recalls the original draft. |
| US-006 AC12 | US-006 AC12 | Preserved | In ChatApp, a nested subagent failure under a successful parent leaves no parent failure notice on resume. |
| US-006 AC13 | US-006 AC13 | Preserved | In ChatApp, a later cancelled or timed_out parent turn supersedes an older failure for the same session. |
| US-006 AC14 | US-006 AC14 | Preserved | In ChatApp, a later interrupted turn takes precedence over an older cached failure with the existing host interruption message. |
| US-007 AC1 | US-007 AC1 | Preserved | In /model a nonempty current openai/gpt-4o absent from discovery appears once as a current override appended after all recent and discovered rows. |
| US-007 AC2 | US-007 AC2 | Preserved | In /model, filtering by gpt-4o finds the active openai/gpt-4o override missing from discovery. |
| US-007 AC3 | US-007 AC3 | Preserved | In /model, a current openai/gpt-4o override missing from discovery is labelled “Not discovered”. |
| US-007 AC4 | US-007 AC4 | Preserved | In /model, with the current base also in recents and discovery, pickerModel emits just one matching row. |
| US-007 AC5 | US-007 AC5 | Preserved | In /model, an empty currentModel adds no synthetic row. |
| US-007 AC6 | US-007 AC6 | Preserved | In /model, a non-current recent base missing from discovery stays excluded. |
| US-007 AC7 | US-007 AC7 | Preserved | In /feature with 31 specs, typing a unique case-insensitive name fragment of the oldest returns that spec. |
| US-007 AC8 | US-007 AC8 | Preserved | In /feature, a query matching 35 features yields the newest 30 matches. |
| US-007 AC9 | US-007 AC9 | Preserved | In /feature, clearing the feature filter restores the unfiltered newest 30. |
| US-007 AC10 | US-007 AC10 | Preserved | In /feature, a nonmatching feature query displays “No matching features”. |
| US-007 AC11 | US-007 AC11 | Preserved | In /feature, Return on the filtered oldest feature loads its own spec once. |
| US-007 AC12 | US-007 AC12 | Preserved | Escape while filtered dismisses /feature without sending. |
| US-008 AC1 | US-008 AC1 | Preserved | In /jobs, for 20 running records pickerModel offers 20 distinct active choices. |
| US-008 AC2 | US-008 AC2 | Preserved | For 21 running records the /jobs picker can reach the oldest running ID using paging or arrows. |
| US-008 AC3 | US-008 AC3 | Preserved | In /jobs, pressing Return on the oldest of 21 running jobs requests its log by the correct ID. |
| US-008 AC4 | US-008 AC4 | Preserved | In /jobs, a 21-active list indicates all 21 running in the picker count. |
| US-008 AC5 | US-008 AC5 | Preserved | In /jobs, for 19 running and four ended records pickerModel includes only the newest ended row. |
| US-008 AC6 | US-008 AC6 | Preserved | For 19 running and four ended records the /jobs picker reports three ended rows hidden. |
| US-008 AC7 | US-008 AC7 | Preserved | In /jobs, with 21 running and two ended the count discloses two hidden ended rows. |
| US-008 AC8 | US-008 AC8 | Preserved | In /jobs, for ended records alone, the hidden count includes every row beyond the newest five. |
| US-008 AC9 | US-008 AC9 | Preserved | In /jobs, equal start times across running jobs and tasks retain ascending ID order. |
| US-008 AC10 | US-008 AC10 | Preserved | In /jobs, a registry warning keeps precedence over counts. |
| US-008 AC11 | US-008 AC11 | Preserved | In /jobs, with no records the existing no jobs or tasks note remains visible. |
| US-008 AC12 | US-008 AC12 | Preserved | In /jobs, with a single running job, no ended jobs and no warning, pickerModel keeps its count note undefined. |
| US-009 AC1 | US-009 AC1 | Preserved | In ChatApp, with only OSC 52 available, /copy reports “Copy requested” after writing the response. |
| US-009 AC2 | US-009 AC2 | Preserved | In ChatApp, the code-block picker sends only the selected code to the clipboard transport. |
| US-009 AC3 | US-009 AC3 | Preserved | In ChatApp, a pending macOS mouse copy shows “Copy requested” before pbcopy settles. |
| US-009 AC4 | US-009 AC4 | Preserved | In ChatApp, a zero pbcopy exit confirms “copied 5 chars” for hello. |
| US-009 AC5 | US-009 AC5 | Preserved | In ChatApp, a nonzero pbcopy exit with no successful local helper reports “Copy unconfirmed · select text”. |
| US-009 AC6 | US-009 AC6 | Preserved | In ChatApp, a rejected pbcopy with no successful local helper reports “Copy unconfirmed · select text”. |
| US-009 AC7 | US-009 AC7 | Preserved | In ChatApp, a successful tmux buffer load alone reports “Saved to tmux” without claiming system clipboard delivery. |
| US-009 AC8 | US-009 AC8 | Preserved | In ChatApp, a failed tmux load with no other local helper reports “Copy unconfirmed · select text”. |
| US-009 AC9 | US-009 AC9 | Preserved | In ChatApp, successful pbcopy takes precedence over a failed tmux load. |
| US-009 AC10 | US-009 AC10 | Preserved | In ChatApp, successful tmux plus failed pbcopy reports only the tmux buffer result. |
| US-009 AC11 | US-009 AC11 | Preserved | In ChatApp, a subsequent key dismisses feedback even when the earlier helper settles later. |
| US-009 AC12 | US-009 AC12 | Preserved | In ChatApp, a subsequent mouse press dismisses feedback even when the earlier helper settles later. |
| US-009 AC13 | US-009 AC13 | Preserved | In ChatApp, a slower older helper completion cannot overwrite the newest copy result. |
| US-009 AC14 | US-009 AC14 | Preserved | In ChatApp, a throwing OSC writer with no local helper produces the unconfirmed fallback. |
| US-009 AC15 | US-009 AC15 | Preserved | In ChatApp, with tmux and macOS available, an OSC write exception still permits both helpers to run in tmux then pbcopy order. |
| US-009 AC16 | US-009 AC16 | Preserved | In ChatApp, following an OSC write exception, helper outcomes follow the same precedence as after a successful OSC write, with pbcopy success first, then tmux success, otherwise unconfirmed. |
| US-010 AC1 | US-010 AC1 | Preserved | With colorLevel 3 and COLORFGBG ending in 15, the resolveChatTheme muted token reaches sRGB contrast of at least 4.5 to 1 on white and each light diffAdd, diffRemove and userBand background. |
| US-010 AC2 | US-010 AC2 | Preserved | In resolveChatTheme, with colorLevel 3 and COLORFGBG ending in 15 the success token reaches 4.5 to 1 on white and the light diffAdd, diffRemove and userBand backgrounds. |
| US-010 AC3 | US-010 AC3 | Preserved | In resolveChatTheme, with colorLevel 3 and COLORFGBG ending in 15 syntaxComment reaches 4.5 to 1 on white and the light diffAdd, diffRemove and userBand backgrounds. |
| US-010 AC4 | US-010 AC4 | Preserved | In resolveChatTheme, the dark truecolor theme retains its existing muted, success and syntaxComment triplet. |
| US-010 AC5 | US-010 AC5 | Equivalent rendering fixture | In resolveChatTheme, with NO_COLOR set, the unavailable sandbox warning remains readable as text. |

## Reviewed inputs

- spec.md SHA-256 `3c5575959f9b9b7449a28a3c1b888e185d4dbf65a1c249d921f1896a5c699008`
- prd.json SHA-256 `b1077b1a8e8bb5988459bcd2411ceddb73112b2b461873859b848fe38708a4ba`
