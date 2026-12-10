import { join } from "node:path";
import { z } from "zod";
import { BashApprovalModeSchema } from "#src/config/bash-approval";
import { codePointLength } from "#src/web/content";
import { WEB_READ_CAP, WEB_READ_TITLE_MAX, WEB_READ_URL_MAX, WEB_SEEN_URL_CAP } from "#src/web/types";

export const SESSION_META_MODES = ["none", "read", "ask", "full"] as const;
export type SessionMetaMode = (typeof SESSION_META_MODES)[number];
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function defaultSessionsDir(configDir: string): string {
  return join(configDir, ".agent-server", "sessions");
}

/**
 * A string of at most `max` Unicode code points, the unit the exposure cuts a stored title and
 * URL by (`cutToCodePoints`). `z.string().max()` happens to measure the same way in this zod
 * version, but the bound is the contract, not the library's detail: measuring here keeps the
 * writer and the reader on one unit, so a title at the cap that is entirely emoji -- twice the
 * cap in UTF-16 units -- cannot fail the whole `web` value closed on resume.
 */
function maxCodePoints(max: number, field: string): (text: string, ctx: z.RefinementCtx) => void {
  return (text, ctx) => {
    const length = codePointLength(text);
    if (length > max) ctx.addIssue({ code: "custom", message: `${field} is ${length} code points; the cap is ${max}` });
  };
}

/**
 * One stored read row. The title and URL are bounded by the caps the live exposure cuts to, in
 * the same code-point measure, so a row past them was not written by the tool that records
 * reads; `failClosedWeb` is the answer rather than a truncated row nobody vouched for.
 */
const WebReadSchema = z.object({
  seq: z.number().int().min(0),
  tool: z.enum(["web__search", "web__fetch"]),
  title: z.string().superRefine(maxCodePoints(WEB_READ_TITLE_MAX, "title")),
  url: z.string().superRefine(maxCodePoints(WEB_READ_URL_MAX, "url")),
  at: z.string(),
});

/**
 * The fields a stored `web` value carries: the three every build has written, plus the four
 * trust ones. The trust fields are OPTIONAL on purpose -- metadata written before they existed
 * stays readable (exposed, with no reads and no grant) instead of failing closed.
 */
const WebMetaFields = z.object({
  exposedAt: z.string().nullable(),
  seenUrls: z.array(z.string()).max(WEB_SEEN_URL_CAP),
  searches: z.number().int().min(0),
  reads: z.array(WebReadSchema).max(WEB_READ_CAP).optional(),
  readCount: z.number().int().min(0).optional(),
  trustedThrough: z.number().int().min(0).nullable().optional(),
  sandboxEscapeAllowed: z.boolean().optional(),
});

/** A stored `web` value as it arrives, before the cross-field rule is applied. */
type StoredWebMeta = z.infer<typeof WebMetaFields>;

/**
 * The rule that ties the trust fields together: a count vouched for, and any read row, must
 * name a read event the session actually counted. An absent `readCount` is zero, so a `web`
 * that names reads or a grant without a count describes state this session cannot have.
 */
function storedWebConsistent(web: StoredWebMeta, ctx: z.RefinementCtx): void {
  const readCount = web.readCount ?? 0;
  if (web.trustedThrough !== null && web.trustedThrough !== undefined && web.trustedThrough > readCount) {
    ctx.addIssue({
      code: "custom",
      message: `trustedThrough ${web.trustedThrough} is above readCount ${readCount}`,
      path: ["trustedThrough"],
    });
  }
  for (const [index, read] of (web.reads ?? []).entries()) {
    if (read.seq > readCount) {
      ctx.addIssue({
        code: "custom",
        message: `reads[${index}].seq ${read.seq} is above readCount ${readCount}`,
        path: ["reads", index, "seq"],
      });
    }
  }
}

/**
 * The stored form of a session's web exposure. `seenUrls` is bounded by the same cap the
 * live exposure keeps, so a snapshot written by a build that lost track of it cannot
 * exceed the bound on the way back in -- and the trust half is validated as one value, so a
 * `web` that disagrees with itself cannot restore a session as trusted.
 */
const WebMetaSchema = WebMetaFields.superRefine(storedWebConsistent);

type WebMeta = z.infer<typeof WebMetaSchema>;

const MetaObjectSchema = z.object({
  schemaVersion: z.literal(1),
  sessionId: z.string().min(1),
  cwd: z.string().min(1),
  mode: z.enum(SESSION_META_MODES),
  model: z.string().min(1),
  bashApproval: BashApprovalModeSchema,
  title: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string().nullable(),
  costUsd: z.number().optional(),
  web: WebMetaSchema.optional(),
});

/**
 * The exposure a malformed `web` value degrades to: still exposed, from the last time the
 * meta was written, with nothing pre-approved, no searches counted, no reads kept and no
 * trust granted. Failing closed matters more than the lost detail -- a session that read
 * hostile text must not come back looking as if it never did, and must not come back
 * holding a grant the malformed value asked for.
 */
function failClosedWeb(meta: Record<string, unknown>): WebMeta {
  return {
    exposedAt: firstString(meta.updatedAt, meta.createdAt),
    seenUrls: [],
    searches: 0,
    reads: [],
    readCount: 0,
    trustedThrough: null,
    sandboxEscapeAllowed: false,
  };
}

/** The first of `values` that is a timestamp string; `null` when none is. */
function firstString(...values: readonly unknown[]): string | null {
  for (const value of values) if (typeof value === "string") return value;
  return null;
}

/**
 * Replace a present-but-malformed `web` value with the fail-closed one, before the object
 * schema can reject it. Without this the whole meta would be unreadable
 * (`SESSION_META_UNREADABLE`) and the session's title, cost and history would go with it.
 *
 * The fallback reads the SIBLING `updatedAt` and `createdAt`, so this has to run on the
 * object rather than as a field-level `.catch`. An ABSENT `web` is left exactly as it is:
 * metadata written before the field existed stays readable and stays unexposed.
 */
function preprocessWeb(meta: unknown): unknown {
  if (typeof meta !== "object" || meta === null) return meta;
  const record = meta as Record<string, unknown>;
  if (record.web === undefined) return meta;
  if (WebMetaSchema.safeParse(record.web).success) return meta;
  return { ...record, web: failClosedWeb(record) };
}

export const MetaSchema = z.preprocess(preprocessWeb, MetaObjectSchema);

export type SessionMeta = Readonly<z.infer<typeof MetaSchema>>;
