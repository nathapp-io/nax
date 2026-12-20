import { afterEach, describe, expect, test } from "bun:test";
import type { ForgeRunResult, PrRef } from "@/forge";
import { _ciFinalDeps, type FinalCiTarget, readFinalCiOnce, runFinalCi } from "@/workflow/ci-final";

const original = { ..._ciFinalDeps };
afterEach(() => Object.assign(_ciFinalDeps, original));

const HEAD = "abc123def4567890abc123def4567890abc123de";
const OTHER = "9998887776665554443332221110009998887776";
const RUN_URL = "https://github.com/o/r/actions/runs/77";
const REF: PrRef = { forge: "github", host: "github.com", repo: "o/r", number: 7 };

const ok = (stdout: string): ForgeRunResult => ({ exitCode: 0, stdout, stderr: "" });
const failed = (stderr: string, exitCode = 1): ForgeRunResult => ({ exitCode, stdout: "", stderr });

/** One run object in the shape GitHub's runs API returns; `over` replaces the fields a case varies. */
const runOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 77,
  html_url: RUN_URL,
  head_sha: HEAD,
  status: "completed",
  conclusion: "success",
  ...over,
});

const listing = (...runs: Record<string, unknown>[]): ForgeRunResult => ok(JSON.stringify({ workflow_runs: runs }));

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

const TARGET: FinalCiTarget = { ref: REF, head: HEAD, workflow: "ci.yml", cwd: "/repo" };
const NO_WORKFLOW: FinalCiTarget = { ref: REF, head: HEAD, cwd: "/repo" };
const LISTING_ARGV = [
  "gh",
  "api",
  "--hostname",
  "github.com",
  `repos/o/r/actions/workflows/ci.yml/runs?head_sha=${HEAD}&event=workflow_dispatch&per_page=1`,
];
const NO_WORKFLOW_DETAIL = "workflow.ci.dispatchWorkflow is not set";
const DISPATCH_ARGV = [
  "gh",
  "api",
  "--hostname",
  "github.com",
  "-X",
  "POST",
  "repos/o/r/actions/workflows/ci.yml/dispatches",
  "-f",
  "ref=feat/x",
];
const RUN_ARGV = ["gh", "api", "--hostname", "github.com", "repos/o/r/actions/runs/77"];
const WAIT = { branch: "feat/x", timeoutMs: 100, pollMs: 30 };
/** A deadline wide enough that the error-poll limit ends the wait before the clock does. */
const WAIT_LONG = { branch: "feat/x", timeoutMs: 10_000, pollMs: 30 };
const RUN_TARGET = { ...TARGET, ...WAIT };

const IN_PROGRESS = { status: "in_progress", conclusion: null };

/** Which of the three final-CI forge calls a stubbed argv is. */
function callKind(cmd: string[]): "dispatch" | "listing" | "run" {
  const argv = cmd.join(" ");
  if (argv.includes("/dispatches")) return "dispatch";
  return argv.includes("/runs?") ? "listing" : "run";
}

describe("readFinalCiOnce (github)", () => {
  test("AC-1: reads the newest final run on the head through the gh api argv", async () => {
    const { calls } = wire(() => listing(runOf()));
    await readFinalCiOnce(TARGET);
    expect(calls).toEqual([LISTING_ARGV]);
  });

  test("AC-2: no workflow is unavailable and runs no command", async () => {
    const { calls } = wire(() => listing(runOf()));
    const read = await readFinalCiOnce(NO_WORKFLOW);
    expect(read.result).toEqual({ outcome: "unavailable", detail: NO_WORKFLOW_DETAIL });
    expect(calls).toHaveLength(0);
  });

  test("AC-3: no final run on the head is deferred, with no run", async () => {
    wire(() => listing());
    const read = await readFinalCiOnce(TARGET);
    expect(read.result).toEqual({ outcome: "deferred", detail: `no final CI run on ${HEAD.slice(0, 12)}` });
    expect(read.run).toBeUndefined();
    expect("run" in read).toBe(false);
  });

  test("AC-4: an in_progress run is pending and carries the run", async () => {
    wire(() => listing(runOf({ status: "in_progress", conclusion: null })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("pending");
    expect(read.run).toEqual({ id: "77", url: RUN_URL });
  });

  test("AC-5: a completed successful run is green, with the run URL in the detail", async () => {
    wire(() => listing(runOf()));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("green");
    expect(read.result.detail).toContain(RUN_URL);
  });

  test.each(["failure", "cancelled"])("AC-6: a completed run with conclusion %s is failed", async (conclusion) => {
    wire(() => listing(runOf({ conclusion })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("failed");
    expect(read.result.detail).toContain(RUN_URL);
  });

  test("AC-7: a completed skipped run is unavailable, naming the state", async () => {
    wire(() => listing(runOf({ conclusion: "skipped" })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("skipped");
  });

  test("AC-8: a read that exits non-zero is unavailable with the stderr in the detail", async () => {
    wire(() => failed("gh: HTTP 403: Resource not accessible by integration"));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("gh: HTTP 403: Resource not accessible by integration");
  });
});

describe("runFinalCi (github)", () => {
  test("AC-9: no workflow is unavailable, started false, and runs no command", async () => {
    const { calls } = wire(() => listing(runOf()));
    const out = await runFinalCi({ ...NO_WORKFLOW, ...WAIT });
    expect(out.result).toEqual({ outcome: "unavailable", detail: NO_WORKFLOW_DETAIL });
    expect(out.started).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("AC-10: a completed successful run on the head is reused, never dispatched", async () => {
    const { calls } = wire((cmd) => (callKind(cmd) === "dispatch" ? ok("") : listing(runOf())));
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("green");
    expect(out.started).toBe(false);
    expect(calls).toEqual([LISTING_ARGV]);
  });

  test("AC-11: a completed failed run on the head is reused, never dispatched", async () => {
    const { calls } = wire((cmd) =>
      callKind(cmd) === "dispatch" ? ok("") : listing(runOf({ conclusion: "failure" })),
    );
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("failed");
    expect(out.started).toBe(false);
    expect(calls).toEqual([LISTING_ARGV]);
  });

  test("AC-12: an in_progress run found by the first read is waited on, never dispatched", async () => {
    const { calls } = wire((cmd) => {
      if (callKind(cmd) === "run") return ok(JSON.stringify(runOf()));
      return callKind(cmd) === "dispatch" ? ok("") : listing(runOf(IN_PROGRESS));
    });
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("green");
    expect(out.started).toBe(false);
    expect(calls[0]).toEqual(LISTING_ARGV);
    expect(calls[1]).toEqual(RUN_ARGV);
    expect(calls.some((cmd) => callKind(cmd) === "dispatch")).toBe(false);
  });

  test("AC-13: a head with no run is dispatched once, for the branch's ref", async () => {
    const { calls } = wire((cmd) => (callKind(cmd) === "dispatch" ? ok("") : listing()));
    await runFinalCi(RUN_TARGET);
    const dispatches = calls.filter((cmd) => callKind(cmd) === "dispatch");
    expect(dispatches).toEqual([DISPATCH_ARGV]);
  });

  test("AC-14: after the dispatch, the run that appears is polled and reported as started", async () => {
    let listings = 0;
    const { calls } = wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "dispatch") return ok("");
      if (kind === "run") return ok(JSON.stringify(runOf()));
      listings += 1;
      return listings === 1 ? listing() : listing(runOf(IN_PROGRESS));
    });
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("green");
    expect(out.started).toBe(true);
    expect(out.run?.id).toBe("77");
    expect(calls.filter((cmd) => callKind(cmd) === "dispatch")).toEqual([DISPATCH_ARGV]);
  });

  test("AC-15: a failed start is unavailable with its stderr, and not started", async () => {
    wire((cmd) =>
      callKind(cmd) === "dispatch" ? failed("gh: workflow does not have a workflow_dispatch trigger") : listing(),
    );
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail.startsWith("could not start the final CI run:")).toBe(true);
    expect(out.result.detail).toContain("workflow_dispatch trigger");
    expect(out.started).toBe(false);
  });

  test("AC-16: a dispatched run that never appears is unavailable at the deadline", async () => {
    const { elapsed } = wire((cmd) => (callKind(cmd) === "dispatch" ? ok("") : listing()));
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("did not appear");
    expect(elapsed()).toBeGreaterThan(0);
  });

  test("AC-17: a run still running at the deadline is pending, with its URL", async () => {
    let listings = 0;
    const { elapsed } = wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "dispatch") return ok("");
      if (kind === "run") return ok(JSON.stringify(runOf(IN_PROGRESS)));
      listings += 1;
      return listings === 1 ? listing() : listing(runOf(IN_PROGRESS));
    });
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("pending");
    expect(out.result.detail).toContain(RUN_URL);
    expect(elapsed()).toBeGreaterThan(0);
  });

  test("AC-18: three consecutive unreadable run reads end the wait unavailable", async () => {
    const runReads: string[][] = [];
    wire((cmd) => {
      if (callKind(cmd) === "run") {
        runReads.push(cmd);
        return failed("gh: HTTP 502 bad gateway");
      }
      return listing(runOf(IN_PROGRESS));
    });
    const out = await runFinalCi({ ...TARGET, ...WAIT_LONG });
    expect(runReads).toHaveLength(3);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("gh: HTTP 502 bad gateway");
    // The run is known, so its URL belongs in the detail (brief: "Every outcome's detail").
    expect(out.result.detail).toContain(RUN_URL);
  });

  test("a deadline reached on an unreadable poll is unavailable with the error and the run URL", async () => {
    let reads = 0;
    wire((cmd) => {
      if (callKind(cmd) !== "run") return listing(runOf(IN_PROGRESS));
      reads += 1;
      return reads === 1 ? ok(JSON.stringify(runOf(IN_PROGRESS))) : failed("gh: HTTP 502 bad gateway");
    });
    const out = await runFinalCi({ ...TARGET, branch: "feat/x", timeoutMs: 40, pollMs: 30 });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("gh: HTTP 502 bad gateway");
    expect(out.result.detail).toContain(RUN_URL);
  });

  test("AC-19: two unreadable run reads are retried and the third green settles the wait", async () => {
    let reads = 0;
    wire((cmd) => {
      if (callKind(cmd) !== "run") return listing(runOf(IN_PROGRESS));
      reads += 1;
      return reads <= 2 ? failed("gh: HTTP 502 bad gateway") : ok(JSON.stringify(runOf()));
    });
    const out = await runFinalCi({ ...TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("green");
    expect(reads).toBe(3);
  });

  test("AC-20: an abort after the dispatch is pending, detail aborted", async () => {
    const controller = new AbortController();
    wire((cmd) => {
      if (callKind(cmd) === "dispatch") {
        controller.abort();
        return ok("");
      }
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, signal: controller.signal });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
  });

  test("AC-21: a run read on another head is unavailable, naming both shas", async () => {
    wire((cmd) => {
      if (callKind(cmd) === "run") return ok(JSON.stringify(runOf({ ...IN_PROGRESS, head_sha: OTHER })));
      return listing(runOf(IN_PROGRESS));
    });
    const out = await runFinalCi({ ...TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain(HEAD);
    expect(out.result.detail).toContain(OTHER);
  });

  // Failure handling the ACs above reach only with a well-formed reply: a spawn failure, garbled
  // output, and a conclusion GitHub should never send all end `unavailable` for the same head.
  test("a forge call that throws is unreadable, with the thrown message", async () => {
    wire(() => new Error("ENOENT: gh not installed"));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("ENOENT: gh not installed");
  });

  test("three unparseable run replies end the wait unavailable", async () => {
    wire((cmd) => (callKind(cmd) === "run" ? ok("not json") : listing(runOf(IN_PROGRESS))));
    const out = await runFinalCi({ ...TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("unparseable");
  });

  test("three unreadable reads after the dispatch end the wait with that error", async () => {
    let listings = 0;
    wire((cmd) => {
      if (callKind(cmd) === "dispatch") return ok("");
      listings += 1;
      return listings === 1 ? listing() : failed("gh: HTTP 502 bad gateway");
    });
    const out = await runFinalCi({ ...TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("gh: HTTP 502 bad gateway");
  });

  test("a dispatch that throws could not start the final CI run", async () => {
    wire((cmd) => (callKind(cmd) === "dispatch" ? new Error("ENOENT: gh not installed") : listing()));
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail.startsWith("could not start the final CI run:")).toBe(true);
    expect(out.result.detail).toContain("ENOENT: gh not installed");
    expect(out.started).toBe(false);
  });

  test("three throwing run reads end the wait unavailable", async () => {
    wire((cmd) => (callKind(cmd) === "run" ? new Error("ENOENT: gh not installed") : listing(runOf(IN_PROGRESS))));
    const out = await runFinalCi({ ...TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("ENOENT: gh not installed");
  });

  test("a completed run with a conclusion GitHub never sends is unavailable, naming it", async () => {
    wire(() => listing(runOf({ conclusion: "mystery" })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("mystery");
  });
});

// B4: exact-head green needs a head, and a run nax follows needs an id. A reply that names neither
// is refused rather than read as green, and an id that is not a run id never reaches a request path.
describe("malformed run replies (github)", () => {
  test("a run that names no head sha is unavailable, never green", async () => {
    wire(() => listing(runOf({ head_sha: undefined })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("no head sha");
    expect(read.result.detail).toContain(RUN_URL);
  });

  test("a run whose head sha is not a string is unavailable, never green", async () => {
    wire(() => listing(runOf({ head_sha: 12345 })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("no head sha");
  });

  test("a listing whose run id is not a positive integer is unavailable and polls nothing", async () => {
    const { calls } = wire(() => listing(runOf({ id: "77; rm -rf /" })));
    const out = await runFinalCi(RUN_TARGET);
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("no valid run id");
    expect(out.started).toBe(false);
    expect(calls).toEqual([LISTING_ARGV]);
  });

  test("a listing with no run id at all is unavailable", async () => {
    wire(() => listing(runOf({ id: undefined })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("no valid run id");
  });

  test("a run counter other than a positive integer is not a run id", async () => {
    wire(() => listing(runOf({ id: 0 })));
    const read = await readFinalCiOnce(TARGET);
    expect(read.result.outcome).toBe("unavailable");
    expect(read.result.detail).toContain("no valid run id");
  });

  test("a poll that names a different run id is rejected, and three of them end the wait", async () => {
    const { calls } = wire((cmd) =>
      callKind(cmd) === "run" ? ok(JSON.stringify(runOf({ id: 78, ...IN_PROGRESS }))) : listing(runOf(IN_PROGRESS)),
    );
    const out = await runFinalCi({ ...TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("run 78");
    expect(out.result.detail).toContain("77");
    expect(out.result.detail).toContain(RUN_URL);
    // The poll asked for the run the listing named, never for the id the reply claimed.
    expect(calls.filter((cmd) => callKind(cmd) === "run")).toEqual([RUN_ARGV, RUN_ARGV, RUN_ARGV]);
  });

  // B4: the poll asked for run 77, and a reply that omits its id (or sends null) is no proof it is
  // run 77 — so it is unreadable, never the green it claims to be.
  test.each([
    ["missing", undefined],
    ["null", null],
  ])("a poll whose id is %s is unreadable, never green", async (_case, id) => {
    let reads = 0;
    const { calls } = wire((cmd) => {
      if (callKind(cmd) !== "run") return listing(runOf(IN_PROGRESS));
      reads += 1;
      return reads <= 2
        ? ok(JSON.stringify(runOf({ id, status: "completed", conclusion: "success" })))
        : ok(JSON.stringify(runOf()));
    });
    const out = await runFinalCi({ ...TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("green");
    expect(reads).toBe(3);
    expect(calls.filter((cmd) => callKind(cmd) === "run")).toEqual([RUN_ARGV, RUN_ARGV, RUN_ARGV]);
  });

  test.each([
    ["missing", undefined],
    ["null", null],
  ])("three polls whose id is %s end the wait unavailable, naming the polled run", async (_case, id) => {
    wire((cmd) =>
      callKind(cmd) === "run"
        ? ok(JSON.stringify(runOf({ id, status: "completed", conclusion: "success" })))
        : listing(runOf(IN_PROGRESS)),
    );
    const out = await runFinalCi({ ...TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("unavailable");
    expect(out.result.detail).toContain("no valid run id");
  });

  test("a poll reply with a malformed id is unreadable, not a verdict", async () => {
    let reads = 0;
    const { calls } = wire((cmd) => {
      if (callKind(cmd) !== "run") return listing(runOf(IN_PROGRESS));
      reads += 1;
      return reads <= 2 ? ok(JSON.stringify(runOf({ id: "../other" }))) : ok(JSON.stringify(runOf()));
    });
    const out = await runFinalCi({ ...TARGET, ...WAIT_LONG });
    expect(out.result.outcome).toBe("green");
    expect(reads).toBe(3);
    expect(calls.every((cmd) => callKind(cmd) !== "run" || cmd.join(" ") === RUN_ARGV.join(" "))).toBe(true);
  });
});

// B6 (US-002 AC-20): a cancellation that precedes the dispatch spends no CI and answers aborted.
describe("cancellation before the dispatch (github)", () => {
  test("an already-aborted signal starts no run and reads nothing", async () => {
    const { calls } = wire((cmd) => (callKind(cmd) === "dispatch" ? ok("") : listing()));
    const out = await runFinalCi({ ...RUN_TARGET, signal: AbortSignal.abort() });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
    expect(out.started).toBe(false);
    expect(calls).toEqual([]);
  });

  test("an abort during the listing dispatches nothing, even when the head has no run", async () => {
    const controller = new AbortController();
    const { calls } = wire((cmd) => {
      const kind = callKind(cmd);
      if (kind === "dispatch") return ok("");
      controller.abort();
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, signal: controller.signal });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
    expect(out.started).toBe(false);
    expect(calls).toEqual([LISTING_ARGV]);
  });

  test("an abort during the listing is aborted, not the terminal verdict it brought back", async () => {
    const controller = new AbortController();
    wire(() => {
      controller.abort();
      return listing(runOf());
    });
    const out = await runFinalCi({ ...RUN_TARGET, signal: controller.signal });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
    expect(out.started).toBe(false);
  });

  // B6: a cancellation that lands while the dispatch itself is awaited is checked as soon as it
  // resolves, so neither a dispatched run nor a refused dispatch is turned into a verdict.
  test("an abort during a successful dispatch is aborted and reports the run as started", async () => {
    const controller = new AbortController();
    wire((cmd) => {
      if (callKind(cmd) === "dispatch") {
        controller.abort();
        return ok("");
      }
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, signal: controller.signal });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
    expect(out.started).toBe(true);
  });

  test("an abort during a refused dispatch is aborted, not unavailable", async () => {
    const controller = new AbortController();
    wire((cmd) => {
      if (callKind(cmd) === "dispatch") {
        controller.abort();
        return failed("gh: workflow does not have a workflow_dispatch trigger");
      }
      return listing();
    });
    const out = await runFinalCi({ ...RUN_TARGET, signal: controller.signal });
    expect(out.result).toEqual({ outcome: "pending", detail: "aborted" });
    expect(out.started).toBe(false);
  });
});
