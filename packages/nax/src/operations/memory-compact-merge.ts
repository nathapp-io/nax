/**
 * The memory compaction merge operation: one one-shot call per merge group, answering with the
 * merged note's body. The select call (`memoryCompactOp`) names the groups; this op writes one
 * body, so no reply grows with the size of the memory being compacted.
 *
 * `parse` reads the reply metadata first: a reply that stopped at the output limit is
 * `truncated` whatever its text holds, because a JSON repair of a cut reply can yield a
 * valid-looking but partial object.
 */
import { memoryCompactConfigSelector } from "@/config";
import type { MemoryCompactOpConfig } from "@/config/selectors";
import type { MemoryCompactMergeInput } from "@/prompts";
import { buildMemoryCompactMergePrompt } from "@/prompts";
import { tryParseLLMJson } from "@/utils/llm-json";
import type { MemoryCompactReply } from "./memory-compact";
import type { CompleteOperation } from "./types";

export type { MemoryCompactMergeInput };

/** Read `{"body": "<string>"}`; `null` when the reply is not that or the body is blank. */
export function parseMemoryCompactMergeBody(output: string): string | null {
  const raw = tryParseLLMJson<unknown>(output);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const body = (raw as Record<string, unknown>).body;
  if (typeof body !== "string" || body.trim() === "") return null;
  return body;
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
