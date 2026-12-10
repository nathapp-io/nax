/**
 * US-005: the two web trust choices the ask controller accepts, and the row admission that
 * decides which of them a web-exposure ask actually grants.
 *
 * The admitting cases and the refusing ones share one fixture, so the only thing that differs
 * between "the grant lands" and "no grant at all" is the admission rule: the row the ask
 * carries, whether the ask is a web-exposure ask, and whether the host wired `trustWeb`.
 */
import { describe, expect, mock, test } from "bun:test";
import type { AnswerReply, SessionEvent } from "@nathapp/nax-agent";
import type { WebGuardRow, WebTrustGrant } from "@nathapp/nax-agent/internal";
import * as chat from "@/chat";

type Approval = Extract<SessionEvent, { type: "approval_requested" }>;

const base = { sessionId: "s1", turnId: "t1", at: "2026-10-20T00:00:00Z", metadata: {} };

/** An open web-exposure approval: the shape an exposed session's guard raises for one row. */
function webApproval(row?: WebGuardRow, requestId = "r1"): Approval {
  return {
    ...base,
    type: "approval_requested",
    requestId,
    tool: "Bash",
    command: "git push origin main",
    summary: "Run git push",
    reason: "git push after this session read web content",
    expiresAt: "2026-10-20T01:00:00Z",
    webExposure: true,
    ...(row === undefined ? {} : { webExposureRow: row }),
  };
}

/** The same ask from a session that read nothing: an ordinary approval with no web exposure. */
function plainApproval(requestId = "r1"): Approval {
  return {
    ...base,
    type: "approval_requested",
    requestId,
    tool: "Bash",
    command: "npm test",
    summary: "Run tests",
    reason: "Approval required",
    expiresAt: "2026-10-20T01:00:00Z",
  };
}

/** The controller under test, recording both the grant and the answer it dispatches. */
function setup(trustWeb: (grant: WebTrustGrant, through?: number) => void = () => {}) {
  const trust = mock(trustWeb);
  const answer = mock((_id: string, _reply: AnswerReply) => "accepted" as const);
  return { asks: chat.createChatAskController({ mode: "guarded", answer, trustWeb: trust }), answer, trust };
}

describe("the until-next-read choice (US-005)", () => {
  test("AC-1: an unsandboxed ask grants until-next-read with the count it was given", () => {
    const { asks, trust } = setup();
    asks.handle(webApproval("unsandboxed"));
    asks.resolve("r1", "allow_web_until_read", 4);
    expect(trust.mock.calls).toEqual([["until-next-read", 4]]);
  });

  test("AC-2: the grant lands before the ask is answered, and the answer is allow", () => {
    const order: string[] = [];
    const asks = chat.createChatAskController({
      mode: "guarded",
      answer: (_id, reply) => void order.push("decision" in reply ? `answer ${reply.decision}` : "answer text"),
      trustWeb: (grant, through) => void order.push(`grant ${grant} ${through}`),
    });
    asks.handle(webApproval("unsandboxed"));
    asks.resolve("r1", "allow_web_until_read", 4);
    expect(order).toEqual(["grant until-next-read 4", "answer allow"]);
  });

  test.each(["full-network", "git-push", "unsandboxed", "sandbox-off"] as const)(
    "every row but an unseen URL admits the until-read choice (%s)",
    (row) => {
      const { asks, trust } = setup();
      asks.handle(webApproval(row));
      asks.resolve("r1", "allow_web_until_read", 2);
      expect(trust.mock.calls).toEqual([["until-next-read", 2]]);
    },
  );

  test("a count the card never drew still grants, leaving the exposure to trust what it read", () => {
    const { asks, trust } = setup();
    asks.handle(webApproval("sandbox-off"));
    asks.resolve("r1", "allow_web_until_read");
    expect(trust.mock.calls).toEqual([["until-next-read", undefined]]);
  });
});

describe("the sandbox-escape choice (US-005)", () => {
  test("AC-3: a full-network ask grants sandbox-escape and answers allow", () => {
    const { asks, answer, trust } = setup();
    asks.handle(webApproval("full-network"));
    asks.resolve("r1", "allow_web_escape");
    expect(trust.mock.calls).toEqual([["sandbox-escape", undefined]]);
    expect(answer.mock.calls).toEqual([["r1", { decision: "allow" }]]);
  });

  test.each(["unsandboxed", "sandbox-off"] as const)("the %s row admits the escape too", (row) => {
    const { asks, trust } = setup();
    asks.handle(webApproval(row));
    asks.resolve("r1", "allow_web_escape");
    expect(trust.mock.calls).toEqual([["sandbox-escape", undefined]]);
  });
});

describe("a choice the ask does not admit", () => {
  test.each([
    ["AC-4", "allow_web_escape", "git-push"],
    ["AC-5", "allow_web_until_read", "unseen-url"],
  ] as const)("%s: %s on a %s row answers allow and creates no trust", (_ac, choice, row) => {
    const { asks, answer, trust } = setup();
    asks.handle(webApproval(row));
    asks.resolve("r1", choice, 4);
    expect(answer.mock.calls).toEqual([["r1", { decision: "allow" }]]);
    expect(trust).not.toHaveBeenCalled();
  });

  test("AC-6: an ask without web exposure answers allow and creates no trust", () => {
    const { asks, answer, trust } = setup();
    asks.handle(plainApproval());
    asks.resolve("r1", "allow_web_until_read", 4);
    expect(answer.mock.calls).toEqual([["r1", { decision: "allow" }]]);
    expect(trust).not.toHaveBeenCalled();
  });

  test("AC-7: a controller built without trustWeb still answers the grant choice allow", () => {
    const answer = mock((_id: string, _reply: AnswerReply) => "accepted" as const);
    const asks = chat.createChatAskController({ mode: "guarded", answer });
    asks.handle(webApproval("unsandboxed"));
    asks.resolve("r1", "allow_web_until_read", 4);
    expect(answer.mock.calls).toEqual([["r1", { decision: "allow" }]]);
    expect(asks.pending()).toEqual([]);
  });

  test.each(["allow_web_escape", "allow_web_until_read"] as const)(
    "AC-13: %s on a web ask with no row answers allow and creates no trust",
    (choice) => {
      const { asks, answer, trust } = setup();
      asks.handle(webApproval());
      asks.resolve("r1", choice, 4);
      expect(answer.mock.calls).toEqual([["r1", { decision: "allow" }]]);
      expect(trust).not.toHaveBeenCalled();
    },
  );

  test.each(["allow_once", "deny"] as const)("%s on a web ask creates no trust", (choice) => {
    const { asks, trust } = setup();
    asks.handle(webApproval("unsandboxed"));
    asks.resolve("r1", choice);
    expect(trust).not.toHaveBeenCalled();
  });
});

describe("what a web grant does not do (US-005)", () => {
  test("a grant answers only the ask it was chosen on", () => {
    const { asks, trust } = setup();
    asks.handle(webApproval("unsandboxed", "r1"));
    const other = webApproval("unsandboxed", "r2");
    asks.handle(other);
    asks.resolve("r1", "allow_web_escape");
    expect(trust).toHaveBeenCalledTimes(1);
    expect(asks.pending()).toEqual([other]);
  });

  test("a grant choice never becomes approval memory", () => {
    const { asks } = setup();
    asks.handle(webApproval("unsandboxed", "r1"));
    asks.resolve("r1", "allow_web_until_read", 1);
    const next = webApproval("unsandboxed", "r2");
    asks.handle(next);
    expect(asks.pending()).toEqual([next]);
  });

  test("AC-8: canRemember is false for a web-exposure ask", () => {
    const { asks } = setup();
    expect(asks.canRemember(plainApproval())).toBe(true);
    expect(asks.canRemember(webApproval("unsandboxed"))).toBe(false);
  });
});
