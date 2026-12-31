/**
 * #3291: nax's own tool instructions reach a chat in full, however large the skills index is
 * and however much the MCP servers beside it have to say. The texts are the real builders'.
 */
import { expect, test } from "bun:test";
import { renderProviderInstructions, resolveProviderTools, type ToolProvider } from "@nathapp/nax-agent";
import { chatAcpTools } from "@/chat/acp/acp-tools";
import {
  buildAgentsInstructions,
  buildJobsInstructions,
  buildMemoryCompactToolInstructions,
  buildSkillsInstructions,
  buildWorkflowInstructions,
} from "@/prompts";

function provider(id: string, kind: ToolProvider["kind"], text: string): ToolProvider {
  return {
    id,
    kind,
    stages: ["*"],
    tools: async () => [
      {
        localName: "noop",
        description: "noop",
        inputSchema: { type: "object", properties: {} },
        run: async () => ({ content: "" }),
      },
    ],
    instructions: async () => text,
  };
}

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
