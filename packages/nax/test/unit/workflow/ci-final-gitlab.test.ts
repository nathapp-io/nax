/**
 * The GitLab column of `readFinalCiOnce` and `runFinalCi` (US-003). GitLab needs no `workflow`:
 * the pipeline is started by ref, and its id, url and sha come back in the start reply.
 *
 * Split from `ci-final-github.test.ts` by forge: that file pins the GitHub column, this one the
 * GitLab column. No test touches a real forge — every call goes through `_ciFinalDeps`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ForgeRunResult, PrRef } from "@/forge";
import { _ciFinalDeps, type FinalCiTarget, readFinalCiOnce, runFinalCi } from "@/workflow/ci-final";

const original = { ..._ciFinalDeps };
afterEach(() => Object.assign(_ciFinalDeps, original));

const HEAD = "abc123def4567890abc123def4567890abc123de";
const OTHER = "9998887776665554443332221110009998887776";
const WEB_URL = "https://gitlab.example.com/g/p/-/pipelines/9";
const REF: PrRef = { forge: "gitlab", host: "gitlab.example.com", repo: "g/p", number: 5 };

const ok = (stdout: string): ForgeRunResult => ({ exitCode: 0, stdout, stderr: "" });
const failed = (stderr: string, exitCode = 1): ForgeRunResult => ({ exitCode, stdout: "", stderr });

/** One pipeline in the shape GitLab's pipelines API returns; `over` replaces the fields a case varies. */
const pipelineOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 9,
  web_url: WEB_URL,
  sha: HEAD,
  status: "running",
  ...over,
});

const listing = (...pipelines: Record<string, unknown>[]): ForgeRunResult => ok(JSON.stringify(pipelines));

/** The start reply GitLab sends for a newly created pipeline. */
const CREATED = { id: 9, web_url: WEB_URL, sha: HEAD, status: "created" };

interface Wire {
  readonly calls: string[][];
  readonly sleeps: number[];
  /** The virtual clock's reading, so a case can show it passed the deadline. */
  elapsed(): number;
}

/** A scripted forge: one reply per call, and a virtual clock advanced by `sleep`. A thrown `Error` is a spawn failure. */
function wire(handler: (cmd: string[]) => ForgeRunResult | Error): Wire {
  const calls: string[][] = [];
  const sleeps: number[] = [];
  let clock = 0;
  _ciFinalDeps.now = () => clock;
  _ciFinalDeps.sleep = async (ms) => {
    sleeps.push(ms);
    clock += ms;
  };
  _ciFinalDeps.run = async (cmd) => {
    calls.push(cmd);
    const reply = handler(cmd);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { calls, sleeps, elapsed: () => clock };
}

/** A GitLab target carries no `workflow`: the pipeline is started by ref. */
const TARGET: FinalCiTarget = { ref: REF, head: HEAD, cwd: "/repo" };
const LISTING_ARGV = [
  "glab",
  "api",
  "--hostname",
  "gitlab.example.com",
  `projects/g%2Fp/pipelines?sha=${HEAD}&source=api&per_page=1`,
];
const START_ARGV = [
  "glab",
  "api",
  "--hostname",
  "gitlab.example.com",
  "-X",
  "POST",
  "projects/g%2Fp/pipeline?ref=feat%2Fx",
];
const RUN_ARGV = ["glab", "api", "--hostname", "gitlab.example.com", "projects/g%2Fp/pipelines/9"];
const WAIT = { branch: "feat/x", timeoutMs: 100, pollMs: 30 };
/** A deadline wide enough that the error-poll limit ends the wait before the clock does. */
const WAIT_LONG = { branch: "feat/x", timeoutMs: 10_000, pollMs: 30 };
const RUN_TARGET = { ...TARGET, ...WAIT };

/** Which of the three final-CI forge calls a stubbed argv is. */
function callKind(cmd: string[]): "start" | "listing" | "run" {
  const argv = cmd.join(" ");
  if (argv.includes("pipeline?ref=")) return "start";
  return argv.includes("/pipelines?") ? "listing" : "run";
}

describe("readFinalCiOnce (gitlab)", () => {
  test("AC-1: reads the newest final pipeline on the head through the glab api argv", async () => {
    const { calls } = wire(() => listing(pipelineOf()));
    await readFinalCiOnce(TARGET);
    expect(calls).toEqual([LISTING_ARGV]);
  });

  test("AC-2: an empty pipeline reply is deferred, with no run", async () => {
    wire(() => listing());
    const read = await readFinalCiOnce(TARGET);
    expect(read.result).toEqual({ outcome: "deferred", detail: `no final CI run on ${HEAD.slice(0, 12)}` });
    expect(read.run).toBeUndefined();
    expect("run" in read).toBe(false);
  });

  test("AC-3: a running pipeline is pending and carries the run", async () => {
    wire(() => listing(pipelineOf()));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("pending");
    expect(read.run).toEqual({ id: "9", url: WEB_URL });
  });

  test.each(["created", "waiting_for_resource", "preparing", "pending", "running"])(
    "a pipeline in state %s is pending",
    async (status) => {
      wire(() => listing(pipelineOf({ status })));
      const read = await readFinalCiOnce(TARGET);
      expect(read.result.outcome).toBe("pending");
      expect(read.result.detail).toContain(WEB_URL);
    },
  );

  test("AC-4: a successful pipeline is green, with the run URL in the detail", async () => {
    wire(() => listing(pipelineOf({ status: "success" })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("green");
    expect(read.result.detail).toContain(WEB_URL);
  });

  test.each(["failed", "canceled"])("AC-5: a pipeline in state %s is failed", async (status) => {
    wire(() => listing(pipelineOf({ status })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("failed");
    expect(read.result.detail).toContain(WEB_URL);
  });

  test.each(["skipped", "manual", "scheduled"])(
    "AC-6: a pipeline in state %s is unavailable, naming it",
    async (status) => {
      wire(() => listing(pipelineOf({ status })));
      const read = await readFinalCiOnce(TARGET);
      expect(read.result.outcome).toBe("unavailable");
      expect(read.result.detail).toContain(status);
      expect(read.result.detail).toContain(WEB_URL);
    },
  );

  test("a pipeline on another head is unavailable, naming both shas", async () => {
    wire(() => listing(pipelineOf({ sha: OTHER })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain(HEAD);
    expect(read.result.detail).toContain(OTHER);
  });

  test("a listing that exits non-zero is unavailable with the stderr in the detail", async () => {
    wire(() => failed("glab: HTTP 401: Unauthorized"));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("glab: HTTP 401: Unauthorized");
  });

  test.each([
    ["not JSON", "not JSON"],
    ["an object rather than a list", JSON.stringify({ message: "404 Project Not Found" })],
  ])("an unparseable listing (%s) is unavailable naming glab", async (_case, stdout) => {
    wire(() => ok(stdout));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("unparseable glab output");
  });

  test("a listing that is a list of non-objects is unavailable", async () => {
    wire(() => ok(JSON.stringify([1, 2])));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("unparseable glab output");
  });
});

describe("runFinalCi (gitlab)", () => {
  test("AC-7: a GitLab target needs no workflow and starts the pipeline by ref", async () => {
    const { calls } = wire((cmd) => (callKind(cmd) === "start" ? ok(JSON.stringify(CREATED)) : listing()));
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.detail).not.toContain("dispatchWorkflow");
    expect(calls[0]).toEqual(LISTING_ARGV);
    expect(calls.filter((cmd) => callKind(cmd) === "start")).toEqual([START_ARGV]);
  });

  test("AC-8: the started pipeline is polled by the id the start reply names", async () => {
    const { calls } = wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") return ok(JSON.stringify(CREATED));
      if (kind === "run") return ok(JSON.stringify(pipelineOf({ status: "success" })));
      return listing();
    });
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("green");
    expect(out.started).toBe(true);
    expect(out.run?.id).toBe("9");
    expect(out.run?.url).toBe(WEB_URL);
    expect(calls.filter((cmd) => cmd.join(" ") === RUN_ARGV.join(" "))).toHaveLength(1);
    // The start reply named the run, so the head's pipelines are never listed again.
    expect(calls.filter((cmd) => callKind(cmd) === "listing")).toEqual([LISTING_ARGV]);
  });

  test("AC-9: a started pipeline on another head is unavailable, naming both shas, and never polled", async () => {
    const { calls } = wire((cmd) =>
      callKind(cmd) === "start" ? ok(JSON.stringify({ ...CREATED, sha: OTHER })) : listing(),
    );
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain(HEAD);
    expect(out.result.detail).toContain(OTHER);
    expect(calls.some((cmd) => callKind(cmd) === "run")).toBe(false);
  });

  test("AC-10: a start that exits 1 could not start the final CI run, and is not started", async () => {
    wire((cmd) => (callKind(cmd) === "start" ? failed("glab: HTTP 400: ref not found") : listing()));
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail.startsWith("could not start the final CI run:")).toBe(true);
    expect(out.result.detail).toContain("HTTP 400: ref not found");
    expect(out.started).toBe(false);
  });

  test("a finished pipeline on the head is reused, never started", async () => {
    const { calls } = wire(() => listing(pipelineOf({ status: "success" })));
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("green");
    expect(out.started).toBe(false);
    expect(calls).toEqual([LISTING_ARGV]);
  });

  test("a running pipeline on the head is waited on, never started", async () => {
    const { calls } = wire((cmd) =>
      callKind(cmd) === "run" ? ok(JSON.stringify(pipelineOf({ status: "success" }))) : listing(pipelineOf()),
    );
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("green");
    expect(out.started).toBe(false);
    expect(calls).toEqual([LISTING_ARGV, RUN_ARGV]);
  });

  test("a started pipeline still running at the deadline is pending, with its URL", async () => {
    const { elapsed } = wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") return ok(JSON.stringify(CREATED));
      if (kind === "run") return ok(JSON.stringify(pipelineOf()));
      return listing(pipelineOf());
    });
    const out = await runFinalCi({ ...RUN_TARGET, timeoutMs: 40 });
    expect(out.result.outcome).toBe("pending");
    expect(out.result.detail).toContain(WEB_URL);
    expect(elapsed()).toBeGreaterThan(0);
  });

  test("a poll that reports another head mid-wait ends the wait unavailable, naming both shas", async () => {
    wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") return ok(JSON.stringify(CREATED));
      if (kind === "run") return ok(JSON.stringify(pipelineOf({ sha: OTHER })));
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain(HEAD);
    expect(out.result.detail).toContain(OTHER);
  });

  test("three consecutive unreadable pipeline reads end the wait unavailable with the run URL", async () => {
    let reads = 0;
    wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") return ok(JSON.stringify(CREATED));
      if (kind === "run") {
        reads += 1;
        return failed("glab: HTTP 502 bad gateway");
      }
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, ...WAIT_LONG });
    expect(reads).toBe(3);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("glab: HTTP 502 bad gateway");
    expect(out.result.detail).toContain(WEB_URL);
  });

  test("a start that throws could not start the final CI run", async () => {
    wire((cmd) => (callKind(cmd) === "start" ? new Error("ENOENT: glab not installed") : listing()));
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail.startsWith("could not start the final CI run:")).toBe(true);
    expect(out.result.detail).toContain("ENOENT: glab not installed");
    expect(out.started).toBe(false);
  });

  test("a start reply with no id falls back to listing the head's pipelines", async () => {
    let listings = 0;
    const { calls } = wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") return ok(JSON.stringify({ ...CREATED, id: undefined }));
      if (kind === "run") return ok(JSON.stringify(pipelineOf({ status: "success" })));
      listings += 1;
      return listings === 1 ? listing() : listing(pipelineOf());
    });
    const out = await runFinalCi({ ...RUN_TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("green");
    expect(out.started).toBe(true);
    expect(calls.filter((cmd) => callKind(cmd) === "listing")).toHaveLength(2);
    expect(calls.some((cmd) => callKind(cmd) === "run")).toBe(true);
  });

  test("a started pipeline that never appears is unavailable at the deadline", async () => {
    const { elapsed } = wire((cmd) => (callKind(cmd) === "start" ? ok("not json") : listing()));
    const out = await runFinalCi({ ...RUN_TARGET, timeoutMs: 40 });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("did not appear");
    expect(elapsed()).toBeGreaterThan(0);
  });

  test("an abort during the wait is pending, detail aborted", async () => {
    const controller = new AbortController();
    wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") {
        controller.abort();
        return ok(JSON.stringify(CREATED));
      }
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, signal: controller.signal });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
  });

  test("a start reply that is not JSON falls back to listing the head's pipelines", async () => {
    let listings = 0;
    wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") return ok("not json");
      if (kind === "run") return ok(JSON.stringify(pipelineOf({ status: "success" })));
      listings += 1;
      return listings === 1 ? listing() : listing(pipelineOf());
    });
    const out = await runFinalCi({ ...RUN_TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("green");
    expect(out.started).toBe(true);
  });
});

// B4: exact-head green needs a head, and a pipeline nax follows needs a pipeline id. A reply that
// names neither is refused rather than read as green, and an id that is not a run id never reaches a
// request path.
describe("malformed pipeline replies (gitlab)", () => {
  test("a pipeline that names no sha is unavailable, never green", async () => {
    wire(() => listing(pipelineOf({ sha: undefined, status: "success" })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("no head sha");
    expect(read.result.detail).toContain(WEB_URL);
  });

  test("a pipeline whose sha is not a string is unavailable, never green", async () => {
    wire(() => listing(pipelineOf({ sha: 42, status: "success" })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("no head sha");
  });

  test("a listing whose pipeline id is not a positive integer is unavailable and polls nothing", async () => {
    const { calls } = wire(() => listing(pipelineOf({ id: "9/../../admin", status: "success" })));
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("no valid run id");
    expect(out.started).toBe(false);
    expect(calls).toEqual([LISTING_ARGV]);
  });

  test("a start reply naming a malformed pipeline id is refused and never polled", async () => {
    const { calls } = wire((cmd) =>
      callKind(cmd) === "start" ? ok(JSON.stringify({ ...CREATED, id: "9/../../admin" })) : listing(),
    );
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("no valid run id");
    expect(calls.some((cmd) => callKind(cmd) === "run")).toBe(false);
    expect(calls.filter((cmd) => callKind(cmd) === "listing")).toEqual([LISTING_ARGV]);
  });

  // B4: the poll asked for pipeline 9, and a reply that omits its id (or sends null) is no proof it
  // is pipeline 9 — so it is unreadable, never the green it claims to be.
  test.each([
    ["missing", undefined],
    ["null", null],
  ])("a poll whose id is %s is unreadable, never green", async (_case, id) => {
    let reads = 0;
    const { calls } = wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") return ok(JSON.stringify(CREATED));
      if (kind === "run") {
        reads += 1;
        return reads <= 2
          ? ok(JSON.stringify(pipelineOf({ id, status: "success" })))
          : ok(JSON.stringify(pipelineOf({ status: "success" })));
      }
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("green");
    expect(reads).toBe(3);
    expect(calls.filter((cmd) => callKind(cmd) === "run")).toEqual([RUN_ARGV, RUN_ARGV, RUN_ARGV]);
  });

  test.each([
    ["missing", undefined],
    ["null", null],
  ])("three polls whose id is %s end the wait unavailable", async (_case, id) => {
    wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") return ok(JSON.stringify(CREATED));
      if (kind === "run") return ok(JSON.stringify(pipelineOf({ id, status: "success" })));
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("no valid run id");
  });

  test("a poll that names another pipeline id is rejected, and three of them end the wait", async () => {
    const { calls } = wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") return ok(JSON.stringify(CREATED));
      if (kind === "run") return ok(JSON.stringify(pipelineOf({ id: 10 })));
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("run 10");
    expect(out.result.detail).toContain("9");
    expect(out.result.detail).toContain(WEB_URL);
    expect(calls.filter((cmd) => callKind(cmd) === "run")).toEqual([RUN_ARGV, RUN_ARGV, RUN_ARGV]);
  });
});

// B6 (US-003 AC-20): a cancellation that precedes the dispatch spends no pipeline and answers aborted.
describe("cancellation before the start (gitlab)", () => {
  test("an already-aborted signal starts no pipeline and reads nothing", async () => {
    const { calls } = wire(() => listing());
    const out = await runFinalCi({ ...RUN_TARGET, signal: AbortSignal.abort() });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
    expect(out.started).toBe(false);
    expect(calls).toEqual([]);
  });

  test("an abort during the listing starts no pipeline", async () => {
    const controller = new AbortController();
    const { calls } = wire(() => {
      controller.abort();
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, signal: controller.signal });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
    expect(out.started).toBe(false);
    expect(calls).toEqual([LISTING_ARGV]);
  });

  // B6: a cancellation that lands while the start request is awaited is checked as soon as it
  // resolves, so a finished pipeline's verdict — and a refused start — are neither reported.
  test("an abort during the start is aborted, not the started pipeline's verdict", async () => {
    const controller = new AbortController();
    const { calls } = wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "start") {
        controller.abort();
        return ok(JSON.stringify({ ...CREATED, status: "success" }));
      }
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, signal: controller.signal });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
    expect(out.started).toBe(true);
    expect(calls.filter((cmd) => callKind(cmd) === "run")).toEqual([]);
  });

  test("an abort during a refused start is aborted, not unavailable", async () => {
    const controller = new AbortController();
    wire((cmd) => {
      if (callKind(cmd) === "start") {
        controller.abort();
        return failed("glab: HTTP 400: ref not found");
      }
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, signal: controller.signal });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
    expect(out.started).toBe(false);
  });
});
