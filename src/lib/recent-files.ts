import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export interface RecentFile {
  path: string;
  mtimeMs: number;
  /** Changes whenever the file is appended to or replaced. */
  signature: string;
}

/** `*.jsonl` files under the given roots, newest first. Missing roots and files
 * that disappear mid-scan are skipped. */
export async function recentJsonlFiles(roots: readonly string[], limit: number): Promise<RecentFile[]> {
  const found: RecentFile[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 5) return; // sessions/YYYY/MM/DD and projects/<name>/<id>/subagents
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    await Promise.all(entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return walk(path, depth + 1);
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) return;
      try {
        const { mtimeMs, size, ino } = await stat(path);
        found.push({ path, mtimeMs, signature: `${ino}:${size}:${mtimeMs}` });
      } catch { /* raced with cleanup */ }
    }));
  }
  await Promise.all(roots.map((root) => walk(root, 0)));
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}
