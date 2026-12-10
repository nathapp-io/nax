/** A full Git object ID has exactly 40 (SHA-1) or 64 (SHA-256) hex digits. */
function fullObjectId(hex: string): string {
  return `(?:${hex}{40}|${hex}{64})`;
}

export const OBJECT_ID_SOURCE = fullObjectId("[0-9a-f]");
export const OBJECT_ID = new RegExp(`^${OBJECT_ID_SOURCE}$`);
export const MIXED_CASE_OBJECT_ID_SOURCE = fullObjectId("[0-9a-fA-F]");
export const MIXED_CASE_OBJECT_ID = new RegExp(`^${MIXED_CASE_OBJECT_ID_SOURCE}$`);
