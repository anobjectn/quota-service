import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { saveResetCredits, saveSnapshot, setManualEntry } from "../src/db";
import { collectAnthropic } from "../src/collectors/anthropic";
import { collectAntigravity, extractKnownModels, normalizeAvailableModels, normalizeModelConfigs, normalizeQuotaSummary, type KnownModel } from "../src/collectors/antigravity";
import { measureGeminiHeadroom, recommendModel, TASK_PROFILES } from "../src/estimation";
import { buildResetsReport, buildUsageReport, type ProviderReport, type UsageReport } from "../src/present";
import type { CollectorResult, Provider } from "../src/types";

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
    CREATE TABLE manual_entries (
      provider TEXT NOT NULL,
      field TEXT NOT NULL,
      value TEXT NOT NULL,
      note TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (provider, field)
    );
  `);
  return db;
}

function snapshot(provider: Provider): CollectorResult {
  const now = Date.now();
  return provider === "warp"
    ? {
        provider,
        status: "ok",
        source: "warp_test",
        dataAsOf: now,
        capturedAt: now,
        snapshot: {
          kind: "pool",
          pool: { used: 25, limit: 100, usedPercent: 25, refreshesAt: now + 86_400_000 },
        },
      }
    : {
        provider,
        status: "ok",
        source: `${provider}_test`,
        dataAsOf: now,
        capturedAt: now,
        snapshot: {
          kind: "window",
          fiveHour: { usedPercent: 20, resetsAt: now + 3_600_000 },
          weekly: { usedPercent: 30, resetsAt: now + 86_400_000 },
        },
      };
}

test("usage and resets include enabled providers in configured order", () => {
  const db = testDb();
  for (const provider of ["codex", "anthropic", "warp", "antigravity"] as Provider[]) {
    saveSnapshot(db, snapshot(provider));
  }

  expect(buildUsageReport(db, ["antigravity", "warp", "codex"]).providers.map((report) => report.provider)).toEqual([
    "antigravity",
    "warp",
    "codex",
  ]);
  const resets = buildResetsReport(db, ["antigravity", "warp", "codex"]);
  expect(resets.pools.map((pool) => pool.provider)).toEqual(["warp"]);
  expect(resets.windows.map((window) => window.provider)).toEqual([
    "antigravity",
    "antigravity",
    "codex",
    "codex",
  ]);
  db.close();
});

test("resets suppress stored Codex reset credits when Codex is disabled", () => {
  const db = testDb();
  saveSnapshot(db, snapshot("warp"));
  saveResetCredits(db, {
    provider: "codex",
    status: "ok",
    capturedAt: Date.now(),
    availableCount: 1,
    totalEarnedCount: 1,
    credits: [],
  });

  expect(buildResetsReport(db, ["warp"]).codexBankedResetCredits).toBeNull();
  db.close();
});

test("usage exposes imported Claude Web credits as structured, separately timestamped data", () => {
  const db = testDb();
  saveSnapshot(db, snapshot("anthropic"));
  setManualEntry(db, {
    provider: "anthropic",
    field: "claude_web_credit_snapshot",
    value: JSON.stringify({
      capturedAt: "2026-07-25T04:30:00Z",
      currentBalance: 84.97,
      balanceCredits: 84,
      currency: "USD",
      autoReloadEnabled: false,
      nextExpiresAt: "2026-09-19T00:00:00Z",
      promotionalTranches: [{
        remainingAmount: 84.96,
        grantedAmount: 100,
        expiresAt: "2026-09-19T00:00:00Z",
      }],
      campaign: {
        id: "fable_transition",
        granted: true,
        amount: 100,
        expiresAt: "2026-09-19T00:00:00Z",
      },
      purchases: {
        purchasedThisMonthAmount: 0,
        monthlyCapAmount: 2000,
        resetsAt: "2026-08-01T00:00:00Z",
        maxDiscountPercent: 30,
      },
    }),
    note: "Claude Web",
  });

  const web = buildUsageReport(db, ["anthropic"]).providers[0]!.anthropicWebCredits;
  expect(web?.source).toBe("claude_web_manual");
  expect(web?.currentBalance).toBe(84.97);
  expect(web?.promotionalTranches[0]).toEqual({
    remainingAmount: 84.96,
    grantedAmount: 100,
    expiresAt: Date.parse("2026-09-19T00:00:00Z"),
    expiresOn: "2026-09-19",
  });
  expect(web?.nextExpiresOn).toBe("2026-09-19");
  expect(web?.campaign?.id).toBe("fable_transition");
  expect(web?.campaign?.expiresOn).toBe("2026-09-19");
  expect(web?.purchases?.maxDiscountPercent).toBe(30);
  db.close();
});

function providerReport(provider: Provider): ProviderReport {
  const value = snapshot(provider);
  return {
    provider,
    status: value.status,
    source: value.source,
    dataAgeMs: 0,
    capturedAt: value.capturedAt,
    snapshot: value.snapshot,
    manualEntries: [],
  };
}

test("recommendation handles every single-provider configuration", () => {
  for (const provider of ["codex", "anthropic", "warp", "antigravity"] as Provider[]) {
    const usage: UsageReport = { generatedAt: Date.now(), providers: [providerReport(provider)] };
    const result = recommendModel("large_refactor", usage);
    if (provider === "warp") expect(result.recommendation).toBeNull();
    else expect(result.recommendation?.provider).toBe(provider);
    expect(result.alternates.every((candidate) => candidate.provider === provider)).toBeTrue();
  }
});

test("task preferences outrank small differences in healthy quota and include effort", () => {
  const providers = (["codex", "anthropic", "antigravity", "warp"] as const).map(providerReport);
  const usage = { generatedAt: Date.now(), providers };
  const codex = providers[0]!.snapshot;
  if (codex?.kind === "window") {
    codex.fiveHour = null;
    codex.weekly = { usedPercent: 1, resetsAt: null };
  }
  expect(recommendModel("small_fix", usage).recommendation?.model).toBe("Sonnet");
  const feature = recommendModel("feature", usage);
  expect(feature.recommendation).toMatchObject({ model: "Astra 6.3", effort: "low" });
  expect(feature.alternates[0]).toMatchObject({ model: "Luna", effort: "max", provider: "codex" });
  expect(recommendModel("research", usage).recommendation?.model).toBe("Fable 5.2");
  const major = recommendModel("large_refactor", usage);
  expect([major.recommendation, ...major.alternates].map(c => c?.model))
    .toEqual(["Astra 6.3", "Fable 5.2", "Opus", "Gemini 4 Neon"]);
  for (const task of TASK_PROFILES) {
    const result = recommendModel(task, usage);
    expect([result.recommendation, ...result.alternates].some(c => /gpt-5|haiku/i.test(c!.model))).toBeFalse();
  }
});

async function anthropicWithLimits(generatedAt: number, limits: unknown[]) {
  const resets_at = new Date(generatedAt + 3_600_000).toISOString();
  const usage = { seven_day: { utilization: 10, resets_at }, limits };
  const report = await collectAnthropic({
    now: () => generatedAt,
    readCredentials: async () => ({ ok: true, oauth: { accessToken: "synthetic" } }),
    profileCache: { current: null },
    request: (async url => Response.json(String(url).endsWith("/usage") ? usage : {})) as typeof fetch,
  });
  if (report.snapshot?.kind !== "window") throw Error("Expected a quota snapshot");
  return { ...report, snapshot: report.snapshot, dataAgeMs: 0, manualEntries: [] };
}

test("Anthropic limits with similar or identical names survive in either order", async () => {
  const generatedAt = Date.now();
  const resets_at = new Date(generatedAt + 3_600_000).toISOString();
  const limit = (display_name: string, group: string, percent: number) => ({
    kind: "weekly_scoped", group, percent, resets_at, is_active: true,
    scope: { model: { id: "claude-fable-5-2", display_name } },
  });
  for (const label of [" Fable ", "Fable"]) {
    const blocked = limit(label, "first", 100);
    const available = limit("Fable", "second", 10);
    for (const limits of [[blocked, available], [available, blocked]]) {
      const report = await anthropicWithLimits(generatedAt, limits);
      const windows = report.snapshot.modelWindows ?? {};
      expect(Object.values(windows).map(w => w.usedPercent).sort((a, b) => a - b)).toEqual([10, 100]);
      expect(Object.keys(windows)).toContain(label);
      for (const task of ["research", "large_refactor"] as const) {
        const result = recommendModel(task, { generatedAt, providers: [report] });
        expect(result.recommendation?.model).toBe("Opus");
        expect(result.alternates).toEqual([]);
      }
    }
  }
});

test("exhausted Anthropic IDs constrain both research and refactors when labels are missing or blank", async () => {
  const generatedAt = Date.now();
  const resets_at = new Date(generatedAt + 3_600_000).toISOString();
  for (const [id, display_name, expected] of [
    ["claude-fable-5-2", null, "Opus"],
    ["claude_fable_5_2", null, "Opus"],
    ["claude-fable-5-2", "", "Opus"],
    ["claude_fable_5_2", "  \t ", "Opus"],
    ["claude_fable_5_2", undefined, "Opus"],
    ["claude_opus_4_8", null, "Fable 5.2"],
    ["claude_fablepreview_5_2", null, "Fable 5.2"],
  ] as const) {
    const report = await anthropicWithLimits(generatedAt, [
      { kind: "weekly_scoped", scope: { model: { id, display_name } }, percent: 100, resets_at },
    ]);
    expect(report.snapshot.modelWindows?.[id]?.usedPercent).toBe(100);
    for (const task of ["research", "large_refactor"] as const) {
      const result = recommendModel(task, {
        generatedAt, providers: [report],
      });
      expect(result.recommendation?.model).toBe(expected);
      if (expected === "Opus" || task === "research") expect(result.alternates).toEqual([]);
    }
  }
});

test("an Anthropic model constraint includes the window suffix only once", () => {
  const report = providerReport("anthropic");
  if (report.snapshot?.kind !== "window") throw Error();
  report.snapshot.modelWindows = { "Fable window": { usedPercent: 45, resetsAt: null } };
  const result = recommendModel("research", { generatedAt: Date.now(), providers: [report] });
  expect(result.recommendation?.constraint).toBe("Fable window");
});

test("pressured and blocked windows only divert work to trusted options", () => {
  const claude = providerReport("anthropic");
  const codex = providerReport("codex");
  if (claude.snapshot?.kind !== "window" || codex.snapshot?.kind !== "window") throw Error();
  const usage = { generatedAt: Date.now(), providers: [claude, codex] };
  claude.snapshot.modelWindows = { "Fable 5.2": { usedPercent: 93, resetsAt: null } };
  expect(recommendModel("research", usage).recommendation?.model).toBe("Astra 6.3");
  codex.snapshot.weekly!.usedPercent = 100;
  expect(recommendModel("research", usage).recommendation?.model).toBe("Opus");
  claude.snapshot.modelWindows["Fable 5.2"]!.usedPercent = 100;
  expect(recommendModel("large_refactor", usage).recommendation?.model).toBe("Opus");
  claude.snapshot.fiveHour!.usedPercent = 89;
  expect(recommendModel("small_fix", usage).recommendation?.model).toBe("Haiku");
  claude.snapshot.fiveHour!.usedPercent = 100;
  for (const task of TASK_PROFILES) {
    const result = recommendModel(task, usage);
    expect(result.recommendation).toBeNull();
    expect(result.alternates).toEqual([]);
  }
  codex.snapshot.weekly!.usedPercent = 0;
  codex.status = "stale";
  usage.providers.push(providerReport("antigravity"));
  expect(recommendModel("large_refactor", usage).recommendation?.model).toBe("Gemini 4 Neon");
  expect(recommendModel("research", usage).recommendation).toBeNull();
});

test("recommendation measures only matching Antigravity modelWindows and skips unmeasured models", () => {
  const now = Date.now();
  const report: ProviderReport = {
    provider: "antigravity",
    status: "ok",
    source: "antigravity_local",
    dataAgeMs: 1_000,
    capturedAt: now,
    snapshot: {
      kind: "window",
      fiveHour: null,
      weekly: null,
      modelWindows: {
        "Gemini 4 Argon": { usedPercent: 10, resetsAt: now + 18 * 3_600_000 },
        "Claude Sonnet 4.5": { usedPercent: 90, resetsAt: now + 3_600_000 },
      },
      extra: {
        planType: "ultra",
        modelWindowIdentity: {
          "Gemini 4 Argon": { model: "gemini-4-argon", family: "gemini" },
          "Claude Sonnet 4.5": { model: "claude-sonnet-4-5", family: null },
        },
      },
    },
    manualEntries: [],
  };

  const light = recommendModel("small_fix", { generatedAt: now, providers: [report] });
  const mid = recommendModel("feature", { generatedAt: now, providers: [report] });
  const frontier = recommendModel("large_refactor", { generatedAt: now, providers: [report] });

  expect(measureGeminiHeadroom(report, "gemini-4-argon")).toMatchObject({
    headroomPercent: 90, constraint: "Gemini 4 Argon window",
  });
  expect(measureGeminiHeadroom(report, "gemini-4-neon").headroomPercent).toBeNull();
  for (const result of [light, mid, frontier]) expect(result.recommendation).toBeNull();
});

test("recommendation treats an exhausted Antigravity modelWindow as 0% headroom even with shared headroom", () => {
  const now = Date.now();
  const report: ProviderReport = {
    provider: "antigravity",
    status: "ok",
    source: "antigravity_local",
    dataAgeMs: 0,
    capturedAt: now,
    snapshot: {
      kind: "window",
      fiveHour: { usedPercent: 10, resetsAt: now + 3_600_000 },
      weekly: null,
      modelWindows: {
        "Gemini 4 Argon": { usedPercent: 100, resetsAt: now + 3_600_000 },
      },
      extra: { modelWindowIdentity: { "Gemini 4 Argon": { model: "gemini-4-argon", family: "gemini" } } },
    },
    manualEntries: [],
  };

  const result = recommendModel("feature", { generatedAt: now, providers: [report] });
  expect(result.recommendation?.model).not.toBe("Gemini 4 Argon");
  expect(result.recommendation?.headroomPercent).toBe(90);
  expect(measureGeminiHeadroom(report, "gemini-4-argon").headroomPercent).toBe(0);
});

/** The server's model list (GetUserStatus groupedModels), which decides which summary groups are model-specific. */
const KNOWN_MODELS = [
  { id: "gemini-4-argon", displayName: "Gemini 4 Argon" },
  { id: "gemini-4-neon", displayName: "Gemini 4 Neon" },
  { id: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
];

// Test the collector’s exact model scoping independently of the preferred task roster.
function measured(snapshot: ProviderReport["snapshot"], id = "gemini-4-argon") {
  expect(snapshot).not.toBeNull();
  const report = { ...providerReport("antigravity"), snapshot };
  // The captured fixture has November 2026 resets. Measure it during that cycle.
  return measureGeminiHeadroom(report, id, Date.parse("2026-11-22T12:00:00Z")).headroomPercent;
}

test("per-model entries are identified only by their exact model ID", () => {
  const now = 1_800_000_000_000;
  // A short display name does not matter: the ID says Neon.
  const snap = normalizeAvailableModels({
    models: {
      "gemini-4-neon": {
        displayName: "Neon",
        quotaInfo: { remainingFraction: 0.0, resetTime: new Date(now + 3 * 3_600_000).toISOString() },
      },
      "gemini-4-argon": {
        displayName: "Gemini 4 Argon",
        quotaInfo: { remainingFraction: 0.9, resetTime: new Date(now + 5 * 86_400_000).toISOString() },
      },
    },
  });
  const byId = recommendModel("large_refactor", {
    generatedAt: now,
    providers: [{ provider: "antigravity", status: "ok", source: "antigravity_api", dataAgeMs: 0, capturedAt: now, snapshot: snap, manualEntries: [] }],
  });
  expect(byId.recommendation).toBeNull();
  expect(measured(snap)).toBe(90);
  expect(byId.headroomByProvider[0]?.headroomPercent).toBe(0);
  expect(byId.headroomByProvider[0]?.constraint).toBe("Neon window");

  // Colliding display names stay separate by ID.
  expect(measured(normalizeAvailableModels({
    models: {
      "gemini-4-argon": { displayName: "Gemini 4", quotaInfo: { remainingFraction: 0.9 } },
      "gemini-4-neon": { displayName: "Gemini 4", quotaInfo: { remainingFraction: 0.0 } },
    },
  }))).toBe(90);

  // A Gemini ID that no candidate holds (a variant, a family-like ID, a renamed
  // "-preview" release) limits every Gemini text model.
  for (const otherId of ["gemini-4-argon-lite", "gemini-4", "gemini-4-argon-preview"]) {
    expect(measured(normalizeAvailableModels({
      models: {
        "gemini-4-argon": { displayName: "Gemini 4 Argon", quotaInfo: { remainingFraction: 0.9 } },
        [otherId]: { displayName: "Neon", quotaInfo: { remainingFraction: 0.0 } },
      },
    }))).toBe(0);
  }

  // Real GetUserStatus entries: effort-suffixed IDs bind the base model; the
  // opaque modelOrAlias enum name is ignored.
  expect(measured(normalizeModelConfigs([
    { label: "Gemini 4 Argon (High)", modelId: "gemini-4-argon-high", modelOrAlias: { model: "MODEL_PLACEHOLDER_M417" }, quotaInfo: { remainingFraction: 0 } },
    { label: "Gemini 4 Argon (Low)", modelId: "gemini-4-argon-low", modelOrAlias: { model: "MODEL_PLACEHOLDER_M419" }, quotaInfo: { remainingFraction: 0 } },
    { label: "Gemini 3.8 Flash (High)", modelId: "gemini-3.8-flash-high", quotaInfo: { remainingFraction: 0.5 } },
  ]), "gemini-3.8-flash")).toBe(50);

  // An entry without a model ID limits every Gemini model, unless its whole label
  // is a known pool name.
  expect(measured(normalizeModelConfigs([
    { label: "Gemini 4 Argon", modelOrAlias: { model: "MODEL_PLACEHOLDER_M417" }, quotaInfo: { remainingFraction: 0.9 } },
    { label: "Mystery pool", quotaInfo: { remainingFraction: 0.2 } },
  ]))).toBe(20);
  expect(measured(normalizeModelConfigs([
    { label: "Gemini 4 Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
    { label: "Claude and GPT models", quotaInfo: { remainingFraction: 0 } },
  ]))).toBe(90);
  expect(measured(normalizeModelConfigs([
    { label: "Gemini 4 Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
    { label: "Claude Opus 5.5", quotaInfo: { remainingFraction: 0 } },
  ]))).toBe(0);
  // An entry without a model ID never merges into a same-label entry that has
  // one, in either order, so its all-Gemini limit is kept.
  for (const idless of [{ label: "Standard", quotaInfo: { remainingFraction: 0 } }, { label: "Standard", modelId: "", quotaInfo: { remainingFraction: 0 } }]) {
    for (const scoped of [{ label: "Standard", modelId: "gemini-4-neon", quotaInfo: { remainingFraction: 0 } }, { label: "Standard", modelId: "claude-opus-5-5", quotaInfo: { remainingFraction: 0 } }]) {
      for (const pair of [[scoped, idless], [idless, scoped]]) {
        const snapshot = normalizeModelConfigs([...pair, { label: "Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } }]);
        expect(measured(snapshot)).toBe(0);
        expect(snapshot?.extra?.modelWindowIdentity).toMatchObject({ "Standard [unscoped]": { model: null, family: "gemini" } });
      }
    }
  }
  // A literal label equal to a generated key never merges two identities, in either order.
  for (const order of [0, 1]) {
    const entries = [
      { label: "Foo", modelId: "claude-opus-5-5", quotaInfo: { remainingFraction: 0 } },
      { label: "Foo", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
      { label: "Foo [claude-opus-5-5]", quotaInfo: { remainingFraction: 0.01 } },
      { label: "Foo [unscoped]", modelId: "gemini-4-neon", quotaInfo: { remainingFraction: 1 } },
    ];
    expect(measured(normalizeModelConfigs(order ? entries.reverse() : entries))).toBe(1);
  }
  // Only the entry's own modelId identifies it: an ID-shaped modelOrAlias.model,
  // or a malformed or non-canonical modelId next to a pool label, limits every
  // Gemini text model.
  for (const odd of [
    { label: "Standard", modelOrAlias: { model: "imagen-4" } },
    { label: "Image generation", modelId: { value: "gemini-4" } },
    { label: "Image generation", modelId: "gemini-4-argon-001-high" },
    { label: "Claude and GPT models", modelId: "MODEL_PLACEHOLDER_M999" },
  ]) {
    expect(measured(normalizeModelConfigs([
      { label: "Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
      { ...odd, quotaInfo: { remainingFraction: 0 } } as never,
    ]))).toBe(0);
  }
  // A stored image ID whose family is missing or wrong limits every Gemini text model.
  for (const stored of [{ model: "imagen-4", family: [] }, { model: "imagen-4" }, { model: "imagen-4", family: "gemini" }]) {
    expect(measured({
      kind: "window",
      fiveHour: { usedPercent: 10, resetsAt: null },
      weekly: null,
      modelWindows: { X: { usedPercent: 100, resetsAt: null } },
      extra: { modelWindowIdentity: { X: stored } },
    })).toBe(0);
  }
  // A doubly suffixed ID stays an unknown model after the stored record is read back.
  expect(measured(normalizeModelConfigs([
    { label: "Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
    { label: "Odd", modelId: "gemini-4-neon-high-high", quotaInfo: { remainingFraction: 0 } },
  ]))).toBe(0);
  expect(measured(normalizeModelConfigs([
    { label: "Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
    { label: "Odd", modelId: "gemini-4-neon-high-001", quotaInfo: { remainingFraction: 0 } },
  ]))).toBe(0);
  // Labels that are Object.prototype names are ordinary keys.
  const proto = normalizeModelConfigs([
    { label: "constructor", modelId: "gemini-4-neon", quotaInfo: { remainingFraction: 0 } },
    { label: "toString", quotaInfo: { remainingFraction: 0.5 } },
    { label: "Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
  ]);
  expect(Object.keys(proto?.modelWindows ?? {}).sort()).toEqual(["Argon", "constructor", "toString"]);
  expect(measured(proto)).toBe(50);
  // A "__proto__" label is an ordinary key too, and survives serialization.
  for (const snapshot of [
    normalizeModelConfigs([
      { label: "Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
      { label: "__proto__", quotaInfo: { remainingFraction: 0 } },
    ]),
    normalizeQuotaSummary({ groups: [
      { displayName: "Gemini Models", buckets: [{ window: "5h", remainingFraction: 0.9 }] },
      { displayName: "__proto__", buckets: [{ remainingFraction: 0 }] },
    ] }),
  ]) {
    const stored = JSON.parse(JSON.stringify(snapshot));
    expect(Object.getPrototypeOf(snapshot?.modelWindows)).toBe(Object.prototype);
    expect(Object.keys(stored.modelWindows).some((k) => k.startsWith("__proto__"))).toBe(true);
    expect(measured(stored)).toBe(0);
  }
  expect(measured(normalizeModelConfigs([
    { label: "Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
    { label: "Odd", modelId: "gemini-4-neon-001-high", quotaInfo: { remainingFraction: 0 } },
  ]))).toBe(0);
  // A label generated from an unknown ID is not a pool name, and an alias is not a model ID.
  expect(measured(normalizeModelConfigs([
    { modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
    { modelId: "claude_and_gpt_models", quotaInfo: { remainingFraction: 0 } },
  ]))).toBe(0);
  expect(measured(normalizeModelConfigs([
    { label: "Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
    { label: "Standard", modelOrAlias: { alias: "gemini-4-neon" }, quotaInfo: { remainingFraction: 0 } },
  ]))).toBe(0);
  // Image-generation models and pools limit no Gemini text model.
  expect(measured(normalizeModelConfigs([
    { label: "Gemini 4 Argon", modelId: "gemini-4-argon", quotaInfo: { remainingFraction: 0.9 } },
    { label: "Gemini 3 Pro Image", modelId: "gemini-3-pro-image-preview", quotaInfo: { remainingFraction: 0 } },
    { label: "Imagen 4", modelId: "imagen-4.0-generate-001", quotaInfo: { remainingFraction: 0 } },
    { label: "Image generation", quotaInfo: { remainingFraction: 0 } },
  ]))).toBe(90);

  // Non-Antigravity provider (Anthropic) with only modelWindows keeps null provider headroom.
  const anthUsage: UsageReport = {
    generatedAt: now,
    providers: [{
      provider: "anthropic",
      status: "ok",
      source: "anthropic_api",
      dataAgeMs: 0,
      capturedAt: now,
      snapshot: {
        kind: "window",
        fiveHour: null,
        weekly: null,
        modelWindows: { Fable: { usedPercent: 20, resetsAt: now + 86_400_000 } },
      },
      manualEntries: [],
    }],
  };
  const anthLight = recommendModel("small_fix", anthUsage);
  expect(anthLight.headroomByProvider[0]?.headroomPercent).toBeNull();
  expect(anthLight.recommendation).toBeNull();
  const anthMid = recommendModel("feature", anthUsage);
  expect(anthMid.headroomByProvider[0]?.headroomPercent).toBeNull();
  expect(anthMid.recommendation?.model).toBe("Fable 5.2");
  expect(anthMid.recommendation?.headroomPercent).toBe(80);
});

test("a summary group is model-specific only when the server's model list names it", () => {
  const shared = { displayName: "Gemini Models", buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.9 }] };
  const summary = (group: unknown, known: readonly KnownModel[] = KNOWN_MODELS) =>
    normalizeQuotaSummary({ groups: [shared, group] as never }, null, undefined, known);

  // The group's display name or name matches exactly one listed model (and no
  // other field disagrees): only that model is limited, whatever the bucket
  // labels, IDs, or windows say.
  for (const group of [
    { displayName: "Gemini 4 Argon", buckets: [{ bucketId: "gemini-argon-wtu-weekly", displayName: "Gemini 4 Argon Weekly Limit", window: "weekly", remainingFraction: 0 }] },
    { displayName: "Gemini 4 Argon", buckets: [{ displayName: "Session", remainingFraction: 0 }] },
    { displayName: "gemini 4  argon", buckets: [{ window: "3600s", remainingFraction: 0 }] },
    { name: "gemini-4-argon", displayName: "Gemini 4 Argon", buckets: [{ displayName: "Neon", remainingFraction: 0 }] },
    { name: "models/gemini-4-argon-001", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] },
  ]) {
    expect(measured(summary(group))).toBe(0);
    expect(measured(summary(group), "gemini-3.8-flash")).toBe(90);
  }
  const blockedNeon = summary({ displayName: "Gemini 4 Neon", buckets: [{ displayName: "Weekly quota", remainingFraction: 0 }] });
  expect(measured(blockedNeon, "gemini-4-neon")).toBe(0);
  expect(measured(blockedNeon)).toBe(90);

  // The real partner pool name limits no Gemini model.
  for (const group of [
    { displayName: "Claude and GPT models" },
    { displayName: "claude and gpt  models" },
  ]) {
    expect(measured(summary({ ...group, buckets: [{ bucketId: "3p-weekly", window: "weekly", remainingFraction: 0 }] })))
      .toBe(90);
  }
  // A group named by a listed partner model limits only that model.
  expect(measured(summary(
    { name: "claude-opus-5-5", displayName: "Claude Opus 5.5", buckets: [{ window: "weekly", remainingFraction: 0 }] },
    [...KNOWN_MODELS, { id: "claude-opus-5-5", displayName: "Claude Opus 5.5" }],
  ))).toBe(90);

  // The "Image generation" pool, or a group named by image model IDs, limits no
  // Gemini text model and never takes the shared slots.
  for (const group of [
    { displayName: "Image generation" },
    { name: "imagen-4.0-generate-001" },
    { name: "gemini-3-pro-image-preview" },
    { name: "imagen-4", displayName: "Image generation" },
  ]) {
    const snapshot = summary({ ...group, buckets: [{ bucketId: "image-daily", displayName: "Daily", remainingFraction: 0 }] });
    expect(measured(snapshot)).toBe(90);
    expect(Object.values(snapshot?.extra?.modelWindowIdentity as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ family: "image" }),
    );
  }
  const imageOnly = normalizeQuotaSummary({ groups: [{ displayName: "Image generation", buckets: [{ window: "weekly", remainingFraction: 0 }] }] as never }, null, undefined, KNOWN_MODELS);
  expect(imageOnly?.weekly).toBeNull();
  expect(Object.values(imageOnly?.modelWindows ?? {})).toEqual([expect.objectContaining({ usedPercent: 100 })]);

  // Everything else limits every Gemini model (fails closed): no model list,
  // names and display names that disagree, IDs or names the server does not
  // list, display names two listed models share, pool names other than the
  // real ones (including names that contain the partner or image words), and
  // every label-only way of naming a model.
  const exhaustedEverywhere = [
    summary({ name: "gemini-4-argon", displayName: "Argon", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ name: "imagen-4", displayName: "Gemini Models", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ name: "claude-opus-5-5", displayName: "Gemini Models", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ name: "claude-gpt-pool", displayName: "Partner pool", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ displayName: "Gemini 4", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }, [
      { id: "gemini-4-neon", displayName: "Gemini 4" },
      { id: "gemini-4-argon", displayName: "Gemini 4" },
    ]),
    summary({ name: "gemini-text-and-image-pool", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    // A doubly suffixed group name the model list includes narrows nothing.
    summary({ name: "gemini-4-neon-high-high", displayName: "Odd", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }, [
      ...KNOWN_MODELS,
      { id: "gemini-4-neon-high", displayName: "Odd" },
    ]),
    // A group field that is present but not a string, in either position.
    summary({ name: { value: "Gemini Models" }, displayName: "Image generation", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ name: "imagen-4", displayName: { value: "x" }, buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    // A model-ID-shaped display name two listed models share, and a display
    // name a blank model-list key shares, narrow nothing.
    summary({ displayName: "gemini-4-neon", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }, [
      { id: "gemini-4-neon", displayName: "gemini-4-neon" },
      { id: "gemini-4-argon", displayName: "gemini-4-neon" },
    ]),
    summary({ displayName: "Standard", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }, extractKnownModels({
      userStatus: { cascadeModelConfigData: { groupedModels: { "gemini-4-neon": { displayName: "Standard" }, "": { displayName: "Standard" } } } },
    })),
    summary({ displayName: "Standard", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }, extractKnownModels({
      userStatus: { cascadeModelConfigData: { groupedModels: { "gemini-4-neon": { displayName: "Standard" }, MODEL_PLACEHOLDER_M418: { displayName: "Standard" } } } },
    })),
    ...[
      "All models/imagen-4", "Gemini models/claude-opus-5-5", "All models/gemini-4-argon",
      "Claude / GPT", "Sonnet / Opus", "All models including Claude and GPT", "Claude and Flash", "1P and 3P models",
      "Gemini image generation", "Imagen", "Image generation and text", "Text & image generation", "Gemini + Imagen",
      "All models (including image generation)",
    ].map((displayName) => summary({ displayName, buckets: [{ displayName: "Weekly", remainingFraction: 0 }] })),
    summary({ displayName: "Gemini 4 Argon", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }, []),
    summary({ name: "gemini-4-argon", displayName: "Gemini 4 Neon", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ name: "gemini-4-neon", displayName: "Gemini 4 Argon", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ name: "gemini-4-argon-lite", displayName: "Gemini 4 Argon", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ name: "gemini-4", displayName: "Gemini 4", buckets: [{ displayName: "Gemini 4 Argon", remainingFraction: 0 }] }),
    summary({ displayName: "Gemini 4 Hydrogen", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ displayName: "Gemini 4 Max", buckets: [{ displayName: "Max requests", remainingFraction: 0 }] }),
    summary({ displayName: "Google AI Ultra (Weekly)", buckets: [{ bucketId: "gemini-4-1", remainingFraction: 0 }] }),
    summary({ displayName: "Text and image generation", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ name: "gemini-3-pro-image-preview", displayName: "Gemini 4 Argon", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
    summary({ displayName: "Partner models", buckets: [{ displayName: "Weekly", remainingFraction: 0 }] }),
  ];
  for (const snapshot of exhaustedEverywhere) {
    expect(measured(snapshot)).toBe(0);
    expect(measured(snapshot, "gemini-3.8-flash")).toBe(0);
    expect(measured(snapshot, "gemini-4-neon")).toBe(0);
  }
});

test("resets emit model:<name> windows only for Antigravity, preserving existing Anthropic output", () => {
  const db = testDb();
  const now = Date.now();
  saveSnapshot(db, {
    provider: "anthropic",
    status: "ok",
    source: "anthropic_api",
    dataAsOf: now,
    capturedAt: now,
    snapshot: {
      kind: "window",
      fiveHour: { usedPercent: 15, resetsAt: now + 3_600_000 },
      weekly: { usedPercent: 25, resetsAt: now + 86_400_000 },
      modelWindows: {
        Fable: { usedPercent: 5, resetsAt: now + 86_400_000 },
      },
    },
  });
  const resets = buildResetsReport(db, ["anthropic"]);
  expect(resets.windows.map((w) => w.window)).toEqual(["fiveHour", "weekly"]);
  db.close();
});

test("model-only Antigravity snapshot flows from collectAntigravity into usage, resets, and stale fallback", async () => {
  const db = testDb();
  const now = Date.now();
  const goodAt = now - 5 * 60_000;
  const resetAt = now + 3 * 3_600_000;
  const collected = await collectAntigravity({
    now: () => goodAt,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    env: { ANTIGRAVITY_OAUTH_CREDENTIALS_JSON: JSON.stringify({ access_token: "tok", expiry_date: now + 3_600_000 }) },
    request: (async (input: Parameters<typeof globalThis.fetch>[0]) => {
      const url = String(input);
      if (url.endsWith(":loadCodeAssist")) return Response.json({ paidTier: { id: "g1-pro-tier", name: "Google AI Pro" } });
      if (url.endsWith(":retrieveUserQuotaSummary")) return new Response("not found", { status: 404 });
      if (url.endsWith(":fetchAvailableModels")) {
        return Response.json({
          models: {
            "gemini-4-neon": { displayName: "Gemini 4 Neon", quotaInfo: { remainingFraction: 0.65, resetTime: new Date(resetAt).toISOString() } },
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch,
  });
  expect(collected.status).toBe("ok");
  saveSnapshot(db, collected);

  const resets = buildResetsReport(db, ["antigravity"]);
  expect(resets.windows).toEqual([
    {
      provider: "antigravity",
      window: "model:Gemini 4 Neon",
      usedPercent: 35,
      resetsAt: resetAt,
      capturedAt: goodAt,
    },
  ]);

  saveSnapshot(db, {
    provider: "antigravity",
    status: "stale",
    source: "antigravity_api",
    dataAsOf: null,
    capturedAt: now - 10_000,
    snapshot: null,
    error: "Antigravity OAuth access token expired",
  });

  const report = buildUsageReport(db, ["antigravity"]).providers[0]!;
  expect(report.status).toBe("stale");
  expect(report.servingLastGood).toBe(true);
  expect(report.capturedAt).toBe(goodAt);
  expect(report.error).toContain("expired");
  expect(report.snapshot?.kind === "window" && report.snapshot.modelWindows?.["Gemini 4 Neon"]?.usedPercent).toBe(35);
  db.close();
});

test("recommendation treats a window without a recorded identity as limiting every Gemini model", () => {
  const snap = (modelWindows: Record<string, { usedPercent: number; resetsAt: null }>, extra: Record<string, unknown> = {}) => ({
    kind: "window" as const,
    fiveHour: { usedPercent: 10, resetsAt: null },
    weekly: null,
    modelWindows,
    extra,
  });
  // Snapshots without extra.modelWindowIdentity (only earlier builds of this
  // branch wrote them): every window limits every Gemini model, whatever its
  // key, recorded ID, or endpoint.
  for (const [key, extra] of [
    ["gemini-4-neon", {}],
    ["Gemini 4 (5h) [gemini-4-neon]", { modelWindowIds: { "Gemini 4 (5h) [gemini-4-neon]": "gemini-4-neon" } }],
    ["Claude and GPT models (weekly)", {}],
    ["Image generation (weekly)", {}],
    ["gemini-weekly", { endpoint: "retrieveUserQuotaSummary" }],
    ["Gemini 4 (weekly)", { modelWindowIds: { "Gemini 4 (weekly)": "gemini-4" } }],
  ] as const) {
    expect(measured(snap({ [key]: { usedPercent: 100, resetsAt: null } }, extra))).toBe(0);
  }
  // A current snapshot's identity record is authoritative, even over a model-like key;
  // a window missing from it, a stored family scope from older builds, and a
  // Gemini model ID no candidate holds all limit every Gemini model.
  expect(measured(snap({ "gemini-4-argon": { usedPercent: 100, resetsAt: null } }, { modelWindowIdentity: { "gemini-4-argon": { model: null, family: null } } })))
    .toBe(90);
  expect(measured(snap({ "Gemini 4 Neon": { usedPercent: 100, resetsAt: null } }, { modelWindowIdentity: {} }))).toBe(0);
  expect(measured(snap({ "Gemini 4 (weekly)": { usedPercent: 100, resetsAt: null } }, { modelWindowIdentity: { "Gemini 4 (weekly)": { model: null, family: "gemini-4" } } })))
    .toBe(0);
  expect(measured(snap({ "Gemini 4 Argon": { usedPercent: 100, resetsAt: null } }, { modelWindowIdentity: { "Gemini 4 Argon": { model: "gemini-4-argon-preview", family: "gemini" } } })))
    .toBe(0);
  // Image windows limit no Gemini text model, and provider headroom ignores them.
  const image = recommendModel("feature", {
    generatedAt: 0,
    providers: [{
      provider: "antigravity", status: "ok", source: "antigravity_local", dataAgeMs: 0, capturedAt: 0, manualEntries: [],
      snapshot: {
        kind: "window", fiveHour: null, weekly: null,
        modelWindows: { "Gemini 4 Argon": { usedPercent: 10, resetsAt: null }, "Gemini 3 Pro Image": { usedPercent: 100, resetsAt: null } },
        extra: { modelWindowIdentity: {
          "Gemini 4 Argon": { model: "gemini-4-argon", family: "gemini" },
          "Gemini 3 Pro Image": { model: "gemini-3-pro-image-preview", family: "image" },
        } },
      },
    }],
  } as UsageReport);
  expect(image.recommendation).toBeNull();
  expect(image.headroomByProvider[0]?.headroomPercent).toBe(90);
  // An exhausted all-Gemini window counts toward provider headroom even when a
  // 5h window exists.
  const mixed = recommendModel("feature", {
    generatedAt: 0,
    providers: [{
      provider: "antigravity", status: "ok", source: "antigravity_local", dataAgeMs: 0, capturedAt: 0, manualEntries: [],
      snapshot: normalizeQuotaSummary({ groups: [
        { displayName: "Gemini Models", buckets: [{ window: "5h", remainingFraction: 0.9 }] },
        { displayName: "Unknown shared", buckets: [{ remainingFraction: 0 }] },
      ] }),
    }],
  } as UsageReport);
  expect(mixed.recommendation).toBeNull();
  expect(mixed.headroomByProvider[0]?.headroomPercent).toBe(0);
  // With no window that limits Gemini text models, provider headroom is unknown.
  for (const only of [
    normalizeModelConfigs([{ label: "Imagen 4", modelId: "imagen-4.0-generate-001", quotaInfo: { remainingFraction: 0 } }]),
    normalizeModelConfigs([{ label: "Claude Opus 5.5", modelId: "claude-opus-5-5", quotaInfo: { remainingFraction: 0 } }]),
    normalizeQuotaSummary({ groups: [{ displayName: "Image generation", buckets: [{ window: "weekly", remainingFraction: 0 }] }] }),
  ]) {
    const result = recommendModel("feature", {
      generatedAt: 0,
      providers: [{ provider: "antigravity", status: "ok", source: "antigravity_local", dataAgeMs: 0, capturedAt: 0, manualEntries: [], snapshot: only }],
    } as UsageReport);
    expect(result.headroomByProvider[0]?.headroomPercent).toBeNull();
  }
});

test("Tactic A reads the Antigravity 2.34 CSRF token from the environment and resolves the real payload", async () => {
  const fixture = JSON.parse(await Bun.file(new URL("./fixtures/antigravity-2.34-local.json", import.meta.url)).text());
  const now = Date.parse("2026-11-22T15:00:00Z");
  const seenTokens: Array<string | undefined> = [];
  const collect = (summary: unknown) =>
    collectAntigravity({
      now: () => now,
      runCommand: async (argv) => {
        if (argv[0] === "ps" && argv[1] === "-ax") {
          return { exitCode: 0, stdout: "  950 /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --app_data_dir antigravity\n", stderr: "" };
        }
        if (argv[0] === "ps") {
          return { exitCode: 0, stdout: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone HOME=/Users/x ANTIGRAVITY_SERVER_CSRF_TOKEN=env-token OTHER=1\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "language_ 950 luis 10u IPv4 0x1 0t0 TCP 127.0.0.1:51950 (LISTEN)\n", stderr: "" };
      },
      request: (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
        const url = String(input);
        seenTokens.push((init?.headers as Record<string, string> | undefined)?.["X-Codeium-Csrf-Token"]);
        if (url.endsWith("/RetrieveUserQuotaSummary")) return Response.json(summary);
        if (url.endsWith("/GetUserStatus")) return Response.json(fixture.GetUserStatus);
        return new Response("not found", { status: 404 });
      }) as typeof globalThis.fetch,
    });

  const collected = await collect(fixture.RetrieveUserQuotaSummary);
  expect(seenTokens[0]).toBe("env-token");
  expect(collected.status).toBe("ok");
  expect(collected.source).toBe("antigravity_local");
  expect(collected.snapshot?.kind).toBe("window");
  if (collected.snapshot?.kind !== "window") return;
  expect(collected.snapshot.fiveHour).toEqual({ usedPercent: 4.6, resetsAt: Date.parse("2026-11-22T17:53:53Z") });
  expect(collected.snapshot.weekly).toEqual({ usedPercent: 28.5, resetsAt: Date.parse("2026-11-28T18:47:31Z") });
  expect(collected.snapshot.extra?.planType).toBe("pro");
  expect(collected.snapshot.extra?.modelWindowIdentity).toEqual({
    "Claude and GPT models (weekly)": { model: null, family: null },
    "Claude and GPT models (5h)": { model: null, family: null },
    "Gemini 4 Argon Weekly Limit": { model: "gemini-4-argon", family: "gemini" },
  });
  expect(measured(collected.snapshot)).toBe(71.5);

  // Exhausting each real group limits exactly what it covers.
  const exhaust = (groupName: string) => {
    const copy = structuredClone(fixture.RetrieveUserQuotaSummary);
    for (const group of copy.response.groups) {
      if (group.displayName === groupName) for (const bucket of group.buckets) bucket.remainingFraction = 0;
    }
    return copy;
  };
  const argonOut = await collect(exhaust("Gemini 4 Argon"));
  expect(measured(argonOut.snapshot)).toBe(0);
  expect(measured(argonOut.snapshot, "gemini-3.8-flash")).toBe(71.5);
  expect(measured(argonOut.snapshot, "gemini-4-neon")).toBe(71.5);
  const partnerOut = await collect(exhaust("Claude and GPT models"));
  expect(measured(partnerOut.snapshot)).toBe(71.5);
  const sharedOut = await collect(exhaust("Gemini Models"));
  for (const id of ["gemini-3.8-flash", "gemini-4-argon", "gemini-4-neon"]) {
    expect(measured(sharedOut.snapshot, id)).toBe(0);
  }
});

test("recommendation returns no candidate instead of throwing for an empty report", () => {
  const result = recommendModel("feature", { generatedAt: Date.now(), providers: [] });
  expect(result.recommendation).toBeNull();
  expect(result.reason).toContain("No provider");
});

test("expired windows exclude only the affected choices, including nonbinding limits", () => {
  const now = Date.now();
  const codex = providerReport("codex");
  const claude = providerReport("anthropic");
  const gemini = providerReport("antigravity");
  if (codex.snapshot?.kind !== "window" || claude.snapshot?.kind !== "window" || gemini.snapshot?.kind !== "window") throw Error();
  const expired = { usedPercent: 17, resetsAt: now - 60_000 };
  codex.snapshot.weekly = expired;
  const usage = { generatedAt: now, providers: [codex, claude, gemini] };
  const major = () => recommendModel("large_refactor", usage);
  expect(major().recommendation?.model).toBe("Fable 5.2");
  expect(major().headroomByProvider[0]).toMatchObject({ flagged: true, headroomPercent: null });
  claude.snapshot.modelWindows = { Fable: expired };
  expect(major().recommendation?.model).toBe("Opus");
  expect(major().warnings).toEqual([
    "codex · Awaiting update for weekly window",
    "Fable 5.2 · Awaiting update for Fable window",
  ]);
  claude.snapshot.fiveHour = { usedPercent: 0, resetsAt: now };
  gemini.snapshot.modelWindows = { Argon: expired };
  gemini.snapshot.extra = { modelWindowIdentity: { Argon: { model: "gemini-4-argon", family: "gemini" } } };
  expect(major().recommendation?.model).toBe("Gemini 4 Neon");
  gemini.snapshot.modelWindows.Neon = expired;
  expect(major().recommendation).toBeNull();
  codex.snapshot.weekly = { usedPercent: 17, resetsAt: null };
  expect(major().recommendation?.model).toBe("Astra 6.3");
});

test("combined resets warn once and stale collector errors survive expired windows", () => {
  const generatedAt = Date.now();
  const claude = providerReport("anthropic");
  if (claude.snapshot?.kind !== "window") throw Error();
  const expired = { usedPercent: 20, resetsAt: generatedAt - 1000 };
  claude.snapshot.modelWindows = { "Fable and Opus": expired };
  const major = () => recommendModel("large_refactor", { generatedAt, providers: [claude] });
  expect(major().recommendation).toBeNull();
  expect(major().warnings).toHaveLength(1);
  expect(major().warnings[0]).toContain("Awaiting update for Fable and Opus window");
  claude.snapshot.weekly = expired;
  claude.status = "stale";
  claude.error = "Collector timed out";
  expect(major().headroomByProvider[0]?.flagReason).toBe(claude.error);
});

test("reserve, conservation and task preference cutoffs are inclusive", () => {
  const now = Date.now();
  function remaining(provider: Provider, left: number): ProviderReport {
    return { ...providerReport(provider), snapshot: {
      kind: "window", fiveHour: null, weekly: { usedPercent: 100 - left, resetsAt: null },
    } };
  }
  const pick = (task: Parameters<typeof recommendModel>[0], ...providers: ProviderReport[]) =>
    recommendModel(task, { generatedAt: now, providers }).recommendation?.model;
  expect(pick("large_refactor", remaining("codex", 5))).toBeUndefined();
  expect(pick("large_refactor", remaining("codex", 5.1))).toBe("Astra 6.3");
  for (const task of ["feature", "small_fix"] as const) {
    expect(pick(task, remaining("anthropic", 15))).toBe("Haiku");
    expect(pick(task, remaining("anthropic", 15.1))).toBe(task === "feature" ? "Opus" : "Sonnet");
  }
  const anthropic = remaining("anthropic", 90);
  expect(pick("large_refactor", remaining("codex", 40), anthropic)).toBe("Fable 5.2");
  expect(pick("large_refactor", anthropic, remaining("codex", 40.1))).toBe("Astra 6.3");
  if (anthropic.snapshot?.kind !== "window") throw Error();
  anthropic.snapshot.modelWindows = { Fable: { usedPercent: 100, resetsAt: null } };
  expect(pick("research", remaining("codex", 15), anthropic)).toBe("Opus");
  expect(pick("research", remaining("codex", 15.1), anthropic)).toBe("Astra 6.3");
  const result = recommendModel("research", { generatedAt: now,
    providers: [anthropic, { ...providerReport("warp"), status: "unavailable", snapshot: null }],
  });
  expect(result.warnings.join(" ")).toContain("warp readings are unavailable");
  expect(result.estimate.rubricTier).toBe("frontier");
});
