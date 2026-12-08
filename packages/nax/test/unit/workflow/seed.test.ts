import { afterEach, describe, expect, test } from "bun:test";
import { makeTestPRD, makeTestStory } from "@test/helpers";
import { resolveSeed } from "@/workflow/seed";
import { _workflowDeps } from "@/workflow/step-context";

const original = { ..._workflowDeps };
afterEach(() => Object.assign(_workflowDeps, original));

type GitReply = { stdout: string; exitCode: number };

/** Fake git: answers by the first two argv words; records every call. */
function fakeGit(replies: Record<string, GitReply>): string[][] {
  const calls: string[][] = [];
  _workflowDeps.git = async (args) => {
    calls.push(args);
    return replies[`${args[0]} ${args[1]}`] ?? { stdout: "", exitCode: 1 };
  };
  return calls;
}

const prd = makeTestPRD([makeTestStory({ id: "US-001" })]);

describe("resolveSeed", () => {
  test("merge-base against origin's default branch", async () => {
    const calls = fakeGit({
      "symbolic-ref refs/remotes/origin/HEAD": { stdout: "refs/remotes/origin/develop\n", exitCode: 0 },
      "merge-base refs/remotes/origin/develop": { stdout: "abc123\n", exitCode: 0 },
    });
    expect(await resolveSeed("/repo", prd)).toBe("abc123");
    expect(calls[1]).toEqual(["merge-base", "refs/remotes/origin/develop", "HEAD"]);
  });

  test("no origin HEAD -> merge-base against main", async () => {
    const calls = fakeGit({ "merge-base main": { stdout: "m1\n", exitCode: 0 } });
    expect(await resolveSeed("/repo", prd)).toBe("m1");
    expect(calls.at(-1)).toEqual(["merge-base", "main", "HEAD"]);
  });

  test("origin default has no merge-base -> tries main next", async () => {
    fakeGit({
      "symbolic-ref refs/remotes/origin/HEAD": { stdout: "refs/remotes/origin/trunk\n", exitCode: 0 },
      "merge-base main": { stdout: "m2\n", exitCode: 0 },
    });
    expect(await resolveSeed("/repo", prd)).toBe("m2");
  });

  test("no merge-base at all -> the first persisted story start ref", async () => {
    fakeGit({});
    const withRef = makeTestPRD([makeTestStory({ id: "US-001" }), makeTestStory({ id: "US-002", storyGitRef: "s2" })]);
    expect(await resolveSeed("/repo", withRef)).toBe("s2");
  });

  test("nothing at all -> null", async () => {
    fakeGit({});
    expect(await resolveSeed("/repo", prd)).toBeNull();
  });
});

// US-004: with `workflow.prBase` set, the seed is where this branch left the PR base, never where it
// left `origin/HEAD`'s target or `main` — reviewing `dev..HEAD` is the whole point of the setting.
describe("resolveSeed with a PR base (US-004)", () => {
  const ORIGIN_HEAD = "refs/remotes/origin/HEAD";
  const ORIGIN_DEV = "refs/remotes/origin/dev";

  test("AC-1: the merge-base against origin/<prBase> is the seed", async () => {
    const calls = fakeGit({ [`merge-base ${ORIGIN_DEV}`]: { stdout: "abc123\n", exitCode: 0 } });
    expect(await resolveSeed("/repo", prd, "dev")).toBe("abc123");
    expect(calls).toEqual([["merge-base", ORIGIN_DEV, "HEAD"]]);
  });

  test("AC-2: origin/HEAD and main are never consulted", async () => {
    const calls = fakeGit({
      [`symbolic-ref ${ORIGIN_HEAD}`]: { stdout: `refs/remotes/origin/trunk\n`, exitCode: 0 },
      "merge-base refs/remotes/origin/trunk": { stdout: "fromOrigin\n", exitCode: 0 },
      "merge-base main": { stdout: "fromMain\n", exitCode: 0 },
    });
    expect(await resolveSeed("/repo", prd, "dev")).toBeNull();
    const argv = calls.flat();
    expect(argv).not.toContain(ORIGIN_HEAD);
    expect(argv).not.toContain("main");
  });

  test("AC-3: no merge-base against origin/<prBase> falls back to the first story start ref", async () => {
    const calls = fakeGit({});
    const withRef = makeTestPRD([makeTestStory({ id: "US-001", storyGitRef: "s1" })]);
    expect(await resolveSeed("/repo", withRef, "dev")).toBe("s1");
    expect(calls).toEqual([["merge-base", ORIGIN_DEV, "HEAD"]]);
  });

  test("AC-4: with no prBase the first git command is symbolic-ref refs/remotes/origin/HEAD", async () => {
    const calls = fakeGit({
      [`symbolic-ref ${ORIGIN_HEAD}`]: { stdout: `refs/remotes/origin/main\n`, exitCode: 0 },
      "merge-base refs/remotes/origin/main": { stdout: "abc123\n", exitCode: 0 },
    });
    expect(await resolveSeed("/repo", prd)).toBe("abc123");
    expect(calls[0]).toEqual(["symbolic-ref", ORIGIN_HEAD]);
  });
});
