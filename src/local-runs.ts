import { Database, constants } from "bun:sqlite";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { blob, count, fields, label } from "./lib/protobuf";
import type { RunUsage } from "./types";
import { groupActivities, type Activity } from "./run-groups";

type Source = { runs: RunUsage[]; notice?: string };

// Never create a database or write sidecars in a provider directory.
// An active WAL needs its existing shared-memory index. For an idle DB,
// SQLite's immutable mode skips sidecars; discard a read raced by a writer.
function signature(path: string) {
  const main = statSync(path);
  const wal = statSync(path + "-wal", { throwIfNoEntry: false });
  return {
    key: [main.ino, main.size, main.mtimeMs, wal?.ino, wal?.size, wal?.mtimeMs].join(":"),
    live: !!wal?.size,
  };
}

function readDatabase<T>(path: string, read: (db: Database) => T) {
  const before = signature(path);
  if (before.live) statSync(path + "-shm");
  const db = before.live
    ? new Database(path, { readonly: true })
    : new Database(pathToFileURL(path).href + "?immutable=1", constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_READONLY);
  try {
    const result = read(db);
    if (!before.live && signature(path).key !== before.key) throw Error("Database changed during read");
    return result;
  } finally { db.close(); }
}

const warpPath = join(homedir(), "Library/Group Containers/2BBY89MBSN.dev.warp/Library/Application Support/dev.warp.Warp-Stable/warp.sqlite");

// Unzoned Warp times are local wall-clock values. Preserve explicit offsets.
function warpTime(value: unknown) {
  return typeof value === "string" ? Date.parse(value.trim().replace(" ", "T")) : NaN;
}

function tokenCount(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") return 0;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function warpRuns(limit: number, path = process.env.WARP_DB_PATH || warpPath): Source {
  try {
    const runs = readDatabase(path, db => {
      // Compare instants, since the same database can mix local times, UTC
      // and offsets. Read only metadata until we need a conversation's totals.
      const queries = db.query<{ start: unknown }, [string]>(
        "SELECT start_ts AS start FROM ai_queries WHERE conversation_id = ?"
      );
      const recent = db.query<{ id: string; end: unknown }, []>(
        "SELECT conversation_id AS id, last_modified_at AS end FROM agent_conversations WHERE conversation_id IS NOT NULL"
      ).all().map(({ id, end }) => ({ id, endedAt: warpTime(end) }))
        .filter(row => Number.isFinite(row.endedAt))
        .sort((a, b) => b.endedAt - a.endedAt);
      // Only conversation totals are available. Do not attribute them to
      // individual prompts or invent input/output splits or dollar amounts.
      const details = db.query<{
        usage: string | null; credits: unknown; title: string | null;
      }, [string]>(`
        SELECT substr(json_extract(conversation_data, '$.title'), 1, 160) AS title,
          CASE WHEN json_type(conversation_data, '$.conversation_usage_metadata.token_usage') = 'array'
            THEN json_extract(conversation_data, '$.conversation_usage_metadata.token_usage') END AS usage,
          CASE WHEN json_type(conversation_data, '$.conversation_usage_metadata.credits_spent') IN ('integer','real')
            THEN json_extract(conversation_data, '$.conversation_usage_metadata.credits_spent') END AS credits
        FROM agent_conversations
        WHERE conversation_id = ? AND json_valid(conversation_data)
      `);
      const result: RunUsage[] = [];
      for (const { id, endedAt } of recent) {
        if (result.length >= limit) break;
        const row = details.get(id);
        if (!row) continue;
        const credits = typeof row.credits === "number" && Number.isFinite(row.credits) && row.credits >= 0
          ? row.credits : null;
        const totals = new Map<string, number>();
        // Only json_valid arrays reach JSON.parse. A malformed field on one
        // conversation must not cause a database-wide unavailable notice.
        for (const entry of row.usage ? JSON.parse(row.usage) : []) {
          const model = typeof entry?.model_id === "string" && entry.model_id.trim() || "Unknown model";
          const total = entry?.total_tokens == null
            ? tokenCount(entry?.warp_tokens) + tokenCount(entry?.byok_tokens) + tokenCount(entry?.custom_endpoint_tokens)
            : tokenCount(entry.total_tokens);
          if (total) totals.set(model, (totals.get(model) ?? 0) + total);
        }
        const totalTokens = [...totals.values()].reduce((sum, n) => sum + n, 0);
        if (!totalTokens && !credits) continue;
        let startedAt = endedAt;
        for (const { start } of queries.iterate(id)) {
          const time = warpTime(start);
          if (time < startedAt) startedAt = time;
        }
        result.push({
          provider: "warp", id: "warp:" + id, title: row.title || "Warp conversation",
          startedAt, endedAt,
          model: [...totals.keys()].join(", ") || "Unknown model", effort: null, isSubagent: false,
          totalTokens, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0,
          apiEquivalentUsd: null, warpCredits: credits, rateLabel: "Conversation total",
        });
      }
      return result;
    });
    return { runs };
  } catch (err) {
    // macOS guards other apps' group containers. SQLite reports that
    // block as SQLITE_AUTH, and a plain file read reports EPERM.
    const blocked = ["SQLITE_AUTH", "EPERM"].includes((err as NodeJS.ErrnoException)?.code ?? "");
    return { runs: [], notice: blocked
      ? "Warp history unavailable. macOS protects Warp's data from other programs. See \"Warp runs\" in HOW-TO-USE.md."
      : "Warp history unavailable. Check access to the local Warp database." };
  }
}

function roots() {
  if (process.env.ANTIGRAVITY_DATA_DIRS !== undefined) {
    return process.env.ANTIGRAVITY_DATA_DIRS.split(delimiter).filter(Boolean);
  }
  const home = homedir();
  const result = ["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-acp", "antigravity-backup"]
    .map(name => join(home, ".gemini", name));
  result.push(join(home, ".config/antigravity"));
  const t3 = join(home, ".t3/userdata/providers/antigravity");
  try {
    for (const install of readdirSync(t3)) result.push(join(t3, install, "antigravity-acp"));
  } catch { /* optional T3 installation */ }
  return result;
}

function timestamp(bytes: Uint8Array | undefined) {
  const time = fields(bytes, [1, 2]);
  const ms = count(time, 1) * 1000 + Math.floor(count(time, 2) / 1e6);
  return new Date(ms).getUTCFullYear() >= 2000 ? ms : null;
}

type Model = { name: string; effort: string | null };

function antigravityConversation(db: Database, id: string) {
  const byMessage = new Map<string, Model>();
  const byEnum = new Map<number, Model | null>();
  if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get()) {
    const generations = db.query<{data: Uint8Array}, []>("SELECT data FROM gen_metadata WHERE length(data) <= 4194304");
    for (const { data } of generations.iterate()) {
      const generation = fields(blob(fields(data, [1]), 1), [3, 4, 19, 21]);
      const usage = fields(blob(generation, 4), [1, 7]);
      const display = label(generation, 21);
      const suffix = /\((minimal|low|medium|high|xhigh|extra high|max)\)$/i;
      const name = display.replace(suffix, "").trim() || label(generation, 19);
      if (!name) continue;
      const model = { name, effort: display.match(suffix)?.[1]?.toLowerCase() ?? null };
      const key = label(usage, 7);
      if (key) byMessage.set(key, model);
      const code = count(usage, 1) || count(generation, 3);
      if (!code) continue;
      const prev = byEnum.get(code);
      byEnum.set(code, prev === undefined || (prev?.name === name && prev.effort === model.effort) ? model : null);
    }
  }
  const seen = new Set<string>();
  const events: Activity[] = [];
  const rows = db.query<{metadata: Uint8Array}, []>("SELECT metadata FROM steps WHERE length(metadata) <= 1048576 ORDER BY idx");
  for (const { metadata } of rows.iterate()) {
    const step = fields(metadata, [1, 8, 9]);
    const usage = fields(blob(step, 9), [1, 2, 3, 4, 5, 7]);
    const code = count(usage, 1);
    if (!code) continue;
    const start = timestamp(blob(step, 1));
    const end = timestamp(blob(step, 8)) ?? start;
    const key = label(usage, 7);
    if (!end || (key && seen.has(key))) continue;
    const inputTokens = count(usage, 2), outputTokens = count(usage, 3);
    const cacheWriteTokens = count(usage, 4), cachedInputTokens = count(usage, 5);
    if (!(inputTokens + outputTokens + cacheWriteTokens + cachedInputTokens)) continue;
    if (key) seen.add(key);
    const model = byMessage.get(key) ?? byEnum.get(code);
    events.push({
      startedAt: Math.min(start ?? end, end), endedAt: end, title: "Antigravity session",
      model: model?.name ?? "Unknown model", effort: model?.effort ?? null, isSubagent: false,
      inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, cost: null, rateLabel: "No API price estimate",
    });
  }
  return groupActivities("antigravity", id, events);
}

const cachedConversations = new Map<string, { key: string; runs: RunUsage[] }>();
export async function antigravityRuns(limit: number, directories = roots()): Promise<Source> {
  type Summary = { id: string; title: string; parent: string | null; modified: string | number | null };
  const summaries = new Map<string, Summary>();
  const files = new Map<string, { path: string; modified: number }>();
  let errors = 0;
  for (const root of directories) {
    const dir = join(root, "conversations");
    try {
      const rows = readDatabase(join(root, "conversation_summaries.db"), db =>
        db.query<Summary, [number]>(`
          SELECT conversation_id AS id, substr(title,1,160) AS title, parent_conversation_id AS parent, last_modified_time AS modified
          FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ?
        `).all(limit));
      for (const row of rows) {
        const existing = summaries.get(row.id);
        if (!existing || (row.modified != null && (existing.modified == null || row.modified > existing.modified))) {
          summaries.set(row.id, row);
        }
      }
    } catch { /* optional index, usage comes from the individual databases */ }
    try {
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith(".db")) continue;
        const path = join(dir, file.name);
        const id = file.name.slice(0, -3);
        try {
          const modified = Math.max(statSync(path).mtimeMs, statSync(path + "-wal", { throwIfNoEntry: false })?.mtimeMs ?? 0);
          if ((files.get(id)?.modified ?? -1) < modified) files.set(id, { path, modified });
        } catch (err) {
          // Conversations can disappear while the provider is writing others.
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") errors++;
        }
      }
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") errors++; }
  }
  const runs: RunUsage[] = [];
  const recent = [...files].sort((a,b) => b[1].modified - a[1].modified).slice(0, limit);
  const keep = new Set(recent.map(([,file]) => file.path));
  for (const path of cachedConversations.keys()) if (!keep.has(path)) cachedConversations.delete(path);
  for (const [id, { path }] of recent) {
    try {
      const key = signature(path).key;
      let entry = cachedConversations.get(path);
      if (entry?.key !== key) {
        entry = { key, runs: readDatabase(path, db => antigravityConversation(db, id)) };
        cachedConversations.set(path, entry);
        // Yield between uncached databases so the first scan does not stall the HTTP server.
        await Bun.sleep(0);
      }
      const summary = summaries.get(id);
      for (const run of entry.runs) {
        runs.push({ ...run, title: summary?.title || run.title, isSubagent: !!summary?.parent });
      }
    } catch { errors++; }
  }
  return { runs, notice: errors ? "Some Antigravity conversation databases could not be read." : undefined };
}
