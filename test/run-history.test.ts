import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anthropicRuns, codexRuns } from "../src/run-history";
import type { RateCard } from "../src/rate-card";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
function transcript(folder: string, name: string, rows: object[]) {
  const home = mkdtempSync(join(tmpdir(), "quota-runs-"));
  homes.push(home);
  mkdirSync(join(home, folder), { recursive: true });
  const path = join(home, folder, name);
  writeFileSync(path, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  return { home, path };
}

const rate = { input: 1, output: 10, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 };
const card: RateCard = { "gpt-test": rate, "claude-test": rate };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString();
const usage = { input_tokens: 1_000, cached_input_tokens: 600, cache_write_input_tokens: 100, output_tokens: 50 };
const count = (minute: number, total: number) => ({
  timestamp: at(minute), type: "event_msg",
  payload: { type: "token_count", info: { last_token_usage: usage, total_token_usage: { total_tokens: total } } },
});

test("Codex runs split cached input, skip repeated counts and label subagents", async () => {
  const { home, path } = transcript("sessions", "rollout-a.jsonl", [
    { timestamp: at(0), type: "session_meta", payload: { id: "a", thread_source: "subagent" } },
    { timestamp: at(0), type: "session_meta", payload: { id: "parent", source: "cli" } },
    { timestamp: at(0), type: "turn_context", payload: { model: "gpt-test" } },
    count(1, 1_050), count(2, 1_050),
  ]);
  const [run] = await codexRuns(home, card);
  expect(run).toMatchObject({
    isSubagent: true, inputTokens: 300, cachedInputTokens: 600, cacheWriteTokens: 100, outputTokens: 50, totalTokens: 1_050,
  });
  expect(run!.apiEquivalentUsd).toBeCloseTo((300 + 60 + 125 + 500) / 1e6, 9);

  // A changed transcript is read again, and prices apply without a change.
  appendFileSync(path, JSON.stringify(count(3, 2_100)) + "\n");
  expect((await codexRuns(home, card))[0]!.totalTokens).toBe(2_100);
  expect((await codexRuns(home, {}))[0]!.apiEquivalentUsd).toBeNull();
});

test("Claude runs price one-hour cache writes and leave unknown models unpriced", async () => {
  const reply = (id: string, model: string) => ({
    timestamp: at(1), type: "assistant",
    message: { id, model, usage: {
      input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
    } },
  });
  const known = transcript("projects/p", "s.jsonl", [reply("m1", "claude-test"), reply("m1", "claude-test")]);
  const [run] = await anthropicRuns(known.home, card);
  expect(run!.totalTokens).toBe(160);
  expect(run!.apiEquivalentUsd).toBeCloseTo((10 + 200 + 10 + 12.5 + 40) / 1e6, 9);
  const unknown = transcript("projects/p", "s.jsonl", [reply("m1", "claude-next")]);
  expect((await anthropicRuns(unknown.home, card))[0]!.apiEquivalentUsd).toBeNull();
});
