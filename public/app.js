import { blockedWindows, gaugeScale, percentLeft, planLabel, quotaWindows, resetText } from "./quota.js";

const PROVIDER_LABEL = { codex: "Codex", anthropic: "Anthropic", warp: "Warp", antigravity: "Antigravity" };
const PROVIDER_SUB = {
  codex: "ChatGPT",
  anthropic: "Claude Code",
  warp: "Request pool",
  antigravity: "Google AI",
};
// Best-effort billing/usage links — links only, never automated. Verify
// these still resolve if a provider reshuffles their settings UI.
const PURCHASE_LINKS = {
  codex: "https://chatgpt.com/#settings/Subscription",
  anthropic: "https://claude.ai/settings/billing",
  warp: "warp://settings/billing",
  antigravity: "https://one.google.com/about/google-ai-plans/",
};
const SUPPORT_LINKS = {
  anthropicLimits: "https://support.claude.com/en/articles/11647753-understanding-usage-and-length-limits",
  anthropicCredits: "https://support.claude.com/en/articles/12429409-extra-usage-for-paid-claude-plans",
};

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function fmtAge(ms) {
  if (ms == null) return "unknown";
  if (ms < 0) return "just now";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function fmtDate(ts) {
  if (ts == null) return "unknown";
  // Provider expiry dates are account-wide calendar dates, commonly encoded
  // as midnight UTC. Render in UTC so US time zones do not show the prior day.
  return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function fmtMoney(amount, currency = "USD") {
  if (amount == null) return "—";
  try {
    return new Intl.NumberFormat([], { style: "currency", currency }).format(amount);
  } catch {
    return `$${Number(amount).toFixed(2)}`;
  }
}

function fmtTokens(value) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
  return value.toLocaleString();
}

function fmtRunTime(run) {
  const start = new Date(run.startedAt);
  const durationMs = Math.max(0, run.endedAt - run.startedAt);
  const durationMin = Math.max(1, Math.round(durationMs / 60_000));
  const duration = durationMin >= 60 ? `${Math.floor(durationMin / 60)}h ${durationMin % 60}m` : `${durationMin}m`;
  const today = new Date();
  const sameDay = start.toDateString() === today.toDateString();
  const day = sameDay ? "" : `${start.toLocaleDateString([], { month: "short", day: "numeric" })}, `;
  return `${day}${start.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} · ${duration}`;
}

const PROVIDER_ICONS = { anthropic: "claude", codex: "codex-dark", antigravity: "antigravity", warp: "warp" };
const el = id => document.getElementById(id);
let providers = [];
let runHistory;
let absoluteTime = false;
let paused = false;
let runFilter = "all";

function providerName(id, iconOnly = false) {
  const icon = PROVIDER_ICONS[id];
  const name = esc(PROVIDER_LABEL[id] ?? id);
  if (!icon) return name;
  const image = `<img class="logo" src="/icons/${icon}.svg" width="20" height="20" alt="${iconOnly ? name : ""}"/>`;
  return iconOnly ? image : image + name;
}

function percentage(left) {
  return `<b class="number">${esc(percentLeft(left))}<small>%</small></b>`;
}

function tone(p, window) {
  if (p.status === "stale") return "stale";
  if (window.left <= 15) return "critical";
  if (window.left <= 40) return "warning";
  return window === p.primary[0] && p.primary.length === 2 ? "short" : "ok";
}

function reset(window, now, compact = false) {
  const time = resetText(window.resetsAt, absoluteTime, now);
  if (!window.resetsAt || window.resetsAt <= now) return time;
  return `<time datetime="${new Date(window.resetsAt).toISOString()}" title="${esc(new Date(window.resetsAt).toLocaleString())}">${compact ? "" : "Resets "}${esc(time)}</time>`;
}

function renderDial(p) {
  const split = p.primary.length === 2;
  const scales = p.primary.map((w, i) =>
    `<g class="${tone(p, w)}">${gaugeScale(w.left, split, i === 1)}</g>`
  ).join("");
  const digits = p.primary.map(w =>
    `<div class="${tone(p, w)}">${percentage(w.left)}<span>${esc(w.label)}</span></div>`
  ).join("");
  // The rows below carry the same readings plus reset times for screen readers.
  return `<div class="dial ${split ? "split" : "single"}" aria-hidden="true">
    <svg viewBox="0 0 200 162" fill="none" stroke-width="2.9" stroke-linecap="round">${scales}</svg>
    <div class="digits">${digits}</div>
  </div>`;
}

function renderWindow(p, w, now) {
  const model = p.models.includes(w);
  return `<div class="reading ${tone(p, w)}${model ? " model" : ""}">
    <span>${esc(w.label)}</span>${percentage(w.left)}<span>${reset(w, now, model)}</span>
  </div>`;
}

function hasUnlimitedPool(p) {
  return p.snapshot?.kind === "pool" && p.snapshot.extra?.isUnlimited && p.status !== "unavailable" && p.status !== "unknown";
}

function renderCard(p, now) {
  const snap = p.snapshot;
  const extra = snap?.extra ?? {};
  const blocked = blockedWindows(p, now);
  const primaryBlock = blocked.filter(w => p.primary.includes(w));
  const reason = primaryBlock.length === 2 ? "Both blocked" : primaryBlock.length
    ? `${primaryBlock[0].label.replace("5-hour", "5h")} blocked` : "Model limit";
  const available = p.primary.length > 0 || p.models.length > 0 || hasUnlimitedPool(p);
  const status = available ? p.status : "unavailable";
  const age = fmtAge(p.dataAgeMs);
  const shortAge = age.replace(/ ago$/, "");
  const badge = blocked.length
    ? `<span class="badge critical"><i class="icon lock"></i>${esc(reason)}</span>`
    : `<span class="badge ${esc(status)}" title="Source age · ${age}">${status === "ok" ? `<i class="dot"></i>${p.dataAgeMs == null ? "Current" : shortAge}`
      : status === "stale" ? `Stale · ${shortAge}` : "Unavailable"}</span>`;
  const tier = planLabel(p);
  const tierSource = p.plan?.source === "configured" ? "Configured plan"
    : p.plan?.lastReportedAt ? `Last reported ${fmtAge(Date.now() - p.plan.lastReportedAt)}` : "Provider plan";
  const rows = p.primary.map(w => renderWindow(p, w, now));
  const facts = [];
  if (snap?.kind === "pool" && available) {
    const pool = snap.pool;
    if (!hasUnlimitedPool(p)) {
      rows.push(`<div class="reading note">${Math.max(0, pool.limit - pool.used).toLocaleString()} of ${pool.limit.toLocaleString()} requests left</div>`);
    }
    if (extra.isUnlimitedVoice || (extra.voiceRequestLimit != null && extra.voiceRequestsUsed != null)) {
      facts.push(["Voice requests", extra.isUnlimitedVoice ? "Unlimited" : `${extra.voiceRequestsUsed} / ${extra.voiceRequestLimit}`]);
    }
  } else if (p.primary.length === 1) {
    rows.push(`<div class="reading note">No ${p.primary[0].label === "5-hour" ? "weekly" : "5h"} window reported</div>`);
  }
  if (snap?.codexCredits) facts.push(["Account credits", snap.codexCredits.unlimited ? "Unlimited" : snap.codexCredits.balance?.toLocaleString() ?? "—"]);
  if (extra.bankedResetCreditsAvailable != null) facts.push(["Banked resets", extra.bankedResetCreditsAvailable]);
  if (snap?.usageCredits) {
    const c = snap.usageCredits;
    facts.push(["Monthly spend", c.enabled ? fmtMoney(c.spentAmount, c.currency) : "Disabled"]);
  }
  if (p.anthropicWebCredits) facts.push(["Prepaid · imported", fmtMoney(p.anthropicWebCredits.currentBalance, p.anthropicWebCredits.currency)]);
  const fallback = hasUnlimitedPool(p) ? "Unlimited requests" : p.models.length ? "Model limits" : "No quota reading";
  return `<article class="panel card ${blocked.length ? "blocked" : esc(status)}">
    <div class="bar"><h2>${providerName(p.provider)}</h2>${badge}</div>
    <div class="plan">${esc(PROVIDER_SUB[p.provider])}
      ${tier ? `<strong class="tier" title="${tierSource} · ${esc(tier)}">${esc(tier)}</strong>`
        : `<span class="tier unknown">Plan unknown</span>`}
    </div>
    ${p.primary.length ? renderDial(p) : `<div class="empty">${fallback}</div>`}
    ${rows.join("")}
    ${p.models.map(w => renderWindow(p, w, now)).join("")}
    ${facts.length ? `<div class="facts">${facts.map(([name, value]) => `<div>${name}<strong>${esc(value)}</strong></div>`).join("")}</div>` : ""}
    ${!available || p.status === "stale" ? `<a class="source-link" href="#details-${esc(p.provider)}">${available ? "Last known reading" : "Check source"} ↘</a>` : ""}
  </article>`;
}

function renderOverview() {
  const now = Date.now();
  const alerts = [];
  const limits = [];
  let level = "ok";
  let lowest = 100;
  for (const p of providers) {
    const name = esc(PROVIDER_LABEL[p.provider]);
    const windows = [...p.primary, ...p.models];
    const blocked = blockedWindows(p, now);
    const expired = windows.some(w => w.resetsAt != null && w.resetsAt <= now);
    if ((!windows.length && !hasUnlimitedPool(p)) || blocked.length) {
      level = "critical";
      if (!blocked.length) alerts.push(`${name} unavailable`);
      for (const w of blocked) {
        limits.push(`<strong class="critical"><i class="icon lock"></i>${name} ${esc(p.primary.includes(w) ? w.label.toLowerCase() : w.label)} limit reached.</strong> ${reset(w, now)}`);
      }
    } else if (p.status === "stale" || expired) {
      if (level === "ok") level = "warning";
      alerts.push(`${name} · ${p.status === "stale" ? "stale reading" : "awaiting update"}`);
    }
    if (p.status === "ok") {
      for (const w of windows) {
        if (w.resetsAt == null || w.resetsAt > now) lowest = Math.min(lowest, w.left);
      }
    }
  }
  if (lowest <= 15 || !providers.length) level = "critical";
  else if (lowest <= 40 && level === "ok") level = "warning";
  if (!limits.length && lowest <= 40) alerts.unshift(`Lowest remaining quota · ${esc(percentLeft(lowest))}%`);
  const summary = !providers.length ? "No providers enabled." : limits.join(" · ") || alerts.join(" · ") ||
    "All reported windows have capacity.";
  if (el("summary").innerHTML !== summary) el("summary").innerHTML = summary;
  setOverall(level, { ok: "All systems nominal", warning: "Check readings", critical: "Needs attention" }[level]);
  el("cards").innerHTML = providers.map(p => renderCard(p, now)).join("");
}

function setOverall(level, label) {
  const badge = el("overall-badge");
  badge.dataset.state = level;
  badge.querySelector(".overall-text").textContent = label;
}

function renderBalances() {
  const items = [];
  for (const p of providers) {
    const { usageCredits: spend, codexCredits: account } = p.snapshot ?? {};
    const web = p.anthropicWebCredits;
    const freshness = p.status === "stale" ? " · stale" : "";
    const add = (title, value, caption) => items.push(`<div>
      <span>${providerName(p.provider)} · ${title}</span>
      <strong>${esc(value)}</strong><span>${esc(caption)}</span>
    </div>`);
    if (spend) add("Spend" + freshness, fmtMoney(spend.spentAmount, spend.currency),
      !spend.enabled ? "Disabled" : spend.limitAmount == null ? "No reported cap" : `${fmtMoney(spend.limitAmount, spend.currency)} monthly cap`);
    if (web) add("Prepaid", fmtMoney(web.currentBalance, web.currency), `Web import · ${fmtAge(Date.now() - web.capturedAt)}`);
    if (account) add("Credits" + freshness, account.unlimited ? "Unlimited" : account.balance?.toLocaleString() ?? "—", account.hasCredits ? "Account credits" : "Not available");
  }
  el("balances").innerHTML = items.join("") || '<p class="muted">No credit balances reported.</p>';
}

function renderCreditLedger(p) {
  const credits = p.snapshot?.usageCredits;
  const codexCredits = p.snapshot?.codexCredits;
  const web = p.provider === "anthropic" ? p.anthropicWebCredits : null;
  if (!credits && !codexCredits && !web) return "";

  const monthlyPercent = credits?.limitAmount
    ? Math.min(100, credits.spentAmount / credits.limitAmount * 100)
    : null;
  const promo = web?.promotionalTranches?.[0];
  const campaignLabel = web?.campaign?.id === "fable_transition"
    ? "Fable transition"
    : web?.campaign?.id?.replaceAll("_", " ");
  const importedAge = web ? fmtAge(Date.now() - web.capturedAt) : null;

  const isCodex = p.provider === "codex";
  return `<section class="credit-ledger" aria-label="${isCodex ? "Codex credits" : "Anthropic usage credits"}">
    <div class="credit-ledger-head">
      <div>
        <span class="eyebrow">${isCodex ? "account credits" : "usage credits"}</span>
        <strong>Spend &amp; balance</strong>
      </div>
      ${credits
        ? `<span class="credits-badge ${credits.enabled ? "credits-badge-on" : "credits-badge-off"}">${credits.enabled ? "enabled" : "disabled"}</span>`
        : ""}
    </div>
    <div class="credit-metrics">
      ${credits ? `<div class="credit-metric">
        <span>monthly spend</span>
        <strong>${fmtMoney(credits.spentAmount, credits.currency)}</strong>
        <small>of ${fmtMoney(credits.limitAmount, credits.currency)} cap${monthlyPercent == null ? "" : ` · ${monthlyPercent.toFixed(0)}%`}</small>
      </div>` : ""}
      ${codexCredits ? `<div class="credit-metric">
        <span>balance</span>
        <strong>${codexCredits.unlimited ? "unlimited" : codexCredits.balance == null ? "—" : codexCredits.balance.toLocaleString()}</strong>
        <small>OpenAI account credits · ${codexCredits.hasCredits ? "available" : "not available"}</small>
      </div>` : ""}
      ${p.provider === "anthropic" ? `<div class="credit-metric ${web ? "" : "is-missing"}">
        <span>prepaid balance</span>
        <strong>${web ? fmtMoney(web.currentBalance, web.currency) : "not imported"}</strong>
        <small>${web ? `Claude Web · ${importedAge}` : "Add in Sources below"}</small>
      </div>` : ""}
      ${promo ? `<div class="credit-metric credit-metric-promo">
        <span>promotional credit</span>
        <strong>${fmtMoney(promo.remainingAmount, web.currency)}</strong>
        <small>expires ${fmtDate(promo.expiresAt)}</small>
      </div>` : ""}
    </div>
    ${web ? `<div class="credit-context">
      ${campaignLabel ? `<span class="campaign-tag">${esc(campaignLabel)}</span>` : ""}
      ${web.campaign?.amount != null ? `<span>${fmtMoney(web.campaign.amount, web.currency)} granted</span>` : ""}
      <span>auto-reload ${web.autoReloadEnabled == null ? "unknown" : web.autoReloadEnabled ? "on" : "off"}</span>
      ${web.purchases?.maxDiscountPercent != null ? `<span>bundles up to ${web.purchases.maxDiscountPercent.toFixed(0)}% off</span>` : ""}
    </div>` : ""}
  </section>`;
}

function inputValue(value) {
  return value == null ? "" : esc(value);
}

function dateInputValue(ts) {
  return ts == null ? "" : new Date(ts).toISOString().slice(0, 10);
}

function renderAnthropicImportForm(web) {
  const promo = web?.promotionalTranches?.[0];
  return `<form class="claude-import-form manual-form" data-claude-import-form>
    <div class="import-form-intro">
      <strong>Update Claude Web snapshot</strong>
      <span>Copy these figures from Claude Settings → Usage. No cookies or credentials are stored.</span>
    </div>
    <div class="import-grid">
      <label class="manual-field"><span>Current balance</span><input type="number" min="0" step="0.01" name="currentBalance" value="${inputValue(web?.currentBalance)}" placeholder="84.97" /></label>
      <label class="manual-field"><span>Promo remaining</span><input type="number" min="0" step="0.01" name="promoRemaining" value="${inputValue(promo?.remainingAmount)}" placeholder="84.96" /></label>
      <label class="manual-field"><span>Original grant</span><input type="number" min="0" step="0.01" name="promoGranted" value="${inputValue(promo?.grantedAmount)}" placeholder="100.00" /></label>
      <label class="manual-field"><span>Promo expires</span><input type="date" name="promoExpiresAt" value="${dateInputValue(promo?.expiresAt)}" /></label>
    </div>
    <details class="import-advanced">
      <summary>Purchase and campaign details</summary>
      <div class="import-grid">
        <label class="manual-field"><span>Campaign</span><input name="campaignId" value="${inputValue(web?.campaign?.id)}" placeholder="fable_transition" /></label>
        <label class="manual-field"><span>Purchased this month</span><input type="number" min="0" step="0.01" name="purchasedThisMonthAmount" value="${inputValue(web?.purchases?.purchasedThisMonthAmount)}" /></label>
        <label class="manual-field"><span>Monthly purchase cap</span><input type="number" min="0" step="0.01" name="monthlyCapAmount" value="${inputValue(web?.purchases?.monthlyCapAmount)}" /></label>
        <label class="manual-field"><span>Purchase reset</span><input type="date" name="purchasesResetAt" value="${dateInputValue(web?.purchases?.resetsAt)}" /></label>
        <label class="manual-field"><span>Maximum discount %</span><input type="number" min="0" max="100" step="1" name="maxDiscountPercent" value="${inputValue(web?.purchases?.maxDiscountPercent)}" /></label>
        <label class="manual-field manual-check"><input type="checkbox" name="autoReloadEnabled" ${web?.autoReloadEnabled ? "checked" : ""} /><span>Auto-reload enabled</span></label>
      </div>
    </details>
    <div class="import-actions">
      <button type="submit">Save snapshot</button>
      <a href="https://claude.ai/new#settings/usage" target="_blank" rel="noopener">Open Claude Usage ↗</a>
      <span class="manual-status" data-manual-status aria-live="polite"></span>
    </div>
  </form>`;
}

function provenanceSpec(p, extra) {
  if (p.provider === "anthropic") {
    return {
      sourceTitle: "Provider quota API",
      sourceCount: 3,
      liveDescription: "Server-authoritative five-hour, weekly, scoped-limit, and monthly-spend data. The Claude Code OAuth token can read this endpoint.",
      liveEndpoint: "api.anthropic.com/api/oauth/usage",
    };
  }
  if (p.provider === "warp") {
    return {
      sourceTitle: "Warp preferences",
      sourceCount: 3,
      liveDescription: "Local Warp preference data. It reports the plan pool and allowances but not purchased add-on balances.",
      liveEndpoint: "Warp AIRequestLimitInfo plist",
    };
  }
  if (p.provider === "antigravity") {
    const bySource = {
      antigravity_local: {
        sourceTitle: "Local Antigravity server",
        liveDescription: "Read-only local Antigravity language server Connect-RPC quota summary and model status over loopback (127.0.0.1 / [::1]).",
        liveEndpoint: `${extra.loopbackHost ?? "127.0.0.1"} — LanguageServerService/${extra.endpoint ?? "RetrieveUserQuotaSummary"}`,
      },
      antigravity_cli: {
        sourceTitle: "Antigravity CLI (agy)",
        liveDescription: "Installed Antigravity CLI (`agy usage --json`), which manages its own sign-in session even when Antigravity.app is closed.",
        liveEndpoint: "agy usage --json",
      },
      antigravity_api: {
        sourceTitle: "Cloud Code OAuth API",
        liveDescription: "Read-only Google Cloud Code OAuth quota endpoints using existing local credentials. Never refreshes tokens, calls onboardUser, or consumes credits.",
        liveEndpoint: extra.endpoint && extra.endpoint !== "retrieveUserQuotaSummary"
          ? `cloudcode-pa.googleapis.com/v1internal:${extra.endpoint}`
          : "daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      },
    };
    const chosen = bySource[p.source] ?? {
      sourceTitle: "Antigravity quota source",
      liveDescription: "Read-only local Antigravity language server with fallback to Google Cloud Code OAuth quota endpoints. Never refreshes tokens or consumes credits.",
      liveEndpoint: "127.0.0.1 / [::1] (local) or cloudcode-pa.googleapis.com (OAuth fallback)",
    };
    return { ...chosen, sourceCount: 2 };
  }
  return {
    sourceTitle: "Provider quota API",
    sourceCount: 2,
    liveDescription: "Server-authoritative usage windows and banked-reset metadata, with local session data used only as a fallback.",
    liveEndpoint: "chatgpt.com/backend-api/wham/usage",
  };
}

function renderProvenance(p) {
  const extra = p.snapshot?.extra ?? {};
  const captured = p.capturedAt == null ? "unknown" : fmtAge(Date.now() - p.capturedAt);
  const isAnthropic = p.provider === "anthropic";
  const isWarp = p.provider === "warp";
  const isAntigravity = p.provider === "antigravity";
  const rawLimits = isAnthropic && Array.isArray(extra.rawLimits) ? extra.rawLimits : null;
  const { sourceTitle, sourceCount, liveDescription, liveEndpoint } = provenanceSpec(p, extra);

  return `<details class="provenance">
    <summary>
      <span>Sources / Provenance</span>
      <span class="provenance-count">${sourceCount} ${sourceCount === 1 ? "feed" : "feeds"}</span>
    </summary>
    <div class="provenance-body">
      <div class="source-row">
        <span class="source-index">01</span>
        <div>
          <div class="source-title" data-reading="source"><strong>${esc(sourceTitle)}</strong><span class="source-badge" data-status="${esc(p.status)}">${esc(p.status === "ok" ? "current" : p.status)}</span></div>
          <p data-reading="description">${esc(liveDescription)}</p>
          <code data-reading="endpoint">${esc(liveEndpoint)}</code>
          <div class="source-links"><a href="/usage" target="_blank">service snapshot ↗</a><span data-reading="captured">captured ${esc(captured)}</span></div>
        </div>
      </div>
      ${isAnthropic ? `<div class="source-row">
        <span class="source-index">02</span>
        <div>
          <div class="source-title"><strong>Claude Web credits</strong><span class="source-badge is-manual">imported</span></div>
          <p>Prepaid balance, promotional tranches, campaign, expiry, auto-reload, and purchase terms. Claude Code OAuth was tested against these endpoints and rejected with <code>403 account_session_invalid</code>, so this snapshot stays explicitly separate from live quota data.</p>
          <code>claude.ai/api/organizations/…/prepaid/credits</code>
          <code>…/overage_credit_grant?campaign=fable_transition</code>
          <div class="source-links">
            <a href="https://claude.ai/new#settings/usage" target="_blank" rel="noopener">Claude Usage ↗</a>
            <a href="${SUPPORT_LINKS.anthropicCredits}" target="_blank" rel="noopener">credit policy ↗</a>
            <span data-reading="observed">${p.anthropicWebCredits ? `observed ${esc(fmtAge(Date.now() - p.anthropicWebCredits.capturedAt))}` : "not yet imported"}</span>
          </div>
          ${renderAnthropicImportForm(p.anthropicWebCredits)}
        </div>
      </div>` : ""}
      ${isWarp ? `<div class="source-row">
        <span class="source-index">02</span>
        <div>
          <div class="source-title"><strong>Manual add-on record</strong><span class="source-badge is-manual">manual</span></div>
          <p>User-maintained add-on balance. Warp omits it from the local plan record.</p>
        </div>
      </div>` : ""}
      <div class="source-row">
        <span class="source-index">0${sourceCount}</span>
        <div>
          <div class="source-title"><strong>Recent runs</strong><span class="source-badge is-local">local</span></div>
          <p>${isWarp ? "Conversation totals and recorded credits from Warp’s local database."
            : isAntigravity ? "Token counts, models, and effort from local Antigravity conversations."
            : "Local token counts, models, effort, timing, and estimated API costs."}</p>
          <code>${isWarp ? "warp.sqlite" : isAntigravity ? "conversations/*.db · conversation_summaries.db"
            : isAnthropic ? "~/.claude/projects/**/*.jsonl" : "~/.codex/sessions · archived_sessions · session_index.jsonl"}</code>
          <div class="source-links"><a href="/runs?refresh=1" target="_blank">raw run report ↗</a></div>
        </div>
      </div>
      ${isAnthropic ? `<details class="raw-evidence" ${rawLimits ? "" : "hidden"}>
        <summary>Raw scoped-limit evidence</summary>
        <pre data-reading="limits">${rawLimits ? esc(JSON.stringify(rawLimits, null, 2)) : ""}</pre>
      </details>` : ""}
      ${isAnthropic ? `<p class="provenance-note">Interpretation: the Fable promotional credit is monetary fallback capacity, not a separate model quota unless Anthropic also returns a scoped Fable entry in <code>limits[]</code>. <a href="${SUPPORT_LINKS.anthropicLimits}" target="_blank" rel="noopener">Usage-limit documentation ↗</a></p>` : ""}
    </div>
  </details>`;
}

function renderManualForm() {
  return `<div class="warp-manual">
    <div class="warp-manual-head">
      <span class="warp-manual-title">Add-on credits</span>
      <span class="muted">not exposed by Warp's API — record it from <code>warp://settings/billing</code></span>
    </div>
    <form class="manual-form" data-manual-form>
      <label class="manual-field">
        <span>Balance</span>
        <input type="text" name="value" placeholder="e.g. 1010" required />
      </label>
      <label class="manual-field">
        <span>Note</span>
        <input type="text" name="note" placeholder="optional" />
      </label>
      <button type="submit">Save</button>
    </form>
    <p class="manual-status" data-manual-status aria-live="polite"></p>
  </div>`;
}

function renderPoolDetails(p) {
  const { pool, extra = {} } = p.snapshot;
  const remaining = Math.max(0, pool.limit - pool.used);
  const renewal = pool.refreshesAt == null
    ? "unknown"
    : new Date(pool.refreshesAt).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  const voiceLimit = Number(extra.voiceRequestLimit);
  const voiceUsed = Number(extra.voiceRequestsUsed);
  const voiceValue = extra.isUnlimitedVoice
    ? "unlimited"
    : Number.isFinite(voiceLimit) && Number.isFinite(voiceUsed)
      ? `${voiceUsed.toLocaleString()} / ${voiceLimit.toLocaleString()}`
      : "not reported";
  const indexValue = extra.isUnlimitedCodebaseIndices
    ? "unlimited"
    : Number.isFinite(Number(extra.maxCodebaseIndices))
      ? Number(extra.maxCodebaseIndices).toLocaleString()
      : "not reported";
  const fileValue = Number.isFinite(Number(extra.maxFilesPerRepo))
    ? Number(extra.maxFilesPerRepo).toLocaleString()
    : "not reported";
  return `<div class="warp-detail-grid" aria-label="Warp plan details">
      <div>Requests used<strong>${pool.used.toLocaleString()} / ${extra.isUnlimited ? "Unlimited" : pool.limit.toLocaleString()}</strong></div>
      <div>Remaining<strong>${extra.isUnlimited ? "Unlimited" : pool.limit > 0 ? remaining.toLocaleString() : "—"}</strong></div>
      <div>Renews<strong>${renewal}</strong></div>
      <div>Voice requests<strong>${voiceValue}</strong></div>
      <div>Codebase indexes<strong>${indexValue}</strong></div>
      <div>Files / repo<strong>${fileValue}</strong></div>
    </div>`;
}

function renderRuns(resetScroll = false) {
  const data = el("run-data");
  if (!runHistory?.providers) {
    data.textContent = runHistory === undefined ? "Loading run history…" : "Run history unavailable.";
    return;
  }
  const summaries = [];
  const runs = [];
  const selected = runFilter === "all" ? Object.keys(PROVIDER_LABEL) : [runFilter];
  for (const id of selected) {
    const list = runHistory.providers[id] ?? [];
    runs.push(...list);
    const p = providers.find(provider => provider.provider === id);
    const end = p?.snapshot?.fiveHour?.resetsAt;
    if (p?.status !== "ok" || !end || end <= Date.now()) continue;
    const start = end - 5 * 60 * 60_000;
    const recent = list.filter(run => run.endedAt >= start && run.endedAt < end);
    if (!recent.length) continue;
    const tokens = recent.reduce((sum, run) => sum + run.totalTokens, 0);
    const cost = recent.every(r => Number.isFinite(r.apiEquivalentUsd))
      ? " · ≈ $" + recent.reduce((sum, run) => sum + run.apiEquivalentUsd, 0).toFixed(2) : "";
    summaries.push(`${PROVIDER_LABEL[id]} · ${recent.length} since ${new Date(start).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} · ${fmtTokens(tokens)} tokens${cost}`);
  }
  const rows = runs.sort((a, b) => b.endedAt - a.endedAt).map(run => {
    const cost = Number.isFinite(run.warpCredits) ? `${run.warpCredits.toLocaleString()} credits`
      : Number.isFinite(run.apiEquivalentUsd) ? `≈ $${run.apiEquivalentUsd.toFixed(2)}` : "—";
    const cache = run.cachedInputTokens + run.cacheWriteTokens;
    return `<details data-id="${esc(run.id)}">
      <summary class="run-row">
        <strong>${providerName(run.provider, true)}<span>${esc(run.title)}</span></strong>
        <span>${esc(run.model)}</span><span>${esc(run.effort || "—")}</span>
        <span>${esc(fmtRunTime(run))}</span><span>${run.totalTokens ? fmtTokens(run.totalTokens) : "—"}</span><span>${cost}</span>
      </summary>
      <p>${run.isSubagent ? "Subagent · " : ""}${esc(run.title)} · ${esc(run.model)} · ${run.effort ? esc(run.effort) + " · " : ""}${esc(fmtRunTime(run))}</p>
      <p>${run.provider === "warp" ? "Conversation total · " + cost
        : `${fmtTokens(run.inputTokens)} input · ${fmtTokens(cache)} cache · ${fmtTokens(run.outputTokens)} output · ${esc(run.rateLabel)}`}</p>
    </details>`;
  });
  const open = new Set([...data.querySelectorAll("details[open]")].map(row => row.dataset.id));
  const offset = resetScroll ? 0 : data.querySelector(".run-list")?.scrollTop ?? 0;
  const notices = selected.map(id => runHistory.notices?.[id]).filter(Boolean);
  const empty = notices.length ? "" : `<p>No local ${runFilter === "all" ? "" : PROVIDER_LABEL[runFilter] + " "}runs found.</p>`;
  data.innerHTML = summaries.map(s => `<p>${s}</p>`).join("") + (rows.length ? `
    <div class="run-row headings"><span>Task</span><span>Model</span><span>Effort</span><span>Start · duration</span><span>Tokens</span><span>Est. / credits</span></div>
    <div class="run-list">${rows.join("")}</div>` : empty) + notices.map(note => `<p class="card-note">${esc(note)}</p>`).join("");
  for (const row of data.querySelectorAll("details")) row.open = open.has(row.dataset.id);
  if (rows.length) data.querySelector(".run-list").scrollTop = offset;
}

function renderProviderDetails(p) {
  const manual = (p.manualEntries ?? [])
    .filter(m => m.field !== "claude_web_credit_snapshot")
    .map(m => `<p>Manual · ${esc(m.field)} = ${esc(m.value)}${m.note ? ` (${esc(m.note)})` : ""}</p>`).join("");
  const link = PURCHASE_LINKS[p.provider];
  return `<details class="provider-detail" id="details-${esc(p.provider)}">
    <summary>${providerName(p.provider)}<span data-reading="age">${esc(p.source ?? "No source")} · ${fmtAge(p.dataAgeMs)}</span></summary>
    <div data-reading="balances">
      ${p.error ? `<p class="card-note">${esc(p.error)}</p>` : ""}
      ${renderCreditLedger(p)}${manual}
      ${p.snapshot?.kind === "pool" ? renderPoolDetails(p) : ""}
    </div>
    ${p.provider === "warp" ? renderManualForm() : ""}
    ${renderProvenance(p)}
    ${link ? `<a class="purchase-link" href="${link}" target="_blank" rel="noopener">Manage / purchase ↗</a>` : ""}
  </details>`;
}

function updateProviderDetails() {
  const container = el("provider-details");
  for (const details of [...container.children]) {
    if (!providers.some(p => details.id === `details-${p.provider}`)) details.remove();
  }
  // Keep drafts (including unfocused inputs), keyboard focus and nested disclosures
  // intact while quota readings and balances continue to update independently.
  for (const p of providers) {
    const existing = el(`details-${p.provider}`);
    if (!existing) {
      container.insertAdjacentHTML("beforeend", renderProviderDetails(p));
      continue;
    }
    const template = document.createElement("template");
    template.innerHTML = renderProviderDetails(p);
    const next = template.content;
    for (const current of existing.querySelectorAll("[data-reading]")) {
      const fresh = next.querySelector(`[data-reading="${current.dataset.reading}"]`);
      if (fresh) current.replaceChildren(...fresh.childNodes);
    }
    const evidence = existing.querySelector(".raw-evidence");
    if (evidence) evidence.hidden = next.querySelector(".raw-evidence")?.hidden ?? true;
    const form = existing.querySelector("[data-claude-import-form]");
    if (form && !form.contains(document.activeElement) && !form.hasAttribute("data-dirty")) {
      const fresh = next.querySelector("[data-claude-import-form]");
      if (!fresh) continue;
      const advanced = fresh.querySelector("details");
      if (advanced) advanced.open = form.querySelector("details")?.open ?? false;
      form.replaceWith(fresh);
    }
  }
}

async function readJson(path) {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

let pollId = 0;
const applied = { usage: 0, runs: 0, status: 0 };
const selection = { profile: null, key: "", pending: false, request: 0 };

// A newer request in flight must not starve a slow feed. Ignore a response
// only after a newer result was applied to that feed, or a pause cancelled it.
function beginPoll(feed) {
  const id = ++pollId;
  return function accept() {
    if (id < applied[feed]) return false;
    applied[feed] = id;
    return true;
  };
}

function invalidateRecommendation() {
  selection.request++;
  selection.pending = false;
  selection.key = "";
}

function cancelPending() {
  const cancelled = ++pollId;
  for (const feed of Object.keys(applied)) applied[feed] = cancelled;
  if (selection.pending) el("recommend-result").textContent = "Recommendation paused.";
  invalidateRecommendation();
}

// Aged timestamps alone should not replace an open alternatives list. Update
// the selection when a reading, scope, status or reset boundary changes.
function quotaKey(now) {
  return JSON.stringify(providers.map(p => [
    p.provider, p.status, p.snapshot?.extra?.modelWindowIdentity,
    [...p.primary, ...p.models].map(w => [w.label, w.left, w.resetsAt, w.resetsAt != null && w.resetsAt <= now]),
  ]));
}

async function loadRuns() {
  const accept = beginPoll("runs");
  const history = await readJson("/runs").catch(() => null);
  if (!accept()) return;
  runHistory = history;
  renderRuns();
}

async function loadUsage() {
  const accept = beginPoll("usage");
  try {
    const report = await readJson("/usage");
    if (!accept()) return;
    providers = report.providers.map(p => ({ ...p, ...quotaWindows(p) }));
    renderOverview();
    renderBalances();
    renderRuns();
    updateProviderDetails();
    el("generated-at").textContent = new Date(report.generatedAt).toLocaleString();
    if (!paused) {
      const key = quotaKey(report.generatedAt);
      if (selection.profile && key !== selection.key) selectProfile(selection.profile);
      selection.key = key;
    }
  } catch (err) {
    if (!accept()) return;
    providers = [];
    invalidateRecommendation();
    if (selection.profile) {
      el("recommend-result").textContent = "Recommendations unavailable until quota readings refresh.";
    }
    el("cards").replaceChildren();
    el("balances").textContent = "Balances unavailable.";
    renderRuns();
    el("summary").textContent = `Could not load quota readings (${err.message}).${el("provider-details").children.length ? " Provider details below are from the last successful update." : ""}`;
    setOverall("critical", "Unavailable");
  }
}

function choose(group, key, callback) {
  el(group).addEventListener("click", event => {
    const selected = event.target.closest("button");
    if (!selected) return;
    for (const button of el(group).querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(button === selected));
    }
    callback(selected.dataset[key]);
  });
}

choose("display", "display", mode => {
  absoluteTime = mode === "time";
  if (providers.length) renderOverview();
});
choose("run-filter", "filter", filter => {
  runFilter = filter;
  renderRuns(true);
});
choose("command-type", "type", type => {
  el("command-list").dataset.type = type;
});
el("cards").addEventListener("click", event => {
  const link = event.target.closest(".source-link");
  if (link) el(link.hash.slice(1)).open = true;
});
el("provider-details").addEventListener("input", event => {
  const form = event.target.closest("form");
  if (form) form.dataset.dirty = "true";
});

function tickClock() {
  el("clock").textContent = new Date().toLocaleTimeString([], { hour12: false }) + " local";
}

// ---------- estimate / recommend panel ----------

function modelName(candidate) {
  const effort = candidate.effort ? `<span class="effort">${esc(candidate.effort)} effort</span>` : "";
  return `${providerName(candidate.provider, true)}${esc(candidate.model)}${effort}`;
}

async function selectProfile(profile) {
  selection.profile = profile;
  selection.pending = true;
  const request = ++selection.request;
  const box = document.getElementById("recommend-result");
  box.innerHTML = `<p class="muted">loading…</p>`;
  try {
    const r = await readJson(`/recommend?taskProfile=${encodeURIComponent(profile)}`);
    if (request !== selection.request) return;
    const est = r.estimate.tokenRangeByTier[r.estimate.rubricTier];
    const rec = r.recommendation;
    box.innerHTML = `
      <div class="recommend-pick">${rec ? modelName(rec) : "No available match"}</div>
      <div class="recommend-reason">${esc(r.reason)}</div>
      <div class="recommend-alt">${fmtTokens(est.typical)} tokens typical · ${fmtTokens(est.low)}–${fmtTokens(est.high)} estimated</div>
      ${r.alternates.length ? `<details class="alternates">
        <summary>Other choices (${r.alternates.length})</summary>
        ${r.alternates.map(a => `<div>${modelName(a)}<span>${Number(a.headroomPercent.toFixed(1))}% left</span></div>`).join("")}
      </details>` : ""}
      ${r.warnings.length ? `<div class="recommend-warning">${r.warnings.map(esc).join("<br>")}</div>` : ""}
    `;
  } catch (err) {
    if (request !== selection.request) return;
    box.innerHTML = `<p class="card-note">recommend failed: ${esc(err)}</p>`;
    invalidateRecommendation();
  } finally {
    if (request === selection.request) selection.pending = false;
  }
}

choose("profile-row", "profile", selectProfile);

// ---------- quick data reference ----------

function initializeCommandReference() {
  const origin = window.location.origin;
  document.querySelectorAll("[data-command-template]").forEach((el) => {
    const command = el.dataset.commandTemplate.replaceAll("{origin}", origin);
    el.dataset.command = command;
    el.textContent = command;
  });
}

function initializeOverallPopover() {
  const badge = document.getElementById("overall-badge");
  const tooltip = document.getElementById("overall-badge-tooltip");
  if (!badge || !tooltip) return;

  if (typeof tooltip.showPopover === "function") {
    tooltip.hidden = false;
    tooltip.addEventListener("toggle", (event) => {
      badge.setAttribute("aria-expanded", event.newState === "open" ? "true" : "false");
    });
    return;
  }

  // Older engines still get a usable fallback if they do not implement Popover.
  tooltip.hidden = true;
  const showFallback = () => {
    tooltip.hidden = false;
    badge.setAttribute("data-tooltip-visible", "true");
  };
  const hideFallback = () => {
    tooltip.hidden = true;
    badge.removeAttribute("data-tooltip-visible");
  };
  badge.addEventListener("mouseenter", showFallback);
  badge.addEventListener("mouseleave", hideFallback);
  badge.addEventListener("focus", showFallback);
  badge.addEventListener("blur", hideFallback);
}

async function copyCommand(button) {
  const code = button.parentElement.querySelector("[data-command]");
  const command = code?.dataset.command;
  if (!command) return;

  try {
    await navigator.clipboard.writeText(command);
    button.textContent = "Copied";
    button.dataset.copied = "true";
  } catch {
    const range = document.createRange();
    range.selectNodeContents(code);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const copied = document.execCommand("copy");
    button.textContent = copied ? "Copied" : "Selected";
    if (copied) {
      button.dataset.copied = "true";
      selection.removeAllRanges();
    }
  }

  window.setTimeout(() => {
    button.textContent = "Copy";
    button.removeAttribute("data-copied");
  }, 1600);
}

document.getElementById("command-list").addEventListener("click", (e) => {
  const button = e.target.closest(".copy-command");
  if (button) copyCommand(button);
});

// ---------- user-maintained provider data ----------

function optionalFormNumber(form, name) {
  const raw = form.elements[name]?.value?.trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

el("provider-details").addEventListener("submit", async (e) => {
  const form = e.target.closest(".manual-form");
  if (!form) return;
  e.preventDefault();
  const statusEl = form.querySelector("[data-manual-status]") ?? form.parentElement.querySelector("[data-manual-status]");
  statusEl.textContent = "Saving…";
  statusEl.removeAttribute("data-ok");

  if (form.matches("[data-claude-import-form]")) {
    const payload = {
      capturedAt: Date.now(),
      currentBalance: optionalFormNumber(form, "currentBalance"),
      promoRemaining: optionalFormNumber(form, "promoRemaining"),
      promoGranted: optionalFormNumber(form, "promoGranted"),
      promoExpiresAt: form.elements.promoExpiresAt.value || null,
      campaignId: form.elements.campaignId.value.trim() || null,
      campaignGranted: form.elements.campaignId.value.trim() ? true : null,
      campaignAmount: optionalFormNumber(form, "promoGranted"),
      campaignExpiresAt: form.elements.promoExpiresAt.value || null,
      autoReloadEnabled: form.elements.autoReloadEnabled.checked,
      purchasedThisMonthAmount: optionalFormNumber(form, "purchasedThisMonthAmount"),
      monthlyCapAmount: optionalFormNumber(form, "monthlyCapAmount"),
      purchasesResetAt: form.elements.purchasesResetAt.value || null,
      maxDiscountPercent: optionalFormNumber(form, "maxDiscountPercent"),
    };
    try {
      const res = await fetch("/anthropic-web-import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json();
      if (!res.ok || !body.ok) throw new Error(body.error ?? "unknown error");
      statusEl.textContent = "Snapshot saved";
      statusEl.dataset.ok = "true";
      delete form.dataset.dirty;
      await loadUsage();
    } catch (err) {
      statusEl.textContent = `Failed: ${err.message ?? err}`;
      statusEl.dataset.ok = "false";
    }
    return;
  }

  const value = form.querySelector('input[name="value"]').value.trim();
  const note = form.querySelector('input[name="note"]').value.trim();
  try {
    const res = await fetch("/manual", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "warp", field: "addon_credits", value, note: note || null }),
    });
    const body = await res.json();
    if (!res.ok || !body.ok) throw new Error(body.error ?? "unknown error");
    statusEl.textContent = `Saved — addon credits = ${value}`;
    statusEl.dataset.ok = "true";
    delete form.dataset.dirty;
    loadUsage();
  } catch (err) {
    statusEl.textContent = `Failed: ${err.message ?? err}`;
    statusEl.dataset.ok = "false";
  }
});

// ---------- service status panel ----------

function fmtUptime(ms) {
  if (ms == null) return "unknown";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ${min % 60}m`;
  return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

function fmtStamp(ts) {
  if (ts == null) return "—";
  return `${new Date(ts).toLocaleString()} · ${fmtAge(Date.now() - ts)}`;
}

function serviceFields(status) {
  const retention = status.retention
    ? status.retention.mode === "forever" ? "Forever" : `${status.retention.days} days`
    : "—";
  const markers = status.markers
    ? status.markers.count === 0
      ? "0 recorded — Claude hooks are not reaching this service"
      : `${status.markers.count.toLocaleString()} · last ${fmtStamp(status.markers.lastOccurredAt)}`
    : "table not present in this database";
  const restart = status.restart
    ? status.restart.strategy === "supervisor"
      ? "supervised — the job manager restarts it"
      : "self-respawning"
    : "—";
  return [
    ["build", `v${status.version}`],
    ["process", `pid ${status.pid}`],
    ["uptime", fmtUptime(status.uptimeMs)],
    ["started", fmtStamp(status.startedAt)],
    ["listening on", status.listen ? `${status.listen.host}:${status.listen.port}` : "—"],
    ["poll interval", fmtUptime(status.pollMs)],
    ["retention", retention],
    ["database", status.dbPath ?? "—"],
    ["providers enabled", status.enabledProviders.join(" · ")],
    ["restart mode", restart],
    ["lifecycle markers", markers],
  ];
}

function renderServiceStatus(status) {
  el("service-state").dataset.running = "true";
  el("service-state").textContent = "Running";
  const fields = serviceFields(status);
  const field = ([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
  const important = ["build", "uptime", "poll interval", "retention"];
  el("service-summary").innerHTML = fields.filter(([label]) => important.includes(label)).map(field).join("");
  el("service-grid").innerHTML = fields.filter(([label]) => !important.includes(label)).map(field).join("");
  const open = new Set([...el("service-providers").querySelectorAll("[open]")].map(d => d.dataset.id));
  el("service-providers").innerHTML = (status.providers ?? []).map(p => `
    <details data-id="${esc(p.provider)}" ${open.has(p.provider) ? "open" : ""}>
      <summary>${providerName(p.provider)}<span data-status="${esc(p.freshness)}">${esc(p.freshness)}</span></summary>
      <dl>${[["Last observation", p.lastObservationAt], ["Last success", p.lastSuccessAt], ["Last attempt", p.lastAttemptAt]]
        .map(([label, time]) => field([label, fmtStamp(time)])).join("")}</dl>
      ${p.failureReason ? `<p class="card-note">${esc(p.failureReason)}</p>` : ""}
    </details>`).join("");
}

async function loadStatus() {
  const accept = beginPoll("status");
  try {
    const status = await readJson("/status");
    if (!accept()) return;
    renderServiceStatus(status);
  } catch (err) {
    if (!accept()) return;
    el("service-state").dataset.running = "false";
    el("service-state").textContent = "Unreachable";
    el("service-summary").textContent = err.message;
    el("service-grid").replaceChildren();
    el("service-providers").replaceChildren();
  }
}

const RESTART_IDLE_NOTE = "Replaces the running process and rebinds the port. Requests in flight are dropped.";
let restartConfirmTimer = null;

function resetRestartButton(button, note, message = RESTART_IDLE_NOTE) {
  clearTimeout(restartConfirmTimer);
  button.dataset.stage = "idle";
  button.disabled = false;
  button.textContent = "Restart service";
  note.textContent = message;
}

/** The service is down between the two processes, so a failed fetch here is
 * expected rather than an error; only a status answering with a different pid
 * proves the successor took the port. */
async function waitForSuccessor(previousPid, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    try {
      const res = await fetch("/status", { cache: "no-store" });
      if (!res.ok) continue;
      const status = await res.json();
      if (status.pid !== previousPid) return status;
    } catch {
      // still restarting
    }
  }
  return null;
}

async function restartService() {
  const button = document.getElementById("restart-service");
  const note = document.getElementById("restart-note");

  if (button.dataset.stage !== "confirm") {
    button.dataset.stage = "confirm";
    button.textContent = "Confirm restart";
    note.textContent = "Click again within 5 seconds to restart this service.";
    restartConfirmTimer = setTimeout(() => resetRestartButton(button, note), 5_000);
    return;
  }

  clearTimeout(restartConfirmTimer);
  button.dataset.stage = "working";
  button.disabled = true;
  button.textContent = "Restarting…";

  try {
    const res = await fetch("/restart", { method: "POST", headers: { "x-quota-restart": "1" } });
    const body = await res.json();
    if (!res.ok || !body.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    note.textContent = `pid ${body.pid} is exiting; waiting for the successor to bind port ${body.port}…`;
    const status = await waitForSuccessor(body.pid);
    if (!status) {
      resetRestartButton(button, note, `pid ${body.pid} exited but nothing answered on port ${body.port}. Check ~/.quota-service/quota-service.err.log.`);
      return;
    }
    applied.status = ++pollId;
    renderServiceStatus(status);
    loadUsage();
    loadRuns();
    resetRestartButton(button, note, `Restarted — now pid ${status.pid} running v${status.version}.`);
  } catch (err) {
    resetRestartButton(button, note, `Restart failed: ${err.message ?? err}`);
  }
}

document.getElementById("restart-service").addEventListener("click", restartService);

function refresh() {
  loadUsage();
  loadRuns();
  loadStatus();
}

el("pause").addEventListener("click", () => {
  paused = !paused;
  const button = el("pause");
  button.setAttribute("aria-pressed", String(paused));
  button.title = paused ? "Resume automatic updates" : "Pause automatic updates";
  button.setAttribute("aria-label", button.title);
  el("paused").hidden = !paused;
  if (paused) {
    cancelPending();
  } else {
    refresh();
  }
});

tickClock();
setInterval(tickClock, 1000);
initializeCommandReference();
initializeOverallPopover();
refresh();
setInterval(() => { if (!paused) refresh(); }, 30_000);
