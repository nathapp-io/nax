/**
 * `execution.sandbox` (P4, ADR-030 amendment): the OS sandbox around
 * agent-authored Bash and RunCommand Exec commands.
 *
 * Nested objects use `.prefault({})`, not `.default({})`: in zod 4 a
 * `.default()` value short-circuits parsing, so `{ filesystem: {} }` would
 * yield `filesystem: {}` with no `allowWrite`.
 */
import { z } from "zod";

/**
 * Glob metacharacters. srt on Linux silently DROPS a policy entry containing
 * any of them (spec F1), so every sandbox path must be literal.
 */
export const SANDBOX_GLOB_CHARS = /[*?[\]{}]/;

const literalPath = z
  .string()
  .refine((p) => !SANDBOX_GLOB_CHARS.test(p), "sandbox paths must be literal: no * ? [ ] { } (spec F1)");

const RESERVED_MASKED_ENV_NAMES = new Set(["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "NODE_OPTIONS"]);
const bareHostName = z
  .string()
  .refine(
    (host) =>
      host.length <= 253 && host.split(".").every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)),
    "injectHosts entries must be a bare host name",
  );

export const MaskedEnvEntrySchema = z.object({
  name: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be a valid environment variable name")
    .superRefine((name, context) => {
      if (name.startsWith("NAX_"))
        context.addIssue({ code: "custom", message: "environment variable names starting with NAX_ are not allowed" });
      if (RESERVED_MASKED_ENV_NAMES.has(name))
        context.addIssue({ code: "custom", message: `${name} is a reserved environment variable name` });
    }),
  injectHosts: z.array(bareHostName).min(1),
});

export type MaskedEnvEntry = { name: string; injectHosts: string[] };

export const SandboxConfigSchema = z
  .object({
    /** On by default since the P4 exit runs (spec S1); `raw` bash refuses when enabled but unavailable. */
    enabled: z.boolean().default(true),
    /** One backend today; the interface admits a container backend later. */
    backend: z.enum(["srt"]).default("srt"),
    filesystem: z
      .object({
        /** Extra write roots, "~" expanded, relative paths resolved against the story root. */
        allowWrite: z.array(literalPath).default([]),
        /** Extra read denies, "~" expanded. */
        denyRead: z.array(literalPath).default([]),
        /**
         * US-002: grant the shared temp roots (`os.tmpdir()`, `/tmp`) as well as
         * the run's own temp root. Off by default — a sandboxed command writes
         * temp files under `$TMPDIR` and nowhere else.
         */
        allowSharedTmp: z.boolean().default(false),
      })
      .prefault({}),
    credentials: z.object({ maskedEnv: z.array(MaskedEnvEntrySchema).min(1) }).optional(),
    network: z
      .object({
        /** absent = unrestricted (spec S2); [] = no network; a list = allow-list. */
        allowedDomains: z.array(z.string()).optional(),
        /**
         * US-002 (#2538): let a sandboxed command reach loopback ports.
         *
         * Absent: on when `allowedDomains` is set (see `effectiveAllowLocalBinding`),
         * off otherwise. It only changes anything alongside an
         * `allowedDomains` list: with an open network srt's macOS profile already
         * allows all traffic. srt reads it once per process, from the config given
         * to `SandboxManager.initialize`.
         */
        allowLocalBinding: z.boolean().optional(),
      })
      .prefault({}),
  })
  .superRefine((config, context) => {
    const maskedEnv = config.credentials?.maskedEnv;
    if (!maskedEnv) return;

    const seenNames = new Set<string>();
    for (const [entryIndex, entry] of maskedEnv.entries()) {
      if (seenNames.has(entry.name)) {
        context.addIssue({
          code: "custom",
          path: ["credentials", "maskedEnv", entryIndex, "name"],
          message: `duplicate masked environment name ${entry.name}`,
        });
      }
      seenNames.add(entry.name);

      for (const [hostIndex, host] of entry.injectHosts.entries()) {
        if (config.network.allowedDomains && !config.network.allowedDomains.includes(host)) {
          context.addIssue({
            code: "custom",
            path: ["credentials", "maskedEnv", entryIndex, "injectHosts", hostIndex],
            message: `${host} must appear in network.allowedDomains`,
          });
        }
      }
    }
  });

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

/** BUG-20: derived, never hand-written at a second site. */
export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = SandboxConfigSchema.parse({});
