import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, utimesSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityRuns, warpRuns } from "../src/local-runs";
import { codexRuns } from "../src/run-history";

const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "quota-runs-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("Warp reads conversation totals and credits without exposing prompts or inventing API prices", () => {
  const dir = fixture();
  const path = join(dir, "warp.sqlite");
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE agent_conversations(conversation_id, last_modified_at, conversation_data)");
  db.run("CREATE TABLE ai_queries(conversation_id, start_ts)");
  db.run("INSERT INTO ai_queries VALUES ('one','2026-12-01 12:00:00')");
  db.run("INSERT INTO agent_conversations VALUES ('one','2026-12-01 12:05:00',?)", [JSON.stringify({
    prompt: "PRIVATE", conversation_usage_metadata: {
      credits_spent: 1.5, token_usage: [{ model_id: "Auto", total_tokens: 300 }, { model_id: "Auto", warp_tokens: 10, byok_tokens: 20 }],
    },
  })]);
  db.run("INSERT INTO agent_conversations VALUES ('bad','2026-12-01 12:06:00','invalid')");
  db.close();
  const { runs, notice } = warpRuns(50, path);
  expect(notice).toBeUndefined();
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ provider: "warp", totalTokens: 330, model: "Auto", warpCredits: 1.5, apiEquivalentUsd: null });
  expect(runs[0]!.startedAt).toBe(new Date(2026, 11, 1, 12, 0).getTime());
  expect(runs[0]!.endedAt).toBe(new Date(2026, 11, 1, 12, 5).getTime());
  expect(JSON.stringify(runs)).not.toContain("PRIVATE");
  expect(warpRuns(50, path + ".missing").notice).toContain("unavailable");
  expect(readdirSync(dir)).toEqual(["warp.sqlite"]);
});

test("Warp orders instants across offsets and limits only usable conversations", () => {
  const path = join(fixture(), "warp.sqlite");
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE agent_conversations(conversation_id PRIMARY KEY, last_modified_at, conversation_data)");
  db.run("CREATE TABLE ai_queries(conversation_id, start_ts)");
  db.run("INSERT INTO ai_queries VALUES ('new', '2026-12-01T12:00:00-05:00'), ('new', '2026-12-01T16:00:00Z')");
  function add(id: string, end: string, usage: unknown = [{ total_tokens: 327 }]) {
    db.run("INSERT INTO agent_conversations VALUES (?,?,?)", [id, end, JSON.stringify({
      conversation_usage_metadata: { token_usage: usage },
    })]);
  }
  add("new", "2026-12-01T13:00:00-05:00");
  add("old", "2026-12-01T17:30:00Z");
  add("broken", "2026-12-01T19:00:00Z", 42);
  add("empty", "2026-12-01T20:00:00Z", []);
  db.close();
  const { runs } = warpRuns(1, path);
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({
    id: "warp:new", startedAt: Date.UTC(2026, 11, 1, 16), endedAt: Date.UTC(2026, 11, 1, 18), totalTokens: 327,
  });
});

function varint(n: number): number[] {
  return n < 128 ? [n] : [(n % 128) + 128, ...varint(Math.floor(n / 128))];
}
function field(id: number, value: number | number[] | string) {
  if (typeof value === "number") return [...varint(id * 8), ...varint(value)];
  const bytes = typeof value === "string" ? [...new TextEncoder().encode(value)] : value;
  return [...varint(id * 8 + 2), ...varint(bytes.length), ...bytes];
}

test("overlapping Antigravity steps stay grouped until the entire run has been idle over 30 minutes", async () => {
  const root = fixture();
  mkdirSync(join(root, "conversations"));
  const db = new Database(join(root, "conversations", "nested.db"), { create: true });
  db.run("CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)");
  const base = 1_800_000_000;
  function step(start: number, end: number, tokens: number) {
    const usage = [...field(1, 1), ...field(2, tokens), ...field(7, `msg-${tokens}`)];
    db.run("INSERT INTO steps(metadata) VALUES (?)", [new Uint8Array([
      ...field(1, field(1, base + start)), ...field(8, field(1, base + end)), ...field(9, usage),
    ])]);
  }
  // The inner step finishes first. The enclosing step starts only 29 minutes
  // after the previous activity, and its end is the start of the idle gap.
  step(0, 60, 10);
  step(30 * 60, 33 * 60, 20);
  step(32 * 60, 32 * 60 + 30, 30);
  step(63 * 60, 64 * 60, 40);
  step(94 * 60 + 1, 95 * 60, 50);
  db.close();
  const { runs } = await antigravityRuns(50, [root]);
  expect(runs.map(r => [r.startedAt / 1000 - base, r.endedAt / 1000 - base, r.totalTokens])).toEqual([
    [0, 64 * 60, 100],
    [94 * 60 + 1, 95 * 60, 50],
  ]);
});

test("Antigravity deduplicates calls and databases, splits idle bursts and refreshes on change", async () => {
  const root = fixture();
  const dir = join(root, "conversations");
  mkdirSync(dir);
  const path = join(dir, "session.db");
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)");
  db.run("CREATE TABLE gen_metadata(data BLOB)");
  db.run("INSERT INTO steps(metadata) VALUES (?)", [new Uint8Array([255])]);
  function insert(db: Database, id: string, second: number) {
    const usage = [...field(1, 300), ...field(2, 70), ...field(3, 30), ...field(5, 200), ...field(7, id)];
    const data = field(1, [...field(4, usage), ...field(6, "PRIVATE"), ...field(21, "Gemini 4 Neon (High)")]);
    db.run("INSERT INTO gen_metadata VALUES (?)", [new Uint8Array(data)]);
    db.run("INSERT INTO steps(metadata) VALUES (?)", [new Uint8Array([
      ...field(1, field(1, second)), ...field(8, field(1, second + 1)), ...field(9, usage),
    ])]);
  }
  insert(db, "a", 1800000000);
  insert(db, "a", 1800000000);
  insert(db, "b", 1800000003);
  db.close();
  const { runs } = await antigravityRuns(96, [root, root]);
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({
    provider: "antigravity", model: "Gemini 4 Neon", effort: "high", totalTokens: 600,
    cachedInputTokens: 400, inputTokens: 140, outputTokens: 60, apiEquivalentUsd: null,
  });
  expect(JSON.stringify(runs)).not.toContain("PRIVATE");
  expect(readdirSync(dir)).toEqual(["session.db"]);
  const otherRoot = fixture();
  const otherDir = join(otherRoot, "conversations");
  mkdirSync(otherDir);
  copyFileSync(path, join(otherDir, "session.db"));
  utimesSync(path, 10000, 10000);
  const summaries = new Database(join(root, "conversation_summaries.db"), { create: true });
  summaries.run("CREATE TABLE conversation_summaries(conversation_id, title, parent_conversation_id, last_modified_time)");
  summaries.run("INSERT INTO conversation_summaries VALUES ('session', 'Named child', 'parent', '2026-12-01T12:00:00Z')");
  summaries.close();
  const undated = new Database(join(otherRoot, "conversation_summaries.db"), { create: true });
  undated.run("CREATE TABLE conversation_summaries(conversation_id, title, parent_conversation_id, last_modified_time)");
  undated.run("INSERT INTO conversation_summaries VALUES ('session', 'Old title', NULL, NULL)");
  undated.close();
  const combined = await antigravityRuns(96, [otherRoot, root]);
  expect(combined.runs).toHaveLength(1);
  expect(combined.runs[0]).toMatchObject({ title: "Named child", isSubagent: true });
  const writer = new Database(path);
  writer.run("PRAGMA journal_mode = WAL");
  insert(writer, "c", 1800003600);
  const writerFiles = readdirSync(dir);
  expect((await antigravityRuns(96, [root])).runs).toHaveLength(2);
  expect(readdirSync(dir)).toEqual(writerFiles);
  writer.close();
});

test("an unreadable Antigravity WAL does not hide sibling conversations", async () => {
  const root = fixture();
  const dir = join(root, "conversations");
  mkdirSync(dir);
  writeFileSync(join(dir, "a.db"), "");
  // Force stat to fail with ELOOP, including when running with elevated permissions.
  symlinkSync("a.db-wal", join(dir, "a.db-wal"));
  const db = new Database(join(dir, "z.db"), { create: true });
  db.run("CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)");
  db.run("INSERT INTO steps(metadata) VALUES (?)", [new Uint8Array([
    ...field(1, field(1, 1800000000)), ...field(9, [...field(1, 1), ...field(2, 32)]),
  ])]);
  db.close();
  const { runs, notice } = await antigravityRuns(50, [root]);
  expect(runs).toHaveLength(1);
  expect(notice).toContain("could not be read");
});

const codexTokens = {
  type: "event_msg",
  payload: { type: "token_count", info: { last_token_usage: { input_tokens: 10, output_tokens: 5 } } },
};
function writeRollout(path: string, rows: object[]) {
  return Bun.write(path, rows.map((row, i) => JSON.stringify({
    timestamp: new Date(1_800_000_000_000 + i * 1000).toISOString(), ...row,
  })).join("\n"));
}

test("Codex uses the latest saved thread name for every burst, including archived rollouts", async () => {
  const home = fixture();
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  await Bun.write(join(home, "session_index.jsonl"), [
    JSON.stringify({ id, thread_name: "Old name" }),
    JSON.stringify({ id, thread_name: "Updated name" }),
    JSON.stringify({ id: "other", thread_name: "Another thread" }),
    '{"id":',
  ].join("\n"));
  await writeRollout(join(home, "archived_sessions", "renamed.jsonl"), [
    { type: "session_meta", payload: { id } },
    { type: "event_msg", payload: { type: "user_message", message: "Private prompt" } },
    codexTokens,
    { ...codexTokens, timestamp: new Date(1_800_003_600_000).toISOString() },
  ]);
  await writeRollout(join(home, "sessions", `rollout-2026-12-12T15-00-00-${id}.jsonl`), [codexTokens]);
  const runs = await codexRuns(home);
  expect(runs.map(r => r.title)).toEqual(["Updated name", "Updated name", "Updated name"]);
  expect(runs.every(r => r.totalTokens === 15)).toBeTrue();
});

test("an invalid Codex end time cannot merge separate runs", async () => {
  const home = fixture();
  await writeRollout(join(home, "sessions", "session.jsonl"), [
    codexTokens,
    { ...codexTokens, timestamp: "invalid" },
    { ...codexTokens, timestamp: new Date(1_800_003_600_000).toISOString() },
  ]);
  expect((await codexRuns(home)).map(run => [run.endedAt, run.totalTokens])).toEqual([
    [1_800_000_000_000, 15], [1_800_003_600_000, 15],
  ]);
});

test("Codex effort belongs to the dominant model even after switches with missing settings", async () => {
  const home = fixture();
  const turn = (model: string, effort: string | null, input_tokens: number) => [
    { type: "turn_context", payload: { model, effort } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens } } } },
  ];
  const path = join(home, "sessions", "mixed.jsonl");
  const rows = [...turn("Astra", "low", 10), ...turn("Terra", "high", 20), ...turn("Luna", null, 500)];
  await writeRollout(path, rows);
  expect((await codexRuns(home))[0]).toMatchObject({ model: "Luna", effort: null });
  await writeRollout(path, [...rows, ...turn("Luna", "low", 100)]);
  expect((await codexRuns(home))[0]).toMatchObject({ model: "Luna", effort: "low" });
});

test("a saved Codex title changes only the display name, including across a long turn", async () => {
  const home = fixture();
  const prompt = { type: "response_item", payload: {
    type: "message", role: "user", content: [{ type: "input_text", text: "Task" }],
  } };
  const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, m)).toISOString();
  await writeRollout(join(home, "sessions", "session.jsonl"), [
    { ...prompt, timestamp: at(0) }, { ...codexTokens, timestamp: at(4) },
    { ...prompt, timestamp: at(30) }, { ...codexTokens, timestamp: at(37) },
  ]);
  const original = await codexRuns(home);
  expect(original).toHaveLength(1);
  expect(original[0]).toMatchObject({ startedAt: Date.parse(at(0)), endedAt: Date.parse(at(37)), totalTokens: 30 });
  await Bun.write(join(home, "session_index.jsonl"), JSON.stringify({ id: "session", thread_name: "Saved" }));
  expect(await codexRuns(home)).toEqual([{ ...original[0]!, title: "Saved" }]);
});

test("Codex falls back to user text without naming runs after injected context or assistant replies", async () => {
  const home = fixture();
  const message = (role: string, text: string) => ({
    type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text }] },
  });
  const path = join(home, "sessions", "session.jsonl");
  await writeRollout(path, [
    message("user", "# AGENTS.md instructions for project"),
    message("user", "<environment_context>private</environment_context>"),
    message("assistant", "Assistant response"),
    codexTokens,
  ]);
  expect((await codexRuns(home))[0]?.title).toBe("Untitled Codex thread");
  await writeRollout(path, [message("user", "Update the settings page"), codexTokens]);
  expect((await codexRuns(home))[0]?.title).toBe("Update the settings page");
  await writeRollout(path, [
    { type: "event_msg", payload: { type: "user_message", message: "Fix the layout" } }, codexTokens,
  ]);
  expect((await codexRuns(home))[0]?.title).toBe("Fix the layout");
});

test("malformed Warp fields do not hide good conversations or create fictitious credits", () => {
  const path = join(fixture(), "warp.sqlite");
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE agent_conversations(conversation_id, last_modified_at, conversation_data)");
  db.run("CREATE TABLE ai_queries(conversation_id, start_ts)");
  db.run("INSERT INTO ai_queries VALUES ('good', 42)");
  for (const [id, token_usage] of [["good", [{ total_tokens: 300 }]], ["number", 42], ["text", "[not json"]] as const) {
    db.run("INSERT INTO agent_conversations VALUES (?, '2026-12-01T12:05:00Z', ?)", [id, JSON.stringify({
      conversation_usage_metadata: { token_usage, credits_spent: "invalid" },
    })]);
  }
  db.close();
  const report = warpRuns(50, path);
  expect(report.notice).toBeUndefined();
  expect(report.runs).toHaveLength(1);
  expect(report.runs[0]).toMatchObject({
    id: "warp:good", totalTokens: 300, warpCredits: null, endedAt: Date.UTC(2026, 11, 1, 12, 5),
  });
});
