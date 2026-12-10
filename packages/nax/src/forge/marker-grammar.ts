import { OBJECT_ID_SOURCE } from "@/utils/git-object-id";

/** Leaf marker grammar shared by ownership helpers and forge readers. */
export const TOP_LEVEL_MARKER_KEYS = [
  "summary",
  "w-index",
  "w-evidence",
  "fix-summary",
  "w-coverage",
  "w-ci-waiver",
] as const;

/** The canonical key of one bot push record: the prefix and the push's full object ID, nothing else. */
const PUSH_RECORD_KEY = new RegExp(`^push-${OBJECT_ID_SOURCE}$`);

/** The key of one reviewed head's carried-findings record, for the same reason: it names its head. */
const CARRIED_RECORD_KEY = new RegExp(
  `^w-carry(?:-incomplete:${OBJECT_ID_SOURCE}(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|:${OBJECT_ID_SOURCE})$`,
);

/** A key whose comment is a top-level one: a fixed key, or one record's own key. */
export function isTopLevelMarkerKey(key: string): boolean {
  return (
    TOP_LEVEL_MARKER_KEYS.some((known) => known === key) || PUSH_RECORD_KEY.test(key) || CARRIED_RECORD_KEY.test(key)
  );
}

const MARKER_KEY_PATTERN = "[A-Za-z0-9._:-]{1,128}";
export const markerPattern = (): RegExp => new RegExp(`<!-- nax-bot:v1 key=(${MARKER_KEY_PATTERN}) -->`, "g");
const MARKER_KEY = new RegExp(`^${MARKER_KEY_PATTERN}$`);

export function isNaxBotMarkerKey(key: string): boolean {
  return MARKER_KEY.exec(key)?.[0] === key;
}

/** Return the last valid v1 marker; a marker alone does not establish ownership. */
export function parseNaxBotMarker(body: string): { key: string } | null {
  const pattern = markerPattern();
  let result: { key: string } | null = null;
  for (const match of body.matchAll(pattern)) {
    const key = match[1];
    if (key !== undefined) result = { key };
  }
  return result;
}
