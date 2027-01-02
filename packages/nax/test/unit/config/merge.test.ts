/**
 * Unit tests for mergePackageConfig (MW-008, v0.49.0 expansion)
 */

import { describe, expect, test } from "bun:test";
import { assertDefined, makeNaxConfig } from "@test/helpers";
import { DEFAULT_CONFIG } from "@/config/defaults";
import { mergePackageConfig } from "@/config/merge";
import type { NaxConfig } from "@/config/schema";
import type { GateStallPolicy } from "@/utils/gate-stall";

type SemanticConfig = NonNullable<NaxConfig["review"]["semantic"]>;

/**
 * A complete `ReviewConfig` from the schema defaults plus the fields a test
 * actually cares about. Written as a factory because these literals only ever
 * set `enabled` / `checks` / `commands` / `pluginMode`, while `ReviewConfig`
 * also requires `parseRetryMaxAttempts` and `conflictDetection` — fields no
 * merge assertion here reads.
 */
function makeReview(overrides: Partial<NaxConfig["review"]>): NaxConfig["review"] {
  return { ...DEFAULT_CONFIG.review, ...overrides };
}

/**
 * `review.semantic` has no schema `.default()` (the field is `.optional()`), so
 * `DEFAULT_CONFIG.review.semantic` is `undefined` and there is nothing to
 * spread. The required fields are written out to the schema's own declared
 * defaults — see `SemanticReviewConfigSchema` in `src/config/schemas-review.ts`.
 */
function makeSemantic(overrides: Partial<SemanticConfig>): SemanticConfig {
  return {
    model: "balanced",
    diffMode: "ref",
    resetRefOnRerun: false,
    rules: [],
    timeoutMs: 600_000,
    ...overrides,
  };
}

function makeRoot(): NaxConfig {
  return {
    ...DEFAULT_CONFIG,
    quality: {
      ...DEFAULT_CONFIG.quality,
      commands: {
        test: "bun test",
        testScoped: "bun test {{files}}",
        typecheck: "bun run typecheck",
        lint: "bun run lint",
      },
    },
  };
}

const nativeSiblingOverrides: NonNullable<NonNullable<NaxConfig["agent"]>["native"]>[] = [
  { transportRetry: { maxAttempts: 5 } },
  { catalogOverrides: [] },
];

describe("mergePackageConfig", () => {
  test.each(nativeSiblingOverrides)(
    "inherits the root instruction filename when a package changes a native sibling: %j",
    (native) => {
      const root = makeNaxConfig({ agent: { native: { instructionFileName: "TEAM.md" } } });
      const result = mergePackageConfig(root, { agent: { ...root.agent, native } });
      expect(result.agent?.native?.instructionFileName).toBe("TEAM.md");
      expect(result.agent?.native).toMatchObject(native);
      expect(root.agent?.native?.instructionFileName).toBe("TEAM.md");
    },
  );

  test("a package can explicitly replace the instruction filename while retaining sibling native settings", () => {
    const root = makeNaxConfig({ agent: { native: { instructionFileName: "TEAM.md" } } });
    const result = mergePackageConfig(root, {
      agent: { ...root.agent, native: { instructionFileName: "PACKAGE.md" } },
    });
    expect(result.agent?.native?.instructionFileName).toBe("PACKAGE.md");
    expect(result.agent?.native?.transportRetry).toEqual(root.agent?.native?.transportRetry);
    expect(root.agent?.native?.instructionFileName).toBe("TEAM.md");
  });

  test("returns root unchanged when packageOverride has no mergeable fields", () => {
    const root = makeRoot();
    const result = mergePackageConfig(root, {});
    expect(result).toBe(root);
  });

  test("returns root merged when packageOverride.quality has no commands key", () => {
    const root = makeRoot();
    // Raw package overlays reach mergePackageConfig pre-parse (loader.ts), so a
    // quality block whose commands key is absent is a reachable state — model it
    // with an omitted key, not an undefined-typed value.
    const qualityWithoutCommands: Partial<NaxConfig["quality"]> = { ...DEFAULT_CONFIG.quality };
    delete qualityWithoutCommands.commands;
    const result = mergePackageConfig(root, { quality: qualityWithoutCommands } as Partial<NaxConfig>);
    // quality is present → the merge path runs; root's commands survive untouched
    expect(result).not.toBe(root);
    expect(result.quality.commands).toEqual(root.quality.commands);
  });

  test("merges quality.commands when packageOverride provides them", () => {
    const root = makeRoot();
    const result = mergePackageConfig(root, {
      quality: { commands: { test: "npm test" } },
    } as Partial<NaxConfig>);

    expect(result.quality.commands.test).toBe("npm test");
    // Other commands preserved from root
    expect(result.quality.commands.typecheck).toBe("bun run typecheck");
    expect(result.quality.commands.lint).toBe("bun run lint");
    expect(result.quality.commands.testScoped).toBe("bun test {{files}}");
  });

  test("partial override: only specified commands are replaced", () => {
    const root = makeRoot();
    const result = mergePackageConfig(root, {
      quality: {
        commands: {
          test: "npm run test:unit",
          testScoped: "npm test -- {{files}}",
        },
      },
    } as Partial<NaxConfig>);

    expect(result.quality.commands.test).toBe("npm run test:unit");
    expect(result.quality.commands.testScoped).toBe("npm test -- {{files}}");
    expect(result.quality.commands.typecheck).toBe("bun run typecheck");
    expect(result.quality.commands.lint).toBe("bun run lint");
  });

  test("does not mutate root config", () => {
    const root = makeRoot();
    const originalTest = root.quality.commands.test;
    mergePackageConfig(root, {
      quality: { commands: { test: "changed" } },
    } as Partial<NaxConfig>);

    expect(root.quality.commands.test).toBe(originalTest);
  });

  test("routing from packageOverride is merged (whitelisted in #291)", () => {
    const root = makeRoot();
    const result = mergePackageConfig(root, {
      quality: { commands: { test: "npm test" } },
      routing: { router: { mode: "shadow" as const, precedence: "router" as const, timeoutMs: 5_000 } },
    } as Partial<NaxConfig>);

    // routing is now merged
    expect(result.routing?.router?.mode).toBe("shadow");
    // quality.commands also merged
    expect(result.quality.commands.test).toBe("npm test");
  });

  test("returns new object (not same reference)", () => {
    const root = makeRoot();
    const result = mergePackageConfig(root, {
      quality: { commands: { test: "npm test" } },
    } as Partial<NaxConfig>);

    expect(result).not.toBe(root);
    expect(result.quality).not.toBe(root.quality);
    expect(result.quality.commands).not.toBe(root.quality.commands);
  });

  // --- PKG-001: new fields ---

  describe("execution.smartTestRunner override", () => {
    test("overrides when set in package config; preserves from root when not overridden", () => {
      const result1 = mergePackageConfig(makeRoot(), {
        execution: { smartTestRunner: false } as Partial<NaxConfig["execution"]>,
      } as Partial<NaxConfig>);
      expect(result1.execution.smartTestRunner).toBe(false);

      const rootWithSmart: NaxConfig = {
        ...makeRoot(),
        execution: {
          ...DEFAULT_CONFIG.execution,
          smartTestRunner: {
            enabled: true,
            testFilePatterns: ["test/**/*.test.ts"],
            fallback: "import-grep",
            maxScanFiles: 200,
          },
        },
      };
      const result2 = mergePackageConfig(rootWithSmart, {
        quality: { commands: { test: "changed" } },
      } as Partial<NaxConfig>);
      expect(result2.execution.smartTestRunner).toEqual(rootWithSmart.execution.smartTestRunner);
    });
  });

  describe("execution.regressionGate deep merge", () => {
    test("overrides regressionGate.timeoutSeconds per package and preserves the other live fields", () => {
      const root: NaxConfig = {
        ...makeRoot(),
        execution: {
          ...DEFAULT_CONFIG.execution,
          regressionGate: { enabled: true, timeoutSeconds: 120, acceptOnTimeout: true },
        },
      };
      const result = mergePackageConfig(root, {
        execution: { regressionGate: { timeoutSeconds: 600 } } as Partial<NaxConfig["execution"]>,
      } as Partial<NaxConfig>);

      expect(result.execution.regressionGate.timeoutSeconds).toBe(600);
      expect(result.execution.regressionGate.enabled).toBe(true);
      expect(result.execution.regressionGate.acceptOnTimeout).toBe(true);
    });
  });

  describe("review field overrides", () => {
    test("overrides review.enabled/checks independently; deep merges commands; overrides pluginMode", () => {
      const base: NaxConfig = {
        ...makeRoot(),
        review: makeReview({
          enabled: true,
          checks: ["typecheck", "lint"],
          commands: { typecheck: "bun typecheck", lint: "bun lint" },
          pluginMode: "observational",
        }),
      };
      const r1 = mergePackageConfig(base, {
        review: { enabled: false } as Partial<NaxConfig["review"]>,
      } as Partial<NaxConfig>);
      expect(r1.review.enabled).toBe(false);
      expect(r1.review.checks).toEqual(["typecheck", "lint"]);
      const r2 = mergePackageConfig(base, {
        review: { commands: { lint: "eslint ." } } as Partial<NaxConfig["review"]>,
      } as Partial<NaxConfig>);
      expect(r2.review.commands.lint).toBe("eslint .");
      expect(r2.review.commands.typecheck).toBe("bun typecheck");
      const r3 = mergePackageConfig(base, {
        review: { pluginMode: "gating" } as Partial<NaxConfig["review"]>,
      } as Partial<NaxConfig>);
      expect(r3.review.pluginMode).toBe("gating");
    });

    test("deep merges review.semantic: rules override and model override both preserve other field", () => {
      const makeSemanticRoot = (semantic: SemanticConfig): NaxConfig => ({
        ...makeRoot(),
        review: makeReview({ enabled: true, checks: ["semantic"], commands: {}, semantic }),
      });

      const rulesResult = mergePackageConfig(makeSemanticRoot(makeSemantic({ rules: ["rule1"] })), {
        review: { semantic: { rules: ["rule1", "rule2"] } } as Partial<NaxConfig["review"]>,
      } as Partial<NaxConfig>);
      expect(rulesResult.review.semantic?.model).toBe("balanced");
      expect(rulesResult.review.semantic?.rules).toEqual(["rule1", "rule2"]);

      const tierResult = mergePackageConfig(makeSemanticRoot(makeSemantic({ rules: [] })), {
        review: { semantic: { model: "powerful" } } as Partial<NaxConfig["review"]>,
      } as Partial<NaxConfig>);
      expect(tierResult.review.semantic?.model).toBe("powerful");
      expect(tierResult.review.semantic?.rules).toEqual([]);
    });

    describe("PKG-006: quality.commands bridged to review.commands", () => {
      test.each([
        ["lint", "lint", "bun run lint", { lint: "bunx turbo lint" } as NaxConfig["review"]["commands"]],
        [
          "typecheck",
          "typecheck",
          "bun run type-check",
          { typecheck: "bunx turbo type-check" } as NaxConfig["review"]["commands"],
        ],
        [
          "lintScoped",
          "lintScoped",
          "biome check {{files}}",
          { lint: "bunx turbo lint", lintScoped: "eslint {{files}}" } as NaxConfig["review"]["commands"],
        ],
      ] as const)("quality.commands.%s bridges to review.commands.%s", (_label, key, newCmd, rootReviewCmds) => {
        const root: NaxConfig = {
          ...makeRoot(),
          review: makeReview({ enabled: true, checks: ["lint"], commands: rootReviewCmds }),
        };
        const result = mergePackageConfig(root, {
          quality: { commands: { [key]: newCmd } },
        } as Partial<NaxConfig>);
        expect(result.review.commands[key]).toBe(newCmd);
      });

      test("explicit review.commands takes precedence over bridged quality.commands", () => {
        const root: NaxConfig = {
          ...makeRoot(),
          review: makeReview({ enabled: true, checks: ["lint"], commands: { lint: "bunx turbo lint" } }),
        };
        const result = mergePackageConfig(root, {
          quality: { commands: { lint: "bun run lint" } },
          review: { commands: { lint: "eslint --fix ." } } as Partial<NaxConfig["review"]>,
        } as Partial<NaxConfig>);

        // review.commands wins over quality.commands bridge
        expect(result.review.commands.lint).toBe("eslint --fix .");
      });

      test("all three checks bridge together when quality.commands provides all", () => {
        const root: NaxConfig = {
          ...makeRoot(),
          review: makeReview({
            enabled: true,
            checks: ["typecheck", "lint", "test"],
            commands: { typecheck: "bunx turbo type-check", lint: "bunx turbo lint", test: "bunx turbo test" },
          }),
        };
        const result = mergePackageConfig(root, {
          quality: { commands: { typecheck: "bun run type-check", lint: "bun run lint", test: "bun run test" } },
        } as Partial<NaxConfig>);

        expect(result.review.commands.typecheck).toBe("bun run type-check");
        expect(result.review.commands.lint).toBe("bun run lint");
        expect(result.review.commands.test).toBe("bun run test");
      });

      test("bridge does not affect unset quality.commands keys", () => {
        const root: NaxConfig = {
          ...makeRoot(),
          review: makeReview({
            enabled: true,
            checks: ["typecheck", "lint"],
            commands: { typecheck: "bunx turbo type-check", lint: "bunx turbo lint" },
          }),
        };
        // Only lint is set in quality.commands — typecheck should stay as root value
        const result = mergePackageConfig(root, {
          quality: { commands: { lint: "bun run lint" } },
        } as Partial<NaxConfig>);

        expect(result.review.commands.lint).toBe("bun run lint"); // bridged
        expect(result.review.commands.typecheck).toBe("bunx turbo type-check"); // untouched
      });

      test("quality.commands.build bridges to review.commands.build (BUILD-001)", () => {
        const root: NaxConfig = {
          ...makeRoot(),
          review: makeReview({ enabled: true, checks: ["build"], commands: {} }),
        };
        const result = mergePackageConfig(root, {
          quality: { commands: { build: "bun run build" } },
        } as Partial<NaxConfig>);

        expect(result.review.commands.build).toBe("bun run build");
        expect(result.quality.commands.build).toBe("bun run build");
      });
    });
  });

  describe("context.testCoverage deep merge", () => {
    test("deep merges per package; preserves when not overridden", () => {
      const tcConfig = {
        enabled: true,
        detail: "names-and-counts" as const,
        maxTokens: 500,
        testPattern: "**/*.test.ts",
        scopeToStory: true,
      };
      const rootWithTc: NaxConfig = { ...makeRoot(), context: { ...DEFAULT_CONFIG.context, testCoverage: tcConfig } };

      const merged = mergePackageConfig(rootWithTc, {
        context: { testCoverage: { enabled: false } } as Partial<NaxConfig["context"]>,
      } as Partial<NaxConfig>);
      expect(merged.context.testCoverage.enabled).toBe(false);
      expect(merged.context.testCoverage.testPattern).toBe("**/*.test.ts");
      expect(merged.context.testCoverage.scopeToStory).toBe(true);

      const preserved = mergePackageConfig(rootWithTc, {
        quality: { commands: { test: "jest" } },
      } as Partial<NaxConfig>);
      expect(preserved.context.testCoverage).toEqual(rootWithTc.context.testCoverage);
    });
  });

  describe("immutability guarantees", () => {
    test.each([
      [
        "root.execution",
        (r: NaxConfig) => r.execution.sessionTimeoutSeconds,
        (_r: NaxConfig) => makeNaxConfig({ execution: { sessionTimeoutSeconds: 999 } }),
      ],
      [
        "root.review",
        (r: NaxConfig) => r.review.enabled,
        (r: NaxConfig) => makeNaxConfig({ review: { enabled: !r.review.enabled } }),
      ],
    ])("does not mutate %s", (_label, getOrig, makeOverride) => {
      const root = makeRoot();
      const orig = getOrig(root);
      mergePackageConfig(root, makeOverride(root));
      expect(getOrig(root)).toBe(orig);
    });
  });
});

// ── US-001: project field merge ───────────────────────────────────────────────

describe("mergePackageConfig — project field (US-001)", () => {
  /** Root config with a project profile pre-set */
  function makeRootWithProject(): NaxConfig {
    return {
      ...makeRoot(),
      project: { language: "typescript", type: "library" },
    };
  }

  // AC-5: merging project fields from package override
  test("AC-5: merges project fields while preserving others", () => {
    const resultType = mergePackageConfig(makeRootWithProject(), { project: { type: "api" } } as Partial<NaxConfig>);
    expect(resultType.project?.type).toBe("api");
    expect(resultType.project?.language).toBe("typescript");

    const resultFramework = mergePackageConfig(makeRootWithProject(), {
      project: { testFramework: "vitest" },
    } as Partial<NaxConfig>);
    expect(resultFramework.project?.testFramework).toBe("vitest");
    expect(resultFramework.project?.language).toBe("typescript");
    expect(resultFramework.project?.type).toBe("library");
  });

  // AC-6: no project in packageOverride → root.project unchanged; immutability
  test("AC-6: returns unchanged root.project when no override; undefined when neither; does not mutate", () => {
    const rootWithProject = makeRootWithProject();
    const result = mergePackageConfig(rootWithProject, {
      quality: { scopeTestThreshold: 99 } as Partial<NaxConfig["quality"]>,
    } as Partial<NaxConfig>);
    expect(result.project).toEqual(rootWithProject.project);

    const rootNoProject = makeRoot();
    const resultNoProject = mergePackageConfig(rootNoProject, {
      quality: { scopeTestThreshold: 99 } as Partial<NaxConfig["quality"]>,
    } as Partial<NaxConfig>);
    expect(resultNoProject.project).toBeUndefined();

    const rootMut = makeRootWithProject();
    const origLang = rootMut.project?.language;
    mergePackageConfig(rootMut, { project: { language: "go" } } as Partial<NaxConfig>);
    expect(rootMut.project?.language).toBe(origLang);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AC-59: per-package context.v2.stages budget overrides
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `mergePackageConfig`'s `packageOverride` param is a shallow `Partial<NaxConfig>` —
 * a present `context` key must be a COMPLETE `ContextConfig`, not a deep partial.
 * These tests only care about `context.v2.stages`, so build a full `ContextConfig`
 * by spreading it (and `v2`) off a real `NaxConfig` rather than writing the whole
 * shape out or asserting past the gap.
 */
function makeContextOverride(base: NaxConfig, stages: NaxConfig["context"]["v2"]["stages"]): NaxConfig["context"] {
  return { ...base.context, v2: { ...base.context.v2, stages } };
}

describe("mergePackageConfig — AC-59 context.v2.stages budget overrides", () => {
  test("root context.v2.stages preserved when no override; package override sets a stage budget; does not mutate", () => {
    const root = makeRoot();
    expect(
      mergePackageConfig(root, { quality: { ...root.quality, scopeTestThreshold: 99 } }).context.v2.stages,
    ).toEqual({});
    const result = mergePackageConfig(root, {
      context: makeContextOverride(root, { execution: { budgetTokens: 15_000 } }),
    });
    expect(result.context.v2.stages.execution?.budgetTokens).toBe(15_000);

    const origStages = root.context.v2.stages;
    mergePackageConfig(root, {
      context: makeContextOverride(root, { execution: { budgetTokens: 15_000 } }),
    });
    expect(root.context.v2.stages).toBe(origStages);
  });

  test("package override does not clobber other stages; override wins for same stage", () => {
    const rootBase = {
      ...makeRoot(),
      context: { ...makeRoot().context, v2: { ...makeRoot().context.v2, stages: { verify: { budgetTokens: 4_000 } } } },
    };
    const noClobber = mergePackageConfig(rootBase, {
      context: makeContextOverride(rootBase, { execution: { budgetTokens: 15_000 } }),
    });
    expect(noClobber.context.v2.stages.execution?.budgetTokens).toBe(15_000);
    expect(noClobber.context.v2.stages.verify?.budgetTokens).toBe(4_000);

    const rootWithExec = {
      ...makeRoot(),
      context: {
        ...makeRoot().context,
        v2: { ...makeRoot().context.v2, stages: { execution: { budgetTokens: 8_000 } } },
      },
    };
    const overrideWins = mergePackageConfig(rootWithExec, {
      context: makeContextOverride(rootWithExec, { execution: { budgetTokens: 20_000 } }),
    });
    expect(overrideWins.context.v2.stages.execution?.budgetTokens).toBe(20_000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// US-002: quality.stallDetection field-wise package merge
// ─────────────────────────────────────────────────────────────────────────────

describe("mergePackageConfig — quality.stallDetection (US-002)", () => {
  /**
   * A root whose stall policy differs from the schema default on BOTH fields, so
   * a merge that fell back to the default instead of to root is visible.
   */
  function makeRootWithStallPolicy(): NaxConfig {
    return makeNaxConfig({
      quality: { stallDetection: { repeatedLineThreshold: 50, silenceTimeoutSeconds: 30 } },
    });
  }

  /**
   * A package overlay reaches `mergePackageConfig` BEFORE validation, so its
   * stall block may legitimately name one field and leave the sibling unset — a
   * shape `GateStallPolicy` (both fields required) cannot express. Build the
   * block from a real config and delete the unnamed keys: casting a partial into
   * the field's type would silence the type error instead (see the test cast
   * ratchet in `.nax/rules/test-ratchets.md`).
   */
  function makeStallOverlay(named: Partial<GateStallPolicy>): Partial<NaxConfig> {
    const overlay = makeNaxConfig({ quality: { stallDetection: named } });
    const stall = overlay.quality.stallDetection;
    assertDefined(stall, "overlay quality.stallDetection");
    for (const key of Object.keys(stall)) {
      if (!Object.hasOwn(named, key)) Reflect.deleteProperty(stall, key);
    }
    return { quality: overlay.quality };
  }

  test("AC-10: retains an unset root-policy sibling when a package overrides one stallDetection field", () => {
    const root = makeRootWithStallPolicy();
    const result = mergePackageConfig(root, makeStallOverlay({ repeatedLineThreshold: 5 }));

    expect(result.quality.stallDetection?.repeatedLineThreshold).toBe(5);
    expect(result.quality.stallDetection?.silenceTimeoutSeconds).toBe(30);
    expect(root.quality.stallDetection).toEqual({ repeatedLineThreshold: 50, silenceTimeoutSeconds: 30 });
  });

  test("AC-11: honors an explicit package zero over a non-zero root value", () => {
    const root = makeRootWithStallPolicy();
    const result = mergePackageConfig(root, makeStallOverlay({ silenceTimeoutSeconds: 0 }));

    expect(result.quality.stallDetection?.silenceTimeoutSeconds).toBe(0);
    expect(result.quality.stallDetection?.repeatedLineThreshold).toBe(50);
  });

  test("a package block that omits stallDetection keeps the whole root policy", () => {
    const root = makeRootWithStallPolicy();
    const overlay = makeNaxConfig();
    Reflect.deleteProperty(overlay.quality, "stallDetection");
    const result = mergePackageConfig(root, { quality: overlay.quality });

    expect(result.quality.stallDetection).toEqual({ repeatedLineThreshold: 50, silenceTimeoutSeconds: 30 });
  });
});
