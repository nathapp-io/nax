/**
 * The memory compaction merge operation: one one-shot call per merge group, answering with the
 * merged note's body. The select call (`memoryCompactOp`) names the groups; this op writes one
 * body, so no reply grows with the size of the memory being compacted.
 *
 * The reply is plain Markdown, taken as the body as written: no JSON is read, and a reply that
 * is JSON or carries a sentence around the body is not detected. Only one fence around the whole
 * reply is removed. `parse` reads the reply metadata first: a reply that stopped at the output
 * limit is `truncated` whatever its text holds, because a cut reply is a partial body.
 */
import { memoryCompactConfigSelector } from "@/config";
import type { MemoryCompactOpConfig } from "@/config/selectors";
import type { MemoryCompactMergeInput } from "@/prompts";
import { buildMemoryCompactMergePrompt } from "@/prompts";
import type { MemoryCompactReply } from "./memory-compact";
import type { CompleteOperation } from "./types";

export type { MemoryCompactMergeInput };

const FENCE_OPEN = /^(`{3,}|~{3,})[ \t]*[^`\s]*$/;

/** The body inside one fence wrapping the whole trimmed reply, or the reply itself. */
function unwrapFence(text: string): string {
  const lines = text.split("\n");
  if (lines.length < 2) return text;
  const open = FENCE_OPEN.exec(lines[0].trim());
  if (!open) return text;
  const run = open[1];
  const closes = (line: string) => {
    const t = line.trim();
    return t.length >= run.length && t === run[0].repeat(t.length);
  };
  if (!closes(lines[lines.length - 1])) return text;
  if (lines.slice(1, -1).some(closes)) return text;
  return lines.slice(1, -1).join("\n");
}

/** The reply as the note body; `null` when it is blank after trimming and unwrapping one fence. */
export function parseMemoryCompactMergeBody(output: string): string | null {
  const body = unwrapFence(output.trim()).trim();
  return body === "" ? null : body;
}

export const memoryCompactMergeOp: CompleteOperation<
  MemoryCompactMergeInput,
  MemoryCompactReply<string>,
  MemoryCompactOpConfig
> = {
  kind: "complete",
  name: "memory-compact-merge",
  stage: "plan",
  config: memoryCompactConfigSelector,
  model: (input) => input.model ?? "balanced",
  build: (input) => ({
    role: { id: "role", content: "", overridable: false },
    task: { id: "task", content: buildMemoryCompactMergePrompt(input), overridable: false },
  }),
  parse: (output, _input, _ctx, reply) => {
    if (reply?.stopReason === "length") return { kind: "truncated" };
    const value = parseMemoryCompactMergeBody(output);
    return value === null ? { kind: "unparseable" } : { kind: "reply", value };
  },
};
