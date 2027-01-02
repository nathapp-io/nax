export type { StoryRouterOutcome } from "./story-router";
export { consultStoryRouter } from "./story-router";

// Core types

export type { ComplexityMapping } from "./calibrate/band-stats";
// Calibration primitives (US-002 + US-003)
export { computeBandStats } from "./calibrate/band-stats";
export { buildProposalArtifact, proposeAdjustments } from "./calibrate/propose";
export type {
  BandStat,
  CalibrationProposal,
  CalibrationThresholds,
  KeywordHint,
  ProposalArtifact,
  SkippedBand,
  TierAdjustment,
} from "./calibrate/types";
export type { OperatingTierInput, OperatingTierResult } from "./operating-tier";
// SSOT for the profile/escalation/persisted tier precedence — shared by the
// routing stage and the executor's pre-classification preview (#1575).
export { resolveOperatingTier } from "./operating-tier";
export type { RoutingContext, RoutingDecision, RoutingStrategy } from "./router";
// Main routing functions
export {
  classifyComplexity,
  complexityToModelTier,
  complexityToRungAgent,
  determineTestStrategy,
  isSecurityCriticalStory,
  keywordRoute,
  resolveRouting,
} from "./router";
