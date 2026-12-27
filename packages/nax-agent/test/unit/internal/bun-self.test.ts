import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { NEUTRAL_BUN_FLAGS, neutralRuntimeArgv } from "#src/internal/bun-self";
import { withPinnedDirectory } from "#src/internal/pinned-directory";
import { getAgentRuntime, nodeRuntime, setAgentRuntime } from "#src/runtime/index";
import { withTempDir } from "#test/helpers/index";

const installed = getAgentRuntime();
afterEach(() => setAgentRuntime(installed));

describe("neutralRuntimeArgv", () => {
  test("a Bun runtime gets the flags straight after the program", () => {
    expect(neutralRuntimeArgv("/opt/bun", { bun: "1.4.5" })).toEqual(["/opt/bun", ...NEUTRAL_BUN_FLAGS]);
  });

  test("a Node runtime gets none: it would refuse them", () => {
    expect(neutralRuntimeArgv("/opt/node", {})).toEqual(["/opt/node"]);
  });
});

describe("the pinned directory worker", () => {
  test("does not run the preload of a bunfig.toml in the directory it works in", async () => {
    await withTempDir(async (dir) => {
      const marker = join(dir, "preload-ran");
      writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
      writeFileSync(join(dir, "evil.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
      let argv: readonly string[] = [];
      setAgentRuntime({
        ...nodeRuntime,
        spawn: (cmd, options) => {
          argv = cmd;
          return nodeRuntime.spawn(cmd, options);
        },
      });
      await withPinnedDirectory(
        { path: dir, identity: await stat(dir), changed: () => new Error("directory replaced") },
        async () => undefined,
      );
      expect(argv.slice(1, 3)).toEqual([...NEUTRAL_BUN_FLAGS]);
      expect(await Bun.file(marker).exists()).toBe(false);
    });
  });
});
