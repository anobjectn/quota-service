#!/usr/bin/env bun
// Removes repeated rows that versions before the write-time check stored.
//
//   bun scripts/compact-history.ts                 report only, changes nothing
//   bun scripts/compact-history.ts --apply         back up, then remove
//
// A row goes only when the rows directly before and after it (same provider)
// hold the same reading, and a kept row stays within the same spacing that new
// rows use. The first and last row of every stretch always stay, so each
// change keeps its exact time. Failed attempts are never touched. Two more
// kinds of row stay so that readers of the history see no difference:
//   - the first row in each clock interval, which AI Usage Observatory plots
//   - a row saved out of order by two processes, because /history reports the
//     capture time of the highest row ID

import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { RESET_CREDITS_HEARTBEAT_MS, resolveDbPath, SNAPSHOT_HEARTBEAT_MS } from "../src/db";

const TABLES = [
  { name: "snapshots", heartbeatMs: SNAPSHOT_HEARTBEAT_MS, columns: ["status", "source", "data_as_of", "snapshot_json", "error"],
    eligible: "snapshot_json IS NOT NULL AND data_as_of IS NOT NULL" },
  { name: "reset_credits", heartbeatMs: RESET_CREDITS_HEARTBEAT_MS,
    columns: ["status", "available_count", "total_earned_count", "credits_json", "error"], eligible: "1" },
] as const;

export function redundantRowIds(db: Database, table: (typeof TABLES)[number]): number[] {
  const same = (step: "LAG" | "LEAD") => table.columns
    .map((column) => `${column} IS ${step}(${column}) OVER w`).join(" AND ");
  const rows = db.query(`SELECT id, provider, captured_at AS capturedAt, (${table.eligible}) AS eligible,
      (${same("LAG")}) AS samePrevious, (${same("LEAD")}) AS sameNext,
      LEAD(captured_at) OVER w AS nextAt, LEAD(id) OVER w AS nextId, LAG(captured_at) OVER w AS previousAt
    FROM ${table.name} WINDOW w AS (PARTITION BY provider ORDER BY captured_at, id)
    ORDER BY provider, captured_at, id`);
  const remove: number[] = [];
  let provider = "";
  let keptAt = 0;
  const interval = (at: number) => Math.floor(at / table.heartbeatMs);
  for (const row of rows.iterate() as Iterable<{
    id: number; provider: string; capturedAt: number; eligible: number;
    samePrevious: number; sameNext: number; nextAt: number | null; nextId: number | null; previousAt: number | null;
  }>) {
    const redundant = row.provider === provider && row.eligible && row.samePrevious && row.sameNext
      && row.nextAt !== null && row.nextAt - keptAt <= table.heartbeatMs
      && row.nextId! > row.id && interval(row.capturedAt) === interval(row.previousAt!);
    if (redundant) remove.push(row.id);
    else { provider = row.provider; keptAt = row.capturedAt; }
  }
  return remove;
}

export function compactHistory(db: Database, apply: boolean): Record<string, { rows: number; removed: number }> {
  const result: Record<string, { rows: number; removed: number }> = {};
  for (const table of TABLES) {
    const newest = db.query(`SELECT MAX(id) AS id, COUNT(*) AS rows FROM ${table.name}`);
    const remove = db.query(`DELETE FROM ${table.name} WHERE id = ?`);
    // Choosing rows takes seconds, longer than the service waits to save a
    // reading, so it happens without the write lock. If a row arrived in the
    // meantime, choose again.
    for (let done = false; !done;) {
      const before = newest.get() as { id: number | null; rows: number };
      const ids = redundantRowIds(db, table);
      if (apply) {
        done = db.transaction(() => {
          if ((newest.get() as typeof before).id !== before.id) return false;
          for (const id of ids) remove.run(id);
          return true;
        }).immediate();
      } else done = true;
      result[table.name] = { rows: before.rows, removed: ids.length };
    }
  }
  return result;
}

if (import.meta.main) {
  const apply = process.argv.includes("--apply");
  const path = resolveDbPath();
  if (!existsSync(path)) throw new Error(`No database at ${path}`);
  const db = new Database(path);
  db.exec("PRAGMA busy_timeout = 10000;");
  if (apply) {
    const backup = `${path}.before-compact-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    db.query("VACUUM INTO ?").run(backup);
    console.log(`Backup: ${backup} (${(statSync(backup).size / 1e6).toFixed(0)} MB)`);
  }
  for (const [table, { rows, removed }] of Object.entries(compactHistory(db, apply))) {
    console.log(`${table}: ${removed.toLocaleString()} of ${rows.toLocaleString()} rows ${apply ? "removed" : "can be removed"}`);
  }
  if (apply) {
    // The file shrinks only at a checkpoint while the service has it open.
    db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
    console.log(`Database is now ${(statSync(path).size / 1e6).toFixed(0)} MB`);
  } else console.log("Nothing changed. Run again with --apply to back up the database and remove these rows.");
  db.close();
}
