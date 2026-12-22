import { describe, expect, test } from "bun:test";
import type { PostReviewInput } from "@/bot/post";
import { earlierCounts } from "@/bot/post-earlier";
import { type PrComment, type PrThread, withNaxBotMarker } from "@/forge";

const comment = (id: string, author: string, body = `comment ${id}`): PrComment => ({
  id,
  author,
  authorId: 7,
  body,
  kind: "thread",
  createdAt: "",
});

const findingThread = (comments: PrComment[]): PrThread => ({
  id: "T1",
  replyTo: "1",
  resolved: false,
  outdated: false,
  path: "src/check.ts",
  line: 4,
  comments,
});

const botOpener = comment("c1", "bot", withNaxBotMarker("**Important** Missing check", "f-earlier"));

/** One own f- earlier thread the reviewer answers with a withdrawal. */
function withdrawn(input: { readonly comments: PrComment[]; readonly login?: string }): PostReviewInput {
  return {
    ref: { forge: "github", host: "github.test", repo: "o/r", number: 7 },
    info: {
      number: 7,
      title: "PR",
      body: "",
      url: "",
      state: "open",
      draft: false,
      author: { login: "a" },
      baseRef: "main",
      headRef: "fix",
      headSha: "abc1234ffff",
      crossRepo: false,
    },
    verdict: {
      intent: "pass",
      quality: "changes",
      findings: [],
      threads: [],
      comments: [],
      cannotVerify: [],
      inspectedFiles: [],
      earlier: [{ id: "T1", status: "withdrawn", reason: "Not a real problem" }],
    },
    earlier: [findingThread(input.comments)],
    threads: [],
    comments: [],
    own: [],
    ...(input.login === undefined ? {} : { login: input.login }),
    staticMode: false,
    sensitive: [],
    stateDir: "/unused",
    deps: { run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }), readText: async () => null },
    cwd: "/repo",
  };
}

describe("earlierCounts with an unbacked withdrawal (US-007)", () => {
  test("AC-8 counts a bot-only thread's withdrawal as open", () => {
    expect(earlierCounts(withdrawn({ comments: [botOpener], login: "bot" }))).toEqual({
      open: 1,
      fixed: 0,
      withdrawn: 0,
    });
  });

  test("counts the same withdrawal as withdrawn once a writer replied", () => {
    expect(earlierCounts(withdrawn({ comments: [botOpener, comment("c2", "writer")], login: "bot" }))).toEqual({
      open: 0,
      fixed: 0,
      withdrawn: 1,
    });
  });

  test("keeps the withdrawal without a login, which gives nothing to compare against", () => {
    expect(earlierCounts(withdrawn({ comments: [botOpener] }))).toEqual({ open: 0, fixed: 0, withdrawn: 1 });
  });
});
