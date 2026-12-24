import type { Database } from "bun:sqlite";
import { RETENTION_DAYS } from "./config";
import { getLastAntigravityPlanReading, getPlanAssignmentAt } from "./db";
import type { CollectorResult, PlanAssignment, Provider, QuotaObservation, QuotaSnapshot } from "./types";

const MAX_RANGE_MS = 31 * 24 * 60 * 60 * 1000;
const MAX_LIMIT = 5_000;
const DEFAULT_LIMIT = 1_000;

type Cursor = {
  v: 1;
  provider: Provider;
  from: number;
  to: number;
  limit: number;
  historyVersion: number;
  observedAt: number;
  rowId: number;
  modelWindows?: true;
};

type SnapshotRow = {
  rowId: number;
  provider: Provider;
  status: CollectorResult["status"];
  source: string;
  dataAsOf: number | null;
  capturedAt: number;
  snapshotJson: string;
  observedAt: number;
};

export class HistoryRequestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

function finiteInteger(value: string | null, label: string): number {
  if (value === null || value.trim() === "") throw new HistoryRequestError(`${label} is required`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new HistoryRequestError(`${label} must be a non-negative epoch-millisecond integer`);
  }
  return parsed;
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(raw: string): Cursor {
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<Cursor>;
    if (
      value.v !== 1 ||
      typeof value.provider !== "string" ||
      !Number.isSafeInteger(value.from) ||
      !Number.isSafeInteger(value.to) ||
      !Number.isSafeInteger(value.limit) ||
      !Number.isSafeInteger(value.historyVersion) ||
      !Number.isSafeInteger(value.observedAt) ||
      !Number.isSafeInteger(value.rowId)
    ) throw new Error("invalid cursor fields");
    return value as Cursor;
  } catch {
    throw new HistoryRequestError("cursor is invalid or malformed");
  }
}

function cycleId(at: number | null, observedAt: number): string {
  // Providers repeat one reset instant with sub-second jitter, and those instants sit on a
  // round minute, so flooring splits a single cycle across two ids every time the jitter
  // crosses the boundary. Rounding folds the jitter back onto the instant it belongs to.
  return at === null
    ? `observed:${observedAt}`
    : `reset:${Math.round(at / 60_000) * 60_000}`;
}

function timeSource(source: string, dataAsOf: number | null): QuotaObservation["timeSource"] {
  if (dataAsOf === null) return "collector";
  if (source === "warp_plist" || source.endsWith("_file")) return "source_mtime";
  return "provider";
}

type ResolvedPlan = QuotaObservation["plan"];

function providerPlan(snapshot: QuotaSnapshot): { plan: ResolvedPlan; specific: boolean } | null {
  if (snapshot.kind !== "window") return null;
  const text = (key: string) => {
    const value = snapshot.extra?.[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  const plan = (id: string, label: string) => ({ id, label, source: "provider" as const, effectiveFrom: null });
  const planType = text("planType");
  // Antigravity also gives the name it shows its users, e.g. "Google AI Pro".
  const planName = text("rawPlanName");
  const id = planType ?? planName;
  if (id) return { plan: plan(id, planName ?? id), specific: true };
  const generic = text("subscriptionType");
  return generic ? { plan: plan(generic, generic), specific: false } : null;
}

export function resolvePlan(snapshot: QuotaSnapshot | null, assigned: PlanAssignment | null): ResolvedPlan {
  const reported = snapshot && providerPlan(snapshot);
  if (reported?.specific) return reported.plan;
  if (assigned) {
    return { id: assigned.planId, label: assigned.planLabel, source: "configured", effectiveFrom: assigned.effectiveFrom };
  }
  return reported?.plan ?? { id: null, label: null, source: "unknown", effectiveFrom: null };
}

/** `resolvePlan`, then the last plan Antigravity reported when this reading
 * has none. A plan the user assigned after that report wins. */
export function resolvePlanAt(
  db: Database,
  provider: Provider,
  snapshot: QuotaSnapshot | null,
  assigned: PlanAssignment | null,
  observedAt: number,
): ResolvedPlan {
  const plan = resolvePlan(snapshot, assigned);
  if (provider !== "antigravity" || !snapshot || plan.source === "provider") return plan;
  const last = getLastAntigravityPlanReading(db, observedAt);
  const reported = last?.snapshot && providerPlan(last.snapshot);
  if (!last || !reported?.specific || (assigned && assigned.effectiveFrom > last.observedAt)) return plan;
  return { ...reported.plan, lastReportedAt: last.observedAt };
}

export function normalizeSnapshotRow(db: Database, row: SnapshotRow, allModelWindows = false): QuotaObservation {
  const snapshot = JSON.parse(row.snapshotJson) as QuotaSnapshot;
  const assigned = getPlanAssignmentAt(db, row.provider, row.observedAt);
  const plan = resolvePlanAt(db, row.provider, snapshot, assigned, row.observedAt);
  const base = {
    schemaVersion: 1 as const,
    provider: row.provider,
    capturedAt: row.capturedAt,
    observedAt: row.observedAt,
    timeSource: timeSource(row.source, row.dataAsOf),
    status: row.status === "stale" ? "stale" as const : "ok" as const,
    source: row.source,
    plan,
  };

  if (snapshot.kind === "window") {
    const primaryWindows = (["fiveHour", "weekly"] as const).flatMap((id) => {
      const window = snapshot[id];
      if (!window || !Number.isFinite(window.usedPercent)) return [];
      return [{
        id,
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt,
        cycleId: cycleId(window.resetsAt, row.observedAt),
      }];
    });
    // Antigravity always emits `model:<name>` windows, because its per-model
    // fallback endpoints leave `fiveHour` and `weekly` null. Other providers
    // emit them only on request, so older consumers keep the output they know.
    const modelWindows = (allModelWindows || row.provider === "antigravity") && snapshot.modelWindows && typeof snapshot.modelWindows === "object"
      ? Object.entries(snapshot.modelWindows).flatMap(([name, window]) => {
          if (!window || !Number.isFinite(window.usedPercent)) return [];
          const resetsAt = window.resetsAt ?? null;
          return [{
            id: `model:${name}`,
            usedPercent: window.usedPercent,
            resetsAt,
            cycleId: cycleId(resetsAt, row.observedAt),
          }];
        })
      : [];
    const identity = allModelWindows ? snapshot.extra?.modelWindowIdentity : undefined;
    return {
      ...base,
      ...(identity && typeof identity === "object" && !Array.isArray(identity)
        ? { modelWindowIdentity: identity as Record<string, unknown> } : {}),
      quota: { kind: "windows", windows: [...primaryWindows, ...modelWindows] },
    };
  }

  const { used, limit, usedPercent: storedPercent, refreshesAt, cadence } = snapshot.pool;
  if (![used, limit, storedPercent].every(Number.isFinite) || limit <= 0) {
    throw new HistoryRequestError(`snapshot ${row.rowId} has an invalid Warp pool limit`, 422);
  }
  const usedPercent = used / limit * 100;
  if (Math.abs(usedPercent - storedPercent) > 0.11) {
    throw new HistoryRequestError(`snapshot ${row.rowId} has conflicting Warp pool percentages`, 422);
  }
  return {
    ...base,
    quota: {
      kind: "pool",
      pool: {
        id: "monthly",
        usedUnits: used,
        limitUnits: limit,
        unit: "warp_credit",
        unitSource: "provider_docs_and_local_schema",
        usedPercent,
        refreshesAt,
        cadence: cadence ?? null,
        cycleId: cycleId(refreshesAt, row.observedAt),
      },
    },
  };
}

export type HistoryResponse = {
  schemaVersion: 1;
  provider: Provider;
  from: number;
  to: number;
  historyVersion: number;
  earliestObservationAt: number | null;
  retentionDays: number | null;
  retentionMode: "forever" | "finite";
  /** Echoes the accepted `include` values. Version 1.8.0 and earlier omit it. */
  included?: ["modelWindows"];
  observations: QuotaObservation[];
  nextCursor: string | null;
};

export function buildHistoryResponse(
  db: Database,
  params: URLSearchParams,
  enabledProviders: readonly Provider[],
): HistoryResponse {
  const provider = params.get("provider") as Provider | null;
  if (!provider || !enabledProviders.includes(provider)) {
    throw new HistoryRequestError("provider must name one enabled provider");
  }
  const from = finiteInteger(params.get("from"), "from");
  const to = finiteInteger(params.get("to"), "to");
  if (to < from) throw new HistoryRequestError("to must be greater than or equal to from");
  if (to - from > MAX_RANGE_MS) throw new HistoryRequestError("history ranges may not exceed 31 days");
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new HistoryRequestError("limit must be an integer from 1 through 5000");
  }

  const include = params.get("include");
  if (include !== null && include !== "modelWindows") {
    throw new HistoryRequestError("include must be modelWindows");
  }
  const allModelWindows = include === "modelWindows";

  const suppliedCursor = params.get("cursor");
  const cursor = suppliedCursor ? decodeCursor(suppliedCursor) : null;
  if (cursor && (
    cursor.provider !== provider || cursor.from !== from || cursor.to !== to || cursor.limit !== limit
    || (cursor.modelWindows === true) !== allModelWindows
  )) throw new HistoryRequestError("cursor does not match this history request");

  const historyVersion = cursor?.historyVersion ?? ((db.query(
    "SELECT COALESCE(MAX(id), 0) AS version FROM snapshots WHERE provider = ?",
  ).get(provider) as { version: number }).version);
  const observedAt = (table: string) => `COALESCE(${table}.data_as_of, ${table}.captured_at)`;
  const usable = (table: string) => `${table}.snapshot_json IS NOT NULL AND ${table}.status IN ('ok', 'stale')`;
  const earliestObservationAt = (db.query(
    `SELECT ${observedAt("s")} AS at FROM snapshots s
     WHERE s.provider = ? AND ${usable("s")} ORDER BY ${observedAt("s")} LIMIT 1`,
  ).get(provider) as { at: number } | null)?.at ?? null;
  // A source that has not changed is collected again with the same data_as_of.
  // Those rows are one observation, so return only the newest of them.
  const rows = db.query(
    `SELECT s.id AS rowId, s.provider, s.status, s.source, s.data_as_of AS dataAsOf,
            s.captured_at AS capturedAt, s.snapshot_json AS snapshotJson,
            ${observedAt("s")} AS observedAt
     FROM snapshots s
     WHERE s.provider = ?1 AND s.id <= ?2 AND ${usable("s")}
       AND ${observedAt("s")} BETWEEN ?3 AND ?4
       AND (${observedAt("s")}, s.id) > (?5, ?6)
       AND NOT EXISTS (
         SELECT 1 FROM snapshots n
         WHERE n.provider = ?1 AND ${usable("n")} AND ${observedAt("n")} = ${observedAt("s")}
           AND n.id > s.id AND n.id <= ?2
           AND n.status = s.status AND n.source = s.source AND n.snapshot_json = s.snapshot_json
       )
     ORDER BY ${observedAt("s")}, s.id
     LIMIT ?7`,
  ).all(
    provider,
    historyVersion,
    from,
    to,
    cursor?.observedAt ?? -1,
    cursor?.rowId ?? -1,
    limit + 1,
  ) as SnapshotRow[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.length > limit && last
    ? encodeCursor({ v: 1, provider, from, to, limit, historyVersion, observedAt: last.observedAt, rowId: last.rowId, ...(allModelWindows ? { modelWindows: true } : {}) })
    : null;

  return {
    schemaVersion: 1,
    provider,
    from,
    to,
    historyVersion,
    earliestObservationAt,
    retentionDays: RETENTION_DAYS,
    retentionMode: RETENTION_DAYS === null ? "forever" : "finite",
    ...(allModelWindows ? { included: ["modelWindows"] as ["modelWindows"] } : {}),
    observations: page.map((row) => normalizeSnapshotRow(db, row, allModelWindows)),
    nextCursor,
  };
}
