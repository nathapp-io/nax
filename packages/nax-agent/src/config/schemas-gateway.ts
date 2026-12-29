/**
 * `agent.native.gateway`: route native provider requests through one gateway.
 * The single validation of the setting; nax and nax-agent-acp reuse it.
 */
import { z } from "zod";

/** Credential store id under which the gateway key is stored. Never a routed provider. */
export const GATEWAY_CREDENTIAL_ID = "gateway";

/** Environment variable read for the gateway key when no stored entry exists. */
export const DEFAULT_GATEWAY_KEY_ENV = "NAX_GATEWAY_KEY";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const CREDENTIAL_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "cf-aig-authorization",
  "cookie",
]);

const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function isRemotePlainHttp(url: URL): boolean {
  return url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname);
}

export const NativeGatewaySchema = z
  .strictObject({
    url: z.string(),
    allowInsecureHttp: z.boolean().optional(),
    providers: z.array(z.string().min(1)).min(1).optional(),
    /** `"direct"` sends a routed request to its provider when the gateway cannot be reached. */
    fallback: z.literal("direct").optional(),
    keyEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be a valid environment variable name")
      .optional(),
    tagHeader: z
      .string()
      .regex(HTTP_TOKEN, "must be an HTTP header token")
      .refine((name) => !CREDENTIAL_HEADER_NAMES.has(name.toLowerCase()), "must not be a credential header name")
      .optional(),
  })
  .superRefine((value, context) => {
    let parsed: URL;
    try {
      parsed = new URL(value.url);
    } catch {
      context.addIssue({ code: "custom", path: ["url"], message: "url must be an http or https URL" });
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      context.addIssue({ code: "custom", path: ["url"], message: "url must be an http or https URL" });
    } else if (parsed.username !== "" || parsed.password !== "") {
      context.addIssue({ code: "custom", path: ["url"], message: "url must not embed credentials" });
    } else if (parsed.search !== "" || parsed.hash !== "" || value.url.includes("?") || value.url.includes("#")) {
      context.addIssue({ code: "custom", path: ["url"], message: "url must not have a query or fragment" });
    } else if (isRemotePlainHttp(parsed) && value.allowInsecureHttp !== true) {
      context.addIssue({
        code: "custom",
        path: ["url"],
        message: "plain http to a remote host requires allowInsecureHttp: true",
      });
    }
  });

export type NativeGatewayOptions = z.infer<typeof NativeGatewaySchema>;
