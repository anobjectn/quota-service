// Orchestrates running collectors and persisting results, honoring each
// provider's polite-polling floor. Used by both the on-demand CLI
// (collect-on-query) and the foreground server's poll loop.

import { ENABLED_PROVIDERS } from "./config";
import type { Database } from "bun:sqlite";
import { getLatestSnapshot, getLatestSnapshotWithData, getProviderHealth, getRecentSnapshotErrors, recordProviderAttempt, saveResetCredits, saveSnapshot } from "./db";
import { collectAnthropic, ANTHROPIC_POLL_FLOOR_MS } from "./collectors/anthropic";
import { collectAntigravity, ANTIGRAVITY_POLL_FLOOR_MS } from "./collectors/antigravity";
import { collectCodexFromApi, collectCodexResetCredits } from "./collectors/codex";
import { collectWarp } from "./collectors/warp";
import type { CollectorResult, Provider } from "./types";

/** CodexBar-style politeness floor for Codex's undocumented network path; the file tactic has no floor. */
const CODEX_API_POLL_FLOOR_MS = 60_000;
/** Warp's read is a cheap local `defaults read` with no politeness concern,
 * but it still needs a floor for the staleness-rule multiplier below (a
 * provider whose data age exceeds ~3x this must render "stale"). */
const WARP_READ_FLOOR_MS = 60_000;

/** Per-provider poll floors, shared with present.ts for the staleness rule
 * (data age > 3x floor => force "stale" regardless of collector status). */
export const POLL_FLOORS_MS: Record<Provider, number> = {
  codex: CODEX_API_POLL_FLOOR_MS,
  anthropic: ANTHROPIC_POLL_FLOOR_MS,
  warp: WARP_READ_FLOOR_MS,
  antigravity: ANTIGRAVITY_POLL_FLOOR_MS,
};

/** Hard ceiling on a single collect-on-query re-collect attempt so an HTTP/
 * MCP/CLI read can never hang waiting on a wedged network call — this is on
 * top of (not instead of) each collector's own internal fetch timeout, as a
 * second line of defense. */
const COLLECT_ATTEMPT_TIMEOUT_MS = 12_000;
/** Tighter ceiling for Codex banked reset credits so a stalled credits endpoint
 * cannot double /usage latency or trip downstream caller timeouts. */
const CODEX_RESET_CREDITS_TIMEOUT_MS = 6_000;
/** Minimum spacing between automatic re-polls triggered solely because a cached
 * window passed its resetsAt timestamp, preventing tight loops when a provider
 * keeps failing after reset. */
const EXPIRED_WINDOW_RETRY_COOLDOWN_MS = 15_000;
/** Minimum spacing between forced refreshes per provider so even authorized
 * callers cannot hammer upstream APIs in a tight loop. */
export const FORCED_REFRESH_MIN_INTERVAL_MS = 10_000;
/** Stricter forced-refresh floor for Anthropic, whose usage endpoint rate-limits
 * aggressively below its 180 s polite floor (observed 429 streaks lasted 6–16 h). */
export const ANTHROPIC_FORCED_REFRESH_MIN_INTERVAL_MS = 60_000;

/** Ceiling for the Anthropic rate-limit back-off. Observed 429 streaks lasted
 * 6 to 16 hours while the collector retried every ~3.5 minutes; each retry
 * spends a request against the same rate limit. */
const ANTHROPIC_RATE_LIMIT_MAX_BACKOFF_MS = 20 * 60_000;
const RATE_LIMIT_ERROR = /\bHTTP 429\b/;

/** The Anthropic poll floor, doubled for each consecutive HTTP 429 at the
 * head of the history (6m, 12m, then the 20m ceiling). Derived from stored
 * rows so the back-off survives a restart and applies to every caller. */
export function anthropicPollFloorMs(db: Database): number {
  let consecutive = 0;
  for (const error of getRecentSnapshotErrors(db, "anthropic", 8)) {
    if (!error || !RATE_LIMIT_ERROR.test(error)) break;
    consecutive += 1;
  }
  if (consecutive === 0) return ANTHROPIC_POLL_FLOOR_MS;
  return Math.min(ANTHROPIC_POLL_FLOOR_MS * 2 ** consecutive, ANTHROPIC_RATE_LIMIT_MAX_BACKOFF_MS);
}

export type CollectOptions = {
  force?: boolean;
  /** When false (used by /usage), Codex banked reset credits refresh in the
   * background instead of delaying the usage payload if the credits endpoint is slow. */
  awaitResetCredits?: boolean;
};

/** Returns the latest `resetsAt` timestamp among windows that passed their reset
 * after the snapshot was captured, or `null` if none have expired since capture. */
export function latestExpiredResetAt(result: CollectorResult | null, now = Date.now()): number | null {
  const snapshot = result?.snapshot;
  if (!result || !snapshot || snapshot.kind !== "window") return null;
  const windows = [
    snapshot.fiveHour,
    snapshot.weekly,
    ...(snapshot.modelWindows ? Object.values(snapshot.modelWindows) : []),
  ];
  let latest: number | null = null;
  for (const window of windows) {
    if (
      window !== null &&
      typeof window.resetsAt === "number" &&
      Number.isFinite(window.resetsAt) &&
      window.resetsAt <= now &&
      result.capturedAt < window.resetsAt
    ) {
      latest = latest === null ? window.resetsAt : Math.max(latest, window.resetsAt);
    }
  }
  return latest;
}

function getProviderHealthSafe(db: Database, provider: Provider) {
  try {
    return getProviderHealth(db, provider);
  } catch {
    // Minimal test databases may only create the snapshots table.
    return null;
  }
}

function getLastGoodSnapshot(db: Database, provider: Provider): CollectorResult | null {
  try {
    return getLatestSnapshotWithData(db, provider);
  } catch {
    return null;
  }
}

/** Tracks the completion timestamp of the latest live collector attempt per
 * `(db, provider)` so a forced caller queued behind a live polite run that took
 * longer than `FORCED_REFRESH_MIN_INTERVAL_MS` reuses that fresh/settled attempt
 * instead of immediately issuing a second upstream call. */
const LIVE_ATTEMPT_COMPLETED_AT = new WeakMap<Database, Map<Provider, number>>();

function recordLiveAttemptCompleted(db: Database, provider: Provider, completedAt: number): void {
  let byProvider = LIVE_ATTEMPT_COMPLETED_AT.get(db);
  if (!byProvider) {
    byProvider = new Map();
    LIVE_ATTEMPT_COMPLETED_AT.set(db, byProvider);
  }
  byProvider.set(provider, completedAt);
}

function getLastLiveAttemptCompletedAt(db: Database, provider: Provider): number {
  return LIVE_ATTEMPT_COMPLETED_AT.get(db)?.get(provider) ?? 0;
}

export function isWithinFloor(
  db: Database,
  provider: Provider,
  cached: CollectorResult | null,
  floorMs: number,
  opts: { force?: boolean; rateLimited?: boolean } = {},
  now = Date.now(),
): boolean {
  if (!cached) return false;
  const health = getProviderHealthSafe(db, provider);
  const lastAttempt = health?.lastAttemptAt ?? (!cached.snapshot ? cached.capturedAt : null);
  // Active 429 rate-limit backoff stays in effect even on forced refreshes so
  // clicking Refresh repeatedly during a rate-limit window does not extend it.
  if (opts.force && !opts.rateLimited) {
    const minIntervalMs =
      provider === "anthropic" ? ANTHROPIC_FORCED_REFRESH_MIN_INTERVAL_MS : FORCED_REFRESH_MIN_INTERVAL_MS;
    const completedAt = getLastLiveAttemptCompletedAt(db, provider);
    const completedAnchor = completedAt <= now ? completedAt : 0;
    const recentAttempt = Math.max(lastAttempt ?? 0, cached.capturedAt, completedAnchor);
    return now - recentAttempt < minIntervalMs;
  }
  // Measure the normal polite floor from the later of the cached snapshot and the
  // last recorded attempt, so a failed/timed-out post-reset attempt that retained an
  // older cached row still enforces the full floorMs instead of retrying immediately
  // once the original snapshot ages past floorMs.
  const floorAnchor = Math.max(cached.capturedAt, lastAttempt ?? 0);
  if (now - floorAnchor >= floorMs) return false;
  // Evaluate reset expiry against the last-good reading that reports actually
  // display, so a failed attempt row (snapshot: null) does not hide an expired window.
  // Bypass the normal floor at most once per reset (only if no attempt started
  // at or after the expired resetsAt), plus the 15 s retry cooldown as a second guard.
  const windowSource = cached.snapshot ? cached : getLastGoodSnapshot(db, provider);
  const expiredAt = latestExpiredResetAt(windowSource, now);
  if (!opts.rateLimited && expiredAt !== null) {
    // Only clamp to cached.capturedAt when provider_health reflects the same
    // successful poll that produced cached (guarding against legacy completion
    // timestamps slightly after resetsAt). A failed or timed-out post-reset
    // attempt keeps cached intact while recording a newer lastAttemptAt, so it
    // must NOT be clamped back to cached.capturedAt.
    const lastAttemptWasCachedSuccess =
      cached.snapshot !== null &&
      health !== null &&
      health.failureReason === null &&
      health.lastSuccessAt === health.lastAttemptAt;
    const effectiveAttemptAt =
      lastAttemptWasCachedSuccess && lastAttempt !== null
        ? Math.min(lastAttempt, cached.capturedAt)
        : lastAttempt;
    const attemptedSinceReset = effectiveAttemptAt !== null && effectiveAttemptAt >= expiredAt;
    if (!attemptedSinceReset && (lastAttempt === null || now - lastAttempt >= EXPIRED_WINDOW_RETRY_COOLDOWN_MS)) {
      return false;
    }
  }
  return true;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Attempt a fresh collect; on failure/timeout, don't clobber the DB with a
 * failure row if we have older data to fall back on — return the old
 * snapshot with an honest note instead ("serve the old data with honest
 * status" per the collect-on-query contract). The staleness rule in
 * present.ts is what actually flips the displayed status to "stale" once
 * the data is old enough; this function's job is just to not make things
 * worse by discarding good history on a transient failure.
 */
async function recollectOrServeStale(
  db: Database,
  provider: Provider,
  collect: () => Promise<CollectorResult>,
  cached: CollectorResult | null,
): Promise<CollectorResult> {
  const attemptStartedAt = Date.now();
  try {
    const result = await withTimeout(collect(), COLLECT_ATTEMPT_TIMEOUT_MS, `${provider} collect`);
    saveSnapshot(db, result);
    recordProviderAttempt(db, provider, attemptStartedAt, result, result.error ?? null);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (cached) {
      recordProviderAttempt(db, provider, attemptStartedAt, null, message);
      return {
        ...cached,
        error: `re-collect failed (${message}); serving last-known data`,
      };
    }
    const failResult: CollectorResult = {
      provider,
      status: "unavailable",
      source: `${provider}_api`,
      dataAsOf: null,
      capturedAt: Date.now(),
      snapshot: null,
      error: message,
    };
    saveSnapshot(db, failResult);
    recordProviderAttempt(db, provider, attemptStartedAt, failResult, message);
    return failResult;
  } finally {
    recordLiveAttemptCompleted(db, provider, Date.now());
  }
}

let inFlightCodexResetCredits: Promise<void> | null = null;

export function awaitPendingCodexResetCredits(): Promise<void> {
  return inFlightCodexResetCredits ?? Promise.resolve();
}

export function startCodexResetCreditsRefresh(
  db: Database,
  collectCredits: () => ReturnType<typeof collectCodexResetCredits> = collectCodexResetCredits,
): Promise<void> {
  if (inFlightCodexResetCredits) return inFlightCodexResetCredits;
  const task = withTimeout(collectCredits(), CODEX_RESET_CREDITS_TIMEOUT_MS, "codex reset credits")
    .then((resetCredits) => {
      saveResetCredits(db, resetCredits);
    })
    .catch((err) => {
      console.error("[quota-service] codex reset credits collect failed:", err instanceof Error ? err.message : err);
    })
    .finally(() => {
      if (inFlightCodexResetCredits === task) inFlightCodexResetCredits = null;
    });
  inFlightCodexResetCredits = task;
  return task;
}

export async function collectCodexAndSave(
  db: Database,
  opts: CollectOptions = {},
  deps: {
    collectApi?: () => Promise<CollectorResult>;
    collectResetCredits?: () => ReturnType<typeof collectCodexResetCredits>;
  } = {},
): Promise<CollectorResult> {
  const cached = getLatestSnapshot(db, "codex");
  if (isWithinFloor(db, "codex", cached, CODEX_API_POLL_FLOOR_MS, opts)) {
    if (opts.awaitResetCredits !== false) await awaitPendingCodexResetCredits();
    return cached!;
  }
  // Reset credits share the same auth + politeness floor; run in parallel with
  // the usage API call so a slow credits endpoint never doubles request latency.
  const resetCreditsTask = startCodexResetCreditsRefresh(db, deps.collectResetCredits);
  const result = await recollectOrServeStale(db, "codex", deps.collectApi ?? collectCodexFromApi, cached);
  if (opts.awaitResetCredits !== false) {
    await resetCreditsTask;
  }
  return result;
}

export async function collectAnthropicAndSave(db: Database, opts: CollectOptions = {}): Promise<CollectorResult> {
  const cached = getLatestSnapshot(db, "anthropic");
  const floorMs = anthropicPollFloorMs(db);
  const rateLimited = floorMs > ANTHROPIC_POLL_FLOOR_MS;
  if (isWithinFloor(db, "anthropic", cached, floorMs, { ...opts, rateLimited })) {
    return cached!;
  }
  return recollectOrServeStale(db, "anthropic", collectAnthropic, cached);
}

export async function collectWarpAndSave(db: Database): Promise<CollectorResult> {
  // Cheap local read; no politeness floor, but still guarded against a hang
  // in the `defaults read` subprocess so it can't wedge the caller either.
  const cached = getLatestSnapshot(db, "warp");
  return recollectOrServeStale(db, "warp", collectWarp, cached);
}

export async function collectAntigravityAndSave(
  db: Database,
  opts: CollectOptions = {},
): Promise<CollectorResult> {
  const cached = getLatestSnapshot(db, "antigravity");
  if (isWithinFloor(db, "antigravity", cached, ANTIGRAVITY_POLL_FLOOR_MS, opts)) {
    return cached!;
  }
  return recollectOrServeStale(db, "antigravity", collectAntigravity, cached);
}

export async function collectAll(
  db: Database,
  opts: CollectOptions = {},
  providers: readonly Provider[] = ENABLED_PROVIDERS,
  runners: CollectorRunners = DEFAULT_COLLECTOR_RUNNERS,
): Promise<Partial<Record<Provider, CollectorResult>>> {
  const entries = await Promise.all(
    providers.map(async (provider) => {
      // Share Codex usage collection independently from reset-credit awaiting so a
      // concurrent /usage call never blocks on credits and a concurrent /resets call
      // always awaits the shared reset-credits refresh before returning.
      const runnerOpts = provider === "codex" ? { ...opts, awaitResetCredits: false } : opts;
      // Warp always performs an unfloored live local read and ignores `force`, so a
      // forced caller can always join an in-flight Warp read instead of queuing a duplicate.
      const effectiveForce = provider === "warp" ? false : opts.force === true;
      const value = await runProviderOnce(provider, effectiveForce, () => runners[provider](db, runnerOpts));
      if (provider === "codex" && opts.awaitResetCredits !== false) {
        await awaitPendingCodexResetCredits();
      }
      return [provider, value] as const;
    }),
  );
  return Object.fromEntries(entries) as Partial<Record<Provider, CollectorResult>>;
}

/** How long a read waits for new values before it answers with the last ones. */
export const READ_WAIT_MS = 1_500;

/** Collects for a read that should answer quickly. A slow provider keeps
 * collecting after this returns, and the next read gets its values. Every
 * report carries its own age, so the caller can see which reading it got. */
export async function collectForRead(
  db: Database,
  opts: CollectOptions = {},
  waitMs = READ_WAIT_MS,
  providers: readonly Provider[] = ENABLED_PROVIDERS,
  runners: CollectorRunners = DEFAULT_COLLECTOR_RUNNERS,
): Promise<void> {
  const collection = collectAll(db, opts, providers, runners).then(() => undefined, () => undefined);
  // Without any earlier attempt there is nothing to answer with, so wait.
  if (providers.some((provider) => !getLatestSnapshot(db, provider))) return collection;
  let timer: ReturnType<typeof setTimeout>;
  await Promise.race([collection, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer!);
}

// The poll loop and collect-on-query routes can notice the same stale row at
// the same time. Share that provider's active run when it already satisfies
// the caller's `force` requirement; otherwise chain a forced caller behind an
// active polite run so a polite cache hit cannot swallow a forced refresh while
// a live polite collect still prevents a duplicate upstream request via the
// per-provider forced floor (60 s for Anthropic, 10 s for Codex and Antigravity).
const IN_FLIGHT_COLLECTIONS = new Map<Provider, { force: boolean; promise: Promise<CollectorResult> }>();

function runProviderOnce(
  provider: Provider,
  force: boolean,
  run: () => Promise<CollectorResult>,
): Promise<CollectorResult> {
  const active = IN_FLIGHT_COLLECTIONS.get(provider);
  if (active && (!force || active.force)) return active.promise;

  const pending = (active ? active.promise.catch(() => undefined).then(run) : Promise.resolve().then(run))
    .finally(() => {
      if (IN_FLIGHT_COLLECTIONS.get(provider)?.promise === pending) {
        IN_FLIGHT_COLLECTIONS.delete(provider);
      }
    });
  IN_FLIGHT_COLLECTIONS.set(provider, { force, promise: pending });
  return pending;
}

export type CollectorRunner = (
  db: Database,
  opts: CollectOptions,
) => Promise<CollectorResult>;

export type CollectorRunners = Record<Provider, CollectorRunner>;

const DEFAULT_COLLECTOR_RUNNERS: CollectorRunners = {
  codex: collectCodexAndSave,
  anthropic: collectAnthropicAndSave,
  warp: (db) => collectWarpAndSave(db),
  antigravity: collectAntigravityAndSave,
};
