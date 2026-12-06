/**
 * Configuration Field Descriptions Tests
 *
 * Verifies that config-descriptions.ts descriptions accurately reflect
 * the per-agent model map shape introduced in US-001-4.
 */

import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import { FIELD_DESCRIPTIONS } from "@/cli";
import { ExecutionConfigSchema, RoutingConfigSchema } from "@/config";

describe("FIELD_DESCRIPTIONS sandbox network", () => {
  test("documents the allow-list loopback default and explicit opt-out", () => {
    expect(FIELD_DESCRIPTIONS["execution.sandbox.network.allowLocalBinding"]).toBe(
      "Allow sandboxed commands to reach loopback ports. Defaults on when allowedDomains is set; set false to keep loopback closed",
    );
  });
});

/** Unwraps optional/default/prefault/effects wrappers down to the inner schema. */
function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  const inner = (schema as { _def?: { innerType?: z.ZodTypeAny; schema?: z.ZodTypeAny } })._def;
  if (inner?.innerType !== undefined) return unwrap(inner.innerType);
  if (inner?.schema !== undefined) return unwrap(inner.schema);
  return schema;
}

function keyPaths(prefix: string, schema: z.ZodTypeAny): string[] {
  const s = unwrap(schema);
  const shape = (s as { shape?: Record<string, z.ZodTypeAny> }).shape;
  if (shape === undefined) return [prefix];
  return [prefix, ...Object.entries(shape).flatMap(([k, v]) => keyPaths(`${prefix}.${k}`, v))];
}

describe("FIELD_DESCRIPTIONS commandSafety shadow.model", () => {
  test("AC-9 describes the model key", () => {
    const description = FIELD_DESCRIPTIONS["execution.commandSafety.shadow.model"];
    expect(typeof description).toBe("string");
    expect(description.length).toBeGreaterThan(0);
  });
});

describe("FIELD_DESCRIPTIONS routing coherence with RoutingConfigSchema", () => {
  test("documents no routing key the schema does not define", () => {
    const schemaKeys = Object.keys(RoutingConfigSchema.shape);
    const documented = [
      ...new Set(
        Object.keys(FIELD_DESCRIPTIONS)
          .filter((k) => k.startsWith("routing."))
          .map((k) => k.slice("routing.".length).split(".")[0]),
      ),
    ];

    expect(documented.filter((k) => !schemaKeys.includes(k))).toEqual([]);
  });

  test("routing.strategy description names only the strategies the schema accepts", () => {
    const description = FIELD_DESCRIPTIONS["routing.strategy"];

    for (const removed of ["manual", "adaptive", "custom"]) {
      expect(description).not.toContain(removed);
    }
  });
});

describe("FIELD_DESCRIPTIONS.models (US-001-4)", () => {
  test("models description exists", () => {
    expect(FIELD_DESCRIPTIONS.models).toBeDefined();
  });

  test("models description mentions per-agent map shape", () => {
    expect(FIELD_DESCRIPTIONS.models.toLowerCase()).toContain("per-agent");
  });

  test("models description does not reference deprecated flat tier structure", () => {
    // Should not say "fast/balanced/powerful" as top-level keys
    const desc = FIELD_DESCRIPTIONS.models;
    expect(desc).not.toMatch(/^.*fast.*balanced.*powerful$/i);
  });
});

describe("FIELD_DESCRIPTIONS.precheck.storySizeGate action and maxReplanAttempts (US-001)", () => {
  test("precheck.storySizeGate.action description exists", () => {
    expect(FIELD_DESCRIPTIONS["precheck.storySizeGate.action"]).toBeDefined();
  });

  test("precheck.storySizeGate.action description is a non-empty string", () => {
    expect(typeof FIELD_DESCRIPTIONS["precheck.storySizeGate.action"]).toBe("string");
    expect(FIELD_DESCRIPTIONS["precheck.storySizeGate.action"].length).toBeGreaterThan(0);
  });

  test("precheck.storySizeGate.maxReplanAttempts description exists", () => {
    expect(FIELD_DESCRIPTIONS["precheck.storySizeGate.maxReplanAttempts"]).toBeDefined();
  });

  test("precheck.storySizeGate.maxReplanAttempts description is a non-empty string", () => {
    expect(typeof FIELD_DESCRIPTIONS["precheck.storySizeGate.maxReplanAttempts"]).toBe("string");
    expect(FIELD_DESCRIPTIONS["precheck.storySizeGate.maxReplanAttempts"].length).toBeGreaterThan(0);
  });
});

describe("FIELD_DESCRIPTIONS agent.usageAudit (#2045)", () => {
  const KEYS = ["agent.usageAudit", "agent.usageAudit.enabled", "agent.usageAudit.dir"];

  test.each(KEYS)("%s has a non-empty description", (key) => {
    expect(typeof FIELD_DESCRIPTIONS[key]).toBe("string");
    expect(FIELD_DESCRIPTIONS[key].length).toBeGreaterThan(0);
  });

  test("enabled description records the opt-in default", () => {
    expect(FIELD_DESCRIPTIONS["agent.usageAudit.enabled"]).toContain("false");
  });
});

describe("FIELD_DESCRIPTIONS agent.modelAliases", () => {
  test("has a non-empty description", () => {
    expect(typeof FIELD_DESCRIPTIONS["agent.modelAliases"]).toBe("string");
    expect(FIELD_DESCRIPTIONS["agent.modelAliases"].trim().length).toBeGreaterThan(0);
  });

  // US-001 (chat-acp-subagents): the alias map also takes ACP targets, so the
  // description has to name that shape or the key reads as provider/model only.
  test("AC-7: names the acp: shape", () => {
    expect(FIELD_DESCRIPTIONS["agent.modelAliases"]).toContain("acp:");
  });

  test("AC-15: names the @name reference form", () => {
    expect(FIELD_DESCRIPTIONS["agent.modelAliases"]).toContain("@name");
  });
});

// US-002 (chat-acp-subagents): the optional subagent profile override and its
// value need their own rows, or `nax config` shows the key undocumented.
describe("FIELD_DESCRIPTIONS agent.acpSubagents (US-002)", () => {
  const KEYS = ["agent.acpSubagents", "agent.acpSubagents.profile"];

  test.each(KEYS)("%s has a non-empty description", (key) => {
    expect(typeof FIELD_DESCRIPTIONS[key]).toBe("string");
    expect(FIELD_DESCRIPTIONS[key].trim().length).toBeGreaterThan(0);
  });

  test("AC-5: agent.acpSubagents.profile is a non-empty string", () => {
    const description = FIELD_DESCRIPTIONS["agent.acpSubagents.profile"];
    expect(description.length).toBeGreaterThan(0);
  });

  test("agent.acpSubagents.profile names the profile values the schema accepts", () => {
    const description = FIELD_DESCRIPTIONS["agent.acpSubagents.profile"];
    for (const profile of ["review", "read", "ask", "full"]) {
      expect(description).toContain(profile);
    }
  });
});

describe("FIELD_DESCRIPTIONS agent.transcriptAudit (#2453)", () => {
  const KEYS = [
    "agent.transcriptAudit",
    "agent.transcriptAudit.enabled",
    "agent.transcriptAudit.dir",
    "agent.transcriptAudit.maxRetained",
  ];

  test.each(KEYS)("%s has a non-empty description", (key) => {
    expect(typeof FIELD_DESCRIPTIONS[key]).toBe("string");
    expect(FIELD_DESCRIPTIONS[key].length).toBeGreaterThan(0);
  });
});

describe("FIELD_DESCRIPTIONS — keys removed in C1 (US-002)", () => {
  // `execution.mutationCheck` and `execution.flakeDetection` were declared
  // sections read at no code site; `execution.rectification.abortOnNoProgress`
  // (with ten sibling leaves) was pipeline-only. Documenting a key that no
  // longer exists in the schema sends the user to a config field that is
  // stripped with a warning.
  const REMOVED_PREFIXES = [
    "execution.mutationCheck",
    "execution.flakeDetection",
    "execution.rectification.abortOnNoProgress",
  ];

  test.each(REMOVED_PREFIXES)("AC-25: no description equals or starts with %s", (prefix) => {
    const documented = Object.keys(FIELD_DESCRIPTIONS).filter((key) => key === prefix || key.startsWith(`${prefix}.`));

    expect(documented).toEqual([]);
  });

  test("AC-26: the retained execution.rectification.maxAttemptsTotal is still documented", () => {
    const description = FIELD_DESCRIPTIONS["execution.rectification.maxAttemptsTotal"];

    expect(typeof description).toBe("string");
    expect(description.length).toBeGreaterThan(0);
    expect(description).toContain("12");
  });
});

describe("FIELD_DESCRIPTIONS structure for per-agent models", () => {
  test("models.claude description exists for agent tier definitions", () => {
    expect(FIELD_DESCRIPTIONS["models.claude"]).toBeDefined();
  });

  test("per-agent tier descriptions are present (e.g., models.claude.fast)", () => {
    // Descriptions for agent-specific tiers
    expect(FIELD_DESCRIPTIONS["models.claude.fast"]).toBeDefined();
    expect(FIELD_DESCRIPTIONS["models.claude.balanced"]).toBeDefined();
    expect(FIELD_DESCRIPTIONS["models.claude.powerful"]).toBeDefined();
  });
});

describe("review #22: execution safety keys are described", () => {
  const shape = ExecutionConfigSchema.shape;
  const required = [
    "execution.bashApproval",
    "execution.approvalTimeout",
    "execution.permissions.<stage>.bashApproval",
    ...keyPaths("execution.sandbox", shape.sandbox),
    ...keyPaths("execution.commandSafety", shape.commandSafety),
  ];
  test.each(required)("%s has a description", (key) => {
    expect(FIELD_DESCRIPTIONS[key]?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("FIELD_DESCRIPTIONS.execution.commandSafety.guard (US-003)", () => {
  test.each(["execution.commandSafety.guard", "execution.commandSafety.guard.threshold"])(
    "AC5: %s has a non-empty description",
    (key) => {
      expect(typeof FIELD_DESCRIPTIONS[key]).toBe("string");
      expect(FIELD_DESCRIPTIONS[key].length).toBeGreaterThan(0);
    },
  );

  test("the commandSafety description names the flag-for-review guard", () => {
    expect(FIELD_DESCRIPTIONS["execution.commandSafety"]).toContain("flag-for-review");
  });
});

describe("FIELD_DESCRIPTIONS.auth (US-001)", () => {
  test.each(["auth", "auth.source", "auth.exec", "auth.exec.command", "auth.exec.timeoutMs", "auth.onChange"])(
    "AC22: %s has a non-empty description",
    (key) => {
      expect(typeof FIELD_DESCRIPTIONS[key]).toBe("string");
      expect(FIELD_DESCRIPTIONS[key].length).toBeGreaterThan(0);
    },
  );
});

describe("FIELD_DESCRIPTIONS agent.acp.transport (removed in S4b-5)", () => {
  test("has no entry for the removed key", () => {
    expect(Object.hasOwn(FIELD_DESCRIPTIONS, "agent.acp.transport")).toBe(false);
  });
});

describe("FIELD_DESCRIPTIONS workflow.publish (US-002)", () => {
  test("AC-12: it is a non-empty description naming all three modes", () => {
    const description = FIELD_DESCRIPTIONS["workflow.publish"];
    expect(typeof description).toBe("string");
    expect(description.length).toBeGreaterThan(0);
    expect(description).toContain('"pr"');
    expect(description).toContain('"push"');
    expect(description).toContain('"none"');
  });
});

describe("FIELD_DESCRIPTIONS mcp.servers (US-003)", () => {
  test("AC-7: mcp.servers.<id>.transport is a non-empty string naming http and sse", () => {
    const description = FIELD_DESCRIPTIONS["mcp.servers.<id>.transport"];
    expect(typeof description).toBe("string");
    expect(description.length).toBeGreaterThan(0);
    expect(description).toContain("http");
    expect(description).toContain("sse");
  });
});

describe("FIELD_DESCRIPTIONS memory.koda (US-012)", () => {
  test.each(["memory.koda", "memory.koda.url", "memory.koda.project", "memory.koda.headers"])(
    "AC-6..AC-9: %s has a non-empty description",
    (key) => {
      expect(typeof FIELD_DESCRIPTIONS[key]).toBe("string");
      expect(FIELD_DESCRIPTIONS[key].trim().length).toBeGreaterThan(0);
    },
  );

  test("AC-6: the memory.koda description names the koda project", () => {
    expect(FIELD_DESCRIPTIONS["memory.koda"].toLowerCase()).toContain("koda project");
  });

  test("AC-7: the url description records that it is global-only", () => {
    expect(FIELD_DESCRIPTIONS["memory.koda.url"]).toContain("~/.nax/config.json");
  });

  test("AC-8: the project description names the command that writes it", () => {
    expect(FIELD_DESCRIPTIONS["memory.koda.project"]).toContain("nax memory link");
  });

  test("AC-9: the headers description records that it is global-only", () => {
    expect(FIELD_DESCRIPTIONS["memory.koda.headers"]).toContain("~/.nax/config.json");
  });

  test('AC-10: the memory.provider description names "koda"', () => {
    expect(FIELD_DESCRIPTIONS["memory.provider"]).toContain("koda");
  });
});

describe("FIELD_DESCRIPTIONS bot.blockingTriggers (bot-trigger-classes AC-22)", () => {
  test("names the seven trigger classes and the default", () => {
    expect(
      FIELD_DESCRIPTIONS["bot.blockingTriggers"]?.startsWith(
        'Finding trigger classes that can hold readiness: "normal", "off-contract", "version-skew", "backend-fault", "own-concurrency", "adversarial" or "manual" (default ["normal", "own-concurrency"]).',
      ),
    ).toBe(true);
  });
});
