import { describe, expect, test } from "bun:test";
import { NaxError } from "@/errors";
import { extractUrl, type ForgeDeps, hasOpenPr, openPr, viewArgv } from "@/forge";

function deps(
  handler: (cmd: string[]) => { exitCode: number; stdout: string; stderr: string },
  captured?: string[][],
): ForgeDeps {
  return {
    run: async (cmd) => {
      captured?.push(cmd);
      return handler(cmd);
    },
    readText: async () => null,
  };
}

describe("extractUrl", () => {
  test("prefers the JSON url field", () => {
    expect(extractUrl('{"url":"https://github.com/o/r/pull/1"}')).toBe("https://github.com/o/r/pull/1");
  });

  test("accepts GitLab's web_url field", () => {
    expect(extractUrl('{"web_url":"https://gitlab.com/t/r/-/merge_requests/2"}')).toBe(
      "https://gitlab.com/t/r/-/merge_requests/2",
    );
  });

  test("falls back to the first URL in plain output", () => {
    expect(extractUrl("Created:\nhttps://github.com/o/r/pull/3\n")).toBe("https://github.com/o/r/pull/3");
  });

  test("returns undefined when there is no URL", () => {
    expect(extractUrl("nothing here")).toBeUndefined();
  });
});

describe("viewArgv", () => {
  test("builds the gh and glab view commands", () => {
    expect(viewArgv("github", "feat/x", "number,state")).toEqual([
      "gh",
      "pr",
      "view",
      "feat/x",
      "--json",
      "number,state",
    ]);
    expect(viewArgv("gitlab", "feat/x", "number")).toEqual(["glab", "mr", "view", "feat/x", "--output", "json"]);
  });
});

describe("hasOpenPr", () => {
  test("true when the forge reports an open PR", async () => {
    const d = deps(() => ({ exitCode: 0, stdout: '[{"number":7}]', stderr: "" }));
    expect(await hasOpenPr("github", "feat/x", d, "/repo")).toBe(true);
  });

  test("false when the forge reports none", async () => {
    const d = deps(() => ({ exitCode: 0, stdout: "[]", stderr: "" }));
    expect(await hasOpenPr("gitlab", "feat/x", d, "/repo")).toBe(false);
  });

  // BUG-8: a non-zero exit used to read as "no open PR", which let a concurrent
  // run open a duplicate. It must surface as an error so the caller can skip.
  test("throws when the forge CLI fails, rather than reporting no PR", async () => {
    const d = deps(() => ({ exitCode: 1, stdout: "", stderr: "gh: auth required" }));
    expect(hasOpenPr("github", "feat/x", d, "/repo")).rejects.toThrow("auth required");
  });

  // nax#2598: `glab mr list` has no `--state` flag (it lists open MRs by default), so passing
  // one made every GitLab call exit non-zero and the workflow never opened its draft MR.
  test("lists open MRs with flags glab accepts", async () => {
    const captured: string[][] = [];
    const d = deps(() => ({ exitCode: 0, stdout: "[]", stderr: "" }), captured);
    await hasOpenPr("gitlab", "feat/x", d, "/repo");
    expect(captured).toEqual([["glab", "mr", "list", "--source-branch", "feat/x", "--output", "json"]]);
  });

  test("names the repository explicitly when the caller verified one (B4)", async () => {
    const captured: string[][] = [];
    const d = deps(() => ({ exitCode: 0, stdout: "[]", stderr: "" }), captured);

    // Without the repository, `gh` resolves its own — `GH_REPO`, else the working directory's remote —
    // which need not be the repository the caller is about to push to.
    await hasOpenPr("github", "feat/x", d, "/repo");
    await hasOpenPr("github", "feat/x", d, "/repo", "o/r");

    expect(captured).toEqual([
      ["gh", "pr", "list", "--head", "feat/x", "--state", "open", "--json", "number"],
      ["gh", "pr", "list", "--head", "feat/x", "--state", "open", "--json", "number", "--repo", "o/r"],
    ]);
  });

  test.each(["not json", '{"message":"x"}'])("AC-13/14 rejects unreadable PR list %s", async (stdout) => {
    for (const forge of ["github", "gitlab"] as const) {
      const d = deps(() => ({ exitCode: 0, stdout, stderr: "" }));
      const pending = hasOpenPr(forge, "feat/x", d, "/repo");
      await expect(pending).rejects.toBeInstanceOf(NaxError);
      await expect(pending).rejects.toMatchObject({
        code: "FORGE_PR_LIST_UNPARSEABLE",
        context: { stage: "forge", forge, branch: "feat/x" },
      });
    }
  });
});

describe("openPr", () => {
  test("passes --draft to gh when draft is requested and returns the URL", async () => {
    const captured: string[][] = [];
    const d = deps(() => ({ exitCode: 0, stdout: "https://github.com/o/r/pull/9\n", stderr: "" }), captured);
    const r = await openPr("github", { title: "T", body: "B", branch: "feat/x", draft: true }, d, "/repo");
    expect(r.success).toBe(true);
    expect(r.url).toBe("https://github.com/o/r/pull/9");
    expect(captured[0]).toEqual(["gh", "pr", "create", "--title", "T", "--body", "B", "--head", "feat/x", "--draft"]);
  });

  test("omits --draft when a ready PR is requested", async () => {
    const captured: string[][] = [];
    const d = deps(() => ({ exitCode: 0, stdout: "https://gitlab.com/t/r/-/merge_requests/4", stderr: "" }), captured);
    await openPr("gitlab", { title: "T", body: "B", branch: "feat/x", draft: false }, d, "/repo");
    expect(captured[0]).toEqual([
      "glab",
      "mr",
      "create",
      "--title",
      "T",
      "--description",
      "B",
      "--source-branch",
      "feat/x",
    ]);
  });

  test("AC-1 passes --base to gh between the head pair and --draft", async () => {
    const captured: string[][] = [];
    const d = deps(() => ({ exitCode: 0, stdout: "https://github.com/o/r/pull/9\n", stderr: "" }), captured);
    await openPr("github", { title: "T", body: "B", branch: "feat/x", draft: true, base: "dev" }, d, "/repo");
    expect(captured[0]).toEqual([
      "gh",
      "pr",
      "create",
      "--title",
      "T",
      "--body",
      "B",
      "--head",
      "feat/x",
      "--base",
      "dev",
      "--draft",
    ]);
  });

  test("AC-2 passes --target-branch to glab between the source pair and --draft", async () => {
    const captured: string[][] = [];
    const d = deps(
      () => ({ exitCode: 0, stdout: "https://gitlab.com/t/r/-/merge_requests/4\n", stderr: "" }),
      captured,
    );
    await openPr("gitlab", { title: "T", body: "B", branch: "feat/x", draft: true, base: "dev" }, d, "/repo");
    expect(captured[0]).toEqual([
      "glab",
      "mr",
      "create",
      "--title",
      "T",
      "--description",
      "B",
      "--source-branch",
      "feat/x",
      "--target-branch",
      "dev",
      "--draft",
    ]);
  });

  test("AC-3 no base leaves the argv byte-identical to today's", async () => {
    const captured: string[][] = [];
    const d = deps(() => ({ exitCode: 0, stdout: "https://github.com/o/r/pull/9\n", stderr: "" }), captured);
    await openPr("github", { title: "T", body: "B", branch: "feat/x", draft: false }, d, "/repo");
    expect(captured[0]).toEqual(["gh", "pr", "create", "--title", "T", "--body", "B", "--head", "feat/x"]);
  });

  test("reports failure with the CLI's stderr", async () => {
    const d = deps(() => ({ exitCode: 1, stdout: "", stderr: "  a PR already exists  " }));
    const r = await openPr("github", { title: "T", body: "B", branch: "feat/x", draft: true }, d, "/repo");
    expect(r).toEqual({ success: false, message: "a PR already exists" });
  });
});
