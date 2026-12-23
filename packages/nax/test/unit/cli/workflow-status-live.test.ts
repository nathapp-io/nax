import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { withTempDir } from "@test/helpers";
import { Command } from "commander";
import { registerWorkflowCommand, type WorkflowCliDeps, workflowStatusCommand } from "@/cli/workflow";
import { _workflowForgeDeps } from "@/cli/workflow-forge";
import { type ForgeDeps, withNaxBotMarker } from "@/forge";
import { DEFAULT_BLOCKING_TRIGGERS } from "@/workflow/blocking-findings";
import { type CiWaiver, renderCiWaiver } from "@/workflow/ci-waiver";
import { newFeatureRecord } from "@/workflow/feature-record";
import { itemKey, renderItemIndex, renderItemOpener, renderRulingEcho } from "@/workflow/item-threads";
import type { OpenItem, WorkflowFeatureRecord } from "@/workflow/types";

const URL = "https://github.com/o/r/pull/7";
const CV: OpenItem = { id: "_run:cv1", kind: "cannot-verify", issue: "manual check" };
const ADVISOR: OpenItem = { id: "D-1", kind: "advisor", issue: "needs change" };
const NOW = "2026-10-13T09:12:00Z";
/** The finding thread the US-008 fixtures post: a key, a place and an issue the index never lists. */
const FINDING_KEY = "f-abc";
const FINDING_PATH = "packages/nax/src/action-file.ts";
const FINDING_LINE = 42;
const FINDING_LINE_TEXT = `- [finding] ${FINDING_KEY} — bot review: lock leaks (Important, ${FINDING_PATH}:${FINDING_LINE})`;
/** The one open item the US-008 fixtures produce: the review finding, with its severity and place. */
const FINDING_ITEM: OpenItem = {
  id: FINDING_KEY,
  kind: "finding",
  severity: "important",
  file: FINDING_PATH,
  line: FINDING_LINE,
  issue: "bot review: lock leaks",
};

/** The ledger's own supplementary item, which every live report of this fixture carries. */
const SUPPLEMENTARY_HEADING = "Also to verify (not blocking):";
const SUPPLEMENTARY_LINE = "- [cannot-verify] US-001:cv1 — Redis TTL";
const WAIVER: CiWaiver = {
  headSha: "7c98673abc0123456789abcdef0123456789abcd",
  checks: ["nax-agent: glob (Node 22.19.0, macos-latest)"],
  reason: "runner starvation, re-run passed",
};
const WAIVER_LINE =
  "CI: passed with waiver at 7c98673: 1 check(s) never got a runner " +
  "(nax-agent: glob (Node 22.19.0, macos-latest)): runner starvation, re-run passed";
type Options = {
  isDraft?: boolean;
  cvRuled?: boolean;
  cvRuling?: "fixed" | "verified";
  cvReopened?: boolean;
  advisorRuling?: "fixed" | "confirmed";
  failure?: "missing-index" | "offline" | "undetected";
  record?: Partial<WorkflowFeatureRecord>;
  /** A `w-ci-waiver` comment posted alongside the item index. */
  waiver?: CiWaiver;
  /** The login that posted it; the current user unless overridden. */
  waiverLogin?: string;
  /** A bot review finding thread on the PR; the item index never lists one (#2981, US-008). */
  blockingFinding?: {
    readonly key?: string;
    readonly severity?: "Critical" | "Important" | "Minor";
    readonly trigger?: string;
    readonly resolved?: boolean;
    /** The resolver GitHub reports for the thread (US-006); `null` when it reports none. */
    readonly resolvedBy?: string;
    readonly author?: string;
  };
  /**
   * Make the blocking-finding read fail after the live read succeeded: the live read runs first, so
   * only the second call to that endpoint throws (US-008).
   */
  blockingFailure?: "threads" | "comments";
};

function record(overrides: Partial<WorkflowFeatureRecord> = {}): WorkflowFeatureRecord {
  return {
    ...newFeatureRecord({ now: NOW, seed: null, minors: [] }),
    step: "done",
    outcome: "draft",
    url: URL,
    ci: "green",
    passed: true,
    cannotVerify: [CV.issue],
    approval: { approved: false, rationale: ADVISOR.issue, decisionId: ADVISOR.id },
    ...overrides,
  };
}

function thread(item: OpenItem, disposition?: "fixed" | "verified" | "confirmed", reopened = false) {
  const key = itemKey(item);
  const comment = (body: string) => ({ databaseId: 1, author: { login: "nax" }, body, createdAt: NOW });
  const comments = [comment(withNaxBotMarker(renderItemOpener(item), key))];
  if (disposition)
    comments.push(
      comment(
        withNaxBotMarker(
          renderRulingEcho({
            itemKey: key,
            itemId: item.id,
            disposition,
            reason: "addressed",
            sha: "abcdef1",
            by: "alice",
          }),
          `wr-${disposition}-${key}`,
        ),
      ),
    );
  if (reopened) comments.push({ databaseId: 3, author: { login: "nax" }, body: "verify again", createdAt: NOW });
  return {
    id: key,
    isResolved: true,
    isOutdated: false,
    path: "a.ts",
    line: 1,
    originalLine: 1,
    comments: { nodes: comments },
  };
}

/** A bot review finding thread: an inline thread the item index has no entry for (US-008). */
function findingThread(options: NonNullable<Options["blockingFinding"]>) {
  const severity = options.severity ?? "Important";
  const trigger = options.trigger === undefined ? "" : `\n\nTrigger: ${options.trigger}`;
  return {
    id: "finding-thread",
    isResolved: options.resolved ?? false,
    isOutdated: false,
    // GitHub reports the resolver as a `User`, or `null` when it recorded none (US-006).
    resolvedBy: options.resolvedBy === undefined ? null : { login: options.resolvedBy },
    path: FINDING_PATH,
    line: FINDING_LINE,
    originalLine: FINDING_LINE,
    comments: {
      nodes: [
        {
          databaseId: 5,
          author: { login: options.author ?? "nax" },
          body: withNaxBotMarker(`**${severity}** (quality): lock leaks${trigger}`, options.key ?? FINDING_KEY),
          createdAt: NOW,
        },
      ],
    },
  };
}

function reviewThreadsResponse(options: Options) {
  return {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [
              thread(CV, options.cvRuled === false ? undefined : (options.cvRuling ?? "fixed"), options.cvReopened),
              thread(ADVISOR, options.advisorRuling ?? "fixed"),
              ...(options.blockingFinding === undefined ? [] : [findingThread(options.blockingFinding)]),
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  };
}

function indexComments(options: Options) {
  if (options.failure === "missing-index") return [];
  const index = {
    id: 9,
    user: { login: "nax" },
    created_at: NOW,
    body: withNaxBotMarker(renderItemIndex({ keys: [itemKey(CV), itemKey(ADVISOR)] }), "w-index"),
  };
  if (!options.waiver) return [index];
  return [
    index,
    { id: 11, user: { login: options.waiverLogin ?? "nax" }, created_at: NOW, body: renderCiWaiver(options.waiver) },
  ];
}

function forgeResponse(argv: readonly string[], options: Options, seen: { graphql: number; comments: number }) {
  const ok = (data: unknown) => ({ exitCode: 0, stdout: JSON.stringify(data), stderr: "" });
  if (argv[0] === "git")
    return {
      exitCode: 0,
      stdout: options.failure === "undetected" ? "git@unknown.test:o/r.git" : "git@github.com:o/r.git",
      stderr: "",
    };
  if (options.failure === "offline") throw new Error("forge offline");
  if (argv.includes("--version")) return { exitCode: 1, stdout: "", stderr: "unavailable" };
  if (argv.includes("view")) return ok({ isDraft: options.isDraft ?? false, body: "" });
  if (argv.includes("graphql")) {
    seen.graphql += 1;
    // The live read is the first of these; the blocking-finding read is every later one (US-008).
    if (options.blockingFailure === "threads" && seen.graphql > 1) throw new Error("blocking thread read failed");
    return ok(reviewThreadsResponse(options));
  }
  const endpoint = argv.at(-1) ?? "";
  if (endpoint.endsWith("/permission")) return ok({ permission: "write" });
  if (endpoint === "user") return ok({ login: "nax", id: 1 });
  if (endpoint.includes("/issues/7/comments?")) {
    seen.comments += 1;
    if (options.blockingFailure === "comments" && seen.comments > 1) throw new Error("blocking comment read failed");
    return ok(indexComments(options));
  }
  if (endpoint.includes("/reviews?")) return ok([]);
  throw new Error(`Unexpected forge command: ${argv.join(" ")}`);
}

function forge(options: Options) {
  const calls: string[][] = [];
  const seen = { graphql: 0, comments: 0 };
  const deps: ForgeDeps = {
    readText: async () => null,
    run: async (argv) => {
      calls.push(argv);
      return forgeResponse(argv, options, seen);
    },
  };
  return { deps, calls };
}

async function fixture(dir: string, options: Options = {}) {
  const runDir = join(dir, ".nax", "features", "auth", "workflow", "r1");
  const file = join(runDir, "result.json");
  await Bun.write(
    file,
    JSON.stringify({
      schemaVersion: 1,
      runId: "r1",
      feature: "auth",
      stories: {},
      featureWorkflow: record(options.record),
    }),
  );
  // A nonempty supplementary list proves the overlay preserves it, not just an empty default.
  await Bun.write(join(runDir, "ledger.md"), "US-001: cannot-verify: Redis TTL\n");
  const fx = forge(options);
  const forgeDeps = {
    ..._workflowForgeDeps,
    forge: fx.deps,
    resolveOutputDir: async () => join(dir, "out"),
    // The blocking set is config: one fixture keeps it the default, so the finding's own class decides.
    readBlockingTriggers: async () => DEFAULT_BLOCKING_TRIGGERS,
  };
  /** `quiet` is off only where a test asserts the warning a failed read writes to stderr (B6). */
  async function invoke(json = true, quiet = true) {
    const out: string[] = [];
    const err: string[] = [];
    const deps: WorkflowCliDeps = { log: (s) => out.push(s), logErr: (s) => err.push(s), exit: () => {} };
    const code = await workflowStatusCommand({ dir, feature: "auth", json }, deps, forgeDeps);
    if (quiet) expect(err).toEqual([]);
    return { code, out, err };
  }
  /**
   * The same read through the registered command, with no logger initialized: `status` runs standalone,
   * so the CLI boundary — not a structured log record — is what must carry the warning (B6).
   */
  async function invokeRegistered(json = true) {
    const out: string[] = [];
    const err: string[] = [];
    const exits: number[] = [];
    const deps: WorkflowCliDeps = { log: (s) => out.push(s), logErr: (s) => err.push(s), exit: (c) => exits.push(c) };
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerWorkflowCommand(program, deps, forgeDeps);
    const argv = ["workflow", "status", "-f", "auth", "-d", dir, ...(json ? ["--json"] : [])];
    await program.parseAsync(argv, { from: "user" });
    return { out, err, exits };
  }
  async function report() {
    const result = await invoke();
    expect(result.out).toHaveLength(1);
    const value: Record<string, unknown> = JSON.parse(result.out[0] ?? "null");
    return { ...result, value };
  }
  return { ...fx, invoke, invokeRegistered, report, file };
}

function expectLive(value: Record<string, unknown>) {
  expect(value.source).toBe("live");
  expect(value).not.toHaveProperty("liveError");
}

describe("workflowStatusCommand live overlay", () => {
  test("ready run reconciles a recorded verified ruling without changing artifacts", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, { record: { outcome: "ready" }, cvRuling: "verified" });
      const before = await Bun.file(fx.file).text();
      const first = await fx.report();
      expectLive(first.value);
      expect(first.code).toBe(0);
      expect(first.value.openItems).toEqual([]);
      expect(first.value.settledItems).toEqual([
        { id: CV.id, disposition: "verified" },
        { id: ADVISOR.id, disposition: "fixed" },
      ]);
      expect(await fx.report()).toEqual(first);
      expect(await Bun.file(fx.file).text()).toBe(before);
    });
  });
  test.each(["draft", "ready"] as const)("%s run keeps a reused item id with different issue open", async (outcome) => {
    await withTempDir(async (dir) => {
      const { code, value } = await (
        await fixture(dir, {
          record: { outcome, cannotVerify: ["different manual check"] },
        })
      ).report();
      expectLive(value);
      expect(value.openItems).toEqual([{ ...CV, issue: "different manual check" }]);
      expect(value.settledItems).toEqual([{ id: ADVISOR.id, disposition: "fixed" }]);
      expect(code).toBe(2);
    });
  });
  test("ready run keeps an accepted reply after the ruling open", async () => {
    await withTempDir(async (dir) => {
      const { code, value } = await (await fixture(dir, { record: { outcome: "ready" }, cvReopened: true })).report();
      expectLive(value);
      expect(value.openItems).toEqual([CV]);
      expect(code).toBe(2);
    });
  });
  test("AC-1/2/17/18: ready PR with both rulings exits zero and exposes live settlement", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir);
      const { code, value } = await fx.report();
      expect(code).toBe(0);
      expectLive(value);
      expect(value.outcome).toBe("ready");
      expect(value.openItems).toEqual([]);
      expect(value.settledItems).toEqual([
        { id: CV.id, disposition: "fixed" },
        { id: ADVISOR.id, disposition: "fixed" },
      ]);
    });
  });
  test("AC-3/4: draft PR with only advisor ruled keeps cannot-verify and exits two", async () => {
    await withTempDir(async (dir) => {
      const { code, value } = await (await fixture(dir, { isDraft: true, cvRuled: false })).report();
      expectLive(value);
      expect(value.openItems).toEqual([CV]);
      expect(value.outcome).toBe("draft");
      expect(code).toBe(2);
    });
  });
  test("AC-5: fully ruled draft remains draft and exits two", async () => {
    await withTempDir(async (dir) => {
      const { code, value } = await (await fixture(dir, { isDraft: true })).report();
      expectLive(value);
      expect(value.openItems).toEqual([]);
      expect(value.outcome).toBe("draft");
      expect(code).toBe(2);
    });
  });
  test.each([
    { isDraft: true, outcome: "draft" },
    { isDraft: false, outcome: "draft" },
    { isDraft: true, outcome: "ready" },
    { isDraft: false, outcome: "ready" },
  ] as const)(
    "AC-6/7: outstanding confirmed advisor stays open, $outcome draft=$isDraft",
    async ({ isDraft, outcome }) => {
      await withTempDir(async (dir) => {
        const { code, value } = await (
          await fixture(dir, { isDraft, advisorRuling: "confirmed", record: { outcome } })
        ).report();
        expectLive(value);
        expect(value.openItems).toEqual([ADVISOR]);
        expect(value.outcome).toBe(isDraft ? "draft" : "ready");
        expect(value.settledItems).toEqual([{ id: CV.id, disposition: "fixed" }]);
        expect(code).toBe(2);
      });
    },
  );
  test.each(
    (["draft", "ready"] as const).flatMap((outcome) =>
      (["missing-index", "offline", "undetected"] as const).map((failure) => ({ outcome, failure })),
    ),
  )(
    "AC-8/9/18/19: $outcome $failure failure preserves snapshot and prints diagnostic",
    async ({ failure, outcome }) => {
      await withTempDir(async (dir) => {
        const fx = await fixture(dir, { failure, record: { outcome } });
        const { value, code } = await fx.report();
        expect(value.source).toBe("run-record");
        const message =
          failure === "missing-index"
            ? "no nax item index on this PR"
            : failure === "offline"
              ? "forge offline"
              : "Cannot determine forge";
        expect(value.liveError).toEqual(expect.stringContaining(message));
        const baseline = await fixture(dir, { record: { outcome, url: "https://gh/pr/7" } });
        const snapshot = await baseline.report();
        expect(value).toEqual({ ...snapshot.value, url: URL, liveError: value.liveError });
        expect(value.settledItems).toEqual([]);
        expect(code).toBe(snapshot.code);
        expect(code).toBe(2);
        // Restore the eligible URL before testing the plain command.
        const plain = await (await fixture(dir, { failure, record: { outcome } })).invoke(false);
        expect(plain.out[1]).toBe(`(run record only: ${value.liveError})`);
      });
    },
  );
  // B5: a published ready record is never ineligible on its recorded item list alone — a bot review can
  // add a blocking finding thread afterwards, and the index it would have to appear in never holds one.
  test.each([
    { outcome: "draft", url: undefined },
    { outcome: "draft", url: "https://gh/pr/7" },
  ] as const)("AC-10/11/12/17/18: ineligible $outcome $url never invokes forge", async (record) => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, { record });
      const { value } = await fx.report();
      expect(value.source).toBe("run-record");
      expect(value).not.toHaveProperty("liveError");
      expect(value.settledItems).toEqual([]);
      expect((await fx.invoke(false)).out.join("\n")).not.toContain("(run record only:");
      expect(fx.calls).toEqual([]);
    });
  });
  test.each([true, false])(
    "AC-13/14/15/16: preserves snapshot fields and handles CI item, draft=%s",
    async (isDraft) => {
      await withTempDir(async (dir) => {
        const snapshotRecord = { ci: "failed", reasons: ["CI failed"], step: "publish" } as const;
        const baseline = await fixture(dir, {
          record: { ...snapshotRecord, reasons: [...snapshotRecord.reasons], url: "https://gh/pr/7" },
        });
        const snapshot = (await baseline.report()).value;
        const fx = await fixture(dir, { isDraft, record: { ...snapshotRecord, reasons: [...snapshotRecord.reasons] } });
        const { value } = await fx.report();
        expectLive(value);
        for (const field of ["workflowPassed", "reasons", "ci", "step", "supplementaryItems"])
          expect(value[field]).toEqual(snapshot[field]);
        expect(value.supplementaryItems).toEqual([{ id: "US-001:cv1", kind: "cannot-verify", issue: "Redis TTL" }]);
        expect(value.openItems).toEqual(isDraft ? [{ id: "_run:ci", kind: "ci", issue: "CI failed" }] : []);
      });
    },
  );
  test.each(["draft", "ready"] as const)(
    "AC-20/21/22: $outcome repeated reports are identical and all forge commands are read-only",
    async (outcome) => {
      await withTempDir(async (dir) => {
        const fx = await fixture(dir, { record: { outcome } });
        const before = await Bun.file(fx.file).text();
        const first = await fx.report();
        const second = await fx.report();
        expectLive(first.value);
        expect(second).toEqual(first);
        const plain = await fx.invoke(false);
        expect(plain.out).toEqual([
          `auth: ready ${URL}`,
          "No open items.",
          "Also to verify (not blocking):",
          "- [cannot-verify] US-001:cv1 — Redis TTL",
        ]);
        expect(fx.calls.length).toBeGreaterThan(0);
        for (const argv of fx.calls) {
          const readOnly =
            argv[0] === "git"
              ? argv.slice(1).join(" ") === "remote get-url origin"
              : argv[0] === "gh" &&
                (argv[1] === "api"
                  ? !argv.some((arg) => /mutation|POST|PATCH|PUT|DELETE/.test(arg))
                  : argv[1] === "pr" && argv[2] === "view");
          expect(readOnly).toBe(true);
        }
        expect(await Bun.file(fx.file).text()).toBe(before);
      });
    },
  );
  test("AC-2: a ready PR reports the waiver it carries", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, { record: { outcome: "ready" }, waiver: WAIVER });
      const { code, value } = await fx.report();
      expectLive(value);
      expect(value.ciWaiver).toEqual({
        headSha: WAIVER.headSha,
        checks: WAIVER.checks,
        reason: WAIVER.reason,
      });
      expect(code).toBe(0);
    });
  });
  test("AC-3: a ready PR prints the waiver line", async () => {
    await withTempDir(async (dir) => {
      const plain = await (await fixture(dir, { record: { outcome: "ready" }, waiver: WAIVER })).invoke(false);
      expect(plain.out).toContain(WAIVER_LINE);
      expect(plain.out).toEqual([
        `auth: ready ${URL}`,
        "No open items.",
        WAIVER_LINE,
        "Also to verify (not blocking):",
        "- [cannot-verify] US-001:cv1 — Redis TTL",
      ]);
    });
  });
  test("AC-4: a ready PR with no waiver comment reports and prints none", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, { record: { outcome: "ready" } });
      const { value } = await fx.report();
      expectLive(value);
      expect(value).not.toHaveProperty("ciWaiver");
      expect((await fx.invoke(false)).out.join("\n")).not.toContain("waiver");
    });
  });
  test("AC-5: a PR that is still a draft hides the waiver it carries", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, { isDraft: true, waiver: WAIVER });
      const { value } = await fx.report();
      expectLive(value);
      expect(value.outcome).toBe("draft");
      expect(value).not.toHaveProperty("ciWaiver");
      expect((await fx.invoke(false)).out.join("\n")).not.toContain("waiver");
    });
  });
  test("another account's waiver is not reported", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, { record: { outcome: "ready" }, waiver: WAIVER, waiverLogin: "bob" });
      const { value } = await fx.report();
      expectLive(value);
      expect(value).not.toHaveProperty("ciWaiver");
    });
  });
  test("a run-record fallback never reports a waiver", async () => {
    await withTempDir(async (dir) => {
      const { value } = await (
        await fixture(dir, { failure: "missing-index", record: { outcome: "ready" }, waiver: WAIVER })
      ).report();
      expect(value.source).toBe("run-record");
      expect(value).not.toHaveProperty("ciWaiver");
    });
  });
});

/**
 * US-008 (#2981): the item index has no entry for a bot review finding — nothing indexes one — so a PR
 * held by three Important finding threads printed `No open items.`. The live path appends the ones that
 * block, prints their severity and location, and exits 2; a read that fails leaves the report alone.
 */
describe("workflowStatusCommand blocking review findings", () => {
  test("AC-9/10: a live draft held by one own blocking finding lists it and exits two", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, { isDraft: true, blockingFinding: {} });
      const { code, value } = await fx.report();
      expectLive(value);
      expect(value.openItems).toEqual([FINDING_ITEM]);
      expect(code).toBe(2);
      const plain = await fx.invoke(false);
      expect(plain.out).toContain(FINDING_LINE_TEXT);
      expect(plain.out).not.toContain("No open items.");
      expect(plain.code).toBe(2);
    });
  });

  test("AC-9: an indexed open item and the finding are both listed, in index order first", async () => {
    await withTempDir(async (dir) => {
      const plain = await (await fixture(dir, { isDraft: true, cvRuled: false, blockingFinding: {} })).invoke(false);
      expect(plain.out).toEqual([
        `auth: draft ${URL}`,
        "- [cannot-verify] _run:cv1 — manual check",
        FINDING_LINE_TEXT,
        SUPPLEMENTARY_HEADING,
        SUPPLEMENTARY_LINE,
      ]);
    });
  });

  // AC-10 on the one fixture where the exit code is the finding's own work: every indexed item is ruled,
  // so this PR reads ready and exits 0 — until the blocking finding holds it.
  test("AC-10: the blocking finding is what makes an otherwise-ready live PR exit two", async () => {
    await withTempDir(async (dir) => {
      const clear = await (await fixture(dir, { record: { outcome: "ready" } })).report();
      expectLive(clear.value);
      expect(clear.value.openItems).toEqual([]);
      expect(clear.code).toBe(0);
      const held = await (await fixture(dir, { record: { outcome: "ready" }, blockingFinding: {} })).report();
      expectLive(held.value);
      expect(held.value.openItems).toEqual([FINDING_ITEM]);
      expect(held.code).toBe(2);
    });
  });

  test.each([
    { label: "a resolved thread", blockingFinding: { resolved: true, resolvedBy: "nax" } },
    { label: "a minor finding", blockingFinding: { severity: "Minor" as const } },
    { label: "an adversarial finding", blockingFinding: { trigger: "adversarial" } },
    { label: "another author's finding", blockingFinding: { author: "mallory" } },
  ])("$label adds nothing to the report", async ({ blockingFinding }) => {
    await withTempDir(async (dir) => {
      const { code, value } = await (await fixture(dir, { isDraft: true, blockingFinding })).report();
      expectLive(value);
      expect(value.openItems).toEqual([]);
      expect(code).toBe(2);
      const plain = await (await fixture(dir, { isDraft: true, blockingFinding })).invoke(false);
      expect(plain.out).toEqual([`auth: draft ${URL}`, "No open items.", SUPPLEMENTARY_HEADING, SUPPLEMENTARY_LINE]);
    });
  });

  // B6: `status` runs standalone and initializes no logger, whose no-op would swallow the only sign
  // that the report is missing the review's own findings. The CLI boundary answers for it, on stderr.
  test.each(["threads", "comments"] as const)(
    "AC-11/12: a failed blocking read (%s) leaves the live report and warns on stderr",
    async (blockingFailure) => {
      await withTempDir(async (dir) => {
        const fx = await fixture(dir, { isDraft: true, cvRuled: false, blockingFinding: {}, blockingFailure });
        const { code, out, err } = await fx.invoke(true, false);
        const value: Record<string, unknown> = JSON.parse(out[0] ?? "null");
        expectLive(value);
        expect(value.openItems).toEqual([CV]);
        expect(code).toBe(2);
        // The whole document stays parseable: the warning never reaches stdout.
        expect(out).toHaveLength(1);
        expect(err.join("\n")).toContain("[workflow-status] Could not read blocking review findings");
      });
    },
  );

  // B6: the same warning on the plain surface, where stdout carries the report a reader reads.
  test("B6: the plain report keeps stdout for the report and warns on stderr", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, { isDraft: true, cvRuled: false, blockingFinding: {}, blockingFailure: "threads" });
      const { out, err, code } = await fx.invoke(false, false);
      expect(out).toEqual([
        `auth: draft ${URL}`,
        "- [cannot-verify] _run:cv1 — manual check",
        SUPPLEMENTARY_HEADING,
        SUPPLEMENTARY_LINE,
      ]);
      expect(err.join("\n")).toContain("[workflow-status] Could not read blocking review findings");
      expect(code).toBe(2);
    });
  });

  // B6: the production registration is the only path a standalone `nax workflow status` takes, and it
  // initializes no logger. A failed blocking read must still reach stderr, with stdout left parseable.
  test.each(["threads", "comments"] as const)(
    "B6: the registered command warns on stderr for a failed %s read and prints one JSON document",
    async (blockingFailure) => {
      await withTempDir(async (dir) => {
        const fx = await fixture(dir, { isDraft: true, cvRuled: false, blockingFinding: {}, blockingFailure });
        const { out, err, exits } = await fx.invokeRegistered(true);
        expect(out).toHaveLength(1);
        const value: Record<string, unknown> = JSON.parse(out[0] ?? "null");
        expectLive(value);
        expect(value.openItems).toEqual([CV]);
        expect(err.join("\n")).toContain("[workflow-status] Could not read blocking review findings");
        expect(exits).toEqual([2]);
      });
    },
  );

  test("B6: the registered plain command keeps the report on stdout and the warning on stderr", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, { isDraft: true, cvRuled: false, blockingFinding: {}, blockingFailure: "threads" });
      const { out, err, exits } = await fx.invokeRegistered(false);
      expect(out).toEqual([
        `auth: draft ${URL}`,
        "- [cannot-verify] _run:cv1 — manual check",
        SUPPLEMENTARY_HEADING,
        SUPPLEMENTARY_LINE,
      ]);
      expect(err.join("\n")).toContain("[workflow-status] Could not read blocking review findings");
      expect(exits).toEqual([2]);
    });
  });

  test("AC-7/8/9/10: unreadable blocking threads with no open items are reported as unknown", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, {
        record: { outcome: "ready", cannotVerify: [], approval: undefined },
        blockingFailure: "threads",
      });
      const { code, out, err } = await fx.invoke(true, false);
      const value: Record<string, unknown> = JSON.parse(out[0] ?? "null");
      expect(code).toBe(2);
      expect(value.blockingFindingsUnknown).toBe(true);
      expect(value.openItems).toEqual([]);
      expect(err.join("\n")).toContain("[workflow-status] Could not read blocking review findings");
      const plainFixture = await fixture(dir, {
        record: { outcome: "ready", cannotVerify: [], approval: undefined },
        blockingFailure: "threads",
      });
      const plain = await plainFixture.invoke(false, false);
      expect(plain.out).toContain("Blocking review findings could not be read.");
      expect(plain.out).not.toContain("No open items.");
    });
  });

  test("AC-11/12: successful empty thread read remains ready and omits unknown", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, { record: { outcome: "ready", cannotVerify: [], approval: undefined } });
      const { code, value } = await fx.report();
      expect(code).toBe(0);
      expect(value.openItems).toEqual([]);
      expect(value).not.toHaveProperty("blockingFindingsUnknown");
    });
  });

  test("B5: a ready record with no recorded open item still reads the PR, so a later finding is reported", async () => {
    await withTempDir(async (dir) => {
      const fx = await fixture(dir, {
        record: { outcome: "ready", cannotVerify: [], approval: undefined },
        blockingFinding: {},
      });
      const { code, value } = await fx.report();
      expectLive(value);
      expect(value.openItems).toEqual([FINDING_ITEM]);
      expect(code).toBe(2);
      expect(fx.calls.length).toBeGreaterThan(0);
      const plain = await fx.invoke(false);
      expect(plain.out).toContain(FINDING_LINE_TEXT);
      expect(plain.out).not.toContain("No open items.");
    });
  });

  test("B5: a ready record whose live read fails keeps the recorded report", async () => {
    await withTempDir(async (dir) => {
      const { code, value } = await (
        await fixture(dir, {
          record: { outcome: "ready", cannotVerify: [], approval: undefined },
          failure: "missing-index",
        })
      ).report();
      expect(value.source).toBe("run-record");
      expect(value.liveError).toEqual(expect.stringContaining("no nax item index on this PR"));
      expect(code).toBe(0);
    });
  });
});
