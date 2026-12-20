/**
 * `readFailedChecks` on a named pipeline (US-003): in `workflow.ci.mode: "final"` the PR's red CI is
 * the final pipeline nax started, so its failed jobs are read by id and the merge request's pipelines
 * are not listed at all.
 *
 * Split from `ci-failures-gitlab.test.ts` by concern: that file pins the merge-request pipeline read.
 * No test touches a real forge: every call goes through a fake `ForgeDeps`.
 */
import { describe, expect, test } from "bun:test";
import { NaxError } from "@/errors";
import type { ForgeDeps, PrRef } from "@/forge";
import { readFailedChecks } from "@/forge";

const gl: PrRef = { forge: "gitlab", host: "gitlab.com", repo: "g/p", number: 7 };
const gh: PrRef = { forge: "github", host: "github.com", repo: "o/r", number: 42 };

const HEAD = "abc123";

/** The argv of the pipelines listing of the merge request. */
const GL_PIPELINES = `glab api --hostname gitlab.com projects/g%2Fp/merge_requests/7/pipelines?per_page=20`;
/** The argv of the failed jobs of the named pipeline (id 9). */
const GL_PIPELINE_JOBS = "glab api --hostname gitlab.com projects/g%2Fp/pipelines/9/jobs?scope[]=failed&per_page=100";
const GL_PIPELINE_JOBS_ARGV = [
  "glab",
  "api",
  "--hostname",
  "gitlab.com",
  "projects/g%2Fp/pipelines/9/jobs?scope[]=failed&per_page=100",
];
/** The argv of one job's log trace. */
const glTrace = (jobId: number): string => `glab api --hostname gitlab.com projects/g%2Fp/jobs/${jobId}/trace`;
/** The argv of the GitHub check-runs listing of the head commit. */
const GH_LISTING = "gh api --hostname github.com repos/o/r/commits/abc123/check-runs?per_page=100&filter=latest";
const GH_LISTING_ARGV = [
  "gh",
  "api",
  "--hostname",
  "github.com",
  "repos/o/r/commits/abc123/check-runs?per_page=100&filter=latest",
];

interface FakeReply {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A reply that carries a JSON payload. */
function ok(payload: unknown): FakeReply {
  return { exitCode: 0, stdout: JSON.stringify(payload), stderr: "" };
}

/** A reply that carries a raw log. */
function log(text: string): FakeReply {
  return { exitCode: 0, stdout: text, stderr: "" };
}

/** A forge whose calls answer from `replies`, keyed by the joined argv. */
function forgeFixture(replies: Readonly<Record<string, FakeReply>>) {
  const calls: { cmd: string[]; cwd: string }[] = [];
  const deps: ForgeDeps = {
    run: async (cmd, opts) => {
      calls.push({ cmd, cwd: opts.cwd });
      const key = cmd.join(" ");
      return replies[key] ?? { exitCode: 1, stdout: "", stderr: `unexpected call: ${key}` };
    },
    readText: async () => null,
  };
  return { deps, calls };
}

/** The argvs the fixture was asked to run, as one string per call. */
function argvs(calls: readonly { readonly cmd: readonly string[] }[]): string[] {
  return calls.map((call) => call.cmd.join(" "));
}

describe("readFailedChecks on a named GitLab pipeline", () => {
  test("AC-11: reads the failed jobs of that pipeline and never lists the merge request's pipelines", async () => {
    const { deps, calls } = forgeFixture({ [GL_PIPELINE_JOBS]: ok([]) });
    await readFailedChecks(gl, HEAD, deps, "/repo", { pipelineId: "9" });
    expect(calls[0]?.cmd).toEqual(GL_PIPELINE_JOBS_ARGV);
    expect(argvs(calls).some((argv) => argv.includes("merge_requests"))).toBe(false);
  });

  test("AC-12: returns one check per failed job that is not allowed to fail", async () => {
    const { deps } = forgeFixture({
      [GL_PIPELINE_JOBS]: ok([
        { id: 991, name: "unit", web_url: "https://gitlab.com/g/p/-/jobs/991" },
        { id: 992, name: "allowed", allow_failure: true },
        { id: 993, name: "lint" },
      ]),
      [glTrace(991)]: log("unit failed"),
      [glTrace(993)]: log("lint failed"),
    });
    const checks = await readFailedChecks(gl, HEAD, deps, "/repo", { pipelineId: "9" });
    expect(checks.map((check) => check.name)).toEqual(["unit", "lint"]);
    expect(checks.map((check) => check.jobId)).toEqual(["991", "993"]);
    expect(checks[0]?.url).toBe("https://gitlab.com/g/p/-/jobs/991");
    expect(checks[0]?.excerpt).toBe("unit failed");
    expect(checks[1]?.excerpt).toBe("lint failed");
  });

  test("AC-14: reads no sibling pipeline's success jobs", async () => {
    const { deps, calls } = forgeFixture({
      [GL_PIPELINE_JOBS]: ok([
        { id: 991, name: "unit" },
        { id: 993, name: "lint" },
      ]),
      [glTrace(991)]: log("unit failed"),
      [glTrace(993)]: log("lint failed"),
    });
    const checks = await readFailedChecks(gl, HEAD, deps, "/repo", { pipelineId: "9" });
    expect(checks).toHaveLength(2);
    expect(argvs(calls).some((argv) => argv.includes("scope[]=success"))).toBe(false);
    expect(argvs(calls)).toEqual([GL_PIPELINE_JOBS, glTrace(991), glTrace(993)]);
  });

  test("reports no same-head pass for a job, because no other pipeline was read", async () => {
    const { deps } = forgeFixture({
      [GL_PIPELINE_JOBS]: ok([{ id: 991, name: "unit" }]),
      [glTrace(991)]: log("unit failed"),
    });
    const checks = await readFailedChecks(gl, HEAD, deps, "/repo", { pipelineId: "9" });
    expect(checks).toHaveLength(1);
    expect(checks[0]?.jobId).toBe("991");
    expect(checks[0]).not.toHaveProperty("passedOnSameHead");
  });

  test("keeps the first five failed jobs of the named pipeline", async () => {
    const jobs = Array.from({ length: 7 }, (_, index) => ({ id: index + 1, name: `job ${index + 1}` }));
    const replies: Record<string, FakeReply> = { [GL_PIPELINE_JOBS]: ok(jobs) };
    for (const job of jobs) replies[glTrace(job.id)] = log("boom");
    const { deps } = forgeFixture(replies);
    const checks = await readFailedChecks(gl, HEAD, deps, "/repo", { pipelineId: "9" });
    expect(checks.map((check) => check.name)).toEqual(["job 1", "job 2", "job 3", "job 4", "job 5"]);
  });

  test.each([
    ["a path traversal", "9/../../other"],
    ["a query string", "9?scope[]=success"],
    ["a fragment", "9#x"],
    ["an empty id", ""],
    ["a non-numeric id", "nine"],
  ])("AC-11: refuses %s as a pipeline id, with no forge call", async (_case, pipelineId) => {
    // The id is interpolated into the API path: a value the API never reports must not reach a request.
    const { deps, calls } = forgeFixture({ [GL_PIPELINE_JOBS]: ok([]) });
    const promise = readFailedChecks(gl, HEAD, deps, "/repo", { pipelineId });
    await expect(promise).rejects.toBeInstanceOf(NaxError);
    await expect(promise).rejects.toMatchObject({ code: "FORGE_CI_READ_FAILED", context: { stage: "forge" } });
    await expect(promise).rejects.toThrow("Invalid GitLab pipeline id");
    expect(calls).toHaveLength(0);
  });

  test("without a pipelineId the merge request's pipelines are still listed first", async () => {
    const { deps, calls } = forgeFixture({
      [GL_PIPELINES]: ok([{ id: 77, sha: HEAD }]),
      ["glab api --hostname gitlab.com projects/g%2Fp/pipelines/77/jobs?scope[]=failed&per_page=100"]: ok([]),
    });
    await readFailedChecks(gl, HEAD, deps, "/repo");
    expect(argvs(calls)[0]).toBe(GL_PIPELINES);
  });
});

describe("readFailedChecks on GitHub with a pipelineId", () => {
  test("AC-13: ignores the option and reads the head commit's check runs", async () => {
    const without = forgeFixture({ [GH_LISTING]: ok({ check_runs: [] }) });
    await readFailedChecks(gh, HEAD, without.deps, "/repo");
    const withOption = forgeFixture({ [GH_LISTING]: ok({ check_runs: [] }) });
    await readFailedChecks(gh, HEAD, withOption.deps, "/repo", { pipelineId: "9" });
    expect(without.calls.map((call) => call.cmd)).toEqual([GH_LISTING_ARGV]);
    expect(withOption.calls.map((call) => call.cmd)).toEqual([GH_LISTING_ARGV]);
  });

  test("AC-13: still returns the failed checks of the head commit", async () => {
    const { deps } = forgeFixture({
      [GH_LISTING]: ok({
        check_runs: [{ id: 991, name: "build", conclusion: "failure", app: { slug: "github-actions" } }],
      }),
      [`gh api --allow-escape-sequences --hostname github.com repos/o/r/actions/jobs/991/logs`]: log("boom"),
    });
    const checks = await readFailedChecks(gh, HEAD, deps, "/repo", { pipelineId: "9" });
    expect(checks.map((check) => check.name)).toEqual(["build"]);
    expect(checks[0]?.jobId).toBe("991");
  });
});
