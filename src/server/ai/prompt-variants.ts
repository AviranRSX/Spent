import "server-only";

import { BASELINE_RENDER, type RenderOptions } from "./prompt-render";

export interface PromptVariant {
  id: "V0" | "V1" | "V2" | "V3" | "V4" | "V5" | "V6" | "V7" | "V8" | string;
  render: RenderOptions;
  confidenceRubric: "baseline" | "anchored";
  examples: { k: number } | null;
  samples: { k: number; temperature: number } | null;
  crossKindSigned: boolean;
  requiresConventions: boolean;
  categoryDescriptionOverrides: Record<string, string> | null;
}

function variant(id: string, changes: Partial<Omit<PromptVariant, "id">> = {}): PromptVariant {
  const base: PromptVariant = {
    id,
    render: { ...BASELINE_RENDER },
    confidenceRubric: "baseline",
    examples: null,
    samples: null,
    crossKindSigned: false,
    requiresConventions: false,
    categoryDescriptionOverrides: null,
  };
  return { ...base, ...changes, render: { ...base.render, ...changes.render } };
}

function deepFreeze(v: PromptVariant): PromptVariant {
  Object.freeze(v.render);
  if (v.examples) Object.freeze(v.examples);
  if (v.samples) Object.freeze(v.samples);
  if (v.categoryDescriptionOverrides) Object.freeze(v.categoryDescriptionOverrides);
  return Object.freeze(v);
}

// V4's overrides stay null here: the benchmark CLI fills them from
// data/eval/conventions.json, which holds the household's own conventions.
export const VARIANTS: Record<string, PromptVariant> = Object.freeze(
  Object.fromEntries(
    [
      variant("V0"),
      variant("V1", { render: { ...BASELINE_RENDER, dedupeSegments: true, includeDetails: true } }),
      variant("V2", { render: { ...BASELINE_RENDER, includeDirection: true, includeSource: true } }),
      variant("V3", { render: { ...BASELINE_RENDER, includeDayOfMonth: true } }),
      variant("V4", { requiresConventions: true }),
      variant("V5", { examples: { k: 5 } }),
      variant("V6", { samples: { k: 5, temperature: 0.7 } }),
      variant("V7", { confidenceRubric: "anchored" }),
      variant("V8", { crossKindSigned: true }),
    ].map((v) => [v.id, deepFreeze(v)])
  )
);

/**
 * Union of the variants' switches: booleans OR, the anchored rubric if any
 * variant uses it, and for examples, samples and description overrides the
 * later id with a non-null value wins. Returns a fresh, mutable copy.
 */
export function combineVariants(ids: string[]): PromptVariant {
  const parts = ids.map((id) => {
    const found = Object.prototype.hasOwnProperty.call(VARIANTS, id) ? VARIANTS[id] : undefined;
    if (!found) throw new Error(`Unknown prompt variant: ${id}`);
    return found;
  });
  const combined = variant(ids.join("+"));
  for (const part of parts) {
    for (const key of Object.keys(combined.render) as Array<keyof RenderOptions>) {
      combined.render[key] = combined.render[key] || part.render[key];
    }
    if (part.confidenceRubric === "anchored") combined.confidenceRubric = "anchored";
    if (part.examples) combined.examples = { ...part.examples };
    if (part.samples) combined.samples = { ...part.samples };
    combined.crossKindSigned = combined.crossKindSigned || part.crossKindSigned;
    combined.requiresConventions = combined.requiresConventions || part.requiresConventions;
    if (part.categoryDescriptionOverrides) {
      combined.categoryDescriptionOverrides = { ...part.categoryDescriptionOverrides };
    }
  }
  return combined;
}

/**
 * The prompt production uses: V1 (deduped description segments, details)
 * plus V8 (signed leaves of the other kind), chosen by the v2 benchmark.
 * V4's conventions are not stored here: in production they live in the
 * household's own category descriptions, which the prompt already sends.
 */
export const PRODUCTION_PROMPT_VARIANT: PromptVariant = deepFreeze(
  Object.assign(combineVariants(["V1", "V8"]), { id: "V1+V4+V8" })
);
