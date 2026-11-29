/**
 * The mode segment's queued transition (chat-submit-tab-and-mode-cue US-002): a mode switch
 * pressed during a turn is drawn in the footer as `guarded -> full after turn` while it waits,
 * and the mode segment is exactly today's when nothing is queued. The mounted-screen half of
 * the story lives with the other key tests (`test/ui/chat/effort-keys.test.tsx`); the segment
 * and the unfitted footer producers are pure, so they are exercised here.
 */
import { describe, expect, test } from "bun:test";
import type { ChatHostState, ChatMode } from "@/chat";
import { footerModel, GLYPHS, IDLE_STATUS, modeSpan } from "@/tui/chat/chat-status";

const SESSION_ID = "mode-cue-session";
const MODEL = "opencode-go/deepseek-v4.1-flash";
/** What the footer appends to a queued switch. */
const AFTER_TURN = "after turn";
const QUEUED_ARROW = " -> ";

/** A host state in `mode`: the only fact the mode segment reads. */
function chatState(mode: ChatMode): ChatHostState {
  return {
    sessionId: SESSION_ID,
    mode,
    model: MODEL,
    meta: {
      schemaVersion: 1,
      sessionId: SESSION_ID,
      cwd: "/repo",
      mode: mode === "full" ? "full" : "ask",
      model: MODEL,
      bashApproval: "gated",
      title: null,
      createdAt: "now",
      updatedAt: null,
      costUsd: 0,
    },
  };
}

describe("modeSpan", () => {
  test("AC-1 draws today's guarded segment when nothing is queued", () => {
    expect(modeSpan(chatState("guarded"), GLYPHS)).toEqual({ text: "⏵ guarded", color: "muted" });
  });

  test("AC-2 draws today's guarded segment when the queued mode is the current one", () => {
    expect(modeSpan(chatState("guarded"), GLYPHS, "guarded")).toEqual({ text: "⏵ guarded", color: "muted" });
  });

  test("AC-3 names the pending full switch after the current mode, in the danger colour", () => {
    expect(modeSpan(chatState("guarded"), GLYPHS, "full")).toEqual({
      text: "⏵ guarded -> ⏵⏵ full after turn",
      color: "danger",
    });
  });

  test("AC-4 keeps a running full session in the danger colour when it queues guarded", () => {
    expect(modeSpan(chatState("full"), GLYPHS, "guarded")).toEqual({
      text: "⏵⏵ full -> ⏵ guarded after turn",
      color: "danger",
    });
  });

  test("the transition is the mode text with the arrow and the suffix between the two labels", () => {
    const span = modeSpan(chatState("guarded"), GLYPHS, "full");
    expect(span.text).toBe(`⏵ guarded${QUEUED_ARROW}⏵⏵ full ${AFTER_TURN}`);
    expect(span.color).not.toBe("muted");
  });
});

describe("footerModel left line", () => {
  test("AC-6 begins the unfitted left line with the queued transition's text", () => {
    const footer = footerModel({
      state: chatState("guarded"),
      status: IDLE_STATUS,
      hint: "busy",
      queuedMode: "full",
    });
    expect(footer.left[0]?.text).toBe("⏵ guarded -> ⏵⏵ full after turn");
  });

  test("keeps today's first span when no mode is queued", () => {
    const footer = footerModel({ state: chatState("guarded"), status: IDLE_STATUS, hint: "busy" });
    expect(footer.left[0]).toEqual({ text: "⏵ guarded", color: "muted" });
  });
});
