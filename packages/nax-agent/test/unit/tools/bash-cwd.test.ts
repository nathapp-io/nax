import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { lexBashCommand } from "#src/permissions/index";
import { cdTargetsFor, createWorkingDirectoryTracker } from "#src/tools/bash-cwd";

describe("working-directory tracker frame budget", () => {
  test("repeated short-circuit lists stay bounded and overflow is sticky", () => {
    const command = Array.from({ length: 24 }, (_, i) => `cd d${i} && true`).join("; ");
    const lexed = lexBashCommand(command);
    expect(lexed.kind).toBe("ok");
    if (lexed.kind !== "ok") return;
    const tracker = createWorkingDirectoryTracker("/repo");
    let resolutions = 0;
    let fallback: readonly string[] | undefined;
    for (const segment of lexed.segments) {
      const result = cdTargetsFor(segment, tracker.frames, (target, cwd) => {
        resolutions += 1;
        return resolve(cwd, target);
      });
      tracker.advance(segment, result.kind === "resolved" ? result.targets : undefined);
      expect(tracker.frames.length).toBeLessThanOrEqual(128);
      if (tracker.budgetExceeded) {
        fallback ??= tracker.frames;
        expect(tracker.frames).toEqual(fallback);
      }
    }
    expect(tracker.budgetExceeded).toBe(true);
    expect(resolutions).toBeLessThan(4096);
  });

  test("an ordinary bounded list still retains both successful and failed cd frames", () => {
    const lexed = lexBashCommand("cd a && true; cd b && true; cat file");
    expect(lexed.kind).toBe("ok");
    if (lexed.kind !== "ok") return;
    const tracker = createWorkingDirectoryTracker("/repo");
    for (const segment of lexed.segments) {
      if (segment.tokens[0]?.text === "cat") {
        expect(new Set(tracker.frames)).toEqual(new Set(["/repo", "/repo/a", "/repo/b", "/repo/a/b"]));
      }
      const result = cdTargetsFor(segment, tracker.frames, (target, cwd) => resolve(cwd, target));
      tracker.advance(segment, result.kind === "resolved" ? result.targets : undefined);
    }
    expect(tracker.budgetExceeded).toBe(false);
  });
});
