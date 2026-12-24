// Public API list prices, used only to estimate what a local run would have
// cost through the API. The card is LiteLLM's public price table, the same
// source ccusage and AI Usage Observatory use, so the two apps agree.
//
// A model that is not in the card has no price. Guessing from a family name
// made earlier estimates wrong by several times after a model launch.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveDbPath } from "./db";
import fallback from "./rate-card-fallback.json";

const PRICING_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const CACHE_TTL_MS = 24 * 60 * 60_000;
const RETRY_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const KEEP_MODEL = /^(?:anthropic\/)?claude-|^gpt-|^o[1-9]|^codex-/;

/** US dollars per million tokens. */
export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}
export interface ModelRate extends Rates {
  /** Higher rates for a whole request whose prompt exceeds `tokens`. */
  long?: Rates & { tokens: number };
}
export type RateCard = Record<string, ModelRate>;

export interface PricedTokens {
  inputTokens: number;
  cachedInputTokens: number;
  /** All cache writes, including the one-hour writes below. */
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
}

function perMillion(value: unknown): number | null {
  // Round away float noise: 1e-7 * 1e6 is 0.09999999999999999.
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Number((value * 1_000_000).toPrecision(12)) : null;
}

function ratesFrom(entry: Record<string, unknown>, suffix: string): Rates | null {
  const input = perMillion(entry[`input_cost_per_token${suffix}`]);
  const output = perMillion(entry[`output_cost_per_token${suffix}`]);
  if (input === null || output === null) return null;
  const cacheWrite5m = perMillion(entry[`cache_creation_input_token_cost${suffix}`]) ?? input;
  return {
    input,
    output,
    cacheRead: perMillion(entry[`cache_read_input_token_cost${suffix}`]) ?? input,
    cacheWrite5m,
    cacheWrite1h: perMillion(entry[`cache_creation_input_token_cost_above_1hr${suffix}`]) ?? cacheWrite5m,
  };
}

export function parseRateCard(json: unknown): RateCard {
  const card: RateCard = {};
  if (!json || typeof json !== "object") return card;
  for (const [name, value] of Object.entries(json)) {
    if (!KEEP_MODEL.test(name) || !value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const base = ratesFrom(entry, "");
    if (!base) continue;
    const threshold = Object.keys(entry)
      .map((key) => key.match(/^input_cost_per_token_above_(\d+)k_tokens$/)?.[1])
      .find((match) => match !== undefined);
    const long = threshold ? ratesFrom(entry, `_above_${threshold}k_tokens`) : null;
    card[name] = long ? { ...base, long: { ...long, tokens: Number(threshold) * 1000 } } : base;
  }
  return card;
}

/** The exact model, without a `[1m]` context marker or a release date. */
export function findRate(card: RateCard, model: string): ModelRate | null {
  const bare = model.replace(/\[\d+[mk]\]$/i, "");
  for (const name of [bare, bare.replace(/-\d{8}$/, "")]) {
    for (const key of [name, `anthropic/${name}`]) {
      if (Object.hasOwn(card, key)) return card[key]!;
    }
  }
  return null;
}

export function priceTokens(card: RateCard, model: string, usage: PricedTokens): { cost: number | null; rateLabel: string } {
  const rate = findRate(card, model);
  // Claude Code records placeholder replies with no tokens. They cost nothing
  // and must not leave the rest of their run without a price.
  if (!rate && !(usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens + usage.outputTokens)) {
    return { cost: 0, rateLabel: "No API price estimate" };
  }
  if (!rate) return { cost: null, rateLabel: "No API price estimate" };
  const prompt = usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens;
  const applied = rate.long && prompt > rate.long.tokens ? rate.long : rate;
  const cost = (
    usage.inputTokens * applied.input
    + usage.cachedInputTokens * applied.cacheRead
    + (usage.cacheWriteTokens - usage.cacheWrite1hTokens) * applied.cacheWrite5m
    + usage.cacheWrite1hTokens * applied.cacheWrite1h
    + usage.outputTokens * applied.output
  ) / 1_000_000;
  return { cost, rateLabel: `$${rate.input}/$${rate.output} per MTok` };
}

type StoredCard = { fetchedAt: number; card: RateCard };
let current: StoredCard | null = null;
let refreshing: Promise<void> | null = null;
let lastAttemptAt = 0;

const cachePath = () => join(dirname(resolveDbPath()), "rate-card.json");

function load(): StoredCard {
  if (current) return current;
  try {
    const stored = JSON.parse(readFileSync(cachePath(), "utf8")) as StoredCard;
    if (Number.isFinite(stored.fetchedAt) && stored.card && Object.keys(stored.card).length) {
      return current = stored;
    }
  } catch { /* First use, or an unreadable cache. */ }
  return current = { fetchedAt: 0, card: fallback as RateCard };
}

/** The best card available now. Never waits for the network. */
export function currentRateCard(): RateCard {
  return load().card;
}

/** Downloads the public price table at most once a day. The request carries no
 * usage data. `QUOTA_OFFLINE_PRICING=1` turns it off. */
export function refreshRateCard(
  request: typeof globalThis.fetch = globalThis.fetch,
  now = Date.now(),
): Promise<void> {
  if (refreshing) return refreshing;
  if (process.env.QUOTA_OFFLINE_PRICING === "1") return Promise.resolve();
  if (now - load().fetchedAt < CACHE_TTL_MS || now - lastAttemptAt < RETRY_MS) return Promise.resolve();
  lastAttemptAt = now;
  refreshing = download(request, now).finally(() => { refreshing = null; });
  return refreshing;
}

async function download(request: typeof globalThis.fetch, now: number): Promise<void> {
  try {
    const response = await request(PRICING_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) return;
    const card = parseRateCard(await response.json());
    if (!Object.keys(card).length) return;
    current = { fetchedAt: now, card };
    const path = cachePath();
    const partial = `${path}.${process.pid}.tmp`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(partial, JSON.stringify(current));
    renameSync(partial, path);
  } catch { /* Keep the last card and try again in an hour. */ }
}
