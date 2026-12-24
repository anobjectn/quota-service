import { antigravityRuns, warpRuns } from "./local-runs";
import { groupActivities, type Activity } from "./run-groups";
import { recentJsonlFiles, type RecentFile } from "./lib/recent-files";
import { currentRateCard, priceTokens, refreshRateCard, type RateCard } from "./rate-card";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { RunUsage } from "./types";

const CODEX_HOME = process.env.CODEX_HOME ?? join(homedir(), ".codex");
const CLAUDE_HOME = process.env.CLAUDE_HOME ?? join(homedir(), ".claude");
const FILES_PER_PROVIDER = 96;
const RUNS_PER_PROVIDER = 50;
const CACHE_MS = 20_000;

type Provider = RunUsage["provider"];
let cached: { at: number; value: RunHistoryReport } | null = null;

export interface RunHistoryReport {
  generatedAt: number;
  note: string;
  providers: Record<Provider, RunUsage[]>;
  notices: Partial<Record<Provider, string>>;
}

/** One model response as the transcript records it. Prices and saved thread
 * names can change without the transcript changing, so they are applied to
 * the parsed records on every read. */
type Usage = Omit<Activity, "cost" | "rateLabel"> & { cacheWrite1hTokens: number };

/** Reads each transcript once per change. Entries for files that left the
 * recent list are dropped, so the cache never outgrows that list. */
function transcriptCache<T>(parse: (path: string, text: string) => T) {
  const entries = new Map<string, { signature: string; value: T }>();
  return async (files: readonly RecentFile[]): Promise<T[]> => {
    const listed = new Set(files.map((file) => file.path));
    for (const path of entries.keys()) if (!listed.has(path)) entries.delete(path);
    const values: T[] = [];
    // One at a time: transcripts can be tens of megabytes, and awaiting each
    // read lets the server answer other requests between them.
    for (const { path, signature } of files) {
      let entry = entries.get(path);
      if (entry?.signature !== signature) {
        let text: string;
        try { text = await Bun.file(path).text(); } catch { continue; }
        entry = { signature, value: parse(path, text) };
        entries.set(path, entry);
      }
      values.push(entry.value);
    }
    return values;
  };
}

function priced(usages: readonly Usage[], card: RateCard): Activity[] {
  return usages.map(({ cacheWrite1hTokens, ...usage }) => ({
    ...usage, ...priceTokens(card, usage.model, { ...usage, cacheWrite1hTokens }),
  }));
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

type CodexTranscript = {
  fileId: string;
  /** Thread IDs that can carry a saved name. The last one with a name wins. */
  threadIds: string[];
  usages: Usage[];
};

function parseCodex(path: string, text: string): CodexTranscript {
  const fileId = basename(path, ".jsonl");
  const filenameId = fileId.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)?.[0];
  const threadIds = [filenameId ?? fileId];
  let title = "Untitled Codex thread";
  let promptAt: number | null = null;
  let model = "Unknown model";
  let effort: string | null = null;
  let isSubagent: boolean | null = null;
  let previousTotal: string | null = null;
  const usages: Usage[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    const timestamp = Date.parse(row.timestamp);
    if (row.type === "session_meta") {
      if (typeof row.payload?.id === "string") threadIds.push(row.payload.id);
      // Later records can repeat a parent's metadata. The first describes this file.
      isSubagent ??= row.payload?.thread_source === "subagent" || row.payload?.source?.subagent != null;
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
    const info = row.type === "event_msg" && row.payload?.type === "token_count" ? row.payload.info : null;
    if (!info?.last_token_usage) continue;
    // Codex repeats the last count when only its rate limits changed. The
    // running total does not move, so the repeat is not another response.
    if (info.total_token_usage) {
      const total = JSON.stringify(info.total_token_usage);
      if (total === previousTotal) continue;
      previousTotal = total;
    }
    // A missing end time cannot establish an idle gap or anchor the next turn.
    if (!Number.isFinite(timestamp)) {
      promptAt = null;
      continue;
    }
    const u = info.last_token_usage;
    // Codex counts cache reads and writes inside input_tokens.
    const cachedInputTokens = Number(u.cached_input_tokens ?? 0);
    const cacheWriteTokens = Number(u.cache_write_input_tokens ?? 0);
    usages.push({
      title, startedAt: promptAt ?? timestamp, endedAt: timestamp, model, effort, isSubagent: isSubagent ?? false,
      inputTokens: Math.max(0, Number(u.input_tokens ?? 0) - cachedInputTokens - cacheWriteTokens), cachedInputTokens,
      cacheWriteTokens, cacheWrite1hTokens: 0, outputTokens: Number(u.output_tokens ?? 0),
    });
    promptAt = null;
  }
  return { fileId, threadIds, usages };
}

const readCodex = transcriptCache(parseCodex);

export async function codexRuns(home = CODEX_HOME, card = currentRateCard()): Promise<RunUsage[]> {
  const [files, names] = await Promise.all([
    recentJsonlFiles([join(home, "sessions"), join(home, "archived_sessions")], FILES_PER_PROVIDER),
    codexThreadNames(home),
  ]);
  return (await readCodex(files)).flatMap(({ fileId, threadIds, usages }) => {
    const threadName = threadIds.map((id) => names.get(id)).findLast((name) => name !== undefined);
    const named = usages.map((usage) => ({
      ...usage,
      title: usage.model === "codex-auto-review" ? "Internal approval review" : threadName ?? usage.title,
    }));
    return groupActivities("codex", fileId, priced(named, card));
  });
}

function parseAnthropic(path: string, text: string): { fileId: string; usages: Usage[] } {
  let title = "Untitled Claude thread";
  let promptAt: number | null = null;
  const byMessage = new Map<string, Usage>();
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
    const model = row.message?.model ?? "Unknown model";
    const write5m = Number(u.cache_creation?.ephemeral_5m_input_tokens ?? 0);
    const write1h = Number(u.cache_creation?.ephemeral_1h_input_tokens ?? Math.max(0, Number(u.cache_creation_input_tokens ?? 0) - write5m));
    const explicitEffort = row.effort ?? row.message?.effort ?? null;
    const inferredEffort = explicitEffort ?? (/fable-5|mythos-5|sonnet-5/i.test(model) ? "adaptive" : null);
    byMessage.set(messageId, {
      title, startedAt: promptAt ?? timestamp, endedAt: timestamp, model, effort: inferredEffort, isSubagent,
      inputTokens: Number(u.input_tokens ?? 0), cachedInputTokens: Number(u.cache_read_input_tokens ?? 0),
      cacheWriteTokens: write5m + write1h, cacheWrite1hTokens: write1h, outputTokens: Number(u.output_tokens ?? 0),
    });
    promptAt = null;
  }
  return { fileId: basename(path, ".jsonl"), usages: [...byMessage.values()] };
}

const readAnthropic = transcriptCache(parseAnthropic);

export async function anthropicRuns(home = CLAUDE_HOME, card = currentRateCard()): Promise<RunUsage[]> {
  const files = await recentJsonlFiles([join(home, "projects")], FILES_PER_PROVIDER);
  return (await readAnthropic(files)).flatMap(({ fileId, usages }) =>
    groupActivities("anthropic", fileId, priced(usages, card)));
}

export async function collectRunHistory(force = false): Promise<RunHistoryReport> {
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  // New prices apply to the next read, so a slow download never delays this one.
  void refreshRateCard();
  const [codex, anthropic] = await Promise.all([codexRuns(), anthropicRuns()]);
  const recent = (runs: RunUsage[]) => runs.filter((r) => r.totalTokens > 0).sort((a, b) => b.endedAt - a.endedAt).slice(0, RUNS_PER_PROVIDER);
  const warp = warpRuns(RUNS_PER_PROVIDER);
  const antigravity = await antigravityRuns(FILES_PER_PROVIDER);
  const value: RunHistoryReport = {
    generatedAt: Date.now(),
    note: "API-equivalent estimates use current public list prices; subscription quota accounting can differ.",
    providers: {
      codex: recent(codex), anthropic: recent(anthropic),
      antigravity: recent(antigravity.runs), warp: warp.runs,
    },
    notices: { warp: warp.notice, antigravity: antigravity.notice },
  };
  cached = { at: Date.now(), value };
  return value;
}
