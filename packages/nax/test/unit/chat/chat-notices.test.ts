/**
 * Which host notices count as evidence about the session's last turn (US-006). Only the
 * interruption notice does; the notices a host carries about how the session was opened say
 * nothing about the turn and must leave the unknown-outcome fallback standing.
 */
import { describe, expect, test } from "bun:test";
import { CHAT_INTERRUPTED_NOTICE, isOutcomeNotice } from "@/chat";
import { ACP_FRESH_SESSION_NOTICE, ACP_HANDOFF_TRIMMED_NOTICE } from "@/chat/acp";
import { ROLLBACK_NEW_SESSION_NOTICE } from "@/chat/session-switch";

describe("isOutcomeNotice", () => {
  test("the interruption notice a resume records is evidence about the turn", () => {
    expect(CHAT_INTERRUPTED_NOTICE).toBe("The last turn was interrupted. Send a message to continue it.");
    expect(isOutcomeNotice(CHAT_INTERRUPTED_NOTICE)).toBe(true);
  });

  test.each([
    ["an ACP fresh-session fallback", ACP_FRESH_SESSION_NOTICE("Claude")],
    ["a capped ACP handoff", ACP_HANDOFF_TRIMMED_NOTICE("Claude", 4)],
    ["a rolled-back switch onto a new session", ROLLBACK_NEW_SESSION_NOTICE("s1", "boom")],
    ["web tools turned off", "web tools need the native agent; they are off in this session"],
    ["an empty notice", ""],
  ] as const)("%s is not evidence about the turn", (_name, notice) => {
    expect(isOutcomeNotice(notice)).toBe(false);
  });

  test("no notice at all is no evidence", () => {
    expect(isOutcomeNotice(undefined)).toBe(false);
  });
});
