import { expect, mock, test } from "bun:test";
import { makeDispatchContext, makeMockAgentManager, makeMockRuntime, makeNaxConfig, makeStory } from "@test/helpers";
import { keywordRoute, resolveRouting } from "@/routing";

test("a story without routing in the PRD is routed by keywords, with no model call", async () => {
  const completeAsFn = mock(async () => {
    throw new Error("routing must not call a model");
  });
  const config = makeNaxConfig({});
  const runtime = makeMockRuntime({ config, agentManager: makeMockAgentManager({ completeAsFn }) });
  const story = makeStory({ title: "Refactor auth module", tags: ["security"], routing: undefined });

  const decision = await resolveRouting(story, config, undefined, makeDispatchContext(runtime));

  expect(decision).toEqual(keywordRoute(story, config));
  expect(decision.complexity).toBe("complex");
  expect(completeAsFn).not.toHaveBeenCalled();
});

test("the PRD's routing wins over keywords, and the tier follows from its complexity", async () => {
  const config = makeNaxConfig({ autoMode: { complexityRouting: { medium: "powerful" } } });
  const story = makeStory({
    title: "Refactor auth module",
    routing: { complexity: "medium", testStrategy: "tdd-simple", reasoning: "planned" },
  });

  const decision = await resolveRouting(story, config, undefined, makeDispatchContext());

  expect(decision).toMatchObject({ complexity: "medium", modelTier: "powerful", reasoning: "planned" });
});
