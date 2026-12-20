import { afterEach, describe, expect, test } from "bun:test";
import { openDraftFinishPr, openOrPromotePr, parseView, updatePrBody } from "@/finish";
import type { ForgeDeps } from "@/forge";
import { addSink, initLogger, type LogEntry, resetLogger } from "@/logger";

afterEach(() => {
  resetLogger();
});

function captureLogs(): LogEntry[] {
  const entries: LogEntry[] = [];
  resetLogger();
  initLogger({ level: "info", headless: true, useChalk: false });
  addSink((entry) => entries.push(entry));
  return entries;
}

function depsFor(handler: (cmd: string[]) => { exitCode: number; stdout?: string; stderr?: string }): {
  deps: ForgeDeps;
  calls: string[][];
} {
  const calls: string[][] = [];
  const deps: ForgeDeps = {
    run: async (cmd) => {
      calls.push(cmd);
      const r = handler(cmd);
      return { exitCode: r.exitCode, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
    readText: async () => null,
  };
  return { deps, calls };
}

const args = {
  workdir: "/repo",
  branch: "feat/demo",
  title: "feat: demo",
  body: "body",
  forge: "github" as const,
  // Existing tests below exercise the `opened`/`promoted` branches (always
  // written) and the `already-ready` branch with a commit this run — the
  // `already-ready` + zero-commits gating (#1674 part 3) gets its own
  // dedicated tests further down with an explicit `committedThisRun: false`.
  committedThisRun: true,
};

describe("parseView", () => {
  test("reads isDraft and url from GitHub JSON", () => {
    expect(parseView('{"isDraft":true,"url":"https://x/1"}', "github")).toEqual({
      isDraft: true,
      url: "https://x/1",
      closed: false,
    });
  });

  test("treats an unparseable reply as ready, not draft", () => {
    expect(parseView("not json https://x/2", "github")).toEqual({ isDraft: false, url: "https://x/2", closed: false });
  });

  test.each([
    ['{"isDraft":false,"url":"u1","state":"CLOSED"}', "github"],
    ['{"isDraft":false,"url":"u1","state":"MERGED"}', "github"],
    ['{"state":"merged"}', "gitlab"],
    ['{"state":"closed"}', "gitlab"],
  ] as const)("marks closed state from %s (%s)", (stdout, forge) => {
    expect(parseView(stdout, forge).closed).toBe(true);
  });

  test.each(['{"isDraft":false,"url":"u1","state":"OPEN"}', '{"isDraft":false,"url":"u1"}'])(
    "does not mark open or absent state as closed: %s",
    (stdout) => {
      expect(parseView(stdout, "github").closed).toBe(false);
    },
  );

  test("accepts any of GitLab's draft field spellings", () => {
    expect(parseView('{"work_in_progress":true,"web_url":"https://x/3"}', "gitlab").isDraft).toBe(true);
  });
});

describe("openDraftFinishPr", () => {
  // US-003: the draft PR a `pr`-mode publish opens targets `workflow.prBase`.
  test("AC-7 base rides the create argv after the head pair and before --draft", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("list") ? { exitCode: 0, stdout: "[]" } : { exitCode: 0, stdout: "https://x/9" },
    );
    await openDraftFinishPr({ ...args, base: "dev" }, deps);
    const create = calls.find((cmd) => cmd.includes("create"));
    expect(create?.slice(-3)).toEqual(["--base", "dev", "--draft"]);
  });

  test.each(["github", "gitlab"] as const)("AC-16/17 %s unreadable PR list holds creation", async (forge) => {
    const { deps, calls } = depsFor((cmd) => ({
      exitCode: 0,
      stdout: cmd.includes("list") ? "not json" : "https://x/9",
    }));
    await expect(openDraftFinishPr({ ...args, forge }, deps)).resolves.toBeNull();
    expect(calls.some((cmd) => cmd.includes("create"))).toBe(false);
    expect(calls).toHaveLength(1);
  });
  test("AC-17 never creates on an unreadable PR list", async () => {
    const { deps, calls } = depsFor((cmd) => ({
      exitCode: 0,
      stdout: cmd.includes("list") ? "not json" : "https://x/9",
    }));
    await openDraftFinishPr(args, deps);
    expect(calls.some((cmd) => cmd.includes("create"))).toBe(false);
  });
  test("opens a draft when the branch has no open PR", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("list") ? { exitCode: 0, stdout: "[]" } : { exitCode: 0, stdout: "https://x/9" },
    );
    await expect(openDraftFinishPr(args, deps)).resolves.toEqual({ url: "https://x/9" });
    expect(calls.at(-1)).toContain("--draft");
  });

  test("returns null when a PR is already open", async () => {
    const { deps, calls } = depsFor(() => ({ exitCode: 0, stdout: '[{"number":1}]' }));
    await expect(openDraftFinishPr(args, deps)).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  test("returns null rather than throwing when the PR list call fails", async () => {
    const { deps } = depsFor(() => ({ exitCode: 1, stderr: "auth required" }));
    await expect(openDraftFinishPr(args, deps)).resolves.toBeNull();
  });

  test("returns null when creation fails", async () => {
    const { deps } = depsFor((cmd) =>
      cmd.includes("list") ? { exitCode: 0, stdout: "[]" } : { exitCode: 1, stderr: "rate limited" },
    );
    await expect(openDraftFinishPr(args, deps)).resolves.toBeNull();
  });

  // nax#2598: a draft that was never opened left only a URL-less log line behind.
  test("warns with the forge error when the PR list call fails", async () => {
    const entries = captureLogs();
    const { deps } = depsFor(() => ({ exitCode: 1, stderr: "Unknown flag: --state." }));
    await openDraftFinishPr({ ...args, forge: "gitlab" }, deps);
    const warn = entries.find((e) => e.level === "warn" && e.message === "Draft PR/MR not opened");
    expect(warn?.data).toMatchObject({ branch: "feat/demo", forge: "gitlab" });
    expect(String(warn?.data?.error)).toContain("Unknown flag: --state.");
  });

  test("warns with the forge error when creation fails", async () => {
    const entries = captureLogs();
    const { deps } = depsFor((cmd) =>
      cmd.includes("list") ? { exitCode: 0, stdout: "[]" } : { exitCode: 1, stderr: "rate limited" },
    );
    await openDraftFinishPr(args, deps);
    const warn = entries.find((e) => e.level === "warn" && e.message === "Draft PR/MR not opened");
    expect(warn?.data).toMatchObject({ branch: "feat/demo", error: "rate limited" });
  });

  test("does not warn when a PR is already open", async () => {
    const entries = captureLogs();
    const { deps } = depsFor(() => ({ exitCode: 0, stdout: '[{"number":1}]' }));
    await openDraftFinishPr(args, deps);
    expect(entries.filter((e) => e.level === "warn")).toEqual([]);
  });
});

describe("openOrPromotePr", () => {
  // US-003: a PR created here targets `workflow.prBase` too. The view fails in these three tests, so
  // each one takes the create path the publish actually reaches when the branch has no PR yet.
  test("AC-4 base rides the github create argv after the head pair", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 1 } : { exitCode: 0, stdout: "https://x/10" },
    );
    await openOrPromotePr({ ...args, base: "dev" }, deps);
    expect(calls.find((cmd) => cmd.includes("create"))).toEqual([
      "gh",
      "pr",
      "create",
      "--title",
      "feat: demo",
      "--body",
      "body",
      "--head",
      "feat/demo",
      "--base",
      "dev",
    ]);
  });

  test("AC-5 base becomes --target-branch on the gitlab create argv", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 1 } : { exitCode: 0, stdout: "https://x/10" },
    );
    await openOrPromotePr({ ...args, forge: "gitlab" as const, base: "dev" }, deps);
    expect(calls.find((cmd) => cmd.includes("create"))?.slice(-4)).toEqual([
      "--source-branch",
      "feat/demo",
      "--target-branch",
      "dev",
    ]);
  });

  test("AC-6 the keepDraft create carries --base before --draft", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 1 } : { exitCode: 0, stdout: "https://x/10" },
    );
    await openOrPromotePr({ ...args, base: "dev", keepDraft: true }, deps);
    expect(calls.find((cmd) => cmd.includes("create"))?.slice(-3)).toEqual(["--base", "dev", "--draft"]);
  });

  test("requests GitHub state alongside draft and URL fields", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: '{"isDraft":false,"url":"u1","state":"OPEN"}' } : { exitCode: 0 },
    );
    await openOrPromotePr(args, deps);
    expect(calls[0]).toEqual(["gh", "pr", "view", "feat/demo", "--json", "isDraft,url,state"]);
  });

  test("creates a new GitHub PR when the branch view is closed", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view")
        ? { exitCode: 0, stdout: '{"isDraft":false,"url":"u1","state":"CLOSED"}' }
        : { exitCode: 0, stdout: "https://x/new-pr" },
    );
    await expect(openOrPromotePr(args, deps)).resolves.toEqual({ status: "opened", url: "https://x/new-pr" });
    expect(calls.some((cmd) => cmd.includes("create"))).toBe(true);
  });

  test("creates a new GitLab MR when the branch view is closed", async () => {
    const gitlabArgs = { ...args, forge: "gitlab" as const };
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: '{"state":"closed","web_url":"u1"}' } : { exitCode: 0 },
    );
    await expect(openOrPromotePr(gitlabArgs, deps)).resolves.toMatchObject({ status: "opened" });
    expect(calls.some((cmd) => cmd.slice(0, 3).join(" ") === "glab mr create")).toBe(true);
  });

  test("creates a draft when keepDraft view finds a merged GitHub PR", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view")
        ? { exitCode: 0, stdout: '{"isDraft":false,"url":"u1","state":"MERGED"}' }
        : { exitCode: 0, stdout: "https://x/new-draft" },
    );
    await expect(openOrPromotePr({ ...args, keepDraft: true }, deps)).resolves.toEqual({
      status: "draft",
      url: "https://x/new-draft",
    });
    expect(calls.some((cmd) => cmd.includes("create") && cmd.includes("--draft"))).toBe(true);
  });

  test("creates the PR when view fails, and reports opened", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 1 } : { exitCode: 0, stdout: "https://x/10" },
    );
    await expect(openOrPromotePr(args, deps)).resolves.toEqual({ status: "opened", url: "https://x/10" });
    expect(calls.at(-1)).not.toContain("--draft");
  });

  test("promotes a draft and then writes the body", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: '{"isDraft":true,"url":"https://x/11"}' } : { exitCode: 0 },
    );
    await expect(openOrPromotePr(args, deps)).resolves.toEqual({ status: "promoted", url: "https://x/11" });
    expect(calls.map((c) => c[2])).toEqual(["view", "ready", "edit"]);
  });

  test("writes the body on an already-ready PR without promoting", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: '{"isDraft":false,"url":"https://x/12"}' } : { exitCode: 0 },
    );
    await expect(openOrPromotePr(args, deps)).resolves.toEqual({ status: "already-ready", url: "https://x/12" });
    expect(calls.map((c) => c[2])).toEqual(["view", "edit"]);
  });

  test("throws FINISH_PR_CREATE_FAILED when creation fails", async () => {
    const { deps } = depsFor((cmd) => (cmd.includes("view") ? { exitCode: 1 } : { exitCode: 1, stderr: "boom" }));
    await expect(openOrPromotePr(args, deps)).rejects.toThrow(/boom/);
  });

  test("throws FINISH_PR_PROMOTE_FAILED when promotion fails", async () => {
    const { deps } = depsFor((cmd) => {
      if (cmd.includes("view")) return { exitCode: 0, stdout: '{"isDraft":true}' };
      return cmd.includes("ready") ? { exitCode: 1, stderr: "denied" } : { exitCode: 0 };
    });
    await expect(openOrPromotePr(args, deps)).rejects.toThrow(/denied/);
  });

  // #1674 part 3 (H2): the already-ready branch must not clobber a human's
  // PR description on a run that changed nothing.
  test("does NOT write the body on an already-ready PR when this run committed nothing", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: '{"isDraft":false,"url":"https://x/13"}' } : { exitCode: 0 },
    );
    await expect(openOrPromotePr({ ...args, committedThisRun: false }, deps)).resolves.toEqual({
      status: "already-ready",
      url: "https://x/13",
    });
    expect(calls.map((c) => c[2])).toEqual(["view"]);
  });

  test("still writes the body on an already-ready PR when this run committed a fix", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: '{"isDraft":false,"url":"https://x/14"}' } : { exitCode: 0 },
    );
    await expect(openOrPromotePr({ ...args, committedThisRun: true }, deps)).resolves.toEqual({
      status: "already-ready",
      url: "https://x/14",
    });
    expect(calls.map((c) => c[2])).toEqual(["view", "edit"]);
  });

  test("promoting a draft writes the body regardless of commits this run", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: '{"isDraft":true,"url":"https://x/15"}' } : { exitCode: 0 },
    );
    await expect(openOrPromotePr({ ...args, committedThisRun: false }, deps)).resolves.toEqual({
      status: "promoted",
      url: "https://x/15",
    });
    expect(calls.map((c) => c[2])).toEqual(["view", "ready", "edit"]);
  });
});

// B2 (ci-final-head): when the caller binds the promotion to a tested sha, the live head is read
// immediately before the ready write, so a push between the caller's own check and this write
// cannot release a head whose CI nobody ran.
describe("openOrPromotePr expectedHeadSha (B2)", () => {
  const TESTED = "1111111111111111111111111111111111111111";
  const PUSHED = "2222222222222222222222222222222222222222";

  /** The draft view plus the live head a real forge reports, in each forge's own field names. */
  const draftReply = (forge: "github" | "gitlab", sha: string): string =>
    forge === "github"
      ? JSON.stringify({ isDraft: true, url: "https://x/20" })
      : JSON.stringify({ draft: true, web_url: "https://x/mr/20", sha });

  const headReply = (forge: "github" | "gitlab", sha: string): string =>
    JSON.stringify(forge === "github" ? { headRefOid: sha } : { sha });

  /**
   * Answers the draft view and the head read, and nothing else with a body of its own. GitHub's two
   * views differ by their `--json` fields; GitLab's are the same argv twice, so the second view is
   * the head read.
   */
  function headDeps(forge: "github" | "gitlab", liveHead: string | undefined) {
    let views = 0;
    return depsFor((cmd) => {
      if (!cmd.includes("view")) return { exitCode: 0 };
      views += 1;
      const isHeadRead = forge === "github" ? cmd.at(-1) === "headRefOid" : views > 1;
      if (!isHeadRead) return { exitCode: 0, stdout: draftReply(forge, liveHead ?? TESTED) };
      return liveHead === undefined
        ? { exitCode: 1, stderr: "HTTP 403" }
        : { exitCode: 0, stdout: headReply(forge, liveHead) };
    });
  }

  const readyWrites = (calls: string[][]): string[][] =>
    calls.filter((c) => c.includes("ready") || c.includes("--ready"));

  test.each(["github", "gitlab"] as const)(
    "%s: a disappeared draft or failed lookup cannot fall back to ready creation for a tested head",
    async (forge) => {
      for (const state of ["closed", "merged", "lookup-failed"]) {
        const { deps, calls } = depsFor((cmd) => {
          if (!cmd.includes("view")) return { exitCode: 0, stdout: "https://x/new-pr" };
          if (state === "lookup-failed") return { exitCode: 1, stderr: "HTTP 403" };
          return { exitCode: 0, stdout: JSON.stringify({ state: forge === "github" ? state.toUpperCase() : state }) };
        });
        await expect(openOrPromotePr({ ...args, forge, expectedHeadSha: TESTED }, deps)).rejects.toMatchObject({
          code: "FINISH_PR_HEAD_UNREADABLE",
        });
        expect(calls.map((cmd) => cmd[2])).toEqual(["view"]);
      }
    },
  );

  test("promotes when the live head is still the tested sha, reading it just before the write", async () => {
    const { deps, calls } = headDeps("github", TESTED);
    await expect(openOrPromotePr({ ...args, expectedHeadSha: TESTED }, deps)).resolves.toEqual({
      status: "promoted",
      url: "https://x/20",
    });
    expect(calls.map((c) => c.at(-1))).toEqual(["isDraft,url,state", "headRefOid", "feat/demo", "body"]);
  });

  test.each(["github", "gitlab"] as const)(
    "%s: a head that moved refuses the promotion and writes the ready flag nowhere",
    async (forge) => {
      const { deps, calls } = headDeps(forge, PUSHED);
      const promoting = openOrPromotePr({ ...args, forge, expectedHeadSha: TESTED }, deps);
      await expect(promoting).rejects.toThrow(/head/);
      await expect(promoting).rejects.toThrow(PUSHED.slice(0, 12));
      await expect(promoting).rejects.toThrow(TESTED.slice(0, 12));
      expect(readyWrites(calls)).toEqual([]);
    },
  );

  test.each(["github", "gitlab"] as const)(
    "%s: an unreadable head refuses the promotion rather than resting on it",
    async (forge) => {
      const { deps, calls } = headDeps(forge, undefined);
      await expect(openOrPromotePr({ ...args, forge, expectedHeadSha: TESTED }, deps)).rejects.toThrow(
        /could not be confirmed|Cannot confirm/i,
      );
      expect(readyWrites(calls)).toEqual([]);
    },
  );
});

describe("updatePrBody", () => {
  test("never throws when the edit fails", async () => {
    const { deps } = depsFor(() => ({ exitCode: 1, stderr: "nope" }));
    await expect(updatePrBody(args, deps)).resolves.toBeUndefined();
  });

  test("never throws when the run itself rejects", async () => {
    const deps: ForgeDeps = {
      run: async () => {
        throw new Error("spawn failed");
      },
      readText: async () => null,
    };
    await expect(updatePrBody(args, deps)).resolves.toBeUndefined();
  });
});

describe("openOrPromotePr keepDraft (A4)", () => {
  const keepArgs = (forge: "github" | "gitlab") => ({ ...args, forge, keepDraft: true });

  test.each(["github", "gitlab"] as const)("%s: existing draft is updated and left draft", async (forge) => {
    const viewJson =
      forge === "github" ? '{"isDraft":true,"url":"https://x/pr/9"}' : '{"draft":true,"web_url":"https://x/pr/9"}';
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: viewJson } : { exitCode: 0, stdout: "" },
    );
    const out = await openOrPromotePr(keepArgs(forge), deps);
    expect(out).toEqual({ status: "draft", url: "https://x/pr/9" });
    expect(calls.some((c) => c.includes("ready") || c.includes("--ready"))).toBe(false);
    expect(calls.some((c) => c.includes("--title") && (c.includes("edit") || c.includes("update")))).toBe(true);
  });

  test.each(["github", "gitlab"] as const)("%s: no PR is created as a draft", async (forge) => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 1, stderr: "none" } : { exitCode: 0, stdout: "https://x/pr/9\n" },
    );
    const out = await openOrPromotePr(keepArgs(forge), deps);
    expect(out).toEqual({ status: "draft", url: "https://x/pr/9" });
    expect(calls.some((c) => c.includes("create") && c.includes("--draft"))).toBe(true);
  });

  test("a failed create throws FINISH_PR_CREATE_FAILED", async () => {
    const { deps } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 1 } : { exitCode: 1, stderr: "gh: not authenticated" },
    );
    await expect(openOrPromotePr(keepArgs("github"), deps)).rejects.toThrow(/not authenticated/);
  });

  test("an already-ready PR is not demoted: body updated, status already-ready", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view")
        ? { exitCode: 0, stdout: '{"isDraft":false,"url":"https://x/pr/9"}' }
        : { exitCode: 0, stdout: "" },
    );
    const out = await openOrPromotePr(keepArgs("github"), deps);
    expect(out).toEqual({ status: "already-ready", url: "https://x/pr/9" });
    expect(calls.some((c) => c.includes("ready"))).toBe(false);
    expect(calls.some((c) => c.includes("edit"))).toBe(true);
  });

  test("a failed body update on an existing draft still reports draft", async () => {
    const { deps } = depsFor((cmd) => {
      if (cmd.includes("view")) return { exitCode: 0, stdout: '{"isDraft":true,"url":"https://x/pr/9"}' };
      return { exitCode: 1, stderr: "edit refused" };
    });
    const out = await openOrPromotePr(keepArgs("github"), deps);
    expect(out.status).toBe("draft");
  });

  // nax#2609: GitLab derives draft state from the title's `Draft:` prefix, so a plain
  // `--title` write un-drafts the MR unless the update also carries `--draft`.
  test("gitlab: the update of an existing draft MR keeps it a draft", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: '{"draft":true,"web_url":"https://x/mr/9"}' } : { exitCode: 0 },
    );
    await openOrPromotePr(keepArgs("gitlab"), deps);
    expect(calls.filter((c) => c.includes("update"))).toEqual([
      ["glab", "mr", "update", "feat/demo", "--title", "feat: demo", "--description", "body", "--draft"],
    ]);
  });

  test("gitlab: an MR a human marked ready is not demoted", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: '{"draft":false,"web_url":"https://x/mr/9"}' } : { exitCode: 0 },
    );
    const out = await openOrPromotePr(keepArgs("gitlab"), deps);
    expect(out.status).toBe("already-ready");
    expect(calls.filter((c) => c.includes("update"))).toEqual([
      ["glab", "mr", "update", "feat/demo", "--title", "feat: demo", "--description", "body"],
    ]);
  });

  test("github: the body edit carries no draft flag", async () => {
    const { deps, calls } = depsFor((cmd) =>
      cmd.includes("view") ? { exitCode: 0, stdout: '{"isDraft":true,"url":"https://x/pr/9"}' } : { exitCode: 0 },
    );
    await openOrPromotePr(keepArgs("github"), deps);
    expect(calls.filter((c) => c.includes("edit"))).toEqual([
      ["gh", "pr", "edit", "feat/demo", "--title", "feat: demo", "--body", "body"],
    ]);
  });

  test("the status comes from the PR's state after the update", async () => {
    let views = 0;
    const { deps, calls } = depsFor((cmd) => {
      if (!cmd.includes("view")) return { exitCode: 0 };
      views += 1;
      const draft = views === 1;
      return { exitCode: 0, stdout: `{"isDraft":${draft},"url":"https://x/pr/9","state":"OPEN"}` };
    });
    const out = await openOrPromotePr(keepArgs("github"), deps);
    expect(views).toBe(2);
    expect(calls.filter((cmd) => cmd.includes("view")).every((cmd) => cmd.at(-1) === "isDraft,url,state")).toBe(true);
    expect(out).toEqual({ status: "already-ready", url: "https://x/pr/9" });
  });

  test("a failed re-view falls back to the state seen before the update", async () => {
    let views = 0;
    const { deps } = depsFor((cmd) => {
      if (!cmd.includes("view")) return { exitCode: 0 };
      views += 1;
      return views === 1
        ? { exitCode: 0, stdout: '{"draft":true,"web_url":"https://x/mr/9"}' }
        : { exitCode: 1, stderr: "network" };
    });
    const out = await openOrPromotePr(keepArgs("gitlab"), deps);
    expect(out).toEqual({ status: "draft", url: "https://x/mr/9" });
  });
});
