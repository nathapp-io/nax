import {
  rejectDeadQualityFlags,
  rejectLegacyAgentKeys,
  rejectLegacyRectificationKeys,
  rejectRemovedPlanModes,
  validatePermissionsBlock,
} from "./config-guards";

/**
 * The checks every fully merged raw config must pass before the schema reads it: root, package and
 * bake-off contestant alike. They run before the strip and the parse, which would drop these keys
 * silently, and after the merge, because two valid layers can contradict each other.
 */
export function rejectInvalidMergedConfig(merged: Record<string, unknown>): void {
  // ADR-012 Phase 6 — pre-migration agent keys get a migration pointer.
  rejectLegacyAgentKeys(merged);
  // The four attempt-cap keys once split across quality.autofix and execution.rectification.
  rejectLegacyRectificationKeys(merged);
  rejectDeadQualityFlags(merged);
  rejectRemovedPlanModes(merged);
  // The block is enforced now, so validate it rather than reject it.
  validatePermissionsBlock(merged);
}
