import { antigravityRuns, warpRuns } from "./local-runs";
import { groupActivities, type Activity } from "./run-groups";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { RunUsage } from "./types";

const CODEX_HOME = process.env.CODEX_HOME ?? join(homedir(), ".codex");
const CLAUDE_HOME = process.env.CLAUDE_HOME ?? join(homedir(), ".claude");
const FILES_PER_PROVIDER = 96;
const RUNS_PER_PROVIDER = 50;
const CACHE_MS = 20_000;

type Provider = RunUsage["provider"];
type Pricing = { input: number; cached: number; cacheWrite5m: number; cacheWrite1h: number; output: number };
let cached: { at: number; value: RunHistoryReport } | null = null;

export interface RunHistoryReport {
  generatedAt: number;
  note: string;
  providers: Record<Provider, RunUsage[]>;
  notices: Partial<Record<Provider, string>>;
}

async function recentFiles(roots: string[], limit: number): Promise<string[]> {
  const found: Array<{ path: string; mtimeMs: number }> = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 5) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    await Promise.all(entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return walk(path, depth + 1);
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) return;
      try { found.push({ path, mtimeMs: (await stat(path)).mtimeMs }); } catch { /* raced with cleanup */ }
    }));
  }
  await Promise.all(roots.map((root) => walk(root, 0)));
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit).map((f) => f.path);
}

function cleanTitle(value: unknown): string | null {
  let text: string | null = null;
  if (typeof value === "string") text = value;
  else if (Array.isArray(value)) {
    const block = value.find((item) => item?.type === "text" && typeof item.text === "string");
    text = block?.text ?? null;
  }
  if (!text) return null;
  const requestMarker = text.lastIndexOf("## My request for Codex:");
  if (requestMarker >= 0) text = text.slice(requestMarker + "## My request for Codex:".length);
  text = text.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!text || text.startsWith("<task-notification") || text.startsWith("<local-command") || text.startsWith("Base directory for this skill:")) return null;
  if (text.startsWith("[Image:")) return "Image attachment";
  return text;
}

function openAiPricing(model: string): Pricing {
  if (/gpt-5\.6-sol|^gpt-5\.6$/i.test(model)) return { input: 5, cached: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 6.25, output: 30 };
  if (/gpt-5\.6-terra/i.test(model)) return { input: 2.5, cached: 0.25, cacheWrite5m: 3.125, cacheWrite1h: 3.125, output: 15 };
  if (/gpt-5\.6-luna/i.test(model)) return { input: 1, cached: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 1.25, output: 6 };
  if (/gpt-5\.4|gpt-5\.5/i.test(model)) return { input: 2.5, cached: 0.25, cacheWrite5m: 3.125, cacheWrite1h: 3.125, output: 15 };
  return { input: 1.25, cached: 0.125, cacheWrite5m: 1.5625, cacheWrite1h: 1.5625, output: 10 };
}

function anthropicPricing(model: string, at: number): Pricing {
  if (/fable-5|mythos-5/i.test(model)) return { input: 10, cached: 1, cacheWrite5m: 12.5, cacheWrite1h: 20, output: 50 };
  // Sonnet 5 launch pricing is $2/$10 through 2026-08-31; retain the
  // standard $3/$15 mapping automatically for runs after the promotion.
  if (/sonnet-5/i.test(model) && at < Date.parse("2026-09-01T00:00:00Z")) return { input: 2, cached: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4, output: 10 };
  if (/opus-4-[678]|opus-4\.8|opus-4\.7|opus-4\.6/i.test(model)) return { input: 5, cached: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10, output: 25 };
  if (/opus/i.test(model)) return { input: 15, cached: 1.5, cacheWrite5m: 18.75, cacheWrite1h: 30, output: 75 };
  if (/haiku/i.test(model)) return { input: 0.8, cached: 0.08, cacheWrite5m: 1, cacheWrite1h: 1.6, output: 4 };
  return { input: 3, cached: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6, output: 15 };
}

function priceLabel(p: Pricing): string {
  return `$${p.input}/$${p.output} per MTok`;
}

// Codex appends renamed threads to the index. Use the last saved name for
// every burst, including older runs and sessions moved to archived_sessions.
async function codexThreadNames(home: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  let text: string;
  try { text = await Bun.file(join(home, "session_index.jsonl")).text(); } catch { return names; }
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.id !== "string" || typeof entry.thread_name !== "string") continue;
      const name = entry.thread_name.trim();
      if (name) names.set(entry.id, name);
      else names.delete(entry.id);
    } catch { /* The final entry can still be in progress. */ }
  }
  return names;
}

function codexPrompt(payload: any): string | null {
  if (payload?.role !== "user" || payload.type !== "message" || !Array.isArray(payload.content)) return null;
  for (const part of payload.content) {
    if (part?.type !== "input_text" || typeof part.text !== "string") continue;
    const text = part.text.trim();
    if (/^(?:# AGENTS\.md instructions|<environment_context>|<permissions instructions>|<skills_instructions>|\[T3 Code:)/i.test(text)) continue;
    const title = cleanTitle(text);
    if (title) return title.slice(0, 160);
  }
  return null;
}

async function parseCodex(path: string, names: ReadonlyMap<string, string>): Promise<RunUsage[]> {
  let text: string;
  try { text = await Bun.file(path).text(); } catch { return []; }
  const fileId = basename(path, ".jsonl");
  const filenameId = fileId.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)?.[0];
  let threadName = names.get(filenameId ?? fileId);
  let title = "Untitled Codex thread";
  let promptAt: number | null = null;
  let model = "gpt-5";
  let effort: string | null = null;
  const events: Activity[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    const timestamp = Date.parse(row.timestamp);
    if (row.type === "session_meta" && typeof row.payload?.id === "string") {
      threadName = names.get(row.payload.id) ?? threadName;
    }
    if (row.type === "turn_context") {
      const nextModel = row.payload?.model ?? model;
      if (nextModel !== model) effort = null;
      model = nextModel;
      effort = row.payload?.effort ?? row.payload?.collaboration_mode?.settings?.reasoning_effort ?? effort;
    }
    const prompt = row.type === "event_msg" && row.payload?.type === "user_message"
      ? cleanTitle(row.payload.message)
      : row.type === "response_item" ? codexPrompt(row.payload) : null;
    if (prompt) {
      title = prompt;
      if (Number.isFinite(timestamp)) promptAt = timestamp;
    }
    if (row.type !== "event_msg" || row.payload?.type !== "token_count" || !row.payload?.info?.last_token_usage) continue;
    // A missing end time cannot establish an idle gap or anchor the next turn.
    if (!Number.isFinite(timestamp)) {
      promptAt = null;
      continue;
    }
    const u = row.payload.info.last_token_usage;
    const cached = Number(u.cached_input_tokens ?? 0);
    const input = Math.max(0, Number(u.input_tokens ?? 0) - cached);
    const output = Number(u.output_tokens ?? 0);
    const p = openAiPricing(model);
    const longContext = Number(u.input_tokens ?? 0) > 272_000;
    const cost = (input * p.input * (longContext ? 2 : 1) + cached * p.cached * (longContext ? 2 : 1) + output * p.output * (longContext ? 1.5 : 1)) / 1_000_000;
    const eventTitle = model === "codex-auto-review" ? "Internal approval review" : threadName ?? title;
    events.push({ title: eventTitle, startedAt: promptAt ?? timestamp, endedAt: timestamp, model, effort, isSubagent: false, inputTokens: input, cachedInputTokens: cached, cacheWriteTokens: 0, outputTokens: output, cost, rateLabel: priceLabel(p) });
    promptAt = null;
  }
  return groupActivities("codex", fileId, events);
}

export async function codexRuns(home = CODEX_HOME): Promise<RunUsage[]> {
  const [files, names] = await Promise.all([
    recentFiles([join(home, "sessions"), join(home, "archived_sessions")], FILES_PER_PROVIDER),
    codexThreadNames(home),
  ]);
  return (await Promise.all(files.map(path => parseCodex(path, names)))).flat();
}

async function parseAnthropic(path: string): Promise<RunUsage[]> {
  let text: string;
  try { text = await Bun.file(path).text(); } catch { return []; }
  let title = "Untitled Claude thread";
  let promptAt: number | null = null;
  const byMessage = new Map<string, Activity>();
  const isSubagent = path.includes("/subagents/");
  for (const line of text.split("\n")) {
    if (!line) continue;
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    const timestamp = Date.parse(row.timestamp);
    if (!Number.isFinite(timestamp)) continue;
    if (row.type === "user") {
      const nextTitle = cleanTitle(row.message?.content);
      if (nextTitle) { title = nextTitle; promptAt = timestamp; }
      continue;
    }
    const u = row.message?.usage;
    if (row.type !== "assistant" || !u) continue;
    const messageId = row.message?.id ?? row.uuid;
    if (!messageId) continue;
    const model = row.message?.model ?? "claude";
    const p = anthropicPricing(model, timestamp);
    const input = Number(u.input_tokens ?? 0);
    const cached = Number(u.cache_read_input_tokens ?? 0);
    const write5m = Number(u.cache_creation?.ephemeral_5m_input_tokens ?? 0);
    const write1h = Number(u.cache_creation?.ephemeral_1h_input_tokens ?? Math.max(0, Number(u.cache_creation_input_tokens ?? 0) - write5m));
    const output = Number(u.output_tokens ?? 0);
    const cost = (input * p.input + cached * p.cached + write5m * p.cacheWrite5m + write1h * p.cacheWrite1h + output * p.output) / 1_000_000;
    const explicitEffort = row.effort ?? row.message?.effort ?? null;
    const inferredEffort = explicitEffort ?? (/fable-5|mythos-5|sonnet-5/i.test(model) ? "adaptive" : null);
    byMessage.set(messageId, { title, startedAt: promptAt ?? timestamp, endedAt: timestamp, model, effort: inferredEffort, isSubagent, inputTokens: input, cachedInputTokens: cached, cacheWriteTokens: write5m + write1h, outputTokens: output, cost, rateLabel: priceLabel(p) });
    promptAt = null;
  }
  return groupActivities("anthropic", basename(path, ".jsonl"), [...byMessage.values()]);
}

export async function collectRunHistory(force = false): Promise<RunHistoryReport> {
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  const [codex, anthropicNested] = await Promise.all([
    codexRuns(),
    recentFiles([join(CLAUDE_HOME, "projects")], FILES_PER_PROVIDER)
      .then(files => Promise.all(files.map(parseAnthropic))),
  ]);
  const recent = (runs: RunUsage[]) => runs.filter((r) => r.totalTokens > 0).sort((a, b) => b.endedAt - a.endedAt).slice(0, RUNS_PER_PROVIDER);
  const warp = warpRuns(RUNS_PER_PROVIDER);
  const antigravity = await antigravityRuns(FILES_PER_PROVIDER);
  const value: RunHistoryReport = {
    generatedAt: Date.now(),
    note: "API-equivalent estimates use current public list prices; subscription quota accounting can differ.",
    providers: {
      codex: recent(codex), anthropic: recent(anthropicNested.flat()),
      antigravity: recent(antigravity.runs), warp: warp.runs,
    },
    notices: { warp: warp.notice, antigravity: antigravity.notice },
  };
  cached = { at: Date.now(), value };
  return value;
}
