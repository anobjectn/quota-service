#!/usr/bin/env bun
// Refreshes src/rate-card-fallback.json, the prices used before the first
// download and when QUOTA_OFFLINE_PRICING=1. Run it before a release:
//   bun scripts/update-rate-card-fallback.ts [downloaded-price-table.json]
import { join } from "node:path";
import { parseRateCard } from "../src/rate-card";

const URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const source = process.argv[2];
const table = source ? await Bun.file(source).json() : await (await fetch(URL)).json();

// Only models that Codex and Claude Code report, so the file stays reviewable.
const specialized = /healthcare|-law|cyber|rosalind|audio|image|realtime|transcribe|tts|search|chat|container|-\d{4}-\d{2}-\d{2}$|-\d{8}$/;
const rows = Object.entries(parseRateCard(table))
  .filter(([name]) => /^claude-|^gpt-[5-9]|^codex-/.test(name) && !specialized.test(name))
  .sort(([a], [b]) => (a < b ? -1 : 1));
if (!rows.length) throw new Error("The price table has no usable models");

await Bun.write(
  join(import.meta.dir, "..", "src", "rate-card-fallback.json"),
  `{\n${rows.map(([name, rate]) => `  ${JSON.stringify(name)}: ${JSON.stringify(rate)}`).join(",\n")}\n}\n`,
);
console.log(`Saved ${rows.length} models`);
