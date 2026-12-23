/**
 * A `Workdir` label keeps its value whatever emphasis surrounds it.
 *
 * `**Workdir:** \`apps/api\`` used to read as the path `**`, and the structure
 * check then refused a plan that carried the right workdir.
 */
import { describe, expect, test } from "bun:test";
import { extractSpecStructure } from "@/prd";

function workdirOf(line: string) {
  const structure = extractSpecStructure(`## Stories\n\n### US-001 — Core\n\n${line}\nNo dependencies.\n`);
  return { workdir: structure.stories[0]?.workdir, warnings: structure.warnings };
}

describe("Workdir label emphasis", () => {
  test.each([
    "**Workdir:** `apps/api`",
    "**Workdir:** apps/api",
    "**Workdir**: `apps/api`",
    "**Workdir** : apps/api",
    "__Workdir:__ `apps/api`",
    "**Workdir: `apps/api`**",
    "**Workdir: apps/api**",
    "_Workdir: apps/api_",
    "Workdir: **apps/api**",
    "**Workdir:** `apps/api` · **Depends on:** none",
  ])("reads apps/api from %s", (line) => {
    expect(workdirOf(line)).toEqual({ workdir: "apps/api", warnings: [] });
  });

  test("keeps underscores and the repo root that belong to the path", () => {
    expect(workdirOf("**Workdir:** `packages/__fixtures__/api`").workdir).toBe("packages/__fixtures__/api");
    expect(workdirOf("Workdir: __fixtures__/api").workdir).toBe("__fixtures__/api");
    expect(workdirOf("**Workdir:** packages/my_app").workdir).toBe("packages/my_app");
    expect(workdirOf("**Workdir:** `.`").workdir).toBe(workdirOf("Workdir: `.`").workdir);
  });

  test("a label with no value states nothing", () => {
    expect(workdirOf("**Workdir:**").workdir).toBeUndefined();
  });
});
