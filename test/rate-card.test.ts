import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fallback from "../src/rate-card-fallback.json";
import { findRate, parseRateCard, priceTokens, refreshRateCard, currentRateCard, type RateCard } from "../src/rate-card";

const card = parseRateCard({
  "claude-test-5": {
    input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 2e-7,
    cache_creation_input_token_cost: 2.5e-6, cache_creation_input_token_cost_above_1hr: 4e-6,
  },
  "gpt-test": {
    input_cost_per_token: 1e-6, output_cost_per_token: 6e-6, cache_read_input_token_cost: 1e-7,
    input_cost_per_token_above_272k_tokens: 2e-6, output_cost_per_token_above_272k_tokens: 9e-6,
    cache_read_input_token_cost_above_272k_tokens: 2e-7,
  },
  "gemini-test": { input_cost_per_token: 1, output_cost_per_token: 1 },
  "claude-no-price": {},
});
const tokens = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 0 };

test("prices every token class, including one-hour cache writes", () => {
  expect(Object.keys(card)).toEqual(["claude-test-5", "gpt-test"]);
  const priced = priceTokens(card, "claude-test-5", {
    inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheWriteTokens: 2_000_000, cacheWrite1hTokens: 1_000_000, outputTokens: 1_000_000,
  });
  expect(priced.cost).toBeCloseTo(2 + 0.2 + 2.5 + 4 + 10, 9);
  expect(priced.rateLabel).toBe("$2/$10 per MTok");
});

test("a long prompt moves the whole request to the higher rate", () => {
  expect(priceTokens(card, "gpt-test", { ...tokens, inputTokens: 272_000 }).cost).toBeCloseTo(0.272, 9);
  expect(priceTokens(card, "gpt-test", { ...tokens, inputTokens: 172_000, cachedInputTokens: 200_000, outputTokens: 1_000 }).cost)
    .toBeCloseTo((172_000 * 2 + 200_000 * 0.2 + 1_000 * 9) / 1e6, 9);
});

test("matches release dates and context markers but never guesses a family", () => {
  expect(findRate(card, "claude-test-5-20261201")).toBe(card["claude-test-5"]!);
  expect(findRate(card, "claude-test-5[1m]")).toBe(card["claude-test-5"]!);
  expect(priceTokens(card, "claude-test-6", { ...tokens, inputTokens: 5 })).toEqual({ cost: null, rateLabel: "No API price estimate" });
  expect(priceTokens(card, "<synthetic>", tokens).cost).toBe(0);
});

test("the bundled card holds usable prices", () => {
  const entries = Object.values(fallback as RateCard);
  expect(entries.length).toBeGreaterThan(20);
  for (const rate of entries) expect(rate.output).toBeGreaterThanOrEqual(rate.input);
});

test("a failed download keeps the last prices and waits an hour to retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quota-rate-card-"));
  const saved = { db: process.env.QUOTA_DB_PATH, offline: process.env.QUOTA_OFFLINE_PRICING };
  process.env.QUOTA_DB_PATH = join(dir, "quota.db");
  delete process.env.QUOTA_OFFLINE_PRICING;
  try {
    let calls = 0;
    const failing = (async () => { calls++; return new Response("", { status: 500 }); }) as unknown as typeof fetch;
    const before = currentRateCard();
    const start = Date.now() + 365 * 24 * 60 * 60_000;
    await refreshRateCard(failing, start);
    await refreshRateCard(failing, start + 60_000);
    expect(calls).toBe(1);
    expect(currentRateCard()).toBe(before);
    process.env.QUOTA_OFFLINE_PRICING = "1";
    await refreshRateCard(failing, start + 2 * 60 * 60_000);
    expect(calls).toBe(1);
  } finally {
    if (saved.db === undefined) delete process.env.QUOTA_DB_PATH; else process.env.QUOTA_DB_PATH = saved.db;
    if (saved.offline === undefined) delete process.env.QUOTA_OFFLINE_PRICING; else process.env.QUOTA_OFFLINE_PRICING = saved.offline;
    rmSync(dir, { recursive: true, force: true });
  }
});
