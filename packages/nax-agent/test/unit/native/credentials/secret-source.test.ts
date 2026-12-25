/**
 * US-002 — the named-secret request line and the secret source.
 *
 * The helper is a process boundary, so every test that exercises it replaces
 * `_execSourceDeps.spawn` with a double process and observes what was written
 * to its stdin. The secret source's own tests drive that seam the same way, so
 * no test spawns a real helper or reads a credential file.
 *
 * Timer-driven paths (the helper deadline) drive `makeFakeClock()` through
 * `_execSourceDeps.setTimeout` / `clearTimeout`, so no test sleeps.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getSafeLogger, setAgentLogger } from "#src/infra/index";
import { createExecCredentialSource } from "#src/native/credentials/exec-source";
import { _execSourceDeps, runHelper } from "#src/native/credentials/helper-process";
import { requestLine, secretRequestLine } from "#src/native/credentials/helper-protocol";
import {
  createExecSecretSource,
  defaultSecretSource,
  type SecretRead,
  type SecretSource,
} from "#src/native/credentials/index";
import { assertDefined, cleanupTempDir, makeFakeClock, makeLogger, makeTempDir } from "#test/helpers/index";

/** What the spawn double's process will report. */
interface HelperReply {
  /** Verbatim stdout. */
  stdout?: string;
  exitCode?: number;
  /** Never exits on its own: only a kill resolves `exited`, like a hung helper. */
  hang?: boolean;
}

/** The shape a helper process double must have: a piped subprocess with stdin. */
interface DoubleProc {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly stdin: { write(data: string | Uint8Array): number; end(): void; flush(): void };
  readonly exitCode: number | null;
  kill(): void;
}

/** One double process, plus what nax wrote to its stdin. */
interface ProcDouble {
  proc: DoubleProc;
  stdinWrites: string[];
  stdinEnded: () => number;
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** A piped helper process double that answers with `reply` and records stdin. */
function makeHelperProc(reply: HelperReply = {}): ProcDouble {
  const writes: string[] = [];
  let ends = 0;
  const exitCode = reply.exitCode ?? 0;
  let resolveExited: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    resolveExited = resolve;
  });
  if (reply.hang !== true) resolveExited(exitCode);

  const proc: DoubleProc = {
    stdout: streamOf(reply.stdout ?? ""),
    stderr: streamOf(""),
    exited,
    stdin: {
      write: (data: string | Uint8Array) => {
        writes.push(typeof data === "string" ? data : new TextDecoder().decode(data));
        return 0;
      },
      end: () => {
        ends += 1;
      },
      flush: () => {},
    },
    exitCode: reply.hang === true ? null : exitCode,
    kill: () => {
      // A real SIGKILL makes the process exit with 137 (128 + SIGKILL).
      if (reply.hang === true) resolveExited(137);
    },
  };
  return { proc, stdinWrites: writes, stdinEnded: () => ends };
}

/** Replace the spawn seam; `replyFor` picks the process for each call, in order. */
function stubSpawn(replyFor: (argv: readonly string[], call: number) => HelperReply): {
  argv: string[][];
  procs: ProcDouble[];
} {
  const argv: string[][] = [];
  const procs: ProcDouble[] = [];
  spyOn(_execSourceDeps, "spawn").mockImplementation((cmd) => {
    argv.push([...cmd]);
    const made = makeHelperProc(replyFor(cmd, procs.length));
    procs.push(made);
    return made.proc;
  });
  return { argv, procs };
}

/** A credential reply carrying `expiresAt` when given. */
function credentialReply(key: string, expiresAt?: number): string {
  return JSON.stringify({
    version: 1,
    kind: "api-key",
    key,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  });
}

const DECLINE_REPLY = JSON.stringify({ version: 1, decline: true });

/** The detail of a failed read, failing the test when the read did not fail. */
function failureDetail(read: SecretRead): string {
  if (read.kind !== "failed") throw new Error(`expected a failed read, got ${read.kind}`);
  return read.detail;
}

/** Every logger argument, flattened, so a test can assert a value never appeared. */
function loggedText(logger: ReturnType<typeof makeLogger>): string {
  return JSON.stringify(logger.calls);
}

const realExecDeps = { ..._execSourceDeps };
const originalLogger = getSafeLogger();
const originalGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
let dir: string;

beforeEach(() => {
  dir = makeTempDir("nax-secret-source-");
  process.env.NAX_GLOBAL_CONFIG_DIR = dir;
});

afterEach(() => {
  mock.restore();
  Object.assign(_execSourceDeps, realExecDeps);
  setAgentLogger(originalLogger);
  process.env.NAX_GLOBAL_CONFIG_DIR = originalGlobalDir;
  cleanupTempDir(dir);
});

describe("secretRequestLine", () => {
  test("AC-1: is a newline-terminated JSON line naming version 1 and the secret", () => {
    const line = secretRequestLine("EXAMPLE_API_KEY");
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual({ version: 1, secret: "EXAMPLE_API_KEY" });
    expect(line).toBe('{"version":1,"secret":"EXAMPLE_API_KEY"}\n');
  });
});

describe("runHelper", () => {
  test("AC-2: writes secretRequestLine for a secret request and closes stdin", async () => {
    const { argv, procs } = stubSpawn(() => ({ stdout: credentialReply("s3cret") }));

    await runHelper(["helper"], { kind: "secret", name: "EXAMPLE_API_KEY" }, 5_000);

    expect(argv).toEqual([["helper", "get"]]);
    const double = procs[0];
    assertDefined(double, "the helper process double");
    expect(double.stdinWrites).toEqual([secretRequestLine("EXAMPLE_API_KEY")]);
    expect(double.stdinEnded()).toBe(1);
  });

  test("AC-3: writes requestLine for a provider request", async () => {
    const { procs } = stubSpawn(() => ({ stdout: credentialReply("sk-test") }));

    await runHelper(["helper"], { kind: "provider", providerId: "anthropic" }, 5_000);

    const double = procs[0];
    assertDefined(double, "the helper process double");
    expect(double.stdinWrites).toEqual([requestLine("anthropic")]);
    expect(double.stdinEnded()).toBe(1);
  });
});

describe("createExecCredentialSource", () => {
  test("AC-4: reads a provider credential through the reworked helper call", async () => {
    stubSpawn(() => ({ stdout: credentialReply("sk-test") }));

    const source = createExecCredentialSource({ command: ["helper"] });

    expect(await source.read("anthropic")).toEqual({ kind: "api-key", key: "sk-test" });
  });
});

describe("createExecSecretSource", () => {
  test("AC-5: returns the value the helper replied", async () => {
    const { argv } = stubSpawn(() => ({ stdout: credentialReply("s3cret") }));
    const source = createExecSecretSource({ command: ["helper"] });

    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "value", value: "s3cret" });
    expect(argv).toEqual([["helper", "get"]]);
  });

  test("AC-6: maps a decline reply to declined", async () => {
    stubSpawn(() => ({ stdout: DECLINE_REPLY }));
    const source = createExecSecretSource({ command: ["helper"] });

    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "declined" });
  });

  test("AC-7: a non-zero exit is a failed read, not a throw", async () => {
    stubSpawn(() => ({ exitCode: 3 }));
    const source = createExecSecretSource({ command: ["helper"] });

    const result = await source.read("EXAMPLE_API_KEY");

    expect(failureDetail(result)).toContain("3");
  });

  test("AC-8: a malformed reply fails without echoing helper stdout", async () => {
    const logger = makeLogger();
    setAgentLogger(logger);
    stubSpawn(() => ({ stdout: "not json s3cret" }));
    const source = createExecSecretSource({ command: ["helper"] });

    const result = await source.read("EXAMPLE_API_KEY");

    expect(failureDetail(result)).not.toContain("s3cret");
    expect(loggedText(logger)).not.toContain("s3cret");
  });

  test("AC-9: the helper deadline fires through the injected timer and fails the read", async () => {
    const clock = makeFakeClock();
    _execSourceDeps.setTimeout = clock.setTimeout;
    _execSourceDeps.clearTimeout = (id: unknown) => {
      clock.clearTimeout(typeof id === "number" ? id : undefined);
    };
    stubSpawn(() => ({ hang: true }));
    const source = createExecSecretSource({ command: ["helper"], timeoutMs: 1_000 });

    const pending = source.read("EXAMPLE_API_KEY");
    await clock.advance(1_000);
    const result = await pending;

    expect(failureDetail(result)).toContain("1000");
    expect(clock.pending()).toBe(0);
  });

  test("AC-10: a value with no expiry is read once and reused", async () => {
    const { argv } = stubSpawn(() => ({ stdout: credentialReply("s3cret") }));
    const source = createExecSecretSource({ command: ["helper"] });

    const first = await source.read("EXAMPLE_API_KEY");
    const second = await source.read("EXAMPLE_API_KEY");

    expect([first, second]).toEqual([
      { kind: "value", value: "s3cret" },
      { kind: "value", value: "s3cret" },
    ]);
    expect(argv).toHaveLength(1);
  });

  test("AC-11: a value expiring inside the freshness window is asked for again", async () => {
    const now = Date.now() + 5_000;
    const { argv } = stubSpawn(() => ({ stdout: credentialReply("s3cret", now + 30_000) }));
    const source = createExecSecretSource({ command: ["helper"], now: () => now });

    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "value", value: "s3cret" });
    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "value", value: "s3cret" });
    expect(argv).toHaveLength(2);
  });

  test("AC-12: a value expiring well past the freshness window is reused", async () => {
    const now = Date.now() + 5_000;
    const { argv } = stubSpawn(() => ({ stdout: credentialReply("s3cret", now + 600_000) }));
    const source = createExecSecretSource({ command: ["helper"], now: () => now });

    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "value", value: "s3cret" });
    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "value", value: "s3cret" });
    expect(argv).toHaveLength(1);
  });

  test("AC-13: a decline is not cached", async () => {
    const { argv } = stubSpawn(() => ({ stdout: DECLINE_REPLY }));
    const source = createExecSecretSource({ command: ["helper"] });

    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "declined" });
    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "declined" });
    expect(argv).toHaveLength(2);
  });

  test("AC-14: the value never reaches a logger", async () => {
    const logger = makeLogger();
    setAgentLogger(logger);
    stubSpawn(() => ({ stdout: credentialReply("s3cret") }));
    const source = createExecSecretSource({ command: ["helper"] });

    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "value", value: "s3cret" });
    expect(loggedText(logger)).not.toContain("s3cret");
  });

  test("a failure is not cached either", async () => {
    const { argv } = stubSpawn(() => ({ exitCode: 1 }));
    const source = createExecSecretSource({ command: ["helper"] });

    expect(failureDetail(await source.read("EXAMPLE_API_KEY"))).toContain("1");
    expect(failureDetail(await source.read("EXAMPLE_API_KEY"))).toContain("1");
    expect(argv).toHaveLength(2);
  });

  test("a helper that cannot be started fails the read without throwing", async () => {
    spyOn(_execSourceDeps, "spawn").mockImplementation(() => {
      throw new Error("ENOENT: no such file");
    });
    const source = createExecSecretSource({ command: ["helper"] });

    expect(failureDetail(await source.read("EXAMPLE_API_KEY"))).toContain("could not be started");
  });

  /**
   * B6: concurrent reads of one name share one helper call. Both a first read
   * and a refresh of a stale value would otherwise spawn twice and race to
   * replace the cache — a slower earlier reply overwriting a newer lease, and
   * two commands holding different values for one name.
   */
  describe("concurrent reads coalesce", () => {
    /** A helper process whose answer the test releases. */
    function deferredHelper(stdout: string): { proc: DoubleProc; answer: () => void } {
      let resolveExited: (code: number) => void = () => {};
      const exited = new Promise<number>((resolve) => {
        resolveExited = resolve;
      });
      return {
        proc: {
          stdout: streamOf(stdout),
          stderr: streamOf(""),
          exited,
          stdin: { write: () => 0, end: () => {}, flush: () => {} },
          exitCode: 0,
          kill: () => {},
        },
        answer: () => resolveExited(0),
      };
    }

    test("two concurrent first reads of one name spawn the helper once", async () => {
      const replies = [deferredHelper(credentialReply("s3cret"))];
      let spawned = 0;
      spyOn(_execSourceDeps, "spawn").mockImplementation(() => {
        const next = replies[spawned] ?? deferredHelper(credentialReply("unexpected"));
        spawned += 1;
        return next.proc;
      });
      const source = createExecSecretSource({ command: ["helper"] });

      const first = source.read("EXAMPLE_API_KEY");
      const second = source.read("EXAMPLE_API_KEY");
      const head = replies[0];
      assertDefined(head, "the helper process double");
      head.answer();

      expect(await Promise.all([first, second])).toEqual([
        { kind: "value", value: "s3cret" },
        { kind: "value", value: "s3cret" },
      ]);
      expect(spawned).toBe(1);
    });

    test("two concurrent refreshes of a stale value spawn the helper once", async () => {
      const now = Date.now() + 5_000;
      const replies = [
        deferredHelper(credentialReply("stale", now + 30_000)),
        deferredHelper(credentialReply("fresh", now + 600_000)),
      ];
      let spawned = 0;
      spyOn(_execSourceDeps, "spawn").mockImplementation(() => {
        const next = replies[spawned] ?? deferredHelper(credentialReply("unexpected"));
        spawned += 1;
        return next.proc;
      });
      const source = createExecSecretSource({ command: ["helper"], now: () => now });

      const first = source.read("EXAMPLE_API_KEY");
      const seed = replies[0];
      assertDefined(seed, "the first helper process double");
      seed.answer();
      expect(await first).toEqual({ kind: "value", value: "stale" });

      const refreshed = source.read("EXAMPLE_API_KEY");
      const concurrent = source.read("EXAMPLE_API_KEY");
      const refresh = replies[1];
      assertDefined(refresh, "the refresh helper process double");
      refresh.answer();

      expect(await Promise.all([refreshed, concurrent])).toEqual([
        { kind: "value", value: "fresh" },
        { kind: "value", value: "fresh" },
      ]);
      expect(spawned).toBe(2);
    });

    test("a decline is still not cached, and the join leaves no pending entry behind", async () => {
      const replies = [deferredHelper(DECLINE_REPLY), deferredHelper(credentialReply("s3cret"))];
      let spawned = 0;
      spyOn(_execSourceDeps, "spawn").mockImplementation(() => {
        const next = replies[spawned] ?? deferredHelper(credentialReply("unexpected"));
        spawned += 1;
        return next.proc;
      });
      const source = createExecSecretSource({ command: ["helper"] });

      const first = source.read("EXAMPLE_API_KEY");
      const joined = source.read("EXAMPLE_API_KEY");
      const decline = replies[0];
      assertDefined(decline, "the decline helper process double");
      decline.answer();
      expect(await Promise.all([first, joined])).toEqual([{ kind: "declined" }, { kind: "declined" }]);

      const second = source.read("EXAMPLE_API_KEY");
      const retry = replies[1];
      assertDefined(retry, "the retry helper process double");
      retry.answer();
      expect(await second).toEqual({ kind: "value", value: "s3cret" });
      expect(spawned).toBe(2);
    });
  });
});

describe("defaultSecretSource", () => {
  test("AC-15: an exec auth config resolves to a source that calls the configured helper", async () => {
    const { argv } = stubSpawn(() => ({ stdout: credentialReply("s3cret") }));
    const readAuth = async () => ({
      source: "exec" as const,
      exec: { command: ["helper"], timeoutMs: 5_000 },
    });

    const source: SecretSource | undefined = await defaultSecretSource(readAuth);
    assertDefined(source, "secret source");

    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "value", value: "s3cret" });
    expect(argv).toEqual([["helper", "get"]]);
  });

  test("AC-16: a file auth config resolves to undefined", async () => {
    expect(await defaultSecretSource(async () => ({ source: "file" }))).toBeUndefined();
  });

  test("AC-17: a reader that throws resolves to undefined", async () => {
    const throwing = (): Promise<{ source: "file" }> => {
      throw new Error("credentials are not configured");
    };

    expect(await defaultSecretSource(throwing)).toBeUndefined();
  });

  test("a reader that rejects resolves to undefined", async () => {
    const rejecting = async () => {
      throw new Error("config file unreadable");
    };

    expect(await defaultSecretSource(rejecting)).toBeUndefined();
  });

  test("an exec config without an exec block resolves to undefined", async () => {
    expect(await defaultSecretSource(async () => ({ source: "exec" }))).toBeUndefined();
  });

  test("without a reader it reads the host's credentials config", async () => {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ auth: { source: "exec", exec: { command: ["helper"], timeoutMs: 5_000 } } }),
    );
    const { argv } = stubSpawn(() => ({ stdout: credentialReply("from-config") }));

    const source = await defaultSecretSource();
    assertDefined(source, "secret source");

    expect(await source.read("EXAMPLE_API_KEY")).toEqual({ kind: "value", value: "from-config" });
    expect(argv).toEqual([["helper", "get"]]);
  });

  test("without a reader and with a file source config it resolves to undefined", async () => {
    expect(await defaultSecretSource()).toBeUndefined();
  });
});

describe("credentials index exports", () => {
  test("AC-18: createExecSecretSource and defaultSecretSource are exported functions", () => {
    expect(typeof createExecSecretSource).toBe("function");
    expect(typeof defaultSecretSource).toBe("function");
  });
});
