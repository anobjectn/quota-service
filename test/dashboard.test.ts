import { expect, test } from "bun:test";
import { blockedWindows, gaugeScale, percentLeft, planLabel, quotaWindows, resetText } from "../public/quota.js";

const now = 1_800_000_000_000;
const reading = (usedPercent: number, resetsAt: number | null = now + 60_000) => ({ usedPercent, resetsAt });

function provider(snapshot: object | null, status = "ok") {
  return { status, ...quotaWindows({ snapshot, status }) };
}

test("plan labels use the resolved tier, handle older snapshots and never guess from the pool size", () => {
  const snapshot = { extra: { subscriptionType: "max" } };
  expect(planLabel({ snapshot })).toBe("Max");
  expect(planLabel({ plan: { label: "max_5x" }, snapshot })).toBe("Max 5×");
  expect(planLabel({ plan: { label: "max-20x" } })).toBe("Max 20×");
  expect(planLabel({ snapshot: { extra: { planType: "prolite" } } })).toBe("Pro Lite");
  expect(planLabel({ snapshot: { extra: { planType: "ultra" } } })).toBe("Ultra");
  expect(planLabel({ snapshot: { kind: "pool", pool: { limit: 1500 } } })).toBeNull();
  expect(planLabel({ snapshot: null })).toBeNull();
});

test("split dial keeps 5-hour on the left and weekly on the right regardless of which is blocked", () => {
  for (const [short, week] of [[100, 36], [14, 100], [100, 100]] as const) {
    const p = provider({ kind: "window", fiveHour: reading(short), weekly: reading(week) });
    expect(p.primary.map(w => [w.label, w.left])).toEqual([["5-hour", 100 - short], ["Weekly", 100 - week]]);
    expect(blockedWindows(p, now).map(w => w.label)).toEqual(
      short === week ? ["5-hour", "Weekly"] : [short === 100 ? "5-hour" : "Weekly"]
    );
  }
  expect(gaugeScale(0, true, false)).toContain('cx="41.75"');
  expect(gaugeScale(0, true, true)).toContain('cx="158.25"');
});

test("a single weekly reading never creates a fake 5h dial", () => {
  const p = provider({ kind: "window", fiveHour: null, weekly: reading(17, null) });
  expect(p.primary).toEqual([{ label: "Weekly", left: 83, resetsAt: null }]);
  expect(resetText(null, false, now)).toBe("Reset unknown");
});

test("missing readings, stale values and past resets cannot assert a current block", () => {
  const snapshot = { kind: "window", weekly: reading(100) };
  expect(provider(null, "unknown").primary).toEqual([]);
  expect(provider(snapshot, "unavailable").primary).toEqual([]);
  const stale = provider(snapshot, "stale");
  expect(stale.primary[0]?.left).toBe(0);
  expect(blockedWindows(stale, now)).toEqual([]);
  expect(blockedWindows(provider(snapshot), now + 60_000)).toEqual([]);
  expect(resetText(now, false, now)).toBe("Awaiting update");
  expect(resetText(now + 1, false, now)).toBe("in 1m");
  expect(resetText(now + 86_400_000, false, now)).toBe("in 1d 0h");
});

test("model limits stay distinct from shared windows, including model-only snapshots", () => {
  const modelWindows = { Argon: reading(100, null), Flash: reading(12) };
  const p = provider({ kind: "window", modelWindows });
  expect(p.primary).toEqual([]);
  expect(p.models.map(w => w.left)).toEqual([0, 88]);
  expect(blockedWindows(p, now)).toEqual([p.models[0]]);
  const mixed = provider({ kind: "window", modelWindows, fiveHour: reading(10), weekly: reading(20) });
  expect(blockedWindows(mixed, now).map(w => w.label)).toEqual(["Argon"]);
});

test("pool counts and fractional windows only read zero when exhausted", () => {
  const pool = { limit: 5000, used: 4999, usedPercent: 100, refreshesAt: now + 1000 };
  const p = provider({ kind: "pool", pool });
  expect(blockedWindows(p, now)).toEqual([]);
  expect(percentLeft(p.primary[0]?.left)).toBe("<1");
  expect(provider({ kind: "pool", pool, extra: { isUnlimited: true } }).primary).toEqual([]);
  expect(provider({ kind: "pool", pool: { ...pool, limit: 0 } }).primary).toEqual([]);
  expect(blockedWindows(provider({ kind: "pool", pool: { ...pool, used: 5001 } }), now)).toHaveLength(1);
  expect(percentLeft(99.9)).toBe(">99");
  expect(percentLeft(0)).toBe("0");
});
