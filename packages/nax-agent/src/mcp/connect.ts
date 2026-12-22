/**
 * connectMcp (S5-5 spec §3.1): one MCP server over stdio or streamable HTTP.
 * Connect (initialize + every tools/list page) is bounded by timeoutMs and the
 * caller's signal; a call honours its signal and timeout (reset on progress);
 * close is idempotent, bounded by closeGraceMs, and for stdio resolves only
 * once the process is gone. A failed connect is closed the same way.
 *
 * On SDK v2 the listed tool definitions are kept by name and passed back as the
 * `toolDefinition` call option: `callTool` validates `structuredContent` against
 * that tool's `outputSchema`, and compiles it lazily on the call, so an
 * `outputSchema` the validator rejects costs that one tool its calls rather
 * than the connection its listing. No private member of `Client` is read.
 *
 * Two v2 behaviours are restored in this wrapper rather than inherited: v2
 * dropped v1's refusal of a `taskSupport: "required"` tool (`assertCallable`),
 * and it skips `outputSchema` validation for an `isError` result, where v1
 * validated a supplied `structuredContent` either way
 * (`assertErrorStructuredContent`).
 *
 * Resources ride the same connection: `listResources` asks for `resources/list`
 * and `resources/templates/list` (a server without the templates verb answers
 * method-not-found, which means "no templates"), `readResource` reduces a blob to
 * its byte count, and both bypass the SDK's response cache so every call reaches
 * the server.
 *
 * Prompts ride it too: `listPrompts` lists `prompts/list` with the same cache
 * bypass, and `getPrompt` sends one `prompts/get` for the arguments a person typed.
 * Each part of the answer is mapped by `prompt-content.ts`; an audio part and a blob
 * resource keep only their decoded byte count, the same way a read does.
 */

import type { CacheableRequestOptions, Prompt, Tool } from "@modelcontextprotocol/client";
import { Client, ProtocolError, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { ListToolsResultSchema, ToolSchema } from "@modelcontextprotocol/core";
import { z } from "zod";
import { McpAuthRequiredError, McpCallError, McpConnectError } from "#src/mcp/errors";
import { toPromptContent } from "#src/mcp/prompt-content";
import { resultText } from "#src/mcp/result-text";
import { waitForStdioExit } from "#src/mcp/stdio-close";
import { _mcpTransportDeps, type TransportHandle } from "#src/mcp/transport";
import type {
  ConnectMcpOptions,
  McpCallOptions,
  McpConnection,
  McpPromptInfo,
  McpPromptResult,
  McpResourceCallOptions,
  McpResourceContents,
  McpResourceList,
  McpToolInfo,
  McpTransportConfig,
} from "#src/mcp/types";
import type { JSONSchema } from "#src/session/tool-descriptor";

export const DEFAULT_CLOSE_GRACE_MS = 3000;
const EXIT_REASON = "the server process exited";
const TRANSPORT_CLOSED_REASON = "the server connection closed";
const CLOSED_REASON = "the connection is closed";
/** JSON-RPC method-not-found: a server that declares resources may still have no templates. */
const METHOD_NOT_FOUND = -32601;

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** How far a failure's cause chain is walked: a cycle, or a pathologically long chain, stops here. */
const CAUSE_CHAIN_LIMIT = 10;

/** Waits for `promise` at most `ms`; the timer is cleared, so nothing keeps the process alive. */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([promise.catch(() => undefined), limit]);
  clearTimeout(timer);
}

/** Exit bookkeeping for one connection. A close nobody asked for is reported once. */
interface Life {
  exited: boolean;
  closing: boolean;
  exitReason: string | undefined;
  readonly listeners: ((reason: string) => void)[];
}

/**
 * What an unasked close is called for a transport: a stdio process is gone, a url connection
 * ended. Both leave every later request unanswered, and only the transport knows (M10).
 */
function unaskedCloseReason(kind: McpTransportConfig["kind"]): string {
  return kind === "stdio" ? EXIT_REASON : TRANSPORT_CLOSED_REASON;
}

function trackLife(client: Client, kind: McpTransportConfig["kind"]): Life {
  const life: Life = { exited: false, closing: false, exitReason: undefined, listeners: [] };
  client.onclose = () => {
    life.exited = true;
    if (life.closing || life.exitReason !== undefined) return;
    life.exitReason = unaskedCloseReason(kind);
    for (const listener of life.listeners) listener(life.exitReason);
  };
  return life;
}

async function closeTransport(client: Client, handle: TransportHandle, graceMs: number, life: Life): Promise<void> {
  life.closing = true;
  const pid = handle.pid();
  if (handle.terminate !== undefined) await within(handle.terminate(), graceMs);
  const closed = client.close();
  // The stdio path below waits on the process, not on this promise: attach a
  // handler now so a transport close that later rejects is never unhandled.
  void closed.catch(() => undefined);
  if (pid === null) return within(closed, graceMs);
  await waitForStdioExit(pid, () => life.exited, graceMs);
}

function toolInfo(raw: unknown): McpToolInfo | undefined {
  if (!isRaw(raw) || typeof raw.name !== "string" || raw.name.length === 0) return undefined;
  const inputSchema: JSONSchema = isRaw(raw.inputSchema) ? { ...raw.inputSchema } : {};
  const readOnly = isRaw(raw.annotations) && raw.annotations.readOnlyHint === true;
  return {
    name: raw.name,
    description: typeof raw.description === "string" ? raw.description : "",
    inputSchema,
    ...(readOnly ? { readOnly: true as const } : {}),
  };
}

/**
 * The SDK's own tools/list schema, except that a tool's `annotations` are not
 * type-checked: the SDK would reject the WHOLE page over one server's
 * `readOnlyHint: "yes"`, which would cost the connection every tool. `toolInfo`
 * reads the hint strictly (`=== true`), so a malformed one just means "not
 * read-only" and every other field is still validated.
 */
const LenientListToolsSchema = ListToolsResultSchema.extend({
  tools: z.array(ToolSchema.extend({ annotations: z.record(z.string(), z.unknown()).optional() })),
});

type ListedTool = z.infer<typeof LenientListToolsSchema>["tools"][number];

/**
 * The listed entry as the `Tool` a call is made with: every field the listing
 * carried is kept, so the SDK sees the same definition the server advertised —
 * `execution.taskSupport` included, which is what marks a tool as needing
 * task-based execution. Annotations are the one exception: the listing accepts a
 * malformed hint on purpose (see `LenientListToolsSchema`), and a call reads only
 * `inputSchema` and `outputSchema` off the definition, so dropping them keeps the
 * leniency without weakening anything a call uses.
 */
function toolDefinition(raw: ListedTool): Tool {
  return {
    name: raw.name,
    inputSchema: raw.inputSchema,
    ...(raw.title !== undefined ? { title: raw.title } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    ...(raw.outputSchema !== undefined ? { outputSchema: raw.outputSchema } : {}),
    ...(raw.execution !== undefined ? { execution: raw.execution } : {}),
    ...(raw.icons !== undefined ? { icons: raw.icons } : {}),
    ...(raw._meta !== undefined ? { _meta: raw._meta } : {}),
  };
}

/**
 * A tool that marks task-based execution as `required` cannot be served by a
 * plain `tools/call`. SDK v1 refused it for us; v2 dropped that guard, so the
 * refusal lives here — before any request, so the server never sees the call.
 */
function assertCallable(name: string, definition: Tool | undefined): void {
  if (definition?.execution?.taskSupport !== "required") return;
  throw new McpCallError(
    `MCP call ${name} failed: the tool marks task-based execution as required, which this client does not support`,
  );
}

type OutputSchema = NonNullable<Tool["outputSchema"]>;
type OutputValidator = (input: unknown) => { readonly valid: boolean; readonly errorMessage: string | undefined };

/**
 * One connection's JSON-Schema validation: the engine its `Client` is built with and
 * the wrapper's own check (below) compile through the same instance, so the two share
 * a `$id` cache and a dialect dispatch.
 *
 * The engine is per connection, not module-global. `AjvJsonSchemaValidator` resolves a
 * schema that carries an `$id` through `getSchema($id)` *before* compiling it, so a
 * shared engine lets one server's schema answer another server's (or a reconnect's)
 * `$id`: a numeric schema listed at some `$id` by one connection would validate a
 * second connection's string `structuredContent`. It is the class the SDK's Node shim
 * defaults to, and nax-agent's runtime is Node; constructing it is free, because the
 * ajv engine and its formats are created on the first `getValidator` call.
 */
interface OutputValidation {
  readonly engine: AjvJsonSchemaValidator;
  validatorFor(schema: OutputSchema): OutputValidator | undefined;
}

function createOutputValidation(): OutputValidation {
  const engine = new AjvJsonSchemaValidator();
  /** Compiled validators by schema identity; `null` records a schema the engine rejected. */
  const compiled = new WeakMap<OutputSchema, OutputValidator | null>();
  return {
    engine,
    validatorFor(schema) {
      const cached = compiled.get(schema);
      if (cached !== undefined) return cached ?? undefined;
      let validator: OutputValidator | undefined;
      try {
        validator = engine.getValidator(schema);
      } catch {
        // The SDK compiled this same schema once already, before sending the call, so
        // reaching here means the engine failed twice: report no validation rather than
        // turn a result the call itself produced into a failure.
      }
      compiled.set(schema, validator ?? null);
      return validator;
    },
  };
}

/**
 * v1 validated a supplied `structuredContent` against the tool's `outputSchema`
 * whatever `isError` said; v2 returns an error result unvalidated, which would
 * turn a mismatch v1 rejected into data. The error path is therefore validated
 * here, with the same check the SDK applies to a successful result. An error
 * result that carries no `structuredContent` stays allowed — v1 allowed that
 * too, and so does the SDK's own rule.
 */
function assertErrorStructuredContent(
  name: string,
  raw: unknown,
  definition: Tool | undefined,
  validation: OutputValidation,
): void {
  if (definition?.outputSchema === undefined || !isRaw(raw) || raw.isError !== true) return;
  const structured = raw.structuredContent;
  if (structured === undefined) return;
  const validate = validation.validatorFor(definition.outputSchema);
  if (validate === undefined) return;
  const outcome = validate(structured);
  if (outcome.valid) return;
  throw new McpCallError(
    `MCP call ${name} failed: Structured content does not match the tool's output schema: ${outcome.errorMessage ?? "validation failed"}`,
  );
}

function listPage(client: Client, cursor: string | undefined, signal: AbortSignal, timeout: number) {
  return client.request(
    { method: "tools/list", ...(cursor !== undefined ? { params: { cursor } } : {}) },
    LenientListToolsSchema,
    { signal, timeout },
  );
}

async function listAll(
  client: Client,
  signal: AbortSignal,
  timeout: number,
): Promise<{ tools: McpToolInfo[]; definitions: Map<string, Tool> }> {
  const tools: McpToolInfo[] = [];
  const definitions = new Map<string, Tool>();
  let cursor: string | undefined;
  do {
    const page = await listPage(client, cursor, signal, timeout);
    for (const raw of page.tools ?? []) {
      const info = toolInfo(raw);
      if (info === undefined) continue;
      tools.push(info);
      definitions.set(raw.name, toolDefinition(raw));
    }
    cursor = typeof page.nextCursor === "string" && page.nextCursor !== "" ? page.nextCursor : undefined;
  } while (cursor !== undefined);
  return { tools, definitions };
}

/**
 * The error behind `error`, as nax chains it: a wrapped original lives in `context.cause` (what
 * `connectFailure` and `connectMcpServer` set), and anything else in the runtime's own `cause`.
 */
function causeOf(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  const wrapped = error as { context?: unknown; cause?: unknown };
  if (isRaw(wrapped.context) && wrapped.context.cause !== undefined) return wrapped.context.cause;
  return wrapped.cause;
}

/** `error` and everything its cause chain reaches, the deepest last. A cycle stops the walk. */
function causeChain(error: unknown): readonly unknown[] {
  const chain: unknown[] = [error];
  let current = error;
  for (let hop = 0; hop < CAUSE_CHAIN_LIMIT; hop++) {
    current = causeOf(current);
    if (current === undefined || current === null || chain.includes(current)) break;
    chain.push(current);
  }
  return chain;
}

/** The auth-required failure `error` carries, if any: the SDK wraps its own transport errors. */
function authRequiredIn(error: unknown): McpAuthRequiredError | undefined {
  return causeChain(error).find((link): link is McpAuthRequiredError => link instanceof McpAuthRequiredError);
}

function connectFailure(
  error: unknown,
  deadline: AbortSignal,
  opts: ConnectMcpOptions,
  handle: TransportHandle,
): McpAuthRequiredError | McpConnectError {
  // "This server needs a sign-in" is a decision the host acts on, not a failed connect: rethrown as
  // is, so the caller's `instanceof` check and its message reach it unchanged.
  const authRequired = authRequiredIn(error);
  if (authRequired !== undefined) return authRequired;
  const timedOut = deadline.aborted || (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout);
  const reason = timedOut ? `timed out after ${opts.timeoutMs} ms` : messageOf(error);
  const tail = handle.stderrTail().trim();
  // The original error is kept in the context, as `connectMcpServer` keeps its own: the message is
  // rendered for a reader, and the wires behind it (a protocol error's code, a stack) stay reachable.
  return new McpConnectError(`MCP connect failed: ${reason}`, tail === "" ? undefined : tail, { cause: error });
}

function createHandle(config: McpTransportConfig): TransportHandle {
  try {
    return _mcpTransportDeps.create(config);
  } catch (error) {
    throw new McpConnectError(`MCP connect failed: ${messageOf(error)}`);
  }
}

/**
 * The server's `initialize` instructions (#2517), or `undefined` for anything
 * that is not a non-empty string: an empty one would render an empty prompt
 * section, and a `getInstructions()` that returns nothing is the same silence.
 */
function serverInstructions(client: Client): string | undefined {
  const text = client.getInstructions();
  return typeof text === "string" && text !== "" ? text : undefined;
}

export async function connectMcp(config: McpTransportConfig, opts: ConnectMcpOptions): Promise<McpConnection> {
  const handle = createHandle(config);
  const validation = createOutputValidation();
  const client = new Client(
    { name: opts.clientInfo.name, version: opts.clientInfo.version },
    { jsonSchemaValidator: validation.engine },
  );
  const graceMs = opts.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  const life = trackLife(client, config.kind);
  const deadline = AbortSignal.timeout(opts.timeoutMs);
  const signal = AbortSignal.any([opts.signal, deadline]);
  try {
    if (signal.aborted) throw new McpConnectError("MCP connect failed: aborted");
    if (config.kind === "stdio" && opts.onSpawn !== undefined) {
      const start = handle.transport.start;
      let notified = false;
      handle.transport.start = async function () {
        await start.call(this);
        const pid = handle.pid();
        if (pid !== null && !notified) {
          notified = true;
          opts.onSpawn?.(pid);
        }
      };
    }
    await client.connect(handle.transport, { signal, timeout: opts.timeoutMs });
    const listed = await listAll(client, signal, opts.timeoutMs);
    return liveConnection(config, client, handle, listed, {
      graceMs,
      life,
      validation,
      instructions: serverInstructions(client),
    });
  } catch (error) {
    await closeTransport(client, handle, graceMs, life);
    throw error instanceof McpConnectError ? error : connectFailure(error, deadline, opts, handle);
  }
}

async function callTool(
  client: Client,
  name: string,
  input: unknown,
  opts: McpCallOptions,
  definition: Tool | undefined,
  validation: OutputValidation,
) {
  assertCallable(name, definition);
  try {
    const raw = await client.callTool(
      { name, arguments: isRaw(input) ? { ...input } : {} },
      {
        signal: opts.signal,
        timeout: opts.timeoutMs,
        resetTimeoutOnProgress: true,
        // The SDK sends a progressToken (so servers can report progress and reset
        // the timeout) only when onprogress is set.
        onprogress: () => undefined,
        // The listed entry, so the SDK validates `structuredContent` against this
        // tool's own `outputSchema` without a metadata cache.
        ...(definition !== undefined ? { toolDefinition: definition } : {}),
      },
    );
    // v2's own validation skipped this result: an `isError` result is returned
    // unchecked, so the structured-content contract is enforced here.
    assertErrorStructuredContent(name, raw, definition, validation);
    return resultText(raw, opts.maxBytes);
  } catch (error) {
    throw error instanceof McpCallError
      ? error
      : new McpCallError(`MCP call ${name} failed: ${messageOf(error)}`, callContext(error));
  }
}

/**
 * The error behind a failed call, plus the HTTP status the SDK's `SdkHttpError` exposes when there
 * was one — the number the pool decides a lost session on (M10), never read from the message.
 */
function callContext(error: unknown): { cause: unknown; status?: number } {
  const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
  return { cause: error, ...(typeof status === "number" ? { status } : {}) };
}

/**
 * A resource request is never answered from the SDK's response cache: a server
 * may attach `ttlMs` to a list or a body, and nax still asks for the live answer
 * on every call ("bypass" neither reads nor writes the cache).
 */
function resourceRequestOptions(opts: McpResourceCallOptions): CacheableRequestOptions {
  return { signal: opts.signal, timeout: opts.timeoutMs, cacheMode: "bypass" };
}

/**
 * `resources/templates/list`. A server that declares `resources` is not obliged to
 * have templates, and its "method not found" answer means exactly that: no
 * templates. Every other failure is the list's failure.
 */
async function listTemplates(client: Client, options: CacheableRequestOptions) {
  try {
    const listed = await client.listResourceTemplates(undefined, options);
    return listed.resourceTemplates.map((entry) => ({
      uriTemplate: entry.uriTemplate,
      name: entry.name,
      ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
    }));
  } catch (error) {
    if (error instanceof ProtocolError && error.code === METHOD_NOT_FOUND) return [];
    throw error;
  }
}

async function listResourcesAll(client: Client, opts: McpResourceCallOptions): Promise<McpResourceList> {
  const options = resourceRequestOptions(opts);
  const listed = await client.listResources(undefined, options);
  return {
    resources: listed.resources.map((entry) => ({
      uri: entry.uri,
      name: entry.name,
      ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
    })),
    templates: await listTemplates(client, options),
  };
}

/** `resources/read` in the server's own order; a blob is reduced to its decoded byte count. */
async function readContents(client: Client, uri: string, opts: McpResourceCallOptions): Promise<McpResourceContents> {
  const result = await client.readResource({ uri }, resourceRequestOptions(opts));
  return result.contents.map((entry) => {
    const base = { uri: entry.uri, ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}) };
    return "text" in entry
      ? { ...base, text: entry.text }
      : { ...base, blobBytes: Buffer.from(entry.blob, "base64").length };
  });
}

/**
 * Why a resource request failed, in nax's words: an SDK request timeout names the
 * budget it gave up on, and anything else keeps the SDK's own message.
 */
function callFailureReason(error: unknown, timeoutMs: number): string {
  return error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout
    ? `timed out after ${timeoutMs} ms`
    : messageOf(error);
}

/**
 * One `prompts/list` entry in nax's vocabulary. `required` is read strictly: the wire leaves
 * it out for an optional argument, so an absent one is `false` rather than unknown.
 */
function promptInfo(entry: Prompt): McpPromptInfo {
  return {
    name: entry.name,
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    arguments: (entry.arguments ?? []).map((argument) => ({
      name: argument.name,
      ...(argument.description !== undefined ? { description: argument.description } : {}),
      required: argument.required === true,
    })),
  };
}

/** `prompts/list`, every page the SDK aggregates for a cursorless call. */
async function listPromptsAll(client: Client, opts: McpResourceCallOptions): Promise<readonly McpPromptInfo[]> {
  const listed = await client.listPrompts(undefined, resourceRequestOptions(opts));
  return listed.prompts.map((entry) => promptInfo(entry));
}

/**
 * `prompts/get`. `getPrompt` is not a cacheable SDK verb, so its options are plain request
 * options — there is no `cacheMode` to set and no cached answer to bypass.
 */
async function promptResult(
  client: Client,
  name: string,
  args: Readonly<Record<string, string>>,
  opts: McpResourceCallOptions,
): Promise<McpPromptResult> {
  const result = await client.getPrompt(
    { name, arguments: { ...args } },
    { signal: opts.signal, timeout: opts.timeoutMs },
  );
  return {
    ...(result.description !== undefined ? { description: result.description } : {}),
    messages: result.messages.map((message) => ({ role: message.role, content: toPromptContent(message.content) })),
  };
}

/**
 * Runs one resource request, turning any failure into the `McpCallError` its label prefixes. The
 * original request error is kept as the `cause` in the error's context — the same way
 * `connectMcpServer` chains its own — so a diagnostic can still reach the protocol error's code and
 * stack instead of only the sentence it was rendered into.
 */
async function resourceCall<T>(label: string, timeoutMs: number, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new McpCallError(`${label}: ${callFailureReason(error, timeoutMs)}`, { cause: error });
  }
}

function liveConnection(
  config: McpTransportConfig,
  client: Client,
  handle: TransportHandle,
  listed: { readonly tools: readonly McpToolInfo[]; readonly definitions: ReadonlyMap<string, Tool> },
  state: {
    readonly graceMs: number;
    readonly life: Life;
    readonly validation: OutputValidation;
    readonly instructions: string | undefined;
  },
): McpConnection {
  let closing: Promise<void> | undefined;
  const { life } = state;
  /** A connection that is closing or whose process has exited takes no new request. */
  const closed = (): boolean => closing !== undefined || life.exited;
  return {
    kind: config.kind,
    get pid() {
      return handle.pid();
    },
    tools: listed.tools,
    ...(state.instructions !== undefined ? { instructions: state.instructions } : {}),
    resources: client.getServerCapabilities()?.resources !== undefined,
    listResources(opts) {
      if (closed()) return Promise.reject(new McpCallError(`MCP resource list failed: ${CLOSED_REASON}`));
      return resourceCall("MCP resource list failed", opts.timeoutMs, () => listResourcesAll(client, opts));
    },
    readResource(uri, opts) {
      if (closed()) return Promise.reject(new McpCallError(`MCP resource read ${uri} failed: ${CLOSED_REASON}`));
      return resourceCall(`MCP resource read ${uri} failed`, opts.timeoutMs, () => readContents(client, uri, opts));
    },
    prompts: client.getServerCapabilities()?.prompts !== undefined,
    listPrompts(opts) {
      if (closed()) return Promise.reject(new McpCallError(`MCP prompt list failed: ${CLOSED_REASON}`));
      return resourceCall("MCP prompt list failed", opts.timeoutMs, () => listPromptsAll(client, opts));
    },
    getPrompt(name, args, opts) {
      if (closed()) return Promise.reject(new McpCallError(`MCP prompt get ${name} failed: ${CLOSED_REASON}`));
      return resourceCall(`MCP prompt get ${name} failed`, opts.timeoutMs, () =>
        promptResult(client, name, args, opts),
      );
    },
    call(name, input, opts) {
      if (closed()) return Promise.reject(new McpCallError(`MCP call ${name} failed: ${CLOSED_REASON}`));
      return callTool(client, name, input, opts, listed.definitions.get(name), state.validation);
    },
    onClose(listener) {
      // An exit before anyone listened (spec §4.5, plan review I3) is still reported, once.
      if (life.exitReason !== undefined) listener(life.exitReason);
      else life.listeners.push(listener);
    },
    close() {
      closing ??= closeTransport(client, handle, state.graceMs, life);
      return closing;
    },
  };
}
