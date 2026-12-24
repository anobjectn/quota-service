import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  ANTHROPIC_FORCED_REFRESH_MIN_INTERVAL_MS,
  anthropicPollFloorMs,
  awaitPendingCodexResetCredits,
  collectAll,
  collectAntigravityAndSave,
  collectCodexAndSave,
  collectForRead,
  FORCED_REFRESH_MIN_INTERVAL_MS,
  isWithinFloor,
  latestExpiredResetAt,
  POLL_FLOORS_MS,
  type CollectorRunners,
} from "../src/collect";
import { getLatestResetCredits, getProviderHealth, recordProviderAttempt, saveSnapshot } from "../src/db";
import type { CollectorResult, Provider } from "../src/types";

function createTestDb(): Database {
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
    CREATE TABLE provider_health (
      provider TEXT PRIMARY KEY,
      last_attempt_at INTEGER NOT NULL,
      last_success_at INTEGER,
      last_observation_at INTEGER,
      failure_reason TEXT
    );
  `);
  return db;
}

function result(provider: Provider): CollectorResult {
  return {
    provider,
    status: "ok",
    source: `${provider}_test`,
    dataAsOf: Date.now(),
    capturedAt: Date.now(),
    snapshot: null,
  };
}

test("collectAll invokes only enabled collectors and preserves configured ordering", async () => {
  const calls: Provider[] = [];
  const runner = (provider: Provider) => async () => {
    calls.push(provider);
    return result(provider);
  };
  const runners: CollectorRunners = {
    codex: runner("codex"),
    anthropic: runner("anthropic"),
    warp: runner("warp"),
    antigravity: runner("antigravity"),
  };

  const collected = await collectAll({} as Database, {}, ["warp", "antigravity", "codex"], runners);

  expect(calls).toEqual(["warp", "antigravity", "codex"]);
  expect(Object.keys(collected)).toEqual(["warp", "antigravity", "codex"]);
  expect(collected.anthropic).toBeUndefined();
});

test("concurrent polls share one provider result and persist it once", async () => {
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
    )
  `);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const codexResult = result("codex");
  const codex = async () => {
    calls++;
    await gate;
    saveSnapshot(db, codexResult);
    return codexResult;
  };
  const runners: CollectorRunners = {
    codex,
    anthropic: async () => result("anthropic"),
    warp: async () => result("warp"),
    antigravity: async () => result("antigravity"),
  };

  const first = collectAll(db, {}, ["codex"], runners);
  const second = collectAll(db, {}, ["codex"], runners);
  await Promise.resolve();
  expect(calls).toBe(1);
  release();
  await Promise.all([first, second]);

  const row = db.query("SELECT COUNT(*) AS count FROM snapshots").get() as { count: number };
  expect(row.count).toBe(1);
  db.close();
});

test("consecutive Anthropic rate limits back the poll floor off to a ceiling", () => {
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
    )
  `);
  let at = 1_000;
  const save = (error?: string) => {
    at += 1_000;
    saveSnapshot(db, { ...result("anthropic"), capturedAt: at, error });
  };

  save();
  expect(anthropicPollFloorMs(db)).toBe(180_000);
  save("oauth/usage HTTP 429");
  expect(anthropicPollFloorMs(db)).toBe(360_000);
  save("oauth/usage HTTP 429");
  expect(anthropicPollFloorMs(db)).toBe(720_000);
  save("oauth/usage HTTP 429");
  expect(anthropicPollFloorMs(db)).toBe(20 * 60_000);
  save("The operation timed out.");
  expect(anthropicPollFloorMs(db)).toBe(180_000);
  db.close();
});

test("collectAntigravityAndSave honors the 60s poll floor when cached data is fresh", async () => {
  expect(POLL_FLOORS_MS.antigravity).toBe(60_000);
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
    )
  `);
  const cached: CollectorResult = {
    provider: "antigravity",
    status: "ok",
    source: "antigravity_local",
    dataAsOf: Date.now(),
    capturedAt: Date.now(),
    snapshot: {
      kind: "window",
      fiveHour: { usedPercent: 12.5, resetsAt: Date.now() + 3_600_000 },
      weekly: { usedPercent: 30, resetsAt: Date.now() + 5 * 86_400_000 },
      extra: { planType: "ultra" },
    },
  };
  saveSnapshot(db, cached);

  const returned = await collectAntigravityAndSave(db);
  expect(returned).toEqual(cached);
  db.close();
});

test("latestExpiredResetAt flags windows whose resetsAt passed after capture and ignores future or already-past captures", () => {
  const now = 1_700_000_000_000;
  const expired: CollectorResult = {
    provider: "antigravity",
    status: "ok",
    source: "antigravity_local",
    dataAsOf: now - 30_000,
    capturedAt: now - 30_000,
    snapshot: {
      kind: "window",
      fiveHour: { usedPercent: 98, resetsAt: now - 5_000 },
      weekly: { usedPercent: 40, resetsAt: now + 86_400_000 },
    },
  };
  expect(latestExpiredResetAt(expired, now)).toBe(now - 5_000);
  // A snapshot captured *after* resetsAt already re-checked the post-reset state.
  expect(latestExpiredResetAt({ ...expired, capturedAt: now - 1_000 }, now)).toBeNull();
  // Future windows are not expired.
  expect(
    latestExpiredResetAt(
      {
        ...expired,
        snapshot: {
          kind: "window",
          fiveHour: { usedPercent: 20, resetsAt: now + 60_000 },
          weekly: { usedPercent: 40, resetsAt: now + 86_400_000 },
        },
      },
      now,
    ),
  ).toBeNull();
});

test("isWithinFloor enforces forced minimum interval, honors Anthropic 429 backoff, and checks expired last-good windows behind failures", () => {
  const db = createTestDb();
  const now = 1_700_000_000_000;
  const fresh: CollectorResult = {
    provider: "codex",
    status: "ok",
    source: "codex_api",
    dataAsOf: now - 5_000,
    capturedAt: now - 5_000,
    snapshot: { kind: "window", fiveHour: null, weekly: { usedPercent: 10, resetsAt: now + 86_400_000 } },
  };
  saveSnapshot(db, fresh);
  // Within the 10 s forced-poll minimum interval: force still skips.
  expect(isWithinFloor(db, "codex", fresh, POLL_FLOORS_MS.codex, { force: true }, now)).toBe(true);
  // Once past the 10 s forced-poll minimum interval (still within 60 s normal floor): force bypasses.
  expect(
    isWithinFloor(db, "codex", fresh, POLL_FLOORS_MS.codex, { force: true }, now + FORCED_REFRESH_MIN_INTERVAL_MS),
  ).toBe(false);
  // Active 429 rate-limit backoff stays in effect even on forced refreshes.
  expect(
    isWithinFloor(db, "anthropic", fresh, 360_000, { force: true, rateLimited: true }, now + 30_000),
  ).toBe(true);

  // A failed newest attempt (snapshot: null) must not hide an expired last-good window.
  const lastGood: CollectorResult = {
    provider: "antigravity",
    status: "ok",
    source: "antigravity_local",
    dataAsOf: now - 40_000,
    capturedAt: now - 40_000,
    snapshot: { kind: "window", fiveHour: { usedPercent: 98, resetsAt: now - 5_000 }, weekly: null },
  };
  const failedAttempt: CollectorResult = {
    provider: "antigravity",
    status: "unavailable",
    source: "antigravity_local",
    dataAsOf: null,
    capturedAt: now - 25_000,
    snapshot: null,
    error: "transient",
  };
  saveSnapshot(db, lastGood);
  saveSnapshot(db, failedAttempt);
  // When the failure happened *before* resetsAt and > 15 s ago, the expired last-good window bypasses the 60 s floor.
  recordProviderAttempt(db, "antigravity", now - 25_000, failedAttempt, "transient");
  expect(isWithinFloor(db, "antigravity", failedAttempt, POLL_FLOORS_MS.antigravity, {}, now)).toBe(false);
  // Once a post-reset attempt has already been made (lastAttempt >= resetsAt), fall back to the normal poll floor
  // rather than retrying every 15 s while failures persist.
  const postResetFailure: CollectorResult = {
    ...failedAttempt,
    capturedAt: now - 2_000,
  };
  saveSnapshot(db, postResetFailure);
  recordProviderAttempt(db, "antigravity", now - 2_000, postResetFailure, "transient");
  expect(isWithinFloor(db, "antigravity", postResetFailure, POLL_FLOORS_MS.antigravity, {}, now + 20_000)).toBe(true);
  // When an attempt just happened 5 s ago (< 15 s retry cooldown), wait before retrying even before reset.
  recordProviderAttempt(db, "antigravity", now - 5_000, failedAttempt, "transient");
  expect(isWithinFloor(db, "antigravity", failedAttempt, POLL_FLOORS_MS.antigravity, {}, now)).toBe(true);

  // Anthropic forced refresh enforces its stricter 60 s minimum interval even when not 429 rate-limited.
  const freshAnthropic: CollectorResult = {
    provider: "anthropic",
    status: "ok",
    source: "anthropic_api",
    dataAsOf: now - 30_000,
    capturedAt: now - 30_000,
    snapshot: { kind: "window", fiveHour: { usedPercent: 10, resetsAt: now + 3_600_000 }, weekly: null },
  };
  saveSnapshot(db, freshAnthropic);
  recordProviderAttempt(db, "anthropic", now - 30_000, freshAnthropic, null);
  expect(ANTHROPIC_FORCED_REFRESH_MIN_INTERVAL_MS).toBe(60_000);
  expect(isWithinFloor(db, "anthropic", freshAnthropic, POLL_FLOORS_MS.anthropic, { force: true }, now)).toBe(true);
  expect(isWithinFloor(db, "anthropic", freshAnthropic, POLL_FLOORS_MS.anthropic, { force: true }, now + 35_000)).toBe(false);

  // A pre-reset poll that captured a reading at t=0, spanned reset at t=1s, and completed at t=2s
  // must still allow the first post-reset refresh once the 15 s cooldown passes.
  const preResetCodex: CollectorResult = {
    provider: "codex",
    status: "ok",
    source: "codex_api",
    dataAsOf: now,
    capturedAt: now,
    snapshot: { kind: "window", fiveHour: null, weekly: { usedPercent: 99, resetsAt: now + 1_000 } },
  };
  saveSnapshot(db, preResetCodex);
  recordProviderAttempt(db, "codex", now + 2_000, preResetCodex, null);
  expect(isWithinFloor(db, "codex", preResetCodex, POLL_FLOORS_MS.codex, {}, now + 20_000)).toBe(false);

  // A post-reset timeout/thrown attempt keeps the prior snapshot intact while recording
  // a post-reset lastAttemptAt with a failureReason; it must NOT re-open the 15 s bypass
  // loop inside Anthropic's normal 180 s poll floor.
  const preResetAnthropic: CollectorResult = {
    provider: "anthropic",
    status: "ok",
    source: "anthropic_api",
    dataAsOf: now,
    capturedAt: now,
    snapshot: { kind: "window", fiveHour: { usedPercent: 95, resetsAt: now + 10_000 }, weekly: null },
  };
  saveSnapshot(db, preResetAnthropic);
  recordProviderAttempt(db, "anthropic", now, preResetAnthropic, null);
  // Post-reset attempt starts at now + 20s and times out, retaining preResetAnthropic.
  recordProviderAttempt(db, "anthropic", now + 20_000, null, "anthropic timed out after 12000ms");
  expect(isWithinFloor(db, "anthropic", preResetAnthropic, POLL_FLOORS_MS.anthropic, {}, now + 45_000)).toBe(true);

  // Even after the original retained snapshot crosses the 180 s floor (t = 181s), a failed
  // post-reset attempt at t = 175s must keep the provider inside the normal floor until
  // 180 s elapse from that failed attempt (unless a newer reset occurred after t = 175s).
  const nearFloorAnthropic: CollectorResult = {
    provider: "anthropic",
    status: "ok",
    source: "anthropic_api",
    dataAsOf: now,
    capturedAt: now,
    snapshot: { kind: "window", fiveHour: { usedPercent: 95, resetsAt: now + 170_000 }, weekly: null },
  };
  saveSnapshot(db, nearFloorAnthropic);
  recordProviderAttempt(db, "anthropic", now, nearFloorAnthropic, null);
  recordProviderAttempt(db, "anthropic", now + 175_000, null, "anthropic timed out after 12000ms");
  expect(isWithinFloor(db, "anthropic", nearFloorAnthropic, POLL_FLOORS_MS.anthropic, {}, now + 181_000)).toBe(true);
  expect(isWithinFloor(db, "anthropic", nearFloorAnthropic, POLL_FLOORS_MS.anthropic, {}, now + 175_000 + POLL_FLOORS_MS.anthropic)).toBe(false);
  db.close();
});

test("recollectOrServeStale records attempt start time so a poll spanning resetsAt does not suppress post-reset refresh", async () => {
  const db = createTestDb();
  const startedAt = Date.now();
  const resetsAt = startedAt + 30;
  await collectCodexAndSave(db, { awaitResetCredits: false }, {
    collectApi: async () => {
      const capturedAt = Date.now();
      await Bun.sleep(60);
      return {
        provider: "codex",
        status: "ok",
        source: "codex_api",
        dataAsOf: capturedAt,
        capturedAt,
        snapshot: { kind: "window", fiveHour: { usedPercent: 99, resetsAt }, weekly: null },
      };
    },
    collectResetCredits: async () => ({
      provider: "codex",
      status: "ok",
      source: "codex_api",
      capturedAt: Date.now(),
      availableCount: 0,
      totalEarnedCount: 0,
      credits: [],
    }),
  });
  const health = getProviderHealth(db, "codex");
  expect(health).not.toBeNull();
  expect(health!.lastAttemptAt).toBeLessThan(resetsAt);

  // Even if a live attempt started more than FORCED_REFRESH_MIN_INTERVAL_MS ago
  // (e.g. a 10.5 s polite run), its just-completed timestamp keeps a queued forced
  // caller inside the forced floor so it reuses the fresh result without re-polling.
  const latest = {
    provider: "codex" as const,
    status: "ok" as const,
    source: "codex_api",
    dataAsOf: Date.now() - 10_500,
    capturedAt: Date.now() - 10_500,
    snapshot: { kind: "window" as const, fiveHour: { usedPercent: 12, resetsAt: Date.now() + 3_600_000 }, weekly: null },
  };
  saveSnapshot(db, latest);
  recordProviderAttempt(db, "codex", Date.now() - 10_500, latest, null);
  const rightAfter = Date.now();
  expect(isWithinFloor(db, "codex", latest, POLL_FLOORS_MS.codex, { force: true }, rightAfter)).toBe(true);
  expect(
    isWithinFloor(db, "codex", latest, POLL_FLOORS_MS.codex, { force: true }, rightAfter + FORCED_REFRESH_MIN_INTERVAL_MS + 100),
  ).toBe(false);

  // Overlapping polite and forced collectAll calls share a single in-flight Warp read
  // because Warp is always an unfloored live local read.
  let releaseWarp!: () => void;
  const warpGate = new Promise<void>((resolve) => { releaseWarp = resolve; });
  let warpCalls = 0;
  const warpRunners: CollectorRunners = {
    codex: async () => latest,
    anthropic: async () => latest,
    antigravity: async () => latest,
    warp: async () => {
      warpCalls += 1;
      await warpGate;
      return {
        provider: "warp",
        status: "ok",
        source: "warp_plist",
        dataAsOf: Date.now(),
        capturedAt: Date.now(),
        snapshot: { kind: "pool", pool: { remaining: 100, limit: 150, used: 50, usedPercent: 33.3, unit: "requests", refreshesAt: null } },
      };
    },
  };
  const politeWarp = collectAll(db, {}, ["warp"], warpRunners);
  const forcedWarp = collectAll(db, { force: true }, ["warp"], warpRunners);
  releaseWarp();
  await Promise.all([politeWarp, forcedWarp]);
  expect(warpCalls).toBe(1);
  db.close();
});

test("concurrent /usage and /resets share Codex usage while respecting each caller's reset-credit wait policy in both orders", async () => {
  for (const order of ["usage-first", "resets-first"] as const) {
    const db = createTestDb();
    let releaseCredits!: () => void;
    const creditsGate = new Promise<void>((resolve) => {
      releaseCredits = resolve;
    });
    const codexRunner = (targetDb: Database, opts: { force?: boolean; awaitResetCredits?: boolean }) =>
      collectCodexAndSave(targetDb, opts, {
        collectApi: async () => ({
          provider: "codex",
          status: "ok",
          source: "codex_api",
          dataAsOf: Date.now(),
          capturedAt: Date.now(),
          snapshot: { kind: "window", fiveHour: null, weekly: { usedPercent: 5, resetsAt: Date.now() + 86_400_000 } },
        }),
        collectResetCredits: async () => {
          await creditsGate;
          return {
            provider: "codex" as const,
            status: "ok" as const,
            source: "codex_api",
            capturedAt: Date.now(),
            availableCount: 1,
            totalEarnedCount: 1,
            credits: [{
              id: "rc-1",
              title: "Bonus reset",
              status: "available",
              expiresAt: null,
              resetType: "weekly",
              grantedAt: null,
              description: null,
            }],
          };
        },
      });
    const runners: CollectorRunners = {
      codex: codexRunner,
      anthropic: async () => result("anthropic"),
      warp: async () => result("warp"),
      antigravity: async () => result("antigravity"),
    };

    const usagePromise = order === "usage-first"
      ? collectAll(db, { force: true, awaitResetCredits: false }, ["codex"], runners)
      : undefined;
    const resetsPromise = collectAll(db, { force: true, awaitResetCredits: true }, ["codex"], runners);
    const actualUsagePromise = usagePromise ?? collectAll(db, { force: true, awaitResetCredits: false }, ["codex"], runners);

    let resetsResolved = false;
    void resetsPromise.then(() => { resetsResolved = true; });

    // /usage must return promptly even while reset credits are still pending.
    await actualUsagePromise;
    await Promise.resolve();
    expect(resetsResolved).toBe(false);
    expect(getLatestResetCredits(db, "codex")).toBeNull();

    // Releasing credits unblocks /resets with the persisted credit row.
    releaseCredits();
    await resetsPromise;
    expect(resetsResolved).toBe(true);
    expect(getLatestResetCredits(db, "codex")?.credits).toHaveLength(1);
    db.close();
  }
});

test("concurrent polite cache hit does not swallow a forced refresh, while a live polite collect prevents a duplicate upstream call", async () => {
  // Case 1: 30 s old Codex snapshot (within 60 s polite floor, outside 10 s forced floor).
  // Polite call starts first and hits cache; concurrent forced call must chain behind it and collect once.
  {
    const db = createTestDb();
    const now = Date.now();
    saveSnapshot(db, {
      provider: "codex",
      status: "ok",
      source: "codex_api",
      dataAsOf: now - 30_000,
      capturedAt: now - 30_000,
      snapshot: { kind: "window", fiveHour: null, weekly: { usedPercent: 10, resetsAt: now + 86_400_000 } },
    });
    let apiCalls = 0;
    const runners: CollectorRunners = {
      codex: (targetDb, opts) =>
        collectCodexAndSave(targetDb, opts, {
          collectApi: async () => {
            apiCalls += 1;
            return {
              provider: "codex",
              status: "ok",
              source: "codex_api",
              dataAsOf: Date.now(),
              capturedAt: Date.now(),
              snapshot: { kind: "window", fiveHour: null, weekly: { usedPercent: 25, resetsAt: Date.now() + 86_400_000 } },
            };
          },
          collectResetCredits: async () => ({
            provider: "codex",
            status: "ok",
            source: "codex_api",
            capturedAt: Date.now(),
            availableCount: 0,
            totalEarnedCount: 0,
            credits: [],
          }),
        }),
      anthropic: async () => result("anthropic"),
      warp: async () => result("warp"),
      antigravity: async () => result("antigravity"),
    };

    const [polite, forced] = await Promise.all([
      collectAll(db, { force: false, awaitResetCredits: false }, ["codex"], runners),
      collectAll(db, { force: true, awaitResetCredits: false }, ["codex"], runners),
    ]);
    expect(apiCalls).toBe(1);
    expect(polite.codex?.snapshot?.kind === "window" ? polite.codex.snapshot.weekly?.usedPercent : null).toBe(10);
    expect(forced.codex?.snapshot?.kind === "window" ? forced.codex.snapshot.weekly?.usedPercent : null).toBe(25);
    await awaitPendingCodexResetCredits();
    db.close();
  }

  // Case 2: 90 s old Codex snapshot (outside 60 s polite floor).
  // Polite call actually collects upstream; concurrent forced call chains behind it, sees the fresh
  // snapshot within the 10 s forced minimum, and makes zero extra upstream requests.
  {
    const db = createTestDb();
    const now = Date.now();
    saveSnapshot(db, {
      provider: "codex",
      status: "ok",
      source: "codex_api",
      dataAsOf: now - 90_000,
      capturedAt: now - 90_000,
      snapshot: { kind: "window", fiveHour: null, weekly: { usedPercent: 10, resetsAt: now + 86_400_000 } },
    });
    let apiCalls = 0;
    let releaseApi!: () => void;
    const apiGate = new Promise<void>((resolve) => { releaseApi = resolve; });
    const runners: CollectorRunners = {
      codex: (targetDb, opts) =>
        collectCodexAndSave(targetDb, opts, {
          collectApi: async () => {
            apiCalls += 1;
            await apiGate;
            return {
              provider: "codex",
              status: "ok",
              source: "codex_api",
              dataAsOf: Date.now(),
              capturedAt: Date.now(),
              snapshot: { kind: "window", fiveHour: null, weekly: { usedPercent: 40, resetsAt: Date.now() + 86_400_000 } },
            };
          },
          collectResetCredits: async () => ({
            provider: "codex",
            status: "ok",
            source: "codex_api",
            capturedAt: Date.now(),
            availableCount: 0,
            totalEarnedCount: 0,
            credits: [],
          }),
        }),
      anthropic: async () => result("anthropic"),
      warp: async () => result("warp"),
      antigravity: async () => result("antigravity"),
    };

    const politePromise = collectAll(db, { force: false, awaitResetCredits: false }, ["codex"], runners);
    const forcedPromise = collectAll(db, { force: true, awaitResetCredits: false }, ["codex"], runners);
    releaseApi();
    const [polite, forced] = await Promise.all([politePromise, forcedPromise]);
    expect(apiCalls).toBe(1);
    expect(polite.codex?.snapshot?.kind === "window" ? polite.codex.snapshot.weekly?.usedPercent : null).toBe(40);
    expect(forced.codex?.snapshot?.kind === "window" ? forced.codex.snapshot.weekly?.usedPercent : null).toBe(40);
    await awaitPendingCodexResetCredits();
    db.close();
  }
});

test("a read waits briefly for a slow provider, then leaves it to finish", async () => {
  const db = createTestDb();
  let finish!: () => void;
  const slow = new Promise<void>((resolve) => { finish = resolve; });
  let done = false;
  const runners = {
    antigravity: async () => { await slow; done = true; const value = result("antigravity"); saveSnapshot(db, value); return value; },
  } as unknown as CollectorRunners;

  // Nothing stored yet: there is no earlier reading to answer with.
  let answered = false;
  const first = collectForRead(db, {}, 5, ["antigravity"], runners).then(() => { answered = true; });
  await Bun.sleep(30);
  expect(answered).toBe(false);
  finish();
  await first;
  expect(done).toBe(true);

  let finishSecond!: () => void;
  const second = new Promise<void>((resolve) => { finishSecond = resolve; });
  let secondDone = false;
  await collectForRead(db, {}, 5, ["antigravity"], {
    antigravity: async () => { await second; secondDone = true; return result("antigravity"); },
  } as unknown as CollectorRunners);
  expect(secondDone).toBe(false);
  finishSecond();
  await Bun.sleep(5);
  expect(secondDone).toBe(true);
  db.close();
});
