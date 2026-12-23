import { NaxError } from "#src/infra/index";
import type { ToolGrant } from "./types.ts";

/**
 * Parse one #374 tool expression.
 *
 * `Read`                  -> unconditional
 * `Write(src/**,test/**)` -> those two globs
 * `Git(diff,log)`         -> those two subcommands
 */
export function parseToolExpression(expression: string): ToolGrant {
  const open = expression.indexOf("(");
  if (open === -1) return { tool: expression.trim(), patterns: ["*"] };
  const close = expression.lastIndexOf(")");
  if (close < open) {
    throw new NaxError(`Invalid permission rule expression: ${expression}`, "PERMISSION_RULE_INVALID", {
      stage: "permissions",
      expression,
    });
  }
  const tool = expression.slice(0, open).trim();
  const inner = expression.slice(open + 1, close);
  const patterns = inner
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return { tool, patterns: patterns.length > 0 ? patterns : ["*"] };
}

/** Parse a list of rule expressions into grants. Effect is carried by which
 * config list (allow/deny/ask) the expressions came from, not by the grant. */
export function parseRuleList(expressions: readonly string[]): ToolGrant[] {
  return expressions.map(parseToolExpression);
}
