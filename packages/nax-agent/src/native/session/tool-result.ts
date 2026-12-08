/**
 * The one place a native `tool-result` message is constructed.
 *
 * The result used to be appended at seven separate sites in `turn-loop.ts`, so
 * there was no single point at which a policy could be applied even if one
 * existed, and invariants like "`toolCallId` is always set" were re-asserted by
 * hand at each. Every site now builds its message here.
 *
 * That chokepoint is also what makes `after_tool` safe by construction
 * (nax#2151): the event shapes a result BEFORE it enters the message array, so
 * no handler can rewrite history and re-bill the prefix-cached prompt. The four
 * synthetic sites — where no tool ran — use this builder without firing the
 * event; the three genuine sites use both.
 */

import type { ImageAttachment } from "#src/cost/standard-types";
import { withNudge } from "./nudge.ts";

/**
 * A refusal the model is meant to act on. Structural (ADR-029 s5), never a
 * string convention: `{ answer }` alone cannot distinguish "refused, and here
 * is why" from "here is your file".
 */
export interface DenialInfo {
  readonly reason: string;
  readonly breach: boolean;
}

export interface ToolResultMessage {
  readonly role: "tool-result";
  readonly toolCallId: string;
  readonly content: string;
  /** Host-authored nudge boundary in UTF-16 code units; absent without a nudge. */
  readonly nudgePrefixLength?: number;
  readonly isError?: boolean;
  readonly denied?: DenialInfo;
  /** Images the tool produced (US-002); absent when it produced none. */
  readonly images?: readonly ImageAttachment[];
}

export interface BuildToolResultArgs {
  readonly toolCallId: string;
  readonly content: string;
  readonly nudgeText?: string;
  readonly isError?: boolean;
  readonly denied?: DenialInfo;
  readonly images?: readonly ImageAttachment[];
}

export function buildToolResult(args: BuildToolResultArgs): ToolResultMessage {
  const content = withNudge(args.nudgeText, args.content);
  return {
    role: "tool-result",
    toolCallId: args.toolCallId,
    content,
    // Persist the boundary when composing it, never infer it from result text.
    ...(args.nudgeText === undefined ? {} : { nudgePrefixLength: content.length - args.content.length }),
    // Absent stays absent: a clean result must not carry an `isError: undefined`
    // key, so the field is spread in only when it has a value.
    ...(args.isError === undefined ? {} : { isError: args.isError }),
    ...(args.denied === undefined ? {} : { denied: args.denied }),
    // Same rule as `isError`, plus an empty list is no images: the images come
    // from the handler's answer, never from the `after_tool` patch, so a policy
    // that rewrites content cannot invent or drop a picture.
    ...(args.images === undefined || args.images.length === 0 ? {} : { images: args.images }),
  };
}
