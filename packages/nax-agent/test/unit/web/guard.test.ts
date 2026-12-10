import { describe, expect, test } from "bun:test";
import {
  createWebExposureGuard as createWebExposureGuardFromInternal,
  type WebGuardRow,
} from "@nathapp/nax-agent/internal";
import { createWebExposure, type WebExposure } from "#src/web/exposure";
import { createWebExposureGuard, type WebCallAssessment } from "#src/web/guard";

/**
 * The reason strings are pinned here as literals rather than imported from the guard: each one
 * is the text a person reads on the approval line, so a change to it is a contract change and
 * this file should have to say so.
 */
const GIT_PUSH = "git push after this session read web content";
const FULL_NETWORK = "full network after this session read web content";
const UNSANDBOXED = "running outside the sandbox after this session read web content";
const SANDBOX_OFF = "the sandbox is off and this session read web content";
const UNSEEN_URL = "fetching a URL this session has not seen";

const REPO = "/repo";
const EXPOSED_AT = new Date("2026-11-26T10:00:00.000Z");

/** One assessment the guard judges, in the session's ordinary shape unless the test overrides it. */
function call(over: Partial<WebCallAssessment> & Pick<WebCallAssessment, "tool">): WebCallAssessment {
  return { input: {}, root: REPO, resolvedPaths: [], sandboxed: true, ...over };
}

/** A guard over `exposure`, carrying the two allowlists the guard's network members read. */
function guardOver(exposure: WebExposure) {
  return createWebExposureGuard({
    exposure,
    exposedAllowedDomains: ["https://github.com"],
    configuredAllowedDomains: undefined,
  });
}

/** A guard for a session that has already read the web. */
function exposedGuard() {
  const exposure = createWebExposure();
  exposure.markExposed(EXPOSED_AT);
  return guardOver(exposure);
}

/** A guard for an exposed session that already knows `urls`. */
function guardKnowing(urls: readonly string[]) {
  const exposure = createWebExposure();
  exposure.recordUrls(urls);
  exposure.markExposed(EXPOSED_AT);
  return guardOver(exposure);
}

/** An exposure exposed with `count` one-result searches recorded, so the read count is `count`. */
function exposedWithReads(count: number): WebExposure {
  const exposure = createWebExposure();
  exposure.markExposed(EXPOSED_AT);
  for (let index = 1; index <= count; index += 1) {
    exposure.recordRead("web__search", [{ title: `title ${index}`, url: `https://a.example/${index}` }], EXPOSED_AT);
  }
  return exposure;
}

/** A guard over an exposure exposed with `count` reads, holding whatever grants `grant` applies. */
function guardAfterGrant(
  count: number,
  grant: (exposure: WebExposure) => void,
): ReturnType<typeof createWebExposureGuard> {
  const exposure = exposedWithReads(count);
  grant(exposure);
  return guardOver(exposure);
}

/** The reason `assessment` draws from an exposed session's guard, or undefined for no decision. */
function reasonFor(assessment: WebCallAssessment): string | undefined {
  return exposedGuard().assess(assessment)?.reason;
}

describe("createWebExposureGuard", () => {
  describe("before the session has read the web", () => {
    test("leaves a Bash git push alone", () => {
      expect(
        guardOver(createWebExposure()).assess(call({ tool: "Bash", input: { command: "git push origin main" } })),
      ).toBeUndefined();
    });

    // Every row of the stop table, so "nothing asks before the first web result" is one
    // property of the guard rather than an accident of the shape the first test used.
    test.each([
      { label: "a git push", assessment: call({ tool: "Bash", input: { command: "git push origin main" } }) },
      {
        label: "a full-network Bash call",
        assessment: call({ tool: "Bash", input: { command: "ls", network: "full" } }),
      },
      {
        label: "an unsandboxed Bash call",
        assessment: call({ tool: "Bash", input: { command: "ls", unsandboxed: true } }),
      },
      { label: "an unsandboxed Exec call", assessment: call({ tool: "Exec", input: { argv: ["git", "fetch"] } }) },
      {
        label: "a Bash call with the sandbox off",
        assessment: call({ tool: "Bash", input: { command: "ls" }, sandboxed: false }),
      },
      { label: "an unseen fetch", assessment: call({ tool: "web__fetch", input: { url: "https://a.example/x" } }) },
    ])("leaves $label alone", ({ assessment }) => {
      expect(guardOver(createWebExposure()).assess(assessment)).toBeUndefined();
    });
  });

  describe("once the session has read the web", () => {
    describe("git push", () => {
      const PUSH = call({ tool: "Bash", input: { command: "git push origin main" } });

      test("answers a Bash git push under the web-exposure rule", () => {
        expect(exposedGuard().assess(PUSH)?.rule).toBe("web-exposure");
      });

      test("names the push as a git push after web content", () => {
        expect(reasonFor(PUSH)).toBe(GIT_PUSH);
      });

      test("finds a push behind a cd and a git -C", () => {
        expect(reasonFor(call({ tool: "Bash", input: { command: "cd x && git -C y push" } }))).toBe(GIT_PUSH);
      });

      test("leaves a git status alone", () => {
        expect(reasonFor(call({ tool: "Bash", input: { command: "git status" } }))).toBeUndefined();
      });

      test("leaves a push word in an earlier segment alone", () => {
        expect(reasonFor(call({ tool: "Bash", input: { command: "echo push; git log" } }))).toBeUndefined();
      });
    });

    describe("full network", () => {
      test("names a full-network Bash call", () => {
        expect(reasonFor(call({ tool: "Bash", input: { command: "curl https://a.example", network: "full" } }))).toBe(
          FULL_NETWORK,
        );
      });
    });

    describe("outside the sandbox", () => {
      test("names an unsandboxed Bash call", () => {
        expect(reasonFor(call({ tool: "Bash", input: { command: "ls", unsandboxed: true } }))).toBe(UNSANDBOXED);
      });

      test("names an unsandboxed Exec call", () => {
        expect(reasonFor(call({ tool: "Exec", input: { argv: ["ls"], unsandboxed: true } }))).toBe(UNSANDBOXED);
      });
    });

    describe("sandbox off", () => {
      test("names a Bash call with the sandbox off", () => {
        expect(reasonFor(call({ tool: "Bash", input: { command: "ls" }, sandboxed: false }))).toBe(SANDBOX_OFF);
      });

      test("names an Exec call with the sandbox off", () => {
        expect(reasonFor(call({ tool: "Exec", input: { argv: ["ls"] }, sandboxed: false }))).toBe(SANDBOX_OFF);
      });

      test("leaves a sandboxed Bash call alone", () => {
        expect(reasonFor(call({ tool: "Bash", input: { command: "ls" } }))).toBeUndefined();
      });
    });

    describe("tools with no row", () => {
      test("leaves a Write inside the repository alone", () => {
        const write = call({ tool: "Write", input: { path: "/repo/a.ts" }, resolvedPaths: ["/repo/a.ts"] });
        expect(exposedGuard().assess(write)).toBeUndefined();
      });

      test("leaves a Bash call that is a plain Read equivalent alone", () => {
        expect(reasonFor(call({ tool: "Bash", input: { command: "cat a.ts" } }))).toBeUndefined();
      });

      test("leaves a Read alone", () => {
        expect(
          reasonFor(call({ tool: "Read", input: { path: "/repo/a.ts" }, resolvedPaths: ["/repo/a.ts"] })),
        ).toBeUndefined();
      });
    });

    describe("fetching a URL", () => {
      test("leaves a URL the session has seen alone", () => {
        const guard = guardKnowing(["https://a.example/x"]);
        expect(guard.assess(call({ tool: "web__fetch", input: { url: "https://a.example/x" } }))).toBeUndefined();
      });

      test("leaves a seen URL alone when the call spells it differently", () => {
        const guard = guardKnowing(["https://a.example/x"]);
        expect(guard.assess(call({ tool: "web__fetch", input: { url: "HTTPS://A.example/x#f" } }))).toBeUndefined();
      });

      test("names an unseen URL", () => {
        const guard = guardKnowing(["https://a.example/x"]);
        expect(guard.assess(call({ tool: "web__fetch", input: { url: "https://a.example/?d=secret" } }))?.reason).toBe(
          UNSEEN_URL,
        );
      });
    });
  });

  /**
   * The row a decision names, and the two grants that suppress one. A row is what a
   * host offers its grant options from, so each one is pinned against the shape it
   * describes rather than against the reason text the row happens to share.
   */
  describe("the row a decision names", () => {
    const PUSH = call({ tool: "Bash", input: { command: "git push origin main" } });
    const FULL_NETWORK_CALL = call({ tool: "Bash", input: { command: "curl https://a.example", network: "full" } });
    const UNSANDBOXED_CALL = call({ tool: "Bash", input: { command: "ls", unsandboxed: true } });
    const SANDBOX_OFF_CALL = call({ tool: "Bash", input: { command: "ls" }, sandboxed: false });
    const UNSEEN_URL_CALL = call({ tool: "web__fetch", input: { url: "https://a.example/unseen" } });

    test("AC-1: a Bash git push is row git-push", () => {
      expect(exposedGuard().assess(PUSH)?.row).toBe("git-push");
    });

    test("AC-2: a full-network Bash call is row full-network", () => {
      expect(exposedGuard().assess(FULL_NETWORK_CALL)?.row).toBe("full-network");
    });

    test("AC-3: an unsandboxed Bash call is row unsandboxed", () => {
      expect(exposedGuard().assess(UNSANDBOXED_CALL)?.row).toBe("unsandboxed");
    });

    test("AC-4: a Bash call with the sandbox off is row sandbox-off", () => {
      expect(exposedGuard().assess(SANDBOX_OFF_CALL)?.row).toBe("sandbox-off");
    });

    test("AC-5: an unseen web__fetch is row unseen-url", () => {
      expect(exposedGuard().assess(UNSEEN_URL_CALL)?.row).toBe("unseen-url");
    });

    describe("after an until-next-read grant", () => {
      const trusted = () => guardAfterGrant(1, (exposure) => exposure.grant("until-next-read"));

      test("AC-6: a git push draws no decision", () => {
        expect(trusted().assess(PUSH)).toBeUndefined();
      });

      test("AC-7: a read after the grant puts row git-push back", () => {
        const exposure = exposedWithReads(1);
        exposure.grant("until-next-read");
        exposure.recordRead("web__search", [{ title: "later", url: "https://a.example/later" }], EXPOSED_AT);
        expect(guardOver(exposure).assess(PUSH)?.row).toBe("git-push");
      });
    });

    describe("after a sandbox-escape grant", () => {
      const escaped = () => guardAfterGrant(1, (exposure) => exposure.grant("sandbox-escape"));

      test("AC-8: an unsandboxed Bash call draws no decision", () => {
        expect(escaped().assess(UNSANDBOXED_CALL)).toBeUndefined();
      });

      test("AC-9: a full-network Bash call draws no decision", () => {
        expect(escaped().assess(FULL_NETWORK_CALL)).toBeUndefined();
      });

      test("AC-10: a Bash call with the sandbox off draws no decision", () => {
        expect(escaped().assess(SANDBOX_OFF_CALL)).toBeUndefined();
      });

      // The escape grant answers the sandbox, not the push: precedence inside the
      // stop table keeps the narrower row, so the person is still asked about it.
      test("AC-11: a git push that also sets unsandboxed is still row git-push", () => {
        const pushUnsandboxed = call({ tool: "Bash", input: { command: "git push origin main", unsandboxed: true } });
        expect(escaped().assess(pushUnsandboxed)?.row).toBe("git-push");
      });

      test("AC-12: an unseen web__fetch is still row unseen-url", () => {
        expect(escaped().assess(UNSEEN_URL_CALL)?.row).toBe("unseen-url");
      });
    });

    test("AC-13: a trusted session's unseen web__fetch is still row unseen-url", () => {
      const trusted = guardAfterGrant(1, (exposure) => exposure.grant("until-next-read"));
      expect(trusted.assess(UNSEEN_URL_CALL)?.row).toBe("unseen-url");
    });
  });

  describe("internal entry", () => {
    test("AC-18: WebGuardRow names a row through @nathapp/nax-agent/internal", () => {
      const row: WebGuardRow = "git-push";
      expect(row).toBe("git-push");
    });

    test("leaves a Read alone through @nathapp/nax-agent/internal", () => {
      const guard = createWebExposureGuardFromInternal({
        exposure: createWebExposure(),
        exposedAllowedDomains: [],
        configuredAllowedDomains: undefined,
      });
      expect(guard.assess(call({ tool: "Read", input: { path: "/repo/a.ts" } }))).toBeUndefined();
    });

    test("is the same guard the module exports", () => {
      const exposure = createWebExposure();
      exposure.markExposed(EXPOSED_AT);
      const guard = createWebExposureGuardFromInternal({
        exposure,
        exposedAllowedDomains: [],
        configuredAllowedDomains: undefined,
      });
      expect(guard.assess(call({ tool: "Bash", input: { command: "git push origin main" } }))?.reason).toBe(GIT_PUSH);
    });
  });
});
