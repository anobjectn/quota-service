// Phase 4 — token/cost estimation + recommend_model.
//
// Honest framing carried over from the plan doc: precise pre-estimation is
// impossible. This is a coarse heuristic, not a token-accurate predictor.
//
// ---------------------------------------------------------------------------
// CALIBRATION PROVENANCE (v1.5 — heuristic buckets, empirically-bounded range)
// ---------------------------------------------------------------------------
// The TASK_PROFILE_TOKEN_RANGES below are not pure guesses: they are read off
// a real distribution of per-session token totals from the 297 main Claude
// Code sessions of the 60 days before 2026-12-24 (~/.claude/projects/**/*.jsonl,
// subagents excluded). Each total is input_tokens + output_tokens + the
// largest cache_read_input_tokens, as a proxy for "tokens moved":
//   p5=82,399   p10=103,090  p25=126,291  p50=158,247  p75=217,621
//   p85=293,761 p90=362,465  p95=574,527
// The first analysis (119 sessions, 2026-07-13) had p50=73,399, so expect these
// numbers to go stale again.
// Those percentiles set the low/typical/high bounds below, but the
// task-profile LABELS (small_fix vs feature vs large_refactor vs research)
// are still hand-assigned — the transcripts carry no ground-truth task-type
// field, so there was no way to bucket sessions by profile automatically in
// the time available. This is why it's "v1.5" rather than a full v2:
// the range envelope is data-informed, the bucket assignment is not.
//
// TODO (real v2, deferred — not attempted, more than the ~1h budget):
//   - Add a lightweight task-profile label captured at plan-review-execute
//     time (Plan C's gate already classifies a profile per plan/phase) and
//     correlate it with the session's actual token total after the fact,
//     to replace the hand-assigned buckets with real per-profile stats.
//   - Cross-reference Codex equivalents: ~/.codex/sessions/**/*.jsonl
//     (rollout format — token accounting lives in a different shape than
//     Claude Code's `usage` blocks; the Codex collector at
//     src/collectors/codex.ts already knows how to tail these for its 5h-
//     window fallback and would be the natural place to reuse that parsing).
//   - Re-run the same percentile analysis periodically as more sessions
//     accumulate; the one-off numbers above will go stale.
// ---------------------------------------------------------------------------

import type { Provider, WindowQuota } from "./types";
import type { UsageReport, ProviderReport } from "./present";
import {
  ALL_GEMINI_IDENTITY,
  coerceModelIdentity,
  identityConstrainsModel,
  modelIdIdentity,
  widenUnknownGeminiModel,
  type ModelIdentity,
} from "./model-identity";

export type TaskProfile = "small_fix" | "feature" | "large_refactor" | "research";

export type ModelTier = "light" | "mid" | "frontier";

export interface TokenRange {
  low: number;
  typical: number;
  high: number;
}

export const TASK_PROFILES: TaskProfile[] = ["small_fix", "feature", "large_refactor", "research"];

/** v1.5 hand-tuned constants — see calibration note above for provenance. */
export const TASK_PROFILE_TOKEN_RANGES: Record<TaskProfile, TokenRange> = {
  small_fix: { low: 80_000, typical: 100_000, high: 125_000 }, // p5, p10, p25
  feature: { low: 125_000, typical: 160_000, high: 220_000 }, // p25, p50, p75
  large_refactor: { low: 220_000, typical: 360_000, high: 575_000 }, // p75, p90, p95
  research: { low: 100_000, typical: 160_000, high: 295_000 }, // p10, p50, p85
};

export const TASK_PROFILE_DESCRIPTIONS: Record<TaskProfile, string> = {
  small_fix: "Small fix — single file, low ambiguity, mechanical change.",
  feature: "Light feature work — scoped changes across a few files.",
  large_refactor: "Large refactor / architecture — high blast radius, many files.",
  research: "Research / investigation — read-heavy, exploratory, output-light.",
};

/** Maps each task profile to model-rubric.md's tiering vocabulary, so this
 * estimator and Plan C's pre-flight gate agree on terms. */
export const TASK_PROFILE_RUBRIC_TIER: Record<TaskProfile, ModelTier> = {
  small_fix: "light",
  feature: "mid",
  large_refactor: "frontier",
  research: "frontier",
};

/** Hand-tuned, NOT data-derived: relative token-hungriness of a tier's
 * typical model relative to "mid" as baseline (frontier models tend to
 * think/write more per turn; light models are terser). */
const MODEL_TIER_MULTIPLIER: Record<ModelTier, number> = {
  light: 0.7,
  mid: 1.0,
  frontier: 1.3,
};

export interface CostEstimate {
  taskProfile: TaskProfile;
  description: string;
  rubricTier: ModelTier;
  tokenRangeByTier: Record<ModelTier, TokenRange>;
  calibration: {
    method: "v1.5-heuristic-bucket-empirical-bound";
    note: string;
    sourcePaths: string[];
  };
}

function scaleRange(range: TokenRange, multiplier: number): TokenRange {
  return {
    low: Math.round(range.low * multiplier),
    typical: Math.round(range.typical * multiplier),
    high: Math.round(range.high * multiplier),
  };
}

export function estimateCost(taskProfile: TaskProfile): CostEstimate {
  const base = TASK_PROFILE_TOKEN_RANGES[taskProfile];
  const tokenRangeByTier: Record<ModelTier, TokenRange> = {
    light: scaleRange(base, MODEL_TIER_MULTIPLIER.light),
    mid: scaleRange(base, MODEL_TIER_MULTIPLIER.mid),
    frontier: scaleRange(base, MODEL_TIER_MULTIPLIER.frontier),
  };
  return {
    taskProfile,
    description: TASK_PROFILE_DESCRIPTIONS[taskProfile],
    rubricTier: TASK_PROFILE_RUBRIC_TIER[taskProfile],
    tokenRangeByTier,
    calibration: {
      method: "v1.5-heuristic-bucket-empirical-bound",
      note:
        "Ranges are percentiles of real per-session token totals from 297 Claude Code sessions (60 days to 2026-12-24); task-profile labels are hand-assigned, not derived. See comment block in src/estimation.ts for full methodology and the real v2 TODO.",
      sourcePaths: ["~/.claude/projects/**/*.jsonl", "~/.codex/sessions/**/*.jsonl (not yet cross-referenced)"],
    },
  };
}

export function isValidTaskProfile(v: unknown): v is TaskProfile {
  return typeof v === "string" && (TASK_PROFILES as string[]).includes(v);
}

// ---------------------------------------------------------------------------
// recommend_model
// ---------------------------------------------------------------------------

// Trust and task fit are hard constraints. Quota only ranks these options.
// Model names are display labels for the caller, not invocation IDs.
const MODELS = {
  astra: { provider: "codex", model: "Astra 6.3" },
  luna: { provider: "codex", model: "Luna" },
  fable: { provider: "anthropic", model: "Fable 5.2" },
  opus: { provider: "anthropic", model: "Opus" },
  sonnet: { provider: "anthropic", model: "Sonnet" },
  haiku: { provider: "anthropic", model: "Haiku" },
  neon: { provider: "antigravity", model: "Gemini 4 Neon" },
} as const;
type Choice = { id: keyof typeof MODELS; effort?: "low" | "max" };
const PREFERENCES: Record<TaskProfile, Choice[]> = {
  small_fix: [
    { id: "sonnet" }, { id: "luna", effort: "max" }, { id: "astra", effort: "low" },
    { id: "opus", effort: "low" }, { id: "neon", effort: "low" }, { id: "haiku" },
  ],
  feature: [
    { id: "astra", effort: "low" }, { id: "luna", effort: "max" },
    { id: "opus", effort: "low" }, { id: "fable", effort: "low" },
    { id: "neon", effort: "low" }, { id: "sonnet" }, { id: "haiku" },
  ],
  large_refactor: [{ id: "astra" }, { id: "fable" }, { id: "opus" }, { id: "neon" }],
  research: [{ id: "fable" }, { id: "astra" }, { id: "opus" }],
};

// Recognized scopes stay separate even for models outside the task preferences.
const ANTIGRAVITY_MODEL_IDS = new Set(["gemini-3.8-flash", "gemini-4-argon", "gemini-4-neon"]);

interface ProviderHeadroom {
  provider: Provider;
  /** 0-100, null if unknown (stale/unavailable/no data) */
  headroomPercent: number | null;
  status: ProviderReport["status"];
  constraint: string | null;
  flagged: boolean;
  flagReason: string | null;
}

/** Returns each model window's identity. Snapshots from the Antigravity
 * collector carry one identity per window in `extra.modelWindowIdentity`, and
 * that record is authoritative: a window it lists without an identity (a
 * partner pool) binds no candidate. A window it does not list, and every
 * window of a snapshot without the record, binds every Gemini candidate. A
 * Gemini model ID that no Antigravity candidate holds also binds every Gemini
 * candidate (see `widenUnknownGeminiModel`). */
function modelWindowIdentityLookup(extra: Record<string, unknown> | undefined): (name: string) => ModelIdentity {
  const typed = extra?.modelWindowIdentity;
  const record =
    typed && typeof typed === "object" && !Array.isArray(typed) ? (typed as Record<string, unknown>) : {};
  return (name) =>
    Object.hasOwn(record, name)
      ? widenUnknownGeminiModel(coerceModelIdentity(record[name]), ANTIGRAVITY_MODEL_IDS)
      : ALL_GEMINI_IDENTITY;
}

// Provider totals include shared windows. For model-only Gemini snapshots,
// report the tightest text window but never lend it to an unrelated model.
function computeHeadroom(report: ProviderReport, asOf: number, model?: string): ProviderHeadroom {
  const { provider, status, snapshot } = report;
  const result: ProviderHeadroom = {
    provider, status, headroomPercent: null, constraint: null,
    flagged: status !== "ok" || !snapshot,
    flagReason: !snapshot ? report.error ?? "no data collected yet"
      : status !== "ok" ? report.error ?? "no fresh data" : null,
  };
  if (!snapshot || status === "unavailable" || status === "unknown") return result;

  // A successful collector read can still describe the previous cycle.
  // Check every applicable window, even when another one has less left.
  function consider(label: string, window: WindowQuota | null) {
    if (!window || !Number.isFinite(window.usedPercent)) return;
    if (window.resetsAt != null && window.resetsAt <= asOf) {
      result.flagged = true;
      result.flagReason ??= `Awaiting update for ${label}`;
    }
    const left = 100 - window.usedPercent;
    if (result.headroomPercent == null || left < result.headroomPercent) {
      result.headroomPercent = left;
      result.constraint = label;
    }
  }
  if (snapshot.kind === "pool") {
    consider("pool", { usedPercent: snapshot.pool.usedPercent, resetsAt: snapshot.pool.refreshesAt });
  } else {
    consider("5h window", snapshot.fiveHour);
    consider("weekly window", snapshot.weekly);
    const entries = Object.entries(snapshot.modelWindows ?? {});
    if (provider === "antigravity") {
      const identityOf = modelWindowIdentityLookup(snapshot.extra);
      const candidate = model ? modelIdIdentity(model) : null;
      const hasPrimary = result.headroomPercent !== null;
      for (const [name, window] of entries) {
        const identity = identityOf(name);
        const applies = candidate ? identityConstrainsModel(identity, candidate)
          : identity.family === ALL_GEMINI_IDENTITY.family && (!hasPrimary || identity.model === null);
        if (applies) consider(/window$/i.test(name) ? name : `${name} window`, window);
      }
    } else if (provider === "anthropic" && model) {
      const scope = new RegExp(`\\b${model}\\b`, "i");
      for (const [name, window] of entries) {
        // The collector falls back to model IDs. Unlike hyphens, underscores
        // count as word characters, so normalize them only for matching.
        if (scope.test(name.replaceAll("_", " "))) consider(/window$/i.test(name) ? name : `${name} window`, window);
      }
    }
  }
  if (result.flagged && status === "ok") result.headroomPercent = null;
  return result;
}

export function measureGeminiHeadroom(report: ProviderReport, modelId: string, asOf = report.capturedAt ?? 0) {
  return computeHeadroom(report, asOf, modelId);
}

export interface RecommendationCandidate {
  provider: Provider;
  /** The task estimate tier, independent of the selected model and effort. */
  tier: ModelTier;
  model: string;
  effort: "low" | "max" | null;
  headroomPercent: number;
  constraint: string | null;
  // Preserve the original response shape. Only current readings qualify.
  dataStatus: "ok";
  flagged: false;
  flagReason: null;
}

export interface RecommendModelResult {
  taskProfile: TaskProfile;
  estimate: CostEstimate;
  headroomByProvider: ProviderHeadroom[];
  recommendation: RecommendationCandidate | null;
  reason: string;
  alternates: RecommendationCandidate[];
  warnings: string[];
  /** Enabled usage-credits balance with remaining headroom, surfaced as a
   * manual-fallback note (same spirit as Warp's manual add-on-credit entry)
   * — never factored into automated ranking/spending. */
  usageCreditsNote: string | null;
}

const RESERVE = 5;
const LOW_CAPACITY = 15;
const PREFER_TASK_ORDER_ABOVE = 40;

function needsResearchFallback(candidates: RecommendationCandidate[], opusLeft: number) {
  if (candidates.some(c => c.provider === "codex" && c.headroomPercent > LOW_CAPACITY)) return false;
  const fable = candidates.find(c => c.model === MODELS.fable.model);
  return !fable || (fable.headroomPercent <= PREFER_TASK_ORDER_ABOVE && fable.headroomPercent < opusLeft);
}

export function recommendModel(taskProfile: TaskProfile, usage: UsageReport): RecommendModelResult {
  const estimate = estimateCost(taskProfile);
  const headroomByProvider = usage.providers.map(p => computeHeadroom(p, usage.generatedAt));
  const choices = PREFERENCES[taskProfile];
  const warnings = headroomByProvider
    .filter(h => h.flagged)
    .map(h => h.status === "ok" ? `${h.provider} · ${h.flagReason}` : `${h.provider} readings are ${h.status}. Excluded from recommendations.`);
  const warned = new Map(headroomByProvider.map(h => [h.provider, new Set([h.flagReason])]));

  // Use the dashboard's caution and critical boundaries. Above 40% a
  // marginal quota difference never overrides the order for this task.
  let candidates: RecommendationCandidate[] = [];
  for (const { id, effort } of choices) {
    const { provider, model } = MODELS[id];
    const report = usage.providers.find(p => p.provider === provider);
    if (!report || report.status !== "ok") continue;
    const h = provider === "antigravity"
      ? measureGeminiHeadroom(report, "gemini-4-neon", usage.generatedAt)
      : computeHeadroom(report, usage.generatedAt, id);
    if (h.flagged) {
      const reasons = warned.get(provider)!;
      if (!reasons.has(h.flagReason)) {
        warnings.push(`${model} · ${h.flagReason}`);
        reasons.add(h.flagReason);
      }
      continue;
    }
    const left = h.headroomPercent;
    if (left == null || !Number.isFinite(left) || left <= RESERVE) continue;

    if (id === "haiku") {
      if (candidates.some(c => c.headroomPercent > LOW_CAPACITY)) continue;
      candidates = candidates.filter(c => c.provider !== "anthropic");
    }
    if (taskProfile === "research" && id === "opus" && !needsResearchFallback(candidates, left)) continue;
    candidates.push({
      provider, tier: estimate.rubricTier, model, effort: effort ?? null,
      headroomPercent: left, constraint: h.constraint, dataStatus: report.status,
      flagged: false, flagReason: null,
    });
  }
  // Stable sort keeps task preference order when there is ample capacity.
  const priority = (c: RecommendationCandidate) => c.headroomPercent > PREFER_TASK_ORDER_ABOVE ? 100 : c.headroomPercent;
  candidates.sort((a, b) => priority(b) - priority(a));
  const top = candidates[0] ?? null;
  const alternates = candidates.slice(1);
  let reason = !usage.providers.length ? "No providers enabled." : "No preferred model has a current reading with more than 5% remaining. Check the quota windows and reset times.";
  if (top) {
    const left = top.headroomPercent;
    const why = top.model === MODELS.haiku.model ? "Conserve Anthropic capacity"
      : top.model === MODELS.opus.model && taskProfile === "research" ? "Fable capacity is limited"
      : left <= PREFER_TASK_ORDER_ABOVE ? "Best remaining capacity among your choices"
      : "Preferred for this task";
    reason = `${why}. ${Number(left.toFixed(1))}% left on the ${top.constraint ?? "limiting window"}.`;
    if (left <= LOW_CAPACITY) warnings.push("Capacity is low. Check the reset time before starting.");
  }

  const usageCreditsNote = buildUsageCreditsNote(usage);

  return {
    taskProfile,
    estimate,
    headroomByProvider,
    recommendation: top,
    reason,
    alternates,
    warnings,
    usageCreditsNote,
  };
}

/** Flags an enabled, non-exhausted usage-credits balance as a manual fallback
 * note — mirrors how Warp's manual add-on credits show up as informational
 * only. Never used to influence ranking or trigger any spend. */
function buildUsageCreditsNote(usage: UsageReport): string | null {
  for (const p of usage.providers) {
    const snapshot = p.snapshot;
    if (!snapshot || snapshot.kind !== "window") continue;
    const credits = snapshot.usageCredits;
    if (!credits || !credits.enabled) continue;
    const remaining = credits.limitAmount != null ? credits.limitAmount - credits.spentAmount : null;
    if (remaining == null || remaining <= 0) continue;
    const limitStr = credits.limitAmount != null ? credits.limitAmount.toFixed(2) : "?";
    return (
      `${p.provider} usage credits enabled: $${credits.spentAmount.toFixed(2)} spent of $${limitStr} ${credits.currency}` +
      ` ($${remaining.toFixed(2)} remaining) — manual fallback only, never auto-spent.`
    );
  }
  return null;
}
