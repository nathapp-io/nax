/**
 * nax#3288: a story whose setup fails never started. Driven through the real dispatch loop, the run
 * stops there and leaves it, and every later story, pending for the next run.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { initLogger, resetLogger } from "@/logger";
import { pipelineEventBus } from "@/pipeline/event-bus";
import { makePauseHarness, packageStory, restorePauseHarnessDeps } from "./operator-pause-harness";

let root: string;

beforeEach(() => {
  initLogger({ level: "silent" });
  root = makeTempDir("nax-setup-failure-");
  for (const pkg of ["a", "b", "c"]) mkdirSync(join(root, "packages", pkg), { recursive: true });
});

afterEach(() => {
  restorePauseHarnessDeps();
  pipelineEventBus.clear();
  resetLogger();
  cleanupTempDir(root);
});

test("a setup failure stops the run, and the next run picks the story up", async () => {
  const h = await makePauseHarness(root, [
    packageStory("US-001", "packages/a"),
    packageStory("US-002", "packages/b"),
    packageStory("US-003", "packages/c"),
  ]);
  h.onImplement = (story) =>
    story.id === "US-002"
      ? { action: "pause", reason: "story setup failed: git rev-parse HEAD failed", setupFailed: true }
      : undefined;

  const { exitReason } = await h.invoke();

  expect(exitReason).toBe("setup-failed");
  expect(h.calls).toEqual(["US-001", "US-002"]);
  expect((await h.prd()).userStories.map((s) => s.status)).toEqual(["passed", "pending", "pending"]);
  expect((await h.prd()).userStories.map((s) => s.passes)).toEqual([true, false, false]);
  expect(await h.runStatuses()).toEqual({ project: "failed", feature: "failed" });
  expect(h.runWorkflowFeature).not.toHaveBeenCalled();

  h.onImplement = () => undefined;
  expect((await h.invoke()).exitReason).toBe("completed");
  expect(h.calls).toEqual(["US-001", "US-002", "US-002", "US-003"]);
});

test("a PAUSE queued while the setup fails is used up and does not hold the next run", async () => {
  const h = await makePauseHarness(root, [packageStory("US-001", "packages/a")]);
  h.onImplement = async () => {
    await h.queue("PAUSE\n");
    return { action: "pause", reason: "story setup failed: no git", setupFailed: true };
  };
  expect((await h.invoke()).exitReason).toBe("setup-failed");

  h.onImplement = () => undefined;
  expect((await h.invoke()).exitReason).toBe("completed");
});
