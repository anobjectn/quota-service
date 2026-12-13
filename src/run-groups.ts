import type { RunUsage } from "./types";

const IDLE_SPLIT_MS = 30 * 60_000;
export type Activity = Omit<RunUsage, "id" | "provider" | "totalTokens" | "apiEquivalentUsd" | "rateLabel"> & {
  cost: number | null;
  rateLabel: string;
};

export function groupActivities(provider: RunUsage["provider"], fileId: string, events: readonly Activity[]): RunUsage[] {
  // Nested steps may finish before the step enclosing them. Measure idle
  // time from the latest end in the run, even after a shorter step.
  const sorted = events.toSorted((a, b) => a.startedAt - b.startedAt);
  const groups: { activities: Activity[]; endedAt: number }[] = [];
  for (const event of sorted) {
    const group = groups.at(-1);
    if (!group || event.startedAt - group.endedAt > IDLE_SPLIT_MS) {
      groups.push({ activities: [event], endedAt: event.endedAt });
    } else {
      group.activities.push(event);
      group.endedAt = Math.max(group.endedAt, event.endedAt);
    }
  }
  return groups.map(({ activities: group, endedAt }, index) => {
    const first = group[0]!;
    const modelTotals = new Map<string, number>();
    for (const event of group) modelTotals.set(event.model, (modelTotals.get(event.model) ?? 0) + event.inputTokens + event.cachedInputTokens + event.cacheWriteTokens + event.outputTokens);
    const model = [...modelTotals].sort((a, b) => b[1] - a[1])[0]?.[0] ?? first.model;
    const inputTokens = group.reduce((n, e) => n + e.inputTokens, 0);
    const cachedInputTokens = group.reduce((n, e) => n + e.cachedInputTokens, 0);
    const cacheWriteTokens = group.reduce((n, e) => n + e.cacheWriteTokens, 0);
    const outputTokens = group.reduce((n, e) => n + e.outputTokens, 0);
    return {
      id: `${provider}:${fileId}:${index}`,
      provider,
      title: first.title || "Untitled run",
      startedAt: first.startedAt,
      endedAt,
      model,
      effort: group.find((e) => e.model === model && e.effort)?.effort ?? null,
      isSubagent: group.some((e) => e.isSubagent),
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      totalTokens: inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens,
      apiEquivalentUsd: group.some(e => e.cost === null) ? null : group.reduce((n, e) => n + (e.cost ?? 0), 0),
      rateLabel: group.find((e) => e.model === model)?.rateLabel ?? first.rateLabel,
    };
  });
}
