import { describe, expect, test } from "bun:test";
import {
  COVERAGE_RECORD_KEY,
  type CoverageRecord,
  parseCoverageRecord,
  recordsCodeReview,
  renderCoverageRecord,
} from "@/bot/coverage-record";
import type { PostReviewInput } from "@/bot/post";
import type { BotReviewScope } from "@/bot/review-rulings";
import { NAX_WORKFLOW_PR_MARKER, withNaxBotMarker } from "@/forge";

/** A reviewed head, as the forge reports it. */
const HEAD = "3f786850e387550fdab836ed7e6dc881de23001b";
const OTHER = "0123456789abcdef0123456789abcdef01234567";

/** The payload line `renderCoverageRecord` writes, from a chosen base64 payload. */
function payloadBody(headSha: string, declared: number, base64: string): string {
  return `Review coverage at ${headSha}: ${declared} required file(s) not read\n<!-- nax-bot:coverage v1 ${base64} -->`;
}

/** A payload as the encoder writes it: canonical padded base64 of its JSON. */
function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

/** The payload-form body for one record, the control each corrupt payload is measured against. */
function payloadBodyFor(headSha: string, uncovered: readonly string[]): string {
  return payloadBody(headSha, uncovered.length, b64({ headSha, uncovered }));
}

/**
 * The same bytes in a base64 string that is not the canonical form: one padding bit is set, so the
 * decoder reads the record back but the encoder never writes that payload.
 */
function nonCanonicalPadding(base64: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const at = base64.length - 3;
  const skewed = alphabet.charAt((alphabet.indexOf(base64.charAt(at)) + 1) % alphabet.length);
  return `${base64.slice(0, at)}${skewed}==`;
}

describe("renderCoverageRecord", () => {
  test("AC-1 starts with the head and the uncovered count", () => {
    const body = renderCoverageRecord({ headSha: HEAD, uncovered: ["a.ts"] });
    expect(body.startsWith(`Review coverage at ${HEAD}: 1 required file(s) not read`)).toBe(true);
  });

  test("US-005 AC-2 writes the heading and one canonical payload line", () => {
    const body = renderCoverageRecord({ headSha: HEAD, uncovered: ["src/a.ts"] });
    const [heading, payloadLine, ...rest] = body.split("\n");
    expect(rest).toEqual([]);
    expect(heading).toBe(`Review coverage at ${HEAD}: 1 required file(s) not read`);
    expect(payloadLine).toMatch(/^<!-- nax-bot:coverage v1 [A-Za-z0-9+/]+={0,2} -->$/);
    const payload = /^<!-- nax-bot:coverage v1 (.*) -->$/.exec(payloadLine ?? "")?.[1] ?? "";
    expect(JSON.parse(Buffer.from(payload, "base64").toString("utf8"))).toEqual({
      headSha: HEAD,
      uncovered: ["src/a.ts"],
    });
  });

  test("US-005 AC-8 carries a payload line for a review that read everything", () => {
    const [heading, payloadLine, ...rest] = renderCoverageRecord({ headSha: HEAD, uncovered: [] }).split("\n");
    expect(rest).toEqual([]);
    expect(heading).toBe(`Review coverage at ${HEAD}: 0 required file(s) not read`);
    expect(payloadLine).toMatch(/^<!-- nax-bot:coverage v1 [A-Za-z0-9+/]+={0,2} -->$/);
  });
});

describe("parseCoverageRecord payload form (US-005)", () => {
  test("AC-1 round-trips a filename with a backtick and one with a newline", () => {
    const record: CoverageRecord = { headSha: HEAD, uncovered: ["a`b.ts", "x\ny.ts"] };
    expect(parseCoverageRecord(renderCoverageRecord(record))).toEqual(record);
  });

  test("AC-8 round-trips a record with no uncovered files", () => {
    const record: CoverageRecord = { headSha: HEAD, uncovered: [] };
    expect(parseCoverageRecord(renderCoverageRecord(record))).toEqual(record);
  });

  test("AC-4 returns null when the payload base64 is not canonical", () => {
    const canonical = b64({ headSha: HEAD, uncovered: ["src/a.ts"] });
    const unpadded = canonical.replace(/=+$/, "");
    expect(unpadded).not.toBe(canonical);
    // The same record in canonical form reads, so the padding is what the parse rejected.
    expect(parseCoverageRecord(payloadBody(HEAD, 1, canonical))).toEqual({ headSha: HEAD, uncovered: ["src/a.ts"] });
    expect(parseCoverageRecord(payloadBody(HEAD, 1, unpadded))).toBeNull();
  });

  test("returns null when the payload carries non-zero padding bits", () => {
    const canonical = b64({ headSha: HEAD, uncovered: ["src/a.ts"] });
    const skewed = nonCanonicalPadding(canonical);
    expect(skewed).not.toBe(canonical);
    expect(parseCoverageRecord(payloadBody(HEAD, 1, canonical))).toEqual({ headSha: HEAD, uncovered: ["src/a.ts"] });
    expect(parseCoverageRecord(payloadBody(HEAD, 1, skewed))).toBeNull();
  });

  test("AC-5 returns null when the payload lists more files than the heading declares", () => {
    expect(parseCoverageRecord(payloadBodyFor(HEAD, ["src/a.ts"]))).toEqual({
      headSha: HEAD,
      uncovered: ["src/a.ts"],
    });
    const payload = b64({ headSha: HEAD, uncovered: ["src/a.ts", "src/b.ts"] });
    expect(parseCoverageRecord(payloadBody(HEAD, 1, payload))).toBeNull();
  });

  test("AC-6 returns null when the payload's head differs from the heading's", () => {
    expect(parseCoverageRecord(payloadBodyFor(HEAD, ["src/a.ts"]))).toEqual({
      headSha: HEAD,
      uncovered: ["src/a.ts"],
    });
    const payload = b64({ headSha: OTHER, uncovered: ["src/a.ts"] });
    expect(parseCoverageRecord(payloadBody(HEAD, 1, payload))).toBeNull();
  });

  test("AC-7 returns null when an uncovered entry is not a string", () => {
    expect(parseCoverageRecord(payloadBodyFor(HEAD, ["src/a.ts"]))).toEqual({
      headSha: HEAD,
      uncovered: ["src/a.ts"],
    });
    const payload = b64({ headSha: HEAD, uncovered: [7] });
    expect(parseCoverageRecord(payloadBody(HEAD, 1, payload))).toBeNull();
  });

  test("AC-9 returns null when the payload line is followed by a legacy file line", () => {
    const record = renderCoverageRecord({ headSha: HEAD, uncovered: ["src/a.ts"] });
    expect(parseCoverageRecord(record)).toEqual({ headSha: HEAD, uncovered: ["src/a.ts"] });
    expect(parseCoverageRecord(`${record}\n- \`src/a.ts\``)).toBeNull();
  });

  test("returns null when the payload is not a record object", () => {
    expect(parseCoverageRecord(payloadBody(HEAD, 1, b64("not an object")))).toBeNull();
    expect(parseCoverageRecord(payloadBody(HEAD, 1, b64({ headSha: HEAD, uncovered: "src/a.ts" })))).toBeNull();
  });
});

describe("parseCoverageRecord legacy list form (US-005)", () => {
  test("AC-3 reads a legacy body written by an earlier version", () => {
    const body = `Review coverage at ${HEAD}: 1 required file(s) not read\n- \`src/a.ts\``;
    expect(parseCoverageRecord(body)).toEqual({ headSha: HEAD, uncovered: ["src/a.ts"] });
  });

  test("AC-10 reads a legacy heading-only body declaring no files", () => {
    const body = `Review coverage at ${HEAD}: 0 required file(s) not read`;
    expect(parseCoverageRecord(body)).toEqual({ headSha: HEAD, uncovered: [] });
  });
});

describe("parseCoverageRecord", () => {
  test("AC-2 round-trips a record with two uncovered files", () => {
    const record: CoverageRecord = { headSha: HEAD, uncovered: ["a.ts", "b.ts"] };
    expect(parseCoverageRecord(renderCoverageRecord(record))).toEqual(record);
  });

  test("AC-3 reads a record wrapped in the bot marker", () => {
    const record: CoverageRecord = { headSha: HEAD, uncovered: ["a.ts", "b.ts"] };
    const wrapped = withNaxBotMarker(renderCoverageRecord(record), COVERAGE_RECORD_KEY);
    expect(parseCoverageRecord(wrapped)).toEqual(record);
  });

  test("AC-4 round-trips an empty record", () => {
    const record: CoverageRecord = { headSha: HEAD, uncovered: [] };
    expect(parseCoverageRecord(renderCoverageRecord(record))).toEqual(record);
  });

  test("AC-5 returns null for text that is not a record", () => {
    expect(parseCoverageRecord("hello")).toBeNull();
  });

  test("returns null when the heading names fewer files than are listed", () => {
    expect(
      parseCoverageRecord(`Review coverage at ${HEAD}: 1 required file(s) not read\n- \`a.ts\`\n- \`b.ts\``),
    ).toBeNull();
  });

  test("returns null when the heading does not carry a full sha", () => {
    expect(parseCoverageRecord("Review coverage at abc1234: 1 required file(s) not read\n- `a.ts`")).toBeNull();
  });

  test("returns null when a zero-count record is followed by other text", () => {
    expect(parseCoverageRecord(`Review coverage at ${HEAD}: 0 required file(s) not read\njunk`)).toBeNull();
  });

  test("returns null when a counted record is followed by other text", () => {
    expect(parseCoverageRecord(`Review coverage at ${HEAD}: 1 required file(s) not read\n- \`a.ts\`\njunk`)).toBeNull();
  });

  test("returns null when a list is interrupted and resumed", () => {
    expect(
      parseCoverageRecord(`Review coverage at ${HEAD}: 2 required file(s) not read\n- \`a.ts\`\njunk\n- \`b.ts\``),
    ).toBeNull();
  });

  test("reads the record a later review appended after other text", () => {
    const body = withNaxBotMarker(
      `Review coverage at ${OTHER}: 1 required file(s) not read\n- \`c.ts\``,
      COVERAGE_RECORD_KEY,
    );
    expect(parseCoverageRecord(body)).toEqual({ headSha: OTHER, uncovered: ["c.ts"] });
  });

  test("reads a body that carries a Windows line ending", () => {
    expect(
      parseCoverageRecord(renderCoverageRecord({ headSha: HEAD, uncovered: ["a.ts"] }).replace(/\n/g, "\r\n")),
    ).toEqual({ headSha: HEAD, uncovered: ["a.ts"] });
  });
});

describe("COVERAGE_RECORD_KEY", () => {
  test("AC-6 names the marker key the record is posted under", () => {
    expect(COVERAGE_RECORD_KEY).toBe("w-coverage");
  });
});

describe("recordsCodeReview", () => {
  /** A trusted review of a workflow PR; only the fields this predicate reads are given real values. */
  function review(scope: BotReviewScope | undefined): PostReviewInput {
    return {
      scope,
      staticMode: false,
      ref: { forge: "github", host: "github.test", repo: "o/r", number: 7 },
      info: {
        number: 7,
        title: "PR",
        body: NAX_WORKFLOW_PR_MARKER,
        url: "url",
        state: "open",
        draft: true,
        author: { login: "writer" },
        baseRef: "main",
        headRef: "topic",
        headSha: HEAD,
        crossRepo: false,
      },
      verdict: {
        intent: "pass",
        quality: "approved",
        findings: [],
        threads: [],
        comments: [],
        cannotVerify: [],
        inspectedFiles: [],
      },
      threads: [],
      comments: [],
      own: [],
      sensitive: [],
      stateDir: "/state",
      deps: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }), readText: async () => null },
      cwd: "/state",
    };
  }

  test("AC-6 US-004: a rebased review of a trusted workflow PR counts as a code review", () => {
    expect(recordsCodeReview(review("rebased"))).toBe(true);
  });

  test("a conversation-only review records no coverage", () => {
    expect(recordsCodeReview(review("conversation-only"))).toBe(false);
  });

  test("a static (untrusted) review records no coverage, whatever its scope", () => {
    expect(recordsCodeReview({ ...review("rebased"), staticMode: true })).toBe(false);
  });

  test("a PR without the workflow marker records no coverage", () => {
    const input = review("rebased");
    expect(recordsCodeReview({ ...input, info: { ...input.info, body: "plain" } })).toBe(false);
  });
});
