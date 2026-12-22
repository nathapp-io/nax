/**
 * US-003 — bounded capture, the model-bound context cap and the normal-exit reap.
 *
 * Every spawn case needs a real child: the unit is the capture window, the
 * exit-code mapping read over it, and the process-group reap — none of which a
 * mocked subprocess would exercise. `capHookContext` and the caps in `common.ts`
 * are pure; where the reap itself is the assertion, `_runAgentHookDeps.reapGroup`
 * is stubbed so the test pins the call and its failure modes.
 *
 * The AC id is the test-name prefix.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  beforeToolPayload,
  callBeforeTool,
  cleanupTempDir,
  handlerContext,
  makeTempDir,
  outcomeText,
  waitForCondition,
  withDepsRestore,
} from "@test/helpers";
import { NaxError } from "@/errors";
import {
  _runAgentHookDeps,
  type AgentHookEntry,
  type AgentHookRun,
  type AgentHooksConfig,
  capHookContext,
  createAgentHookHandlers,
  HOOK_CONTEXT_MAX_CHARS,
  runAgentHook,
} from "@/hooks";
import { additionalContextOf, blockReason } from "@/hooks/agent/common";
import { boundHookCommand, HOOK_COMMAND_MAX_CHARS } from "@/hooks/agent/context-cap";

/** A payload shaped like the native loop's (US-004/US-005 build the real one). */
const PAYLOAD = {
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "ls -la" },
} as const;

/** The one line every truncated text ends with, `<N>` being the units dropped. */
function truncatedLine(dropped: number): string {
  return `\n[nax] hook output truncated: ${dropped} characters dropped`;
}

let dir = "";

beforeEach(() => {
  dir = makeTempDir();
});

afterEach(() => cleanupTempDir(dir));

/** A global entry, so no trust check is involved. */
function makeEntry(overrides: Partial<AgentHookEntry> = {}): AgentHookEntry {
  return { command: "true", scope: ["chat", "run"], timeoutMs: 30_000, origin: "global", ...overrides };
}

/** Write an executable /bin/sh script into the test dir and return its path. */
function scriptFile(body: string, name = "hook.sh"): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** Write the bytes a hook will `cat`, so the test fixes the output exactly. */
function payloadFile(content: string, name = "payload.txt"): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

/** The argv-mode command line that runs `path`; quoted, since a temp path may contain a space. */
function runScript(path: string): string {
  return `'${path}'`;
}

/** A hook that prints `content` on stdout and exits 0. */
function printingHook(content: string, scriptName: string): string {
  return runScript(scriptFile(`cat '${payloadFile(content, `${scriptName}.txt`)}'`, `${scriptName}.sh`));
}

/** A hook that writes `content` to stderr and exits with `code`. */
function stderrHook(content: string, code: number, scriptName: string): string {
  const payload = payloadFile(content, `${scriptName}.txt`);
  return runScript(scriptFile(`cat '${payload}' >&2\nexit ${code}`, `${scriptName}.sh`));
}

/** Is `pid` still a live process? Signal 0 probes without delivering anything. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Read the pid a script wrote to `path`, asserting it looks like a real child pid. */
async function readPid(path: string): Promise<number> {
  const pid = Number((await Bun.file(path).text()).trim());
  expect(Number.isInteger(pid) && pid > 1).toBe(true);
  return pid;
}

/** The stdout of an `ok` run, failing the test if the run was anything else. */
function okStdout(run: AgentHookRun): string {
  if (run.kind !== "ok") throw new Error(`expected an ok run, got ${run.kind}: ${run.reason}`);
  return run.stdout;
}

/** The `json` of an `ok` run that carried one, failing the test if it did not. */
function okJson(run: AgentHookRun): Readonly<Record<string, unknown>> {
  if (run.kind !== "ok") throw new Error(`expected an ok run, got ${run.kind}: ${run.reason}`);
  if (run.json === undefined) throw new Error("expected an ok run carrying json, got plain stdout");
  return run.json;
}

/** The reason of an `error` run, failing the test if the run was anything else. */
function errorReason(run: AgentHookRun): string {
  if (run.kind !== "error") throw new Error(`expected an error run, got ${run.kind}`);
  return run.reason;
}

/** A surrogate-pair half with no partner — the one thing a cut must never leave behind. */
function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("capHookContext", () => {
  test("AC-1: text of exactly the cap is returned unchanged", () => {
    const text = "a".repeat(65_536);

    expect(HOOK_CONTEXT_MAX_CHARS).toBe(65_536);
    expect(capHookContext(text)).toBe(text);
  });

  test("AC-2: 70,000 characters keeps the first 65,536 and names the 4,464 dropped", () => {
    const capped = capHookContext("a".repeat(70_000));

    expect(capped).toBe(`${"a".repeat(65_536)}${truncatedLine(4_464)}`);
  });

  test("AC-3: an astral character straddling the cap moves the cut and leaves no lone surrogate", () => {
    // 65,535 a's, one surrogate-pair character, then 10 a's: the cut at 65,536
    // would land between the pair's halves, so it moves left by one unit.
    const text = `${"a".repeat(65_535)}\u{1F600}${"a".repeat(10)}`;
    const capped = capHookContext(text);

    expect(capped).toBe(`${"a".repeat(65_535)}${truncatedLine(12)}`);
    expect(hasLoneSurrogate(capped)).toBe(false);
  });
});

describe("common.ts caps the model-bound readings of an answer", () => {
  test("AC-4: blockReason caps a 100,000 b reason at the cap plus the truncation line", () => {
    const reason = blockReason({ decision: "block", reason: "b".repeat(100_000) }, makeEntry());

    expect(reason).toBe(`${"b".repeat(65_536)}${truncatedLine(34_464)}`);
  });

  test("an answer under the cap is read whole", () => {
    const entry = makeEntry();

    expect(blockReason({ decision: "block", reason: "short reason" }, entry)).toBe("short reason");
    expect(additionalContextOf({ additionalContext: "short context" })).toBe("short context");
    expect(additionalContextOf({})).toBeUndefined();
  });
});

describe("runAgentHook — bounded capture and capped output", () => {
  /** Spawning /bin/sh under the sandbox costs 100-500 ms; the blanket 5 s budget is not a behavioural bound. */
  const SPAWN_TEST_TIMEOUT_MS = 20_000;

  test(
    "AC-5: plain stdout over the cap is capped and names the characters dropped",
    async () => {
      const run = await runAgentHook({
        entry: makeEntry({ command: printingHook("p".repeat(100_000), "plain") }),
        payload: PAYLOAD,
        cwd: dir,
      });

      const stdout = okStdout(run);
      expect(stdout.startsWith("p".repeat(65_536))).toBe(true);
      expect(stdout.endsWith("hook output truncated: 34464 characters dropped")).toBe(true);
      expect(stdout).toBe(`${"p".repeat(65_536)}${truncatedLine(34_464)}`);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "AC-6: the answer's json is parsed from the full capture and its additionalContext is capped",
    async () => {
      const answer = JSON.stringify({ additionalContext: "c".repeat(100_000) });
      const run = await runAgentHook({
        entry: makeEntry({ command: printingHook(answer, "context") }),
        payload: PAYLOAD,
        cwd: dir,
      });

      const json = okJson(run);
      expect(additionalContextOf(json)).toBe(`${"c".repeat(65_536)}${truncatedLine(34_464)}`);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "AC-7: a block's reason from stderr is capped",
    async () => {
      const run = await runAgentHook({
        entry: makeEntry({ command: stderrHook("r".repeat(100_000), 2, "block") }),
        payload: PAYLOAD,
        cwd: dir,
      });

      expect(run.kind).toBe("block");
      expect(run.kind === "block" ? run.reason : "").toBe(`${"r".repeat(65_536)}${truncatedLine(34_464)}`);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "AC-8: an error's reason is capped including its command and exit-code prefix",
    async () => {
      const command = stderrHook("e".repeat(100_000), 1, "failure");
      const run = await runAgentHook({ entry: makeEntry({ command }), payload: PAYLOAD, cwd: dir });

      const full = `Agent hook command "${command}" exited with code 1: ${"e".repeat(100_000)}`;
      const dropped = full.length - HOOK_CONTEXT_MAX_CHARS;
      const reason = errorReason(run);

      expect(reason).toBe(`${full.slice(0, HOOK_CONTEXT_MAX_CHARS)}${truncatedLine(dropped)}`);
      expect(reason.length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX_CHARS + truncatedLine(dropped).length);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "AC-9: stdout over the capture window that opens an object is still a JSON error",
    async () => {
      // The capture cut breaks the JSON. Reading the capped text as plain text
      // would turn a broken `PreToolUse` block into an allow, so it fails closed.
      const run = await runAgentHook({
        entry: makeEntry({ command: printingHook(`{${"a".repeat(3_000_000)}`, "broken-json") }),
        payload: PAYLOAD,
        cwd: dir,
      });

      expect(run.kind).toBe("error");
      expect(errorReason(run)).toContain("printed stdout that is not valid JSON");
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "AC-14: stdout over the capture window keeps head, dropped marker and tail before the cap",
    async () => {
      // 3,000,000 units: 262,144 kept as head, 1,951,424 named in the capture's
      // own marker, 786,432 kept as tail. The returned text is 1,048,620 units,
      // so the model-bound cap drops 983,084 of them.
      const run = await runAgentHook({
        entry: makeEntry({ command: printingHook("a".repeat(3_000_000), "huge") }),
        payload: PAYLOAD,
        cwd: dir,
      });

      expect(run).toEqual({
        kind: "ok",
        stdout: `${"a".repeat(65_536)}${truncatedLine(983_084)}`,
      });
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "B1: stdout whose JSON is led by enough whitespace to be cut is still a JSON error",
    async () => {
      // 1,100,000 spaces fill the head, so the capture's dropped-character marker
      // becomes the first text the bounded window holds and the answer's `{` no
      // longer opens it. Read as plain text that is an `ok` with no `json`, which
      // `interpretPreToolRun` treats as permission to proceed.
      const answer = `${" ".repeat(1_100_000)}{"decision":"block"}`;
      const run = await runAgentHook({
        entry: makeEntry({ command: printingHook(answer, "padded-block") }),
        payload: PAYLOAD,
        cwd: dir,
      });

      expect(run.kind).toBe("error");
      expect(errorReason(run)).toContain("printed stdout that is not valid JSON");
    },
    SPAWN_TEST_TIMEOUT_MS,
  );
});

describe("the model-facing answer a cut stdout produces (B1, B3)", () => {
  const SPAWN_TEST_TIMEOUT_MS = 20_000;

  /** A config whose only entry is `PreToolUse`. The five keys are spelled out; a loop cannot build the type. */
  function preToolConfig(entry: AgentHookEntry): AgentHooksConfig {
    return { PreToolUse: [entry], PostToolUse: [], UserPromptSubmit: [], SessionStart: [], Stop: [] };
  }

  test(
    "B1: a whitespace-padded JSON block past the capture window still blocks the tool call",
    async () => {
      // The actual decision, not just the run: the handler must fail closed on a
      // `{` the capture window could no longer show, rather than allow the call.
      const answer = `${" ".repeat(1_100_000)}{"decision":"block"}`;
      const set = createAgentHookHandlers({
        config: preToolConfig(makeEntry({ command: printingHook(answer, "padded-decision") })),
        surface: "run",
        repoRoot: dir,
      });

      const outcome = await callBeforeTool(
        set,
        beforeToolPayload("Bash", { command: "git push" }),
        handlerContext({ workdir: dir }),
      );

      expect(outcome).toMatchObject({ kind: "block", isError: true });
      expect(outcomeText(outcome)).toContain("printed stdout that is not valid JSON");
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "B3: an oversized command the lint rejects blocks with bounded feedback and keeps the reason",
    async () => {
      // The validation failure names the command too, and the handler used to
      // prepend the whole configured command again — unbounded model-facing text.
      const command = `echo ${"a".repeat(100_000)} && eval rm`;
      const set = createAgentHookHandlers({
        config: preToolConfig(makeEntry({ command })),
        surface: "run",
        repoRoot: dir,
      });

      const outcome = await callBeforeTool(
        set,
        beforeToolPayload("Bash", { command: "git push" }),
        handlerContext({ workdir: dir }),
      );

      const text = outcomeText(outcome);
      expect(outcome).toMatchObject({ kind: "block", isError: true });
      expect(text).toContain(boundHookCommand(command));
      expect(text).toContain("was rejected: Hook command contains dangerous pattern");
      expect(text.length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX_CHARS + 200);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "B3: an oversized command that could not be started blocks with bounded feedback and keeps the reason",
    async () => {
      // The runner caps its own reason and the handler used to prepend the whole
      // configured command again — unbounded model-facing text.
      const command = "x".repeat(100_000);
      const set = createAgentHookHandlers({
        config: preToolConfig(makeEntry({ command })),
        surface: "run",
        repoRoot: dir,
      });

      const outcome = await callBeforeTool(
        set,
        beforeToolPayload("Bash", { command: "git push" }),
        handlerContext({ workdir: dir }),
      );

      const text = outcomeText(outcome);
      expect(outcome).toMatchObject({ kind: "block", isError: true });
      expect(text).toContain(boundHookCommand(command));
      expect(text).toContain("could not be started");
      expect(text.length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX_CHARS + 200);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );
});

describe("runAgentHook — reaping the hook's process group", () => {
  withDepsRestore(_runAgentHookDeps, ["reapGroup"]);

  const SPAWN_TEST_TIMEOUT_MS = 20_000;

  test(
    "AC-10: a background child left by a hook that exited 0 is stopped",
    async () => {
      const pidFile = join(dir, "child.pid");
      const script = scriptFile(`sleep 30 &\necho $! > '${pidFile}'\nexit 0`);
      const run = await runAgentHook({
        entry: makeEntry({ command: runScript(script) }),
        payload: PAYLOAD,
        cwd: dir,
      });

      expect(run.kind).toBe("ok");
      const childPid = await readPid(pidFile);
      await waitForCondition(() => !isAlive(childPid), 2_000);
      expect(isAlive(childPid)).toBe(false);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "AC-11: reapGroup is called once with the spawned hook's pid",
    async () => {
      const pids: number[] = [];
      _runAgentHookDeps.reapGroup = async (pid) => {
        pids.push(pid);
        return false;
      };
      const pidFile = join(dir, "hook.pid");
      const script = scriptFile(`echo $$ > '${pidFile}'`);

      const run = await runAgentHook({
        entry: makeEntry({ command: runScript(script) }),
        payload: PAYLOAD,
        cwd: dir,
      });

      expect(run.kind).toBe("ok");
      expect(pids).toEqual([await readPid(pidFile)]);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "AC-12: a rejecting reapGroup leaves the hook's ok result unchanged",
    async () => {
      _runAgentHookDeps.reapGroup = () => Promise.reject(new Error("group probe failed"));
      const script = scriptFile(`printf 'hello'`);

      const run = await runAgentHook({
        entry: makeEntry({ command: runScript(script) }),
        payload: PAYLOAD,
        cwd: dir,
      });

      expect(run).toEqual({ kind: "ok", stdout: "hello" });
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "AC-13: an already-empty group leaves the hook's ok result unchanged",
    async () => {
      _runAgentHookDeps.reapGroup = async () => false;
      const script = scriptFile(`printf 'hello'`);

      const run = await runAgentHook({
        entry: makeEntry({ command: runScript(script) }),
        payload: PAYLOAD,
        cwd: dir,
      });

      expect(run).toEqual({ kind: "ok", stdout: "hello" });
    },
    SPAWN_TEST_TIMEOUT_MS,
  );
});

describe("runAgentHook — every failure reason is capped too", () => {
  withDepsRestore(_runAgentHookDeps, ["assertTrusted"]);

  const SPAWN_TEST_TIMEOUT_MS = 20_000;

  /** A reason that leaves the runner over the cap is 65,536 characters plus one marker line. */
  function expectCappedReason(reason: string, uncappedStart: string): void {
    expect(reason.startsWith(uncappedStart.slice(0, HOOK_CONTEXT_MAX_CHARS))).toBe(true);
    expect(reason).toMatch(/^[\s\S]{65536}\n\[nax\] hook output truncated: \d+ characters dropped$/);
    expect(reason.length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX_CHARS + 80);
  }

  test(
    "F1: an oversized command-validation rejection is bounded and still names the reason",
    async () => {
      // `validateHookCommand` names the command it refused, so an unbounded
      // command would hand the model a wall of it. The command is labelled and
      // the lint's own message survives inside the budget (B3).
      const command = `echo ${"a".repeat(100_000)} && eval rm`;
      const run = await runAgentHook({ entry: makeEntry({ command }), payload: PAYLOAD, cwd: dir });

      const reason = errorReason(run);
      expect(run.kind).toBe("error");
      expect(reason.startsWith(`Agent hook command "${boundHookCommand(command)}" was rejected`)).toBe(true);
      expect(reason).toContain(`... (${command.length - HOOK_COMMAND_MAX_CHARS} more characters)`);
      expect(reason).toContain("Hook command contains dangerous pattern");
      expect(reason.length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX_CHARS);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "F1: an oversized spawn failure is bounded and still names the reason",
    async () => {
      const command = "x".repeat(100_000);
      const run = await runAgentHook({ entry: makeEntry({ command }), payload: PAYLOAD, cwd: dir });

      const reason = errorReason(run);
      expect(run.kind).toBe("error");
      expect(reason.startsWith(`Agent hook command "${boundHookCommand(command)}" could not be started`)).toBe(true);
      expect(reason).toContain("could not be started");
      expect(reason.length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX_CHARS + 80);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "F1: an oversized trust refusal is capped",
    async () => {
      _runAgentHookDeps.assertTrusted = () =>
        Promise.reject(
          new NaxError(`[trust] refused: ${"t".repeat(100_000)}`, "PROJECT_UNTRUSTED", { stage: "trust" }),
        );
      const command = runScript(scriptFile("exit 0"));
      const run = await runAgentHook({
        entry: makeEntry({ command, origin: "project" }),
        payload: PAYLOAD,
        cwd: dir,
      });

      const uncapped = `Agent hook command "${command}" was refused by the trust check: [trust] refused: ${"t".repeat(100_000)}`;
      expect(run.kind).toBe("error");
      expectCappedReason(errorReason(run), uncapped);
    },
    SPAWN_TEST_TIMEOUT_MS,
  );
});
