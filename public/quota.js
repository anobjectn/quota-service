// Normalize provider readings once for the gauge, the reset rows and the page status.
// Keep unrounded percentages until display so a nearly spent window never looks blocked.
export function quotaWindows(provider) {
  const { snapshot, status } = provider;
  const primary = [];
  const models = [];
  if (!snapshot || status === "unavailable" || status === "unknown") return { primary, models };

  function add(target, label, usedPercent, resetsAt) {
    if (!Number.isFinite(usedPercent)) return;
    const left = Math.min(100, Math.max(0, 100 - usedPercent));
    target.push({ label, left, resetsAt: Number.isFinite(resetsAt) && Number.isFinite(new Date(resetsAt).getTime()) ? resetsAt : null });
  }

  if (snapshot.kind === "pool") {
    const pool = snapshot.pool;
    if (pool && !snapshot.extra?.isUnlimited && pool.limit > 0 && Number.isFinite(pool.used)) {
      // The collector rounds usedPercent to one decimal place. Counts are authoritative.
      add(primary, pool.cadence || "Monthly", 100 * pool.used / pool.limit, pool.refreshesAt);
    }
  } else {
    for (const [key, label] of [["fiveHour", "5-hour"], ["weekly", "Weekly"]]) {
      const window = snapshot[key];
      if (window) add(primary, label, window.usedPercent, window.resetsAt);
    }
    for (const [name, window] of Object.entries(snapshot.modelWindows ?? {})) {
      if (window) add(models, name, window.usedPercent, window.resetsAt);
    }
  }
  return { primary, models };
}

export function planLabel(provider) {
  // Older /usage responses expose only the collector's original fields.
  const extra = provider.snapshot?.extra;
  const value = provider.plan?.label ?? provider.plan?.id ?? extra?.planType ?? extra?.subscriptionType;
  if (typeof value !== "string" || !value.trim()) return null;
  const name = value.trim();
  if (/^pro[-_ ]?lite$/i.test(name)) return "Pro Lite";
  const max = /^max[-_ ]?(\d+)x$/i.exec(name);
  if (max) return `Max ${max[1]}×`;
  return name.replaceAll("_", " ").replace(/^./, c => c.toUpperCase());
}

export function percentLeft(value) {
  if (value > 0 && value < 1) return "<1";
  if (value > 99 && value < 100) return ">99";
  return String(Math.round(value));
}

export function resetText(ts, absolute, now = Date.now()) {
  if (ts == null) return "Reset unknown";
  if (ts <= now) return "Awaiting update";
  if (absolute) {
    const date = new Date(ts);
    const today = date.toDateString() === new Date(now).toDateString();
    return date.toLocaleString([], {
      ...(!today && { month: "short", day: "numeric" }),
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
  }
  const mins = Math.ceil((ts - now) / 60_000);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `in ${hours}h ${mins % 60}m`;
  return `in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

// A past reset or a stale reading is evidence of the previous state only.
export function blockedWindows(provider, now = Date.now()) {
  if (provider.status !== "ok") return [];
  return [...provider.primary, ...provider.models].filter(w =>
    w.left === 0 && (w.resetsAt == null || w.resetsAt > now)
  );
}

function point(degrees, radius) {
  const angle = degrees * Math.PI / 180;
  return [(100 + radius * Math.sin(angle)).toFixed(2), (100 - radius * Math.cos(angle)).toFixed(2)];
}

function arc(start, end) {
  const large = Math.abs(end - start) > 180 ? 1 : 0;
  return `M${point(start, 72)} A72 72 0 ${large} ${end > start ? 1 : 0} ${point(end, 72)}`;
}

// The split scales both start at their lower endpoints and fill toward noon.
// Combine all lit ticks and all unlit ticks into two paths per scale.
export function gaugeScale(left, split, right) {
  const start = right ? 126 : -126;
  const end = split ? (right ? 3 : -3) : 126;
  const count = split ? 42 : 72;
  const marker = start + (end - start) * left / 100;
  const [x, y] = point(marker, 72);
  let lit = "";
  let dim = "";
  for (let i = 0; i <= count; i++) {
    const angle = start + (end - start) * i / count;
    const tick = `M${point(angle, i % 6 === 0 ? 78 : 82)}L${point(angle, 94)}`;
    if (left > 0 && i * 100 <= left * count) lit += tick;
    else dim += tick;
  }
  return `<path d="${dim}" stroke="var(--track)"/>
    <path d="${lit}" stroke="currentColor"/>
    <path d="${arc(start, end)}" stroke="var(--track)" stroke-width="1.6"/>
    ${left ? `<path d="${arc(start, marker)}" stroke="currentColor" stroke-width="2.2"/>` : ""}
    <circle cx="${x}" cy="${y}" r="3.6" fill="currentColor"/>`;
}
