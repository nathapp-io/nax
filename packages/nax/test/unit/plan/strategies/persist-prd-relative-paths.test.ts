/** nax#3278: the PRD handed to writeFile holds no path of this checkout. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makePRD, makeStory } from "@test/helpers";
import { _persistPrdDeps, finalizeAndWritePrd } from "@/plan/strategies";
import type { PRD } from "@/prd/types";

const originalDeps = { ..._persistPrdDeps };

beforeEach(() => {
  _persistPrdDeps.discoverWorkspacePackages = async () => [];
  _persistPrdDeps.existsSync = () => false;
  _persistPrdDeps.realpathSync = (path) => path;
});

afterEach(() => {
  Object.assign(_persistPrdDeps, originalDeps);
});

async function writePrd(
  analysis: string,
  description: string,
  scope?: ReadonlySet<string>,
  spec: { specContent: string; outOfScope?: string[] } = { specContent: "" },
): Promise<PRD> {
  let written = "";
  await finalizeAndWritePrd({
    prd: makePRD({ analysis, outOfScope: spec.outOfScope, userStories: [makeStory({ id: "US-001", description })] }),
    specContent: spec.specContent,
    featureName: "f",
    projectName: "p",
    agentRouting: undefined,
    profileName: undefined,
    outputPath: "/work/me/app/.nax/features/f/prd.json",
    repoRoot: "/work/me/app",
    scope,
    writeFile: async (_path, content) => {
      written = content;
    },
  });
  return JSON.parse(written);
}

describe("finalizeAndWritePrd — repo-relative text (nax#3278)", () => {
  test("stores the analysis and story text with repo-relative paths", async () => {
    const prd = await writePrd("Searches rooted at /work/me/app.", "Change /work/me/app/src/a.ts, not /etc/hosts");
    expect(prd.analysis).toBe("Searches rooted at the repository root.");
    expect(prd.userStories[0]?.description).toBe("Change src/a.ts, not /etc/hosts");
  });

  test("matches out-of-scope items against the spec before rewriting them", async () => {
    const item = "Changes to /work/me/app/src/b.ts";
    const prd = await writePrd("a", "d", undefined, {
      specContent: `## Out of Scope\n\n- ${item}\n`,
      outOfScope: [item],
    });
    expect(prd.outOfScope).toEqual(["Changes to src/b.ts"]);
  });

  test("also rewrites the resolved path of a linked checkout", async () => {
    _persistPrdDeps.realpathSync = () => "/disk/real/app";
    const prd = await writePrd("See /disk/real/app/a.ts and /work/me/app/b.ts", "d");
    expect(prd.analysis).toBe("See a.ts and b.ts");
  });

  test("still writes the PRD when the checkout path cannot be resolved", async () => {
    _persistPrdDeps.realpathSync = () => {
      throw new Error("ENOENT");
    };
    const prd = await writePrd("See /work/me/app/a.ts", "d");
    expect(prd.analysis).toBe("See a.ts");
  });

  test("adding stories to an existing PRD leaves its analysis alone", async () => {
    const prd = await writePrd("See /work/me/app/a.ts", "Change /work/me/app/b.ts", new Set(["US-001"]));
    expect(prd.analysis).toBe("See /work/me/app/a.ts");
    expect(prd.userStories[0]?.description).toBe("Change b.ts");
  });
});
