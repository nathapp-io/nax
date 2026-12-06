/**
 * A provider tool result as the lines its card draws: the fields of a result that is JSON,
 * otherwise — for a result nax-agent cut short — the fields of the JSON it still closes to,
 * and only then the result's own lines.
 *
 * This is a leaf module: it imports `card-text.ts`, `result-truncation.ts` and
 * `tool-result-fields.ts`, and never `tool-card.ts`, so the card model can use it without
 * joining an import cycle. The card keeps its own plain-object check, where `askHumanArg`
 * uses it; the one a repair needs is private here.
 */
import { contentLines } from "./card-text";
import { closeTruncatedJson } from "./result-truncation";
import { resultFieldLines } from "./tool-result-fields";

/** What the card knows about the result whose lines it asks for. */
export interface ProviderResultOptions {
  /** nax-agent cut the result short: by a marker line, or by the preview filling the byte cap. */
  readonly truncated: boolean;
  /** The card is drawn expanded, so a field's all-scalar array reads as a block of items. */
  readonly expanded: boolean;
}

/** Whether a value is a plain object: an object that is not an array, and not `null`. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The field lines of the JSON a body nax-agent cut short still closes to, or undefined when
 * repair recovers nothing to show — no value at all, or an empty `{}` / `[]`.
 */
function repairedFields(body: string, expanded: boolean): readonly string[] | undefined {
  const value = closeTruncatedJson(body)?.value;
  const holdsSomething = Array.isArray(value)
    ? value.length > 0
    : isPlainObject(value) && Object.keys(value).length > 0;
  return holdsSomething ? resultFieldLines(JSON.stringify(value), { expanded }) : undefined;
}

/**
 * A provider result's lines: its fields when the text is JSON, otherwise — for a result
 * nax-agent cut short — the fields of the JSON it still closes to, and only then its own
 * lines. A result under the cap is never repaired: one that is not JSON is shown as it came.
 */
export function providerResultLines(body: string, options: ProviderResultOptions): readonly string[] {
  const fields = resultFieldLines(body, { expanded: options.expanded });
  if (fields !== undefined) return fields;
  const repaired = options.truncated ? repairedFields(body, options.expanded) : undefined;
  return repaired ?? contentLines(body);
}
