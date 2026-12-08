/**
 * Keep an MCP server's secrets (URL credentials, query values, header tokens) out of the text a
 * failure reports. Split out of the pool (`pool.ts`), which uses `redactMcpReason`.
 */
import type { McpServerConfig } from "#src/mcp/config-types";

/** Shortest header-value token redacted on its own (shorter ones would mangle ordinary words). */
const MIN_HEADER_TOKEN_LENGTH = 4;
const REDACTED = "***";

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A secret as it may appear in an error: raw, decoded, and the raw and decoded forms re-encoded. */
function secretForms(raw: string): string[] {
  if (raw === "") return [];
  const decoded = safeDecode(raw);
  return [raw, decoded, encodeURIComponent(raw), encodeURIComponent(decoded)];
}

function urlSecrets(rawUrl: string): string[] {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return [];
  }
  const queryValues = url.search
    .slice(1)
    .split("&")
    .map((pair) => pair.slice(pair.indexOf("=") + 1));
  const decodedValues = [...url.searchParams.values()];
  return [url.username, url.password, ...queryValues, ...decodedValues, url.hash.slice(1)].flatMap(secretForms);
}

function headerSecrets(headers: Record<string, string>): string[] {
  return Object.values(headers).flatMap((value) => {
    const tokens = value.split(/\s+/).filter((token) => token.length >= MIN_HEADER_TOKEN_LENGTH);
    return [value, ...tokens].flatMap(secretForms);
  });
}

/**
 * The client secret a `client_credentials` server signs in with: the config names the environment
 * variable and never holds the value, so it is read here, at redaction time. A variable that is
 * unset contributes nothing — there is no secret to hide, and `""` would redact every position.
 */
function clientSecret(server: McpServerConfig): string[] {
  const name = server.oauth?.clientSecretEnv;
  if (name === undefined) return [];
  return secretForms(process.env[name] ?? "");
}

/**
 * A url safe to print: scheme, host and path stay (the operator needs to know
 * which endpoint), while credentials and the fragment are dropped and every
 * query value becomes `***`. An unparseable url is not echoed at all.
 */
export function redactMcpUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "(unparseable url)";
  }
  const query = [...url.searchParams.keys()].map((key) => `${encodeURIComponent(key)}=${REDACTED}`).join("&");
  return `${url.protocol}//${url.host}${url.pathname}${query === "" ? "" : `?${query}`}`;
}

/**
 * Error text with a server's secret parts replaced by `***`. The secrets are the
 * url's username and password, every non-empty query value, the fragment,
 * each header value (plus its long whitespace-separated tokens), and the value
 * of the environment variable a `client_credentials` server's
 * `oauth.clientSecretEnv` names, in raw, decoded and encoded forms. Redacted by
 * part, never by matching the whole configured string: an error usually quotes a
 * fragment of the url, not all of it.
 */
export function redactMcpReason(text: string, server: McpServerConfig): string {
  const secrets = [
    ...(server.url === undefined ? [] : urlSecrets(server.url)),
    ...headerSecrets(server.headers ?? {}),
    ...clientSecret(server),
  ];
  // Longest first, so a secret that contains another is replaced whole.
  const ordered = [...new Set(secrets.filter((secret) => secret !== ""))].sort((a, b) => b.length - a.length);
  return ordered.reduce((out, secret) => out.replaceAll(secret, REDACTED), text);
}
