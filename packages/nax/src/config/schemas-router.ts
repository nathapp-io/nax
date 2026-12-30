import { z } from "zod";

/** Classifier flags that can lift an otherwise level-1 story to level 2. */
export const FLOOR_FLAGS = ["security_critical", "novel_algorithm"] as const;
export type FloorFlag = (typeof FLOOR_FLAGS)[number];

/**
 * Default floor: novel_algorithm only. The security_critical floor was dropped from the default after a
 * 1,523-run offline eval: every decision model flagged 41-65% of stories security-critical and the
 * flag did not predict fix rounds or time, so it blocked the fast tier for most stories for no gain.
 */
export const DEFAULT_FLOOR_FLAGS: readonly FloorFlag[] = ["novel_algorithm"];

/** Opt-in per-story profile routing; profiles come from routing.agents.profiles. */
export const StoryRouterConfigSchema = z.object({
  mode: z.enum(["off", "shadow", "apply"]).default("off"),
  precedence: z.enum(["router", "plan"]).default("router"),
  timeoutMs: z.number().int().positive().default(5_000),
});

export type StoryRouterConfig = z.infer<typeof StoryRouterConfigSchema>;

/** Built-in story classifier that picks a starting rung; shadow mode records the decision only, apply mode starts stories on it. */
export const StoryClassifierConfigSchema = z
  .object({
    mode: z.enum(["off", "shadow", "apply"]).default("off"),
    /**
     * In apply mode, which starting tier wins when the PRD has a planner profile pick: "classifier"
     * starts every story on the classifier's rung; "plan" keeps the planner's pick
     * (`routing.profileModelTier`) over the classifier.
     */
    precedence: z.enum(["classifier", "plan"]).default("classifier"),
    /**
     * Classifier model as "provider/model", or an ordered fallback list of them: the next model is
     * tried only when the previous one gives no usable answer.
     */
    model: z
      .union([
        z.string().trim().min(1),
        z
          .array(z.string().trim().min(1))
          .min(1)
          .refine((list) => new Set(list).size === list.length, {
            message: "routing.classifier.model lists a model twice",
          }),
      ])
      .optional(),
    timeoutMs: z.number().int().positive().default(5_000),
    minConfidence: z.number().min(0).max(1).default(0.5),
    fallbackLevel: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
    /**
     * Flags that lift an otherwise level-1 story to level 2. Default novel_algorithm only; add
     * security_critical to restore the earlier floor, or [] for no floor.
     */
    floorFlags: z
      .array(z.enum(FLOOR_FLAGS))
      .refine((list) => new Set(list).size === list.length, {
        message: "routing.classifier.floorFlags lists a flag twice",
      })
      .default([...DEFAULT_FLOOR_FLAGS]),
    /**
     * A story with at least this many acceptance criteria never gets level 1; it is lifted to level 2.
     * Unset means no such floor. It acts on a confident answer only: a fallback decision records
     * fallbackLevel as it is, and in apply mode such a story follows its normal routing. Run data:
     * stories with 10 or more criteria that the classifier started on the fast tier failed their
     * first spec check 37% of the time, against 9% on the balanced tier.
     */
    floorAcCount: z.number().int().min(1).optional(),
    /** Difficulty scale 0..3: at or above level2At picks level 2, at or above level3At picks level 3. */
    thresholds: z
      .object({
        level2At: z.number().min(0).max(3).default(1),
        level3At: z.number().min(0).max(3).default(2),
      })
      .prefault({}),
  })
  .refine((cfg) => cfg.thresholds.level3At >= cfg.thresholds.level2At, {
    path: ["thresholds"],
    message: "thresholds.level3At must be >= level2At",
  });

export type StoryClassifierConfig = z.infer<typeof StoryClassifierConfigSchema>;
