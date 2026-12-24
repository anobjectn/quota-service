# quota-service

![Version 1.8.0](https://img.shields.io/badge/version-1.8.0-5c7cfa)
![Runtime Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1)
![Local-first](https://img.shields.io/badge/architecture-local--first-2d9d78)
![Read-only provider collection](https://img.shields.io/badge/provider%20collection-read--only-3b82f6)

A local-first, read-only usage and quota tracker for Codex, Claude Code, Google Antigravity, and optional Warp usage. Use it from the command line for a current quota report, or connect its MCP server to an agent that needs live quota context. The browser dashboard has received an overall UI refresh with clearer quota windows, plan tiers, model recommendations, and recent runs.

## What it provides

- Live quota collection for Codex, Anthropic, and Google Antigravity; optional Warp quota collection.
- A CLI for usage, reset windows, cost estimates, and model recommendations.
- An MCP server exposing the same live usage, reset, estimation, and recommendation context to agents.
- A compact credit ledger and expandable Sources / Provenance view that keeps
  live provider data, imported Claude Web credit details, and local run
  telemetry visibly distinct.
- An overall UI refresh for the localhost dashboard with split quota dials, plan tiers, task recommendations, and provider-specific recent-run filters.
- Recent local run history for Codex, Claude Code, Google Antigravity, and Warp, including titles, models, effort, token totals, and available costs or credits.
- A local SQLite history of collected snapshots.

All provider collection is read-only. The service does not consume credits, purchase anything, or write to provider systems.

## Requirements

- macOS: collectors use the macOS Keychain and Warp preferences.
- [Bun](https://bun.sh/).
- Existing local sign-in for the providers you enable.

## Quick start

```bash
git clone https://github.com/anobjectn/quota-service.git
cd quota-service
bun install
cp .env.example .env

# Print the current usage report.
bun run quota
```

The default providers are `codex,anthropic`. To include Antigravity and/or Warp, edit `.env`:

```dotenv
QUOTA_PROVIDERS=codex,anthropic,antigravity,warp
QUOTA_PORT=8787
QUOTA_RETENTION_DAYS=forever
```

`forever` is the documented policy for session quota context. An unset value
still keeps all history. A positive number opts into destructive pruning on
the next poll. The service always keeps each provider's newest row, but rows
outside the configured window cannot be restored by changing the setting
back to `forever`. Back up the SQLite database and its WAL before reducing
retention. The service does not run `VACUUM` automatically.

## Failed collections and stale readings

A failed collection (for example, HTTP 429, an expired token, or a timeout)
stores a row with no quota values. `GET /usage` then serves the newest row that
has values. That provider report has `status: "stale"`,
`servingLastGood: true`, `capturedAt` and `dataAgeMs` for the served reading,
`lastAttemptAt` for the failed attempt, and the failure reason in `error`. If
no earlier reading exists, the report has no values. `GET /resets` also lists
the last known windows and gives the `capturedAt` of each.

After consecutive Anthropic HTTP 429 responses, the collector doubles the
three-minute poll floor for each 429, to a maximum of 20 minutes. The first
successful read or other error restores the normal floor. The collector
requests the OAuth profile only after a successful usage read. It reuses a
profile result for six hours, or for 30 minutes after a failed profile read.

When a cached window snapshot (including a last-good snapshot behind a failed
attempt) has passed its `resetsAt` instant since capture, the collector
bypasses the normal poll floor once—guarded by a 15-second retry cooldown and
still respecting active Anthropic 429 backoff—so reset cycles refresh promptly.
Codex banked reset credits refresh in parallel with usage (6-second timeout);
`GET /usage` returns as soon as usage completes, while `GET /resets` awaits
any in-flight reset-credit write before building its report.

Loopback callers can trigger an immediate forced refresh via `POST /refresh`
with header `x-quota-refresh: 1` (same loopback and origin checks as
`POST /restart`). Forced refreshes bypass normal poll floors for network
providers subject to a per-provider minimum interval (10 seconds for Codex and
Antigravity, 60 seconds for Anthropic) and still honor active Anthropic HTTP
429 backoff (Warp stays an unfloored local read); the response includes
`{ ok, usage, resets, status }`.

## Historical API

`GET /history` returns normalized, chronological quota observations without
calling a collector. One request covers at most 31 days and names one enabled
provider:

```text
GET /history?provider=codex&from=1787875200000&to=1790553599999&limit=1000
```

Responses retain raw counts for Warp, fractional percentages, observed and
collection timestamps, plan provenance, the earliest available observation,
and the active retention policy. For `antigravity`, `GET /history` and
`GET /resets` also emit per-model buckets using `model:<name>` window IDs
(and model-only fallback observations may contain only `model:<name>` entries
with no `fiveHour` or `weekly` window). `historyVersion` is the provider's maximum
snapshot row ID. A source that has not changed is collected again with the
same reading, and those repeats count as one observation. Follow `nextCursor` until it is null. The cursor pins that
version so new inserts do not reorder an in-progress read. `limit` may be at
most 5,000.

Add `include=modelWindows` to get the `model:<name>` windows of every provider,
such as Anthropic's per-model weekly limits, and the `modelWindowIdentity` that
says which models each window limits. The response then contains
`"included": ["modelWindows"]`. Versions up to 1.8.0 ignore the parameter and
leave that field out.

`POST /manual` accepts `field: "plan_tier"` for effective-dated Claude,
Warp, or Antigravity tier assignments. `effectiveFrom` is epoch milliseconds and defaults to
the write time. Assignments are append-only and finite retention never prunes
them. The Anthropic and Antigravity collectors record provider-reported `planType`
when available (for example `max_5x`/`max_20x` or `pro`/`ultra`). That provider value takes
precedence. Assignments backfill observations that have no specific plan or
only the generic credential value `max`. `agy usage` does not report a plan, so
an Antigravity reading without one uses the last plan Antigravity reported.
`plan.lastReportedAt` is then set to the time of that report. A plan you
assigned after that time wins.

## Response time and stored rows

`GET /usage` and `GET /resets` wait up to 1.5 seconds for new readings. After
that they answer with the last stored ones, and a slow provider finishes in the
background. Each entry includes its age. `/recommend`, `/refresh`, the MCP tools, and the CLI
without a running server still wait for the collectors.

When a source reports the same reading again, the service extends the newest row
instead of adding one. It keeps at least one snapshot row every five minutes and
one reset-credit row an hour. To remove repeats stored by earlier versions:

```bash
bun scripts/compact-history.ts           # reports what it would remove
bun scripts/compact-history.ts --apply   # backs up the database, then removes them
```

## Who can call the server

The server has no login. It answers only requests addressed to `localhost`, an
IP address, or the `--host` name, so a web page cannot reach it through a domain
of its own. To use another name, such as a tailnet name, list it in
`QUOTA_ALLOWED_HOSTS` (comma-separated). Requests that change data are also
rejected when a browser sends them from another origin.

## Optional Claude lifecycle markers

The helper at `scripts/claude-quota-marker.ts` records only the Claude session
ID, lifecycle event, and timestamp. It does not send prompts, responses,
paths, or credentials. The helper times out after 750 ms, writes nothing to
standard output, and exits successfully if quota-service is unavailable. A
marker never triggers collection or bypasses Anthropic's three-minute poll
floor.

Add the helper command to the Claude `SessionStart`, `Stop`, and `SessionEnd`
hooks you choose to enable. Point it at this checkout with an absolute path:

```text
bun run /absolute/path/to/quota-service/scripts/claude-quota-marker.ts
```

Remove those hook entries to uninstall the integration. quota-service never
edits global Claude settings. `GET /markers?from=<ms>&to=<ms>` exposes the
stored markers to local consumers. Markers follow `QUOTA_RETENTION_DAYS`;
`forever` keeps them indefinitely.

The helper posts to `QUOTA_SERVICE_URL` (a base URL, default
`http://127.0.0.1:8787`) and resolves `/markers` against it. The `/markers`
routes arrived in 1.3.0, so a service process started from an older revision
answers 404 and every marker is dropped in silence — restart the service after
upgrading. Set `QUOTA_MARKER_DEBUG=1` to have the helper report a failed post on
standard error; it still exits successfully either way.

## Service status and restart

The dashboard's **Service status** panel reads `GET /status`, which reports the
running build, pid, uptime, listener, database path, retention mode, stored
lifecycle-marker count, and per-provider collection health. A stale process
(one started before a feature landed) is visible there as a version mismatch
rather than as a silent 404.

The panel's **Restart service** button posts to `POST /restart`. The route only
answers a loopback peer, requires an `x-quota-restart: 1` header (which forces
a CORS preflight this server never answers, so no other site in your browser
can trigger it), and rejects a cross-origin `Origin`. The process replies,
stops accepting connections, hands the port to a detached successor started
from the same command and environment, and exits. Under a supervisor (launchd,
or `QUOTA_SUPERVISED=1`) it exits without spawning, leaving the restart to the
job manager. From a terminal:

```bash
curl -sS -X POST -H 'x-quota-restart: 1' http://127.0.0.1:8787/restart | jq
```


## CLI

The CLI is the fastest way to check current allowance windows, reset times, and available headroom. It collects live data when needed and can emit JSON for scripts and other local tools.

```bash
# Machine-readable quota report and reset windows.
bun run quota json
bun run quota resets json

# Estimate a task and recommend a provider/model based on current headroom.
bun run quota estimate feature
bun run quota recommend large_refactor
```

Representative output (the percentages, reset times, and available providers reflect your own accounts):

```text
$ bun run quota
quota — generated 2026-07-19T00:36:19.977Z

Codex      [OK]          age: 7s ago  source: codex_api
  5h window:     not currently tracked
  weekly window: 1.0%  resets in 6d 23h
  plan: plus
  banked reset credits available: 1

Anthropic  [OK]          age: 7s ago  source: anthropic_api
  5h window:     85.0%  resets in 4h 13m
  weekly window: 11.0%  resets in 2d 8h
```

> **Historical note — Codex 5-hour window:** On or near July 12, 2026, OpenAI suspended the Codex 5-hour window while it studies how to best gauge and meter service usage. `not currently tracked` reflects that suspension, not zero remaining quota or a collection failure. See the [public announcement](https://x.com/thsottiaux/status/2076365965915467978).

```text
$ bun run quota resets
resets — generated 2026-07-19T00:36:19.977Z

Codex      weekly     1.0%  resets in 6d 23h
Anthropic  fiveHour   85.0%  resets in 4h 13m
Anthropic  weekly     11.0%  resets in 2d 8h

Codex banked reset credits: available=1 total_earned=2 [ok]
  - Weekly reset credit (available) expires 2026-08-01T00:00:00.000Z
```

```text
$ bun run quota estimate feature
estimate — feature: Light feature work — scoped changes across a few files.
  rubric tier: mid
  light      87,500 – 154,000 tokens (typical ~112,000)
  mid        125,000 – 220,000 tokens (typical ~160,000)
  frontier   162,500 – 286,000 tokens (typical ~208,000)
```

```text
$ bun run quota recommend large_refactor
recommend — large_refactor (rubric tier: frontier)
  -> Codex / Astra 6.3
  reason: Preferred for this task. 83% left on the weekly window.
```

[Task preferences](HOW-TO-USE.md#quick-start) determine which models can be
recommended. The service checks shared and model-specific limits and returns
no pick when every preferred choice is exhausted, unavailable, or too low.

For scripts, append `json` to return structured data:

```text
$ bun run quota estimate large_refactor json
{
  "taskProfile": "large_refactor",
  "rubricTier": "frontier",
  "tokenRangeByTier": {
    "frontier": { "low": 286000, "typical": 468000, "high": 747500 }
  }
}
```

## MCP server

Run the stdio MCP server to give an MCP-capable agent access to current quota context:

```bash
bun run mcp
```

It exposes `get_usage`, `get_resets`, `estimate_cost`, and `recommend_model`. Each usage and recommendation read refreshes provider data best-effort, so agents can account for current headroom without a separately running web service.

Example tool calls and returned context:

```text
get_usage({})
→ Codex: weekly window 1.0% used, resets in 6d 23h
→ Anthropic: 5h window 85.0% used, resets in 4h 13m

estimate_cost({ taskProfile: "feature" })
→ rubric tier: mid
→ mid-tier estimate: 125,000–220,000 tokens (typical 160,000)

recommend_model({ taskProfile: "large_refactor" })
→ recommendation: codex / Astra 6.3
→ reason: Preferred for this task. 99% left on the weekly window.
```

MCP results are JSON text, so an agent can inspect full provider status, data age, reset timestamps, alternatives, and warnings rather than relying only on the summary above. See [HOW-TO-USE.md](HOW-TO-USE.md) for Codex and Claude Code registration examples.

## Optional web dashboard

For a localhost view of the same data, start the dashboard at `http://127.0.0.1:8787/`:

```bash
bun run serve
```

The left side of a split dial shows the 5-hour quota remaining. The right side
shows the weekly quota remaining. Either window can block usage. Providers
that report a single window, such as weekly-only Codex plans, get a full dial.
Switch between countdowns and local reset times with the control above the cards.

![Quota Service dashboard with illustrative readings](docs/images/dashboard.png)

View the [expanded provider-details screenshot](docs/images/dashboard-details.png).

## Local data and credentials

The repository ignores `.env`, `data/`, and SQLite database files. Collected snapshots are stored locally in `~/.quota-service/quota.db` by default. Provider credentials are read from existing local provider sources and are not persisted by this service.

Each provider assumes a single signed-in account: Codex credentials come from `~/.codex/auth.json`, Anthropic credentials come from the macOS Keychain item Claude Code writes, and Antigravity reads in order from (1) the running local Antigravity `language_server`/`agy` Connect-RPC server over loopback (`127.0.0.1` / `[::1]`), (2) the installed Antigravity CLI (`agy usage --json`, overrideable via `QUOTA_AGY_PATH`, which manages its own session even when `Antigravity.app` is closed — note `agy` itself may refresh its own auth state when invoked), or (3) read-only Cloud Code OAuth credentials from `ANTIGRAVITY_OAUTH_CREDENTIALS_JSON`, `QUOTA_ANTIGRAVITY_AUTH_PATH`, `~/.gemini/antigravity-cli/antigravity-oauth-token`, `~/.gemini/oauth_creds.json`, or `~/.codexbar/antigravity/oauth_creds.json` (quota-service itself never refreshes or writes tokens on disk). If you use more than one account on the same provider, quota-service reports whichever one is currently signed in on this machine — it does not track multiple accounts per provider separately.

## Pair with AI Usage Observatory

For a fuller local usage dashboard, use quota-service alongside [AI Usage Observatory](https://github.com/anobjectn/ai-usage-observatory). AI Usage Observatory adds coding-activity, session, project, and cost views while optionally consuming quota-service's provider allowance and reset data.

<img src="docs/images/ai-usage-observatory-overview.png" width="250" alt="AI Usage Observatory overview dashboard">
