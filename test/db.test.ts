import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  getLatestResetCredits,
  getLatestSnapshot,
  pruneHistory,
  saveResetCredits,
  saveSnapshot,
} from "../src/db";
import { compactHistory } from "../scripts/compact-history";
import type { CollectorResult, Provider, ResetCreditsResult } from "../src/types";

const DAY_MS = 24 * 60 * 60 * 1000;

function testDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      source TEXT NOT NULL,
      data_as_of INTEGER,
      captured_at INTEGER NOT NULL,
      snapshot_json TEXT,
      error TEXT
    );
    CREATE TABLE reset_credits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      captured_at INTEGER NOT NULL,
      available_count INTEGER,
      total_earned_count INTEGER,
      credits_json TEXT,
      error TEXT
    );
    CREATE TABLE lifecycle_markers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      session_id TEXT NOT NULL,
      event TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      source TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}

function snapshotAt(provider: Provider, capturedAt: number): CollectorResult {
  return { provider, status: "ok", source: `${provider}_test`, dataAsOf: capturedAt, capturedAt, snapshot: null };
}

function resetCreditsAt(provider: Provider, capturedAt: number): ResetCreditsResult {
  return { provider, status: "ok", capturedAt, availableCount: 1, totalEarnedCount: 1, credits: [] };
}

function snapshotCount(db: Database): number {
  return (db.query("SELECT COUNT(*) AS c FROM snapshots").get() as { c: number }).c;
}

test("pruneHistory drops rows older than retention but keeps the latest per provider", () => {
  const db = testDb();
  const now = Date.now();
  const retentionMs = 90 * DAY_MS;

  // codex: one stale row (deletable) + one fresh row (the latest)
  saveSnapshot(db, snapshotAt("codex", now - 100 * DAY_MS));
  saveSnapshot(db, snapshotAt("codex", now - 1 * DAY_MS));
  // anthropic: a single very old row — older than the window, but it is the
  // provider's only/latest known state and must survive.
  saveSnapshot(db, snapshotAt("anthropic", now - 200 * DAY_MS));
  // warp: two rows, both older than the window; only the newer one is kept.
  saveSnapshot(db, snapshotAt("warp", now - 99 * DAY_MS));
  saveSnapshot(db, snapshotAt("warp", now - 95 * DAY_MS));

  expect(snapshotCount(db)).toBe(5);
  const deleted = pruneHistory(db, retentionMs, now);
  expect(deleted.snapshots).toBe(2); // codex@-100d and warp@-99d

  expect(snapshotCount(db)).toBe(3);
  // Every provider still has its latest row available, even anthropic's ancient one.
  expect(getLatestSnapshot(db, "codex")?.capturedAt).toBe(now - 1 * DAY_MS);
  expect(getLatestSnapshot(db, "anthropic")?.capturedAt).toBe(now - 200 * DAY_MS);
  expect(getLatestSnapshot(db, "warp")?.capturedAt).toBe(now - 95 * DAY_MS);
  db.close();
});

test("pruneHistory prunes reset_credits with the same latest-per-provider guarantee", () => {
  const db = testDb();
  const now = Date.now();
  const retentionMs = 90 * DAY_MS;

  saveResetCredits(db, resetCreditsAt("codex", now - 120 * DAY_MS));
  saveResetCredits(db, resetCreditsAt("codex", now - 2 * DAY_MS));

  const deleted = pruneHistory(db, retentionMs, now);
  expect(deleted.resetCredits).toBe(1);
  const count = (db.query("SELECT COUNT(*) AS c FROM reset_credits").get() as { c: number }).c;
  expect(count).toBe(1);
  expect(getLatestResetCredits(db, "codex")?.capturedAt).toBe(now - 2 * DAY_MS);
  db.close();
});

test("pruneHistory is a no-op when everything is within the window", () => {
  const db = testDb();
  const now = Date.now();
  saveSnapshot(db, snapshotAt("codex", now - 1 * DAY_MS));
  saveSnapshot(db, snapshotAt("codex", now - 2 * DAY_MS));
  const deleted = pruneHistory(db, 90 * DAY_MS, now);
  expect(deleted.snapshots).toBe(0);
  expect(snapshotCount(db)).toBe(2);
  db.close();
});

test("pruneHistory is a no-op when automatic retention is disabled", () => {
  const db = testDb();
  const now = Date.now();
  saveSnapshot(db, snapshotAt("codex", now - 1_000 * DAY_MS));
  saveSnapshot(db, snapshotAt("codex", now - 900 * DAY_MS));

  const deleted = pruneHistory(db, null, now);

  expect(deleted).toEqual({ snapshots: 0, resetCredits: 0, lifecycleMarkers: 0 });
  expect(snapshotCount(db)).toBe(2);
  db.close();
});

const MINUTE = 60_000;
const reading = (capturedAt: number, used = 10, dataAsOf: number | null = 500): CollectorResult => ({
  provider: "warp", status: "ok", source: "warp_plist", dataAsOf, capturedAt,
  snapshot: { kind: "pool", pool: { used, limit: 100, usedPercent: used, refreshesAt: null } },
});
const capturedTimes = (db: Database, table = "snapshots") =>
  (db.query(`SELECT captured_at AS at FROM ${table} ORDER BY id`).all() as { at: number }[]).map(({ at }) => at / MINUTE);

test("an unchanged reading extends the newest row and keeps one row every five minutes", () => {
  const db = testDb();
  for (let minute = 0; minute <= 12; minute++) saveSnapshot(db, reading(minute * MINUTE));
  expect(capturedTimes(db)).toEqual([0, 5, 10, 12]);
  saveSnapshot(db, reading(13 * MINUTE, 11));
  expect(capturedTimes(db)).toEqual([0, 5, 10, 12, 13]);
  expect(getLatestSnapshot(db, "warp")?.capturedAt).toBe(13 * MINUTE);
  db.close();
});

test("failed attempts and readings without a source time always get a row", () => {
  const db = testDb();
  for (let minute = 0; minute < 4; minute++) {
    saveSnapshot(db, { ...reading(minute * MINUTE), provider: "anthropic", status: "unavailable", dataAsOf: null, snapshot: null, error: "HTTP 429" });
    saveSnapshot(db, reading(minute * MINUTE, 10, null));
  }
  expect(snapshotCount(db)).toBe(8);
  db.close();
});

test("unchanged reset credits keep one row an hour", () => {
  const db = testDb();
  for (let minute = 0; minute <= 90; minute++) saveResetCredits(db, resetCreditsAt("codex", minute * MINUTE));
  expect(capturedTimes(db, "reset_credits")).toEqual([0, 60, 90]);
  expect(getLatestResetCredits(db, "codex")?.capturedAt).toBe(90 * MINUTE);
  db.close();
});

test("compaction reports first, then leaves the rows a new database would have", () => {
  const db = testDb();
  const insert = db.query("INSERT INTO snapshots (provider, status, source, data_as_of, captured_at, snapshot_json) VALUES (?, ?, 'test', 500, ?, ?)");
  for (let minute = 0; minute <= 12; minute++) {
    insert.run("warp", "ok", minute * MINUTE, "{}");
    insert.run("anthropic", "unavailable", minute * MINUTE, null);
  }
  insert.run("warp", "ok", 13 * MINUTE, '{"changed":1}');
  expect(compactHistory(db, false).snapshots).toEqual({ rows: 27, removed: 9 });
  expect(snapshotCount(db)).toBe(27);
  compactHistory(db, true);
  expect(db.query("SELECT captured_at / 60000 AS at FROM snapshots WHERE provider = 'warp' ORDER BY id").values().flat()).toEqual([0, 5, 10, 12, 13]);
  expect(snapshotCount(db)).toBe(18);
  expect(compactHistory(db, false).snapshots!.removed).toBe(0);
  db.close();
});

test("compaction keeps the first row of each clock interval and rows saved out of order", () => {
  const db = testDb();
  const insert = db.query("INSERT INTO snapshots (id, provider, status, source, data_as_of, captured_at, snapshot_json) VALUES (?, 'warp', 'ok', 'test', 500, ?, '{}')");
  // Minute 5 starts a new interval. ID 9 was saved before ID 8 but has a later ID.
  for (const [id, minute] of [[1, 3], [2, 4], [3, 5], [4, 6], [5, 7], [9, 7.5], [8, 7.6], [10, 7.8]]) insert.run(id!, minute! * MINUTE);
  compactHistory(db, true);
  expect(db.query("SELECT id FROM snapshots ORDER BY captured_at").values().flat()).toEqual([1, 3, 9, 10]);
  db.close();
});
