import { z } from "zod";

/** Opt-in per-story profile routing; profiles come from routing.agents.profiles. */
export const StoryRouterConfigSchema = z.object({
  mode: z.enum(["off", "shadow", "apply"]).default("off"),
  precedence: z.enum(["router", "plan"]).default("router"),
  timeoutMs: z.number().int().positive().default(5_000),
});

export type StoryRouterConfig = z.infer<typeof StoryRouterConfigSchema>;

/** Built-in story classifier that picks a starting rung; shadow mode records the decision only. */
export const StoryClassifierConfigSchema = z
  .object({
    mode: z.enum(["off", "shadow", "apply"]).default("off"),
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
      .array(z.enum(["security_critical", "novel_algorithm"]))
      .refine((list) => new Set(list).size === list.length, {
        message: "routing.classifier.floorFlags lists a flag twice",
      })
      .default(["novel_algorithm"]),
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
