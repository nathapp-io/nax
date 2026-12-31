# Instruction Cap for MCP Servers Only Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** nax's own tool instructions always reach the model in full; MCP server text stays capped.

**Architecture:** The provider's `kind` travels with its instructions from `resolveProviderTools` to `renderProviderInstructions`. The renderer writes static entries uncapped in one section and applies today's caps to everything else in another.

**Tech Stack:** TypeScript, Bun test, Biome.

**Spec:** `docs/superpowers/specs/2026-12-31-instruction-cap-mcp-only-design.md`

> **After review:** the MCP section renders first, repository guides no longer pay for provider
> instructions, and the skills and agents indexes bound every field. The spec has the final design;
> the steps below are the plan as first executed.

## Global Constraints

- The caps stay 2,000 per server and 6,000 in total. `## MCP servers` output is unchanged for MCP-only input.
- An entry without `kind` is capped.
- No new exported name: `packages/nax-agent/api/nax-agent.api.txt` does not change.
- Work on branch `fix/instruction-cap-mcp-only`. Do not push without the user's go-ahead.

## Review Focus

- An entry with no `kind`: capped as MCP text.
- Control characters in static text: stripped.
- MCP servers over the cap beside large static text: only MCP text is cut, and the count names only MCP servers.
- Static providers only: no empty `## MCP servers` section.
- ACP chat, which renders through its own call: static text is complete there too.

All five are pinned in Task 1.

---

### Task 1: Cap by provider kind

**Files:**
- Modify: `packages/nax-agent/src/tools/provider-instructions.ts`
- Modify: `packages/nax-agent/src/tools/provider-advertise.ts` (`ResolvedProviderTools.instructions`, `resolveProviderTools`)
- Modify (comments only): `packages/nax/src/chat/session-web.ts`, and the comments that call the text "the `## MCP servers` section" in `packages/nax-agent/src/coding-tools/coding-tool-support.ts`, `packages/nax-agent/src/session/session-types.ts`, `packages/nax-agent/src/session/session-backend.ts`, `packages/nax-agent/src/native/session/session.ts`, `packages/nax-agent-acp/src/client/tool-host.ts`, `packages/nax-agent-acp/src/client/backend.ts`
- Test: `packages/nax-agent/test/unit/tools/provider-instructions.test.ts`, `packages/nax-agent/test/unit/tools/provider-advertise.test.ts`, new `packages/nax/test/unit/chat/provider-instructions-cap.test.ts`

**Interfaces:**
- Consumes: `ProviderKind` from `provider-types.ts`.
- Produces: `ResolvedProviderTools.instructions?: readonly { providerId: string; kind: ProviderKind; text: string }[]`; `renderProviderInstructions(entries: readonly { providerId: string; kind?: ProviderKind; text: string }[]): string | undefined`.

- [ ] **Step 1: Write the renderer tests**

Add to `provider-instructions.test.ts`. The existing tests pass no `kind` and stay as they are; they pin the capped default.

```ts
const own = (providerId: string, text: string) => ({ providerId, kind: "static" as const, text });
const server = (providerId: string, text: string) => ({ providerId, kind: "discovered" as const, text });

describe("renderProviderInstructions by provider kind", () => {
  test("nax's own text is rendered in full under its own heading", () => {
    const text = "x".repeat(20_000);
    expect(renderProviderInstructions([own("nax-skills", text)])).toBe(`## nax tools\n\n### nax-skills\n${text}`);
  });

  test("nax's section comes first and each section keeps provider order", () => {
    expect(renderProviderInstructions([server("a", "A"), own("b", "B"), server("c", "C"), own("d", "D")])).toBe(
      "## nax tools\n\n### b\nB\n\n### d\nD\n\n## MCP servers\n\n### a\nA\n\n### c\nC",
    );
  });

  test("large nax text does not use up the MCP cap", () => {
    const rendered = renderProviderInstructions([own("nax-skills", "x".repeat(20_000)), server("cm", "Call me")]);
    expect(rendered).toEndWith("## MCP servers\n\n### cm\nCall me");
  });

  test("MCP text beside nax text is still cut, and only MCP servers are counted", () => {
    const servers = [1, 2, 3, 4].map((n) => server(`s${n}`, "x".repeat(1900)));
    const rendered = renderProviderInstructions([own("nax-jobs", "x".repeat(20_000)), ...servers]) ?? "";
    expect(rendered).toContain("### s3");
    expect(rendered).not.toContain("### s4");
    expect(rendered).toEndWith("(instructions omitted for 1 more MCP server(s))");
  });

  test("control characters are stripped from nax's own text too", () => {
    expect(renderProviderInstructions([own("nax-skills", "a\u0007b\r\nc")])).toBe(
      "## nax tools\n\n### nax-skills\nab\nc",
    );
  });
});
```

In `provider-advertise.test.ts`, add the `kind` each stub declares to the two `rest.instructions` expectations.

- [ ] **Step 2: Write the chat regression tests**

`provider-instructions-cap.test.ts` uses the real builders from `@/prompts` and asserts on their full text:

```ts
/** nax's own chat instructions, with a skills index far over the MCP per-server cap. */
const SKILLS = Array.from({ length: 80 }, (_, n) => ({
  qualifiedName: `plugin:skill-${n}`,
  description: "d".repeat(150),
}));
const TEXTS = {
  "nax-skills": buildSkillsInstructions(SKILLS),
  "nax-workflow": buildWorkflowInstructions(),
  "nax-jobs": buildJobsInstructions(),
  "nax-memory-compact": buildMemoryCompactToolInstructions(),
  "nax-agents": buildAgentsInstructions([], { background: true }),
};

test("every nax provider's instructions reach a native chat in full beside large MCP servers", async () => {
  const servers = ["one", "two", "three", "four"].map((id) => provider(id, "discovered", "x".repeat(1900)));
  const own = Object.entries(TEXTS).map(([id, text]) => provider(id, "static", text));
  const resolved = await resolveProviderTools([...servers, ...own], "chat", "/repo");
  const rendered = renderProviderInstructions(resolved.instructions ?? []);
  for (const text of Object.values(TEXTS)) expect(rendered).toContain(text);
});

test("an ACP chat gets the workflow and jobs instructions in full", async () => {
  const own = Object.entries(TEXTS).map(([id, text]) => provider(id, "static", text));
  const { instructions } = await chatAcpTools(own, "/repo");
  expect(instructions).toContain(TEXTS["nax-workflow"]);
  expect(instructions).toContain(TEXTS["nax-jobs"]);
});
```

`provider(id, kind, text): ToolProvider` is a local helper with one no-op tool and `stages: ["*"]`.

- [ ] **Step 3: Run them and see them fail**

Run in `packages/nax-agent`: `bun test ./test/unit/tools/provider-instructions.test.ts ./test/unit/tools/provider-advertise.test.ts --timeout=60000`
Run in `packages/nax`: `bun test ./test/unit/chat/provider-instructions-cap.test.ts --timeout=60000`
Expected: the 5 new renderer tests, the 2 changed advertise tests and the 2 chat tests FAIL. The existing renderer tests PASS.

- [ ] **Step 4: Implement**

`resolveProviderTools` pushes `kind: provider.kind`. The renderer splits entries on `kind === "static"`, renders each non-empty section and joins them with a blank line. The MCP part keeps its current code path. Update the file header and the listed comments: the text is now "the provider instructions", not only the MCP section. In `session-web.ts`, the comment no longer gives the cap as the reason for the order.

- [ ] **Step 5: Run the Step 3 commands again**

Expected: PASS.

- [ ] **Step 6: Run the gates**

Build, `bun run typecheck`, `bun run check:all`, `bun run check:api` in `packages/nax-agent`, and every package's test suites.
Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add packages docs/superpowers/specs/2026-12-31-instruction-cap-mcp-only-design.md docs/superpowers/plans/2026-12-31-instruction-cap-mcp-only.md
git commit -m "fix(chat): cap only MCP server instructions, not nax's own"
```
