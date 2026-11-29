/**
 * US-005: host card titles and the duplicate launch summary.
 *
 * A nax-jobs launch approval used to read `MCP tool nax-jobs__bot_fix`, although `nax-jobs` is
 * nax's own provider and not an MCP server, and drew a summary the command line already stated.
 * `askCardModel` names nax's job tools in the user's words (`JOB_CARD_TITLES`), names the host's
 * own choices (`HOST_CHOICE_TITLES`), and drops a single-launch approval's summary when the card
 * draws a command — the command says exactly what will run. A chain keeps its summary, an
 * unknown job kind reads generically, and any other provider-qualified tool is still an MCP tool.
 */
import { describe, expect, test } from "bun:test";
import type { ChatApproval, ChatPendingAsk, HostChoiceAsk } from "@/chat";
import { askCardModel } from "@/tui/chat/ask-card";

/** An ISO instant; the model reads no clock, so any fixed value does. */
const AT = "2026-01-01T00:00:00.000Z";
const EXPIRES_AT = "2026-01-01T00:10:00.000Z";

/** One host choice ask: the card that resolves a controller choice by its id. */
function choiceAsk(overrides: Partial<HostChoiceAsk> = {}): HostChoiceAsk {
  return {
    type: "host_choice",
    requestId: "choice-1",
    at: AT,
    expiresAt: EXPIRES_AT,
    tool: "nax-close",
    summary: "Quit?",
    reason: "Tasks are running",
    fallback: "stay",
    choices: [
      { id: "stop", label: "Quit and stop them" },
      { id: "stay", label: "Stay in chat" },
    ],
    ...overrides,
  };
}

/** One approval as a nax job raises it: the tool is `nax-jobs__<kind>`. */
function jobApproval(overrides: Partial<ChatApproval> = {}): ChatApproval {
  return {
    type: "approval_requested",
    sessionId: "s1",
    turnId: "t1",
    at: AT,
    metadata: {},
    requestId: "ask-1",
    tool: "nax-jobs__bot_fix",
    command: "nax bot fix 3078 --profile bot-astra",
    summary: "nax bot fix #3078",
    reason: "A bot fix is billed",
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

/** The card's model, built the way the screen builds it. */
function modelOf(ask: ChatPendingAsk) {
  return askCardModel(ask, { canRemember: true, entries: [] });
}

/** The title of a host choice ask carrying `tool`. */
function choiceTitle(tool: string): string {
  const model = modelOf(choiceAsk({ tool }));
  if (model.kind !== "choice") throw new Error(`expected a choice card, got ${model.kind}`);
  return model.title;
}

/** The approval model for `overrides`, which is the only kind that carries a command. */
function approvalModel(overrides: Partial<ChatApproval> = {}) {
  const model = modelOf(jobApproval(overrides));
  if (model.kind !== "approval") throw new Error(`expected an approval card, got ${model.kind}`);
  return model;
}

describe("askCardModel host choice titles", () => {
  test("AC-1: titles nax-close Quit nax chat", () => {
    expect(choiceTitle("nax-close")).toBe("Quit nax chat");
  });

  test("AC-2: titles nax-memory-compact Compact memory", () => {
    expect(choiceTitle("nax-memory-compact")).toBe("Compact memory");
  });

  test("AC-3: titles nax-run__ask nax run asks", () => {
    expect(choiceTitle("nax-run__ask")).toBe("nax run asks");
  });

  test("AC-4: keeps a host choice's own id when it has no title of its own", () => {
    expect(choiceTitle("some-other-tool")).toBe("some-other-tool");
  });
});

describe("askCardModel nax-jobs approval titles", () => {
  test("AC-5: titles nax-jobs__bot_fix nax bot fix, not an MCP tool", () => {
    const title = approvalModel().title;
    expect(title).toBe("nax bot fix");
    expect(title).not.toBe("MCP tool nax-jobs__bot_fix");
  });

  test.each([
    ["nax-jobs__plan", "nax plan"],
    ["nax-jobs__run", "nax run"],
    ["nax-jobs__bot_review", "nax bot review"],
    ["nax-jobs__publish", "nax publish"],
    ["nax-jobs__cancel", "Cancel nax job"],
    ["nax-jobs__chain", "nax chain"],
  ])("AC-6: titles %s %s", (tool, expected) => {
    expect(approvalModel({ tool }).title).toBe(expected);
  });

  test("AC-7: titles an unknown job kind from its own name", () => {
    expect(approvalModel({ tool: "nax-jobs__new_kind" }).title).toBe("nax new kind");
  });

  test("AC-8: any other provider-qualified tool is still an MCP tool", () => {
    expect(approvalModel({ tool: "github__create_issue" }).title).toBe("MCP tool github__create_issue");
  });

  test("an unsandboxed job approval keeps the sandbox note beside its title", () => {
    expect(approvalModel({ unsandboxed: true }).title).toBe("nax bot fix · outside the sandbox");
  });
});

describe("askCardModel nax-jobs approval summary", () => {
  test("AC-9: a single launch's summary is dropped when the card draws the command", () => {
    const model = approvalModel({
      tool: "nax-jobs__bot_fix",
      command: "nax bot fix 3078 --profile bot-astra",
      summary: "nax bot fix #3078",
    });
    expect(model.summary).toBe("");
    // The command itself is untouched: the card still shows exactly what will run.
    expect(model.command).toBe("nax bot fix 3078 --profile bot-astra");
  });

  test.each(["nax-jobs__plan", "nax-jobs__run", "nax-jobs__bot_review", "nax-jobs__publish"])(
    "AC-9: %s drops its summary too",
    (tool) => {
      expect(
        approvalModel({ tool, command: `nax ${tool.slice("nax-jobs__".length)} f1`, summary: "nax run f1" }).summary,
      ).toBe("");
    },
  );

  test("AC-9: a single launch with a blank command keeps its summary, which still names the call", () => {
    expect(approvalModel({ command: "  ", summary: "nax bot fix #3078" }).summary).toBe("nax bot fix #3078");
  });

  test("AC-10: a cancel approval keeps its summary when it has no command", () => {
    expect(
      approvalModel({ tool: "nax-jobs__cancel", command: undefined, summary: "cancel nax run f (run-1)" }).summary,
    ).toBe("cancel nax run f (run-1)");
  });

  test("AC-11: a chain approval keeps its summary, which says what the argv list does not", () => {
    const summary = "full run of 2 steps: plan → run";
    const model = approvalModel({ tool: "nax-jobs__chain", command: "nax plan f1\nnax run f1", summary });
    expect(model.summary).toBe(summary);
    expect(model.command).toBe("nax plan f1\nnax run f1");
  });
});
