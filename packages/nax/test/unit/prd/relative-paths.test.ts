/** nax#3278: a stored PRD names files relative to the repository, not to one machine. */
import { describe, expect, test } from "bun:test";
import { makePRD, makeStory } from "@test/helpers";
import { relativizeCheckoutPaths, relativizePrdPaths } from "@/prd/relative-paths";

const ROOT = "/work/me/app";

describe("relativizeCheckoutPaths", () => {
  test.each([
    ["a file path", "see /work/me/app/src/a.ts:12 first", "see src/a.ts:12 first"],
    ["a dot folder", "in `/work/me/app/.nax/config.json`", "in `.nax/config.json`"],
    ["a glob", "/work/me/app/**/*.ts", "**/*.ts"],
    ["a file URL", "file:///work/me/app/src/a.ts", "src/a.ts"],
    ["several paths", "/work/me/app/a.ts, /work/me/app/b.ts", "a.ts, b.ts"],
    ["the root ending a sentence", "rooted at /work/me/app. Next", "rooted at the repository root. Next"],
    ["the root with a trailing slash", "rooted at /work/me/app/.", "rooted at the repository root."],
    ["the root at the end", "rooted at /work/me/app", "rooted at the repository root"],
    ["the root in a code span", "run `cd /work/me/app && bun test`", "run `cd . && bun test`"],
    ["a placeholder segment", "Edit /work/me/app/<pkg>/src/index.ts", "Edit <pkg>/src/index.ts"],
    ["a route group segment", "`/work/me/app/(auth)/login.tsx`", "`(auth)/login.tsx`"],
    ["the root between tags", "<cwd>/work/me/app/</cwd>", "<cwd>.</cwd>"],
    ["the root in brackets", "[/work/me/app/] and", "[.] and"],
    ["the root in a double-backtick span", "``cd /work/me/app``", "``cd .``"],
    ["the root in a backtick fence", "```\necho `ls /work/me/app`\n```", "```\necho `ls .`\n```"],
    [
      "the root in a tilde fence",
      "~~~\ncd /work/me/app\n~~~\nin /work/me/app",
      "~~~\ncd .\n~~~\nin the repository root",
    ],
    ["the root as an option value", "pass --cwd=/work/me/app here", "pass --cwd=. here"],
    ["the root in a mount", "use -v /work/me/app:/app here", "use -v .:/app here"],
    ["the root before a colon", "In /work/me/app: two packages", "In the repository root: two packages"],
    ["a root code span", "root is `/work/me/app/`.", "root is `.`."],
  ])("rewrites %s", (_label, input, expected) => {
    expect(relativizeCheckoutPaths(input, [ROOT])).toBe(expected);
  });

  test.each([
    ["a sibling with a longer name", "/work/me/app-two/src/a.ts"],
    ["a sibling with a dotted name", "/work/me/app.bak/src/a.ts"],
    ["a longer path that contains the root", "/mnt/work/me/app/src/a.ts"],
    ["a path outside the checkout", "/work/me/other/a.ts and ~/.nax/config.json"],
    ["a path that starts with a variable", "{tmp}/work/me/app/a.ts and $(pwd)/work/me/app/b.ts"],
    ["ordinary text", "the app at work/me/app keeps $& and $1"],
  ])("leaves %s unchanged", (_label, input) => {
    expect(relativizeCheckoutPaths(input, [ROOT])).toBe(input);
  });

  test("handles roots with regex characters, spaces and a trailing slash", () => {
    expect(relativizeCheckoutPaths("/work/a+b (x)/src/a.ts", ["/work/a+b (x)/"])).toBe("src/a.ts");
  });

  test("rewrites each spelling of the root, whichever is listed first", () => {
    const roots = ["/tmp/me/app", "/private/tmp/me/app"];
    const text = "/tmp/me/app/a.ts /private/tmp/me/app/b.ts";
    expect(relativizeCheckoutPaths(text, roots)).toBe("a.ts b.ts");
    expect(relativizeCheckoutPaths(text, [...roots].reverse())).toBe("a.ts b.ts");
  });

  test.each(["/", "", "/app"])("ignores the root %p, which ordinary text can contain", (root) => {
    expect(relativizeCheckoutPaths("GET /app/users returns 200", [root])).toBe("GET /app/users returns 200");
  });
});

describe("relativizePrdPaths", () => {
  const file = `${ROOT}/src/a.ts`;
  const makePrd = () =>
    makePRD({
      analysis: `Read ${file}`,
      outOfScope: [`Not ${file}`],
      userStories: ["US-001", "US-002"].map((id) =>
        makeStory({
          id,
          title: `Fix ${file}`,
          description: `Change ${file}`,
          acceptanceCriteria: [`${file} exports a`],
          suggestedCriteria: [`${file} exports b`],
          outOfScope: [`Not ${file}`],
          routing: {
            complexity: "simple",
            testStrategy: "no-test",
            reasoning: `Only ${file}`,
            noTestJustification: `Docs in ${file}`,
          },
        }),
      ),
    });

  test("rewrites the analysis and every story text field without changing the input", () => {
    const prd = makePrd();
    const result = relativizePrdPaths(prd, [ROOT]);
    expect(result.analysis).toBe("Read src/a.ts");
    expect(result.outOfScope).toEqual(["Not src/a.ts"]);
    expect(result.userStories[1]).toMatchObject({
      title: "Fix src/a.ts",
      description: "Change src/a.ts",
      acceptanceCriteria: ["src/a.ts exports a"],
      suggestedCriteria: ["src/a.ts exports b"],
      outOfScope: ["Not src/a.ts"],
      routing: { complexity: "simple", reasoning: "Only src/a.ts", noTestJustification: "Docs in src/a.ts" },
    });
    expect(prd).toEqual(makePrd());
  });

  test("a scope limits the rewrite to the named stories", () => {
    const prd = makePrd();
    const result = relativizePrdPaths(prd, [ROOT], new Set(["US-002"]));
    expect(result.analysis).toBe(prd.analysis);
    expect(result.outOfScope).toEqual(prd.outOfScope);
    expect(result.userStories[0]).toBe(prd.userStories[0]);
    expect(result.userStories[1]?.title).toBe("Fix src/a.ts");
  });

  test("adds no optional field that was absent", () => {
    const result = relativizePrdPaths(makePRD({ userStories: [makeStory()] }), [ROOT]);
    expect("analysis" in result).toBe(false);
    expect("outOfScope" in result).toBe(false);
    expect("suggestedCriteria" in (result.userStories[0] ?? {})).toBe(false);
  });
});
