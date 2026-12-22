import type { ImageAttachment } from "#src/cost/standard-types";
import { NO_OP_INTERACTION_HANDLER as RUNTIME_NO_OP_INTERACTION_HANDLER } from "#src/session/no-op-interaction-handler";
import type { ChoiceQuestion } from "./choice-questions.ts";

export type AdapterInteraction =
  | { kind: "context-tool"; name: string; input?: unknown; error?: string }
  | {
      kind: "question";
      /**
       * What a handler that knows nothing of choice questions shows: the plain
       * question today, and for a choice ask the rendered prompt + options
       * (`renderChoiceQuestionsText`). Reading only `text` is still correct.
       */
      text: string;
      /** US-002: the model's ask text before rendering — the prompt line of a choice ask. */
      prompt?: string;
      /** US-002: present when the ask carries structured choice questions. */
      questions?: readonly ChoiceQuestion[];
      /**
       * US-001: the turn's abort signal, present only when the turn has one.
       * The handler forwards it to the ask port so the pending ask settles
       * cancelled with the turn rather than waiting on a person who will not
       * answer. Absent keeps the pre-feature request shape exactly.
       */
      signal?: AbortSignal;
    }
  // Coding tools get their own kind rather than riding "context-tool": that
  // channel is the context engine's pull-tool vocabulary, with PullToolBudget
  // behind it. Routing Write through it would be a category error.
  | {
      kind: "coding-tool";
      name: string;
      input?: Record<string, unknown>;
      /** Turn context, for the audit ledger. Native only. */
      turnId?: string;
      roundTrips?: number;
      toolCallId?: string;
      /** Native shapes the final post-handler result at its loop chokepoint. */
      deferModelTruncation?: boolean;
      /**
       * The turn's single abort signal (US-002). Native only, sent on every
       * coding-tool request; the handler forwards it into the tool's
       * `ToolCallContext` so an in-flight Bash/Exec can SIGKILL its process
       * group when the turn is cancelled. Absent when no signal is in scope
       * (the no-signal regression shape). The question kind carries the same
       * signal since US-001; `context-tool` never does, since it runs no tool.
       */
      signal?: AbortSignal;
      /**
       * Notifies the wiring layer that the tool is about to WAIT on something
       * external (e.g. a human approval) (US-002). Native only; forwarded by
       * the handler into the tool's `ToolCallContext`.
       */
      onWaiting?: () => void;
    };

export interface AdapterInteractionResponse {
  answer: string;
  /** Bash/Exec: where the command ran; rides the `tool_result` event. Absent for every other call. */
  sandbox?: "sandboxed" | "unsandboxed";
  /** Completes deferred coding-tool audit with the final model-facing content. */
  finalizeAudit?: (content: string) => void;
  /**
   * Present only when the permission policy refused the call.
   *
   * Structural rather than a string convention: `{ answer }` alone cannot
   * distinguish "refused, and here is why" from "here is your file", and
   * conflating the two is exactly what ADR-029 section 5 forbids.
   */
  denied?: { reason: string; breach: boolean };
  /**
   * Images a successful coding tool produced (US-002), copied from the
   * runtime's outcome. Absent, or empty, means the result was text. The native
   * loop puts them on the tool-result message beside whatever `after_tool`
   * makes of the content; the `after_tool` patch itself never carries them.
   */
  images?: readonly ImageAttachment[];
}

export interface InteractionHandler {
  onInteraction(request: AdapterInteraction): Promise<AdapterInteractionResponse | null>;
}

export const NO_OP_INTERACTION_HANDLER: InteractionHandler = RUNTIME_NO_OP_INTERACTION_HANDLER;
