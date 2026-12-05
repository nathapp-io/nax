/**
 * The built-in `nax-todo` static provider (tool `todo`, model-facing
 * `nax-todo__todo`). Private: the native backend builds it when
 * `NativeBackendOptions.todo === true`; it is not exported as a provider.
 * Every successful call emits one normalised `todo_list` event through the
 * sink the backend was given.
 */
import type { SessionEventBody } from "#src/session/agent-session-types";
import { normalizeTodoList } from "#src/session/todo-list";
import type { ToolProvider } from "./provider-types.ts";

export const TODO_PROVIDER_ID = "nax-todo";

const INSTRUCTIONS = [
  "## Todo list",
  "Use the todo tool for work with three or more steps, or when the user gives you a list of things to do.",
  "Keep exactly one item in_progress while you are working.",
  "Mark an item completed as soon as it is done.",
  "Send the whole list on every call; it replaces the previous list.",
  "Do not use it for one-step answers.",
].join("\n");

export function createTodoProvider(emit: ((body: SessionEventBody) => void) | undefined): ToolProvider {
  return {
    id: TODO_PROVIDER_ID,
    kind: "static",
    stages: ["*"],
    tools: async () => [
      {
        localName: "todo",
        description:
          "Replace the working todo list shown to the user. Send the complete list each call; an empty list clears it.",
        inputSchema: {
          type: "object",
          properties: {
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  text: { type: "string" },
                  status: { type: "string", enum: ["pending", "in_progress", "completed"] },
                },
                required: ["text", "status"],
                additionalProperties: false,
              },
            },
          },
          required: ["items"],
          additionalProperties: false,
        },
        run: async (input) => {
          const result = normalizeTodoList(input.items, "strict");
          if (!result.ok) return { content: result.error, isError: true };
          emit?.({ type: "todo_list", source: "tool", items: result.items });
          const done = result.items.filter((item) => item.status === "completed").length;
          const total = result.items.length;
          return { content: total === 0 ? "Todo cleared." : `Todo updated: ${done}/${total} completed.` };
        },
      },
    ],
    instructions: async () => INSTRUCTIONS,
  };
}
