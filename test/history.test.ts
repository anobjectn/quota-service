import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { getLifecycleMarkers, pruneHistory, saveLifecycleMarker, saveSnapshot, setPlanAssignment } from "../src/db";
import { collectAntigravity } from "../src/collectors/antigravity";
import { buildHistoryResponse, HistoryRequestError } from "../src/history";
import { buildUsageReport } from "../src/present";
import type { CollectorResult, Provider } from "../src/types";

function testDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, status TEXT NOT NULL,
      source TEXT NOT NULL, data_as_of INTEGER, captured_at INTEGER NOT NULL,
      snapshot_json TEXT, error TEXT
    );
    CREATE TABLE reset_credits (
      id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, status TEXT NOT NULL,
      captured_at INTEGER NOT NULL, available_count INTEGER, total_earned_count INTEGER,
      credits_json TEXT, error TEXT
    );
    CREATE TABLE manual_entries (
      provider TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, note TEXT,
      updated_at INTEGER NOT NULL, PRIMARY KEY (provider, field)
    );
    CREATE TABLE plan_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, plan_id TEXT NOT NULL,
      plan_label TEXT NOT NULL, effective_from INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE lifecycle_markers (
      id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, session_id TEXT NOT NULL,
      event TEXT NOT NULL, occurred_at INTEGER NOT NULL, source TEXT NOT NULL,
      created_at INTEGER NOT NULL, UNIQUE(provider, session_id, event, occurred_at)
    );
  `);
  return db;
}

function windowResult(provider: Provider, observedAt: number, capturedAt = observedAt): CollectorResult {
  return {
    provider,
    status: "ok",
    source: provider === "codex" ? "codex_file" : "anthropic_api",
    dataAsOf: observedAt,
    capturedAt,
    snapshot: {
      kind: "window",
      fiveHour: { usedPercent: 12.5, resetsAt: 1_789_000_000_000 },
      weekly: null,
      extra: provider === "codex" ? { planType: "plus" } : {},
    },
  };
}

function params(values: Record<string, string>): URLSearchParams {
  return new URLSearchParams(values);
}

describe("normalized quota history", () => {
  test("preserves observed time, fractional windows, cycle identity, and provider plan", () => {
    const db = testDb();
    saveSnapshot(db, windowResult("codex", 1_000, 9_000));
    const result = buildHistoryResponse(db, params({ provider: "codex", from: "0", to: "10000" }), ["codex"]);

    expect(result.historyVersion).toBe(1);
    expect(result.earliestObservationAt).toBe(1_000);
    expect(result.retentionMode).toBe("forever");
    expect(result.observations[0]).toMatchObject({
      capturedAt: 9_000,
      observedAt: 1_000,
      timeSource: "source_mtime",
      plan: { id: "plus", source: "provider" },
      quota: {
        kind: "windows",
        windows: [{ id: "fiveHour", usedPercent: 12.5, cycleId: "reset:1789000020000" }],
      },
    });
    db.close();
  });

  test("keeps one cycle identity when a reset instant jitters across the minute boundary", () => {
    const db = testDb();
    // Anthropic repeats the same five-hour reset with millisecond jitter around a round
    // minute; both readings must land in the cycle a consumer can difference.
    const jittered = (observedAt: number, resetsAt: number): CollectorResult => ({
      provider: "anthropic", status: "ok", source: "anthropic_api",
      dataAsOf: observedAt, capturedAt: observedAt,
      snapshot: {
        kind: "window",
        fiveHour: { usedPercent: observedAt / 100, resetsAt },
        weekly: null,
        extra: {},
      },
    });
    saveSnapshot(db, jittered(1_000, 1_788_044_999_981));
    saveSnapshot(db, jittered(2_000, 1_788_045_000_001));
    const result = buildHistoryResponse(db, params({ provider: "anthropic", from: "0", to: "10000" }), ["anthropic"]);
    const cycles = result.observations.map((row) => row.quota.kind === "windows" ? row.quota.windows[0]!.cycleId : null);
    expect(cycles).toEqual(["reset:1788045000000", "reset:1788045000000"]);
    db.close();
  });

  test("pins a row-ID history version across keyset pages", () => {
    const db = testDb();
    saveSnapshot(db, windowResult("codex", 1_000));
    saveSnapshot(db, windowResult("codex", 2_000));
    const first = buildHistoryResponse(db, params({ provider: "codex", from: "0", to: "10000", limit: "1" }), ["codex"]);
    expect(first.nextCursor).not.toBeNull();
    saveSnapshot(db, windowResult("codex", 1_500));

    const second = buildHistoryResponse(db, params({
      provider: "codex", from: "0", to: "10000", limit: "1", cursor: first.nextCursor!,
    }), ["codex"]);
    expect(second.historyVersion).toBe(first.historyVersion);
    expect(second.observations.map((row) => row.observedAt)).toEqual([2_000]);
    db.close();
  });

  test("uses effective-dated configured plans without relabeling earlier observations", () => {
    const db = testDb();
    saveSnapshot(db, windowResult("anthropic", 1_000));
    saveSnapshot(db, windowResult("anthropic", 3_000));
    setPlanAssignment(db, {
      provider: "anthropic", planId: "max-5x", planLabel: "Claude Max 5x", effectiveFrom: 2_000,
    }, 2_100);
    const result = buildHistoryResponse(db, params({ provider: "anthropic", from: "0", to: "4000" }), ["anthropic"]);
    expect(result.observations.map((row) => row.plan.source)).toEqual(["unknown", "configured"]);
    expect(result.observations[1]!.plan).toMatchObject({ id: "max-5x", effectiveFrom: 2_000 });
    db.close();
  });

  test("uses specific provider plans before configured historical backfills", () => {
    const db = testDb();
    const generic = windowResult("anthropic", 1_000);
    generic.snapshot = { ...generic.snapshot!, extra: { subscriptionType: "max" } };
    const specific = windowResult("anthropic", 3_000);
    specific.snapshot = {
      ...specific.snapshot!,
      extra: { planType: "max_20x", subscriptionType: "max" },
    };
    saveSnapshot(db, generic);
    saveSnapshot(db, specific);
    setPlanAssignment(db, {
      provider: "anthropic", planId: "max_5x", planLabel: "Claude Max 5x", effectiveFrom: 0,
    }, 100);

    const result = buildHistoryResponse(db, params({ provider: "anthropic", from: "0", to: "4000" }), ["anthropic"]);
    expect(result.observations.map((row) => row.plan)).toEqual([
      { id: "max_5x", label: "Claude Max 5x", source: "configured", effectiveFrom: 0 },
      { id: "max_20x", label: "max_20x", source: "provider", effectiveFrom: null },
    ]);
    db.close();
  });

  test("quota cards resolve tiers at the displayed observation, including a stale fallback", () => {
    const db = testDb();
    const current = windowResult("anthropic", 3_000);
    current.snapshot = { ...current.snapshot!, extra: { planType: "max_5x" } };
    saveSnapshot(db, current);
    setPlanAssignment(db, { provider: "anthropic", planId: "max_20x", planLabel: "Max 20x", effectiveFrom: 0 });
    const warp: CollectorResult = {
      provider: "warp", status: "ok", source: "warp_plist", dataAsOf: 1_000, capturedAt: 3_000,
      snapshot: { kind: "pool", pool: { used: 1, limit: 10, usedPercent: 10, refreshesAt: 9_000 } },
    };
    saveSnapshot(db, warp);
    saveSnapshot(db, { ...warp, status: "unavailable", capturedAt: 4_000, snapshot: null });
    setPlanAssignment(db, { provider: "warp", planId: "basic", planLabel: "Basic", effectiveFrom: 0 });
    setPlanAssignment(db, { provider: "warp", planId: "team", planLabel: "Team", effectiveFrom: 2_000 });
    const [claude, stale] = buildUsageReport(db, ["anthropic", "warp"]).providers;
    expect(claude?.plan).toMatchObject({ id: "max_5x", source: "provider" });
    expect(stale).toMatchObject({ status: "stale", plan: { label: "Basic", source: "configured" } });
    db.close();
  });

  test("preserves Warp units and rejects conflicting stored percentages", () => {
    const db = testDb();
    const result: CollectorResult = {
      provider: "warp", status: "ok", source: "warp_plist", dataAsOf: 1_000, capturedAt: 2_000,
      snapshot: {
        kind: "pool",
        pool: { used: 1_097, limit: 1_500, usedPercent: 73.1, refreshesAt: 4_000, cadence: "Monthly" },
      },
    };
    saveSnapshot(db, result);
    const history = buildHistoryResponse(db, params({ provider: "warp", from: "0", to: "3000" }), ["warp"]);
    expect(history.observations[0]!.quota).toMatchObject({
      kind: "pool",
      pool: { usedUnits: 1_097, limitUnits: 1_500, unit: "warp_credit", unitSource: "provider_docs_and_local_schema" },
    });

    saveSnapshot(db, { ...result, capturedAt: 3_000, dataAsOf: 2_000, snapshot: { ...result.snapshot!, pool: { ...(result.snapshot as any).pool, usedPercent: 60 } } } as CollectorResult);
    expect(() => buildHistoryResponse(db, params({ provider: "warp", from: "0", to: "4000" }), ["warp"]))
      .toThrow(HistoryRequestError);
    db.close();
  });

  test("records Antigravity provider plan provenance, configured plan_tier fallback, and model-only windows", async () => {
    const db = testDb();
    const reset5h = 1_789_000_000_000;
    const resetWeekly = 1_789_400_000_000;
    const noLocal = async () => ({ exitCode: 0, stdout: "", stderr: "" });

    // Observation 1: structured summary with no provider plan -> falls back to configured plan_tier.
    const summaryResult = await collectAntigravity({
      now: () => 1_000,
      runCommand: noLocal,
      env: { ANTIGRAVITY_OAUTH_CREDENTIALS_JSON: JSON.stringify({ access_token: "tok-1", expiry_date: 9_000 }) },
      request: (async (input: Parameters<typeof globalThis.fetch>[0]) => {
        const url = String(input);
        if (url.endsWith(":loadCodeAssist")) return Response.json({});
        if (url.endsWith(":retrieveUserQuotaSummary")) {
          return Response.json({
            groups: [{
              displayName: "Gemini",
              buckets: [
                { displayName: "5h", remainingFraction: 0.775, resetTime: reset5h },
                { displayName: "Weekly", remainingFraction: 0.9, resetTime: resetWeekly },
              ],
            }],
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof globalThis.fetch,
    });
    saveSnapshot(db, summaryResult);

    // Observation 2: model-only fallback with provider-reported Ultra plan -> preserves model:<name> in history.
    const modelOnlyResult = await collectAntigravity({
      now: () => 3_000,
      runCommand: noLocal,
      env: { ANTIGRAVITY_OAUTH_CREDENTIALS_JSON: JSON.stringify({ access_token: "tok-2", expiry_date: 9_000 }) },
      request: (async (input: Parameters<typeof globalThis.fetch>[0]) => {
        const url = String(input);
        if (url.endsWith(":loadCodeAssist")) return Response.json({ paidTier: { id: "g1-ultra-tier", name: "Google AI Ultra" } });
        if (url.endsWith(":retrieveUserQuotaSummary")) return new Response("not found", { status: 404 });
        if (url.endsWith(":fetchAvailableModels")) {
          return Response.json({
            models: {
              "gemini-4-neon": { displayName: "Gemini 4 Neon", quotaInfo: { remainingFraction: 0.65, resetTime: reset5h } },
            },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof globalThis.fetch,
    });
    saveSnapshot(db, modelOnlyResult);

    setPlanAssignment(
      db,
      { provider: "antigravity", planId: "pro", planLabel: "Google AI Pro", effectiveFrom: 500 },
      600,
    );

    const history = buildHistoryResponse(
      db,
      params({ provider: "antigravity", from: "0", to: "5000" }),
      ["antigravity"],
    );
    expect(history.observations).toHaveLength(2);
    expect(history.observations[0]).toMatchObject({
      provider: "antigravity",
      source: "antigravity_api",
      timeSource: "provider",
      plan: { id: "pro", label: "Google AI Pro", source: "configured", effectiveFrom: 500 },
      quota: {
        kind: "windows",
        windows: [
          { id: "fiveHour", usedPercent: 22.5 },
          { id: "weekly", usedPercent: 10 },
        ],
      },
    });
    expect(history.observations[1]).toMatchObject({
      provider: "antigravity",
      source: "antigravity_api",
      timeSource: "provider",
      plan: { id: "ultra", label: "Google AI Ultra", source: "provider", effectiveFrom: null },
      quota: {
        kind: "windows",
        windows: [
          { id: "model:Gemini 4 Neon", usedPercent: 35, resetsAt: reset5h },
        ],
      },
    });

    // Anthropic history continues emitting only fiveHour/weekly (no breaking model:<name> change).
    saveSnapshot(db, {
      provider: "anthropic",
      status: "ok",
      source: "anthropic_api",
      dataAsOf: 2_000,
      capturedAt: 2_000,
      snapshot: {
        kind: "window",
        fiveHour: { usedPercent: 15, resetsAt: reset5h },
        weekly: { usedPercent: 25, resetsAt: resetWeekly },
        modelWindows: { Fable: { usedPercent: 5, resetsAt: resetWeekly } },
      },
    });
    const anthropicHistory = buildHistoryResponse(
      db,
      params({ provider: "anthropic", from: "0", to: "5000" }),
      ["anthropic"],
    );
    expect(anthropicHistory.observations).toHaveLength(1);
    const anthQuota = anthropicHistory.observations[0]!.quota;
    expect(anthQuota.kind).toBe("windows");
    if (anthQuota.kind === "windows") {
      expect(anthQuota.windows.map((w) => w.id)).toEqual(["fiveHour", "weekly"]);
    }
    db.close();
  });

  test("validates the bounded request", () => {
    const db = testDb();
    expect(() => buildHistoryResponse(db, params({ provider: "codex", from: "0", to: String(32 * 86_400_000) }), ["codex"]))
      .toThrow("31 days");
    expect(() => buildHistoryResponse(db, params({ provider: "codex", from: "0", to: "1", limit: "5001" }), ["codex"]))
      .toThrow("5000");
    db.close();
  });
});

test("lifecycle markers are content-free, deduplicated, and follow finite retention", () => {
  const db = testDb();
  const marker = { provider: "anthropic", sessionId: "session-1", event: "session_start", occurredAt: 1_000, source: "claude_hook" } as const;
  saveLifecycleMarker(db, marker);
  saveLifecycleMarker(db, marker);
  expect(getLifecycleMarkers(db, 0, 2_000)).toEqual([marker]);
  expect(pruneHistory(db, 500, 2_000).lifecycleMarkers).toBe(1);
  expect(getLifecycleMarkers(db, 0, 2_000)).toEqual([]);
  db.close();
});

describe("history options", () => {
  const insertRepeat = (db: Database, provider: Provider, observedAt: number, capturedAt: number, used: number) => db.run(
    "INSERT INTO snapshots (provider, status, source, data_as_of, captured_at, snapshot_json) VALUES (?, 'ok', 'codex_file', ?, ?, ?)",
    [provider, observedAt, capturedAt, JSON.stringify({ kind: "window", fiveHour: { usedPercent: used, resetsAt: null }, weekly: null })],
  );

  test("returns one row for repeats of one reading, across pages", () => {
    const db = testDb();
    for (let i = 0; i < 4; i++) insertRepeat(db, "codex", 1_000, 2_000 + i, 10);
    insertRepeat(db, "codex", 1_000, 3_000, 11);
    insertRepeat(db, "codex", 5_000, 5_000, 12);
    const query = { provider: "codex", from: "0", to: "10000", limit: "1" };
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page = buildHistoryResponse(db, params(cursor ? { ...query, cursor } : query), ["codex"]);
      seen.push(...page.observations.map((row) => row.capturedAt));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([2_003, 3_000, 5_000]);
    db.close();
  });

  test("adds model windows and their identity only on request", () => {
    const db = testDb();
    const identity = { "Fable weekly": { family: "claude", model: "fable" } };
    const result = windowResult("anthropic", 1_000);
    result.snapshot = {
      kind: "window", fiveHour: null, weekly: { usedPercent: 5, resetsAt: null },
      modelWindows: { "Fable weekly": { usedPercent: 40.5, resetsAt: null } }, extra: { modelWindowIdentity: identity },
    };
    saveSnapshot(db, result);
    saveSnapshot(db, windowResult("anthropic", 2_000));
    const query = { provider: "anthropic", from: "0", to: "10000", limit: "1" };
    const plain = buildHistoryResponse(db, params(query), ["anthropic"]);
    expect(plain.included).toBeUndefined();
    expect(plain.observations[0]).not.toHaveProperty("modelWindowIdentity");
    expect(plain.observations[0]!.quota).toMatchObject({ windows: [{ id: "weekly" }] });

    const full = buildHistoryResponse(db, params({ ...query, include: "modelWindows" }), ["anthropic"]);
    expect(full.included).toEqual(["modelWindows"]);
    expect(full.observations[0]).toMatchObject({
      modelWindowIdentity: identity,
      quota: { windows: [{ id: "weekly" }, { id: "model:Fable weekly", usedPercent: 40.5 }] },
    });
    // A cursor continues only the kind of request that produced it.
    expect(() => buildHistoryResponse(db, params({ ...query, cursor: full.nextCursor! }), ["anthropic"])).toThrow(HistoryRequestError);
    expect(buildHistoryResponse(db, params({ ...query, include: "modelWindows", cursor: full.nextCursor! }), ["anthropic"]).observations).toHaveLength(1);
    expect(() => buildHistoryResponse(db, params({ ...query, include: "other" }), ["anthropic"])).toThrow("include must be modelWindows");
    db.close();
  });

  test("keeps the last plan Antigravity reported, marked with its time", () => {
    const db = testDb();
    const save = (observedAt: number, extra: Record<string, unknown>) =>
      saveSnapshot(db, { ...windowResult("antigravity", observedAt), source: "agy_cli", snapshot: {
        kind: "window", fiveHour: { usedPercent: observedAt / 1_000, resetsAt: null }, weekly: null, extra,
      } });
    save(1_000, {});
    save(2_000, { planType: "ultra", rawPlanName: "Google AI Ultra" });
    save(3_000, {});
    save(5_000, {});
    setPlanAssignment(db, { provider: "antigravity", planId: "early", planLabel: "Early", effectiveFrom: 0 });
    setPlanAssignment(db, { provider: "antigravity", planId: "pro", planLabel: "Google AI Pro", effectiveFrom: 4_000 });
    const plans = buildHistoryResponse(db, params({ provider: "antigravity", from: "0", to: "10000" }), ["antigravity"])
      .observations.map((row) => row.plan);
    const ultra = { id: "ultra", label: "Google AI Ultra", source: "provider" as const, effectiveFrom: null };
    expect(plans).toEqual([
      { id: "early", label: "Early", source: "configured", effectiveFrom: 0 },
      ultra,
      { ...ultra, lastReportedAt: 2_000 },
      { id: "pro", label: "Google AI Pro", source: "configured", effectiveFrom: 4_000 },
    ]);
    db.close();
  });
});
