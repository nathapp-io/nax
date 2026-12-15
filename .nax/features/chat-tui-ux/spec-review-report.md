# Spec review for chat-tui-ux

15 December 2026 · source checkout 69ccb2e8e · packages/nax

Two independent reviewers examined the draft. The first halted at Phase 2 and completed the required behavioral check. The second covered Phases 1–8 and reported no compile or runtime blockers. The author applied its remaining recommendations before planning. There was no third independent review.

| Pass | Finding | Resolution |
|---|---|---|
| 1 | US-007 blocked by the two-model reopen assertion in picker.test.tsx | Authorize a third row for the undiscovered active model, after discovered choices. |
| 1 | US-003 preview crossing turn settlement or its timeout | Cancel on settlement and start over at two seconds. |
| 1 | US-006 stale failure after another terminal outcome | A later cancellation, timeout, interruption or success supersedes the previous failure. |
| 1 | US-009 OSC write exception with helpers available | Keep tmux and pbcopy fallbacks and order their outcomes explicitly. |
| 2 | US-003 missing sandbox state and approval focus | Use the existing header’s off label and invalidate the preview on an incoming approval. |
| 2 | US-006 error fixture | Omit the entire optional error object when there is no code. |
| 2 | US-008 running singleton | Preserve the existing no-count behavior. |
| 2 | Multiple criteria relied on nearby text | Name the command or component and repeat essential input details. |

## Final checks

The 15 findings map to 10 stories with 133 runtime criteria. The largest has 21 against a configured limit of 24. All five dependency edges point backwards. The spec has 45 context references, 20 story-specific test modification permissions and seven feature exclusions. It introduces no new cross-story export, file creation requirement or deletion story.

Spec lint passed with a single advisory about exceeding seven stories. The requested single run keeps all findings in one package and branch. The two-second confirmation windows and neutral approval focus are proposed UX decisions. Exact failure recovery is limited to the current mount. Reopened sessions without a stored outcome use an unanswered-message notice.
