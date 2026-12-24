# quota-service — HOW TO USE

Personal, local-first usage/quota tracker for Codex (ChatGPT Plus), Anthropic
(Claude Code Pro), and optional Warp support. Phases 1–5 of Plan B are built: SQLite store,
collectors for all three supported providers, `quota` CLI, a small HTTP server, a stdio
MCP server registered in both Codex and Claude Code, task-profile cost
estimation + model recommendation, and a web dashboard. Phase 6 (agent status
feed) is stretch and not built — see "Status feed (Phase 6, not built)" below.

Everything here is **read-only** against provider systems: no collector ever
calls a consume/purchase/POST endpoint. Every provider result carries an
explicit `ok` / `stale` / `unavailable` status and a data-age, so you always
know whether what you're looking at is current.

## Requirements

- Bun (installed via Homebrew at `/opt/homebrew/bin/bun`, v1.3.14+).
- macOS (collectors use `security` for the Keychain and `defaults` for Warp's
  preferences — this will not run as-is on other OSes).
- Dependencies are already installed (`bun install` if you ever need to
  redo it — `node_modules/` is gitignored).

## Provider selection

`QUOTA_PROVIDERS` is an ordered, comma-separated list containing `codex`,
`anthropic`, `antigravity`, and/or `warp`. When it is unset, the service enables
`codex,anthropic`; Warp and Antigravity are supported and opt-in. Copy `.env.example` to `.env`
and add `antigravity` or `warp` when this machine should collect them:

```dotenv
QUOTA_PROVIDERS=codex,anthropic,antigravity
QUOTA_PORT=8787
```

The repository-local `.env` is ignored by Git and is loaded even when a CLI
wrapper or MCP server is started from another directory. An explicitly
exported environment variable takes precedence. Configuration is validated
once at process startup, so restart the server or MCP process after changing
it. Empty lists, empty entries, duplicates, and unknown provider names stop
startup with an `Invalid QUOTA_PROVIDERS` error.

Provider selection controls quota collection, `/usage`, `/resets`, model
recommendations, and manual-entry validation. `/runs` remains independent:
it reads local activity for Codex, Anthropic, Antigravity, and Warp even
when the corresponding quota collector is disabled.

## Quick start

```bash
cd /Users/luis/htdocs/quota-service

# web dashboard (recommended — starts server + opens at http://127.0.0.1:8787/)
bin/serve                        # default port 8787, localhost only
bin/serve --port 9000            # different port
bin/serve --host <tailnet-ip>    # expose on your tailnet

# one-shot CLI, no server needed (this is what most people will do day to day)
bin/quota            # human table, enabled providers
bin/quota json        # same data, machine-readable
bin/quota resets       # natural reset countdowns + Codex banked reset credits
bin/quota resets json
bin/quota estimate feature       # token-range estimate for a task profile
bin/quota estimate feature json
bin/quota recommend large_refactor    # ranked model/provider suggestion given live headroom
bin/quota recommend large_refactor json
```

The CLI, dashboard, HTTP API, and MCP use the same task preferences.
The default profile is `feature`.

| Profile | Preferred choices |
| --- | --- |
| `small_fix` | Sonnet first, then Luna at max effort or Astra 6.3, Opus, or Neon at low effort |
| `feature` | Astra 6.3 at low effort, Luna at max effort, then Opus, Fable 5.2, or Neon at low effort, then Sonnet |
| `large_refactor` | Astra 6.3, Fable 5.2, Opus, Gemini 4 Neon |
| `research` | Fable 5.2, Astra 6.3, with Opus as an Anthropic fallback if Fable is constrained |

Only current readings above 5% remaining qualify. An expired shared window
excludes all models that depend on it until a fresh observation arrives.
If Codex falls back to session files, rereading an idle session cannot confirm
a reset. Codex stays excluded until new activity records updated limits or
the live API recovers. A model-specific reset affects only matching models.
Unknown reset times remain eligible. Warnings cover expired model windows
for this task and every stale or unavailable enabled provider. Above 40% the task order
wins. At or below 40%, larger remaining allowances rank first. If no regular
choice has more than 15% left, Haiku can replace the other Anthropic choices
for a small fix or light feature. A profile with no qualifying option returns
`recommendation: null`. GPT-5.x is excluded from every profile. The estimate
uses the task tier. The CLI shows suggested effort beside each recommendation
and alternative when applicable.
Research now defaults to the frontier tier, previously mid. Candidate `tier`
matches the task estimate. Eligible candidates retain the compatibility fields
`flagged: false` and `flagReason: null`. Provider flags appear in `headroomByProvider`.

Sample default output (Warp appears as a third block only when enabled):

```
$ bin/quota
quota — generated 2026-07-12T23:36:19.977Z

Codex      [OK]          age: 7s ago  source: codex_api
  5h window:     not currently tracked
  weekly window: 1.0%  resets in 6d 23h
  plan: plus
  banked reset credits available: 1

Anthropic  [OK]          age: 7s ago  source: anthropic_api
  5h window:     85.0%  resets in 4h 13m
  weekly window: 11.0%  resets in 2d 8h
```

Notes on what you're seeing:
- Codex's "5h window: not currently tracked" is normal right after that
  window fully resets — the live `wham/usage` endpoint only returns a window
  object once there's been a request in it since the reset. It'll show up
  again after your next Codex turn. The weekly window and banked reset credit
  are unaffected.
- When enabled, Warp has **no 5h/weekly windows at all** — it's a monthly credit pool, shown
  as `used/limit (%)` plus a refresh countdown, not a percent-of-window.

## Running the server / web dashboard

```bash
bin/serve                                       # dashboard at http://127.0.0.1:8787/
bin/serve --port 9000                           # different port
bin/serve --poll-ms 60000                       # poll more/less often (per-provider floors still enforced)
bin/serve --host <tailnet-ip-or-hostname>       # expose beyond localhost, e.g. on your tailnet

# equivalent long-form (same flags, same binary):
bun run serve
```

Routes: `GET /usage`, `GET /runs`, `GET /resets`, `GET /status`, `GET /history`, `GET /estimate[?taskProfile=...]`,
`GET /recommend[?taskProfile=...]`, `POST /manual` (body:
`{provider, field, value, note?}`), `POST /anthropic-web-import`, and the
dashboard itself at `GET /` (static files served from `public/`).

`GET /status` includes the validated `enabledProviders` list in configured
order. Disabled providers are absent from `/usage` and `/resets`; stored
Codex reset-credit rows are not exposed when Codex is disabled.

The server answers only requests addressed to `localhost`, an IP address, the
`--host` name, or a name in `QUOTA_ALLOWED_HOSTS`. Any other name gets a 403.

### Run costs in `GET /runs`

Costs are what the same tokens would cost through the API at public list prices.
Your subscription is not billed this way. Prices come from the
[LiteLLM price table](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json),
which ccusage and AI Usage Observatory also use. The service downloads it at
most once a day and stores it next to the database as `rate-card.json`. The
request contains no usage data. Set `QUOTA_OFFLINE_PRICING=1` to stop the
download and use the stored or bundled prices. A model that is not in the table
has a `null` cost.

Transcripts are read again only when they change, and the whole report is
reused for 20 seconds. `GET /runs?refresh=1` skips that reuse.

### Warp runs

macOS can stop the service from reading Warp's database. Warp's quota still
works, because it comes from a different source. Do not give `bun` Full Disk
Access to fix this: macOS grants access to the program, not to one script, so
the permission could also cover unrelated code that runs with `bun`. If you need
Warp runs, point `WARP_DB_PATH` at a copy of the database that a tool you
already trust with that access makes.

`bin/quota` / `bin/quota json` try the server first (`http://127.0.0.1:8787/usage`)
and fall back to a direct one-shot collection if it's not running — so the
CLI works identically whether or not `bun run serve` is up. This is the
"on-demand + foreground, poll-while-running" mode called for right now;
nothing is installed as a background service yet (see Launchd section).

## Data

SQLite file at `~/.quota-service/quota.db` (created on first run; override
with `QUOTA_DB_PATH`). Snapshot history per provider — the CLI/server always
read the latest row. An unchanged reading extends that row instead of adding
one (see "Response time and stored rows" in the README). Nothing provider-side is ever written back;
this file only accumulates what the collectors observed.

## What each collector does and where it gets data

| Provider | Tactic | Source | Auth |
|---|---|---|---|
| Codex | live GET `chatgpt.com/backend-api/wham/usage`, degrades to tailing the newest `~/.codex/sessions/**/*.jsonl` `rate_limits` snapshot on any failure (network error, non-200, malformed body) | in-memory only | `~/.codex/auth.json` bearer token, read-only, never persisted |
| Codex reset credits | GET `.../wham/rate-limit-reset-credits` — **report only**, this service never calls the `/consume` endpoint | same as above | same as above |
| Anthropic | GET `api.anthropic.com/api/oauth/usage` with required `anthropic-beta: oauth-2025-04-20` and `User-Agent: claude-code/<version>` headers | in-memory only | macOS Keychain item **"Claude Code-credentials"**, re-read fresh every poll via `security find-generic-password`, never persisted |
| Warp | `defaults read dev.warp.Warp-Stable AIRequestLimitInfo` (Warp stores this key as a JSON string, so it parses directly) | plist mtime as data-age signal | none — no credentials involved |
| Antigravity | Tactic A (`antigravity_local`, macOS `ps` + `lsof`): detects local Antigravity `language_server`/`agy` and calls read-only Connect-RPC (`RetrieveUserQuotaSummary`, `GetUserStatus`, `GetCommandModelConfigs`) over loopback (`127.0.0.1` / `[::1]`). Tactic B (`antigravity_cli`, when no local listener answers): runs the installed `agy usage --json` CLI (set `QUOTA_AGY_PATH` to override the binary path or `QUOTA_AGY_PATH=none` to disable). Tactic C (`antigravity_api`): read-only Cloud Code OAuth (`loadCodeAssist` -> `retrieveUserQuotaSummary`, fallback `fetchAvailableModels` / `retrieveUserQuota`). Structured summary endpoints populate `fiveHour`/`weekly`; per-model fallback endpoints report named entries in `modelWindows` (and `model:<name>` in `/resets` and `/history`) without guessing cadence | in-memory only (60s poll floor) | Tactic A uses the local CSRF token from process args, or on Antigravity 2.34+ (`--standalone`) from `ANTIGRAVITY_SERVER_CSRF_TOKEN` (read via `ps eww` for that one process; no other variable is kept), or tokenless `agy`. Tactic B delegates to the installed `agy` CLI, which manages (and may refresh) its own session. Tactic C reads OAuth credentials from `ANTIGRAVITY_OAUTH_CREDENTIALS_JSON`, `QUOTA_ANTIGRAVITY_AUTH_PATH`, `~/.gemini/antigravity-cli/antigravity-oauth-token`, `~/.gemini/oauth_creds.json` (Gemini CLI OAuth token reused with Antigravity Hub client identity required by Cloud Code), or `~/.codexbar/antigravity/oauth_creds.json`, and never writes/refreshes tokens or calls `onboardUser` |

### Codex freshness upgrade, concretely

The live `wham/usage` response shape turned out to differ from what Phase 0's
research anchored on (that doc's `rate_limits.{primary,secondary}` was from
an older RPC/community capture). The live shape is
`rate_limit.{primary_window,secondary_window}`, and this account's live
response only populates one window at a time — so the collector classifies
whichever window(s) are present by duration (`limit_window_seconds` — ≤6h is
the 5h window, ≥3d is the weekly window) rather than trusting field position
or names. This is more robust to the account-state variation observed live.

### Anthropic gotchas honored

- Poll floor: the collector will not re-hit the network more than once per
  180s (`ANTHROPIC_POLL_FLOOR_MS` in `src/collectors/anthropic.ts`); a rapid
  repeat `quota` call within that window serves the last cached row from
  SQLite instead.
- `401` is treated as **stale credentials**, not an error to recover from —
  the service never attempts a token refresh (a wrong write-back to the
  Keychain could log you out of Claude Code). It self-heals the next time you
  use Claude Code normally and the token rotates.
- If the Keychain item ever holds only MCP OAuth state (a known variant on
  some Claude Code installs) instead of `claudeAiOauth`, the collector
  reports it as an `unavailable` config error rather than crashing.

- Percentages use the `percent_precise` value when Anthropic sends one. The
  older `percent` value is rounded up to a whole number, so a stored percentage
  can drop by less than one point when the precise value first appears.

### Per-model weekly windows and usage credits (plan-dependent)

The `oauth/usage` response carries a generic `limits[]` array alongside the
`five_hour`/`seven_day` fields. Anthropic uses this array for **per-model**
weekly windows. Each `limits[]` entry with a `scope.model.display_name`
becomes a `snapshot.modelWindows[<name>]` entry with `usedPercent` and
`resetsAt`. If the display name is missing or blank, the collector uses `scope.model.id`.
The recommender treats hyphens and underscores as word separators, so
`claude-fable-5-2` and `claude_fable_5_2` both constrain Fable. A label
that names Fable and Opus constrains both. A label naming only Fable
constrains only Fable, even if an older plan shared a bucket with Opus 4.8.
When a plan stops reporting a limit, the CLI and dashboard drop its row.

Monthly usage-credit spend is similarly first-class:
`snapshot.usageCredits` is
`{ enabled, spentAmount, limitAmount, currency, resetsAt }` in major currency
units (already converted from the API's minor-unit `amount_minor` +
`exponent`). The collector prefers the newer `spend` block and falls back to
the legacy `extra_usage` block if `spend` is absent. `recommend_model`
surfaces it as a flagged note (`usageCreditsNote`) when enabled with a
remaining balance, but never factors it into automated ranking or spending.

OpenAI/Codex account credits are exposed separately as
`snapshot.codexCredits`: `{ hasCredits, unlimited, balance }`. `balance` is a
provider-defined credit count, not a dollar amount. This field is optional for
backward compatibility and is intended for machine consumers such as AI Usage
Observatory; the raw provider response remains available under
`snapshot.extra.credits`.

Claude Web's **prepaid balance and promotional tranches are separate** from
that monthly spend response. They come from authenticated web-session
endpoints such as `…/prepaid/credits` and
`…/overage_credit_grant?campaign=fable_transition`. The Claude Code OAuth
token was tested against both and returned `403 account_session_invalid`, so
the service does not store browser cookies or mislabel these figures as live
OAuth data. The dashboard's Anthropic **Sources / Provenance** drawer provides
a small import form for balance, promotion, campaign, expiry, auto-reload, and
purchase terms. It stores one timestamped `claude_web_credit_snapshot` manual
entry and exposes a normalized `providers[].anthropicWebCredits` object in
`GET /usage`.

Anthropic recommendations use the lowest remaining percentage across the
5-hour, shared weekly, and matching model windows. A Fable-specific limit
can rule out Fable while Opus remains available. A shared limit applies
to both models.

For Antigravity, each window records the models it limits. Free-text labels
are never read for model or pool names. The supported inputs are:

- **Exact model IDs.** A per-model entry's `modelId` (effort suffixes such as
  `-high` and `-001` releases removed, and a whole `models/` or
  `projects/<p>/[locations/<l>/][publishers/<p>/]models/` resource prefix)
  limits only that model. Only the entry's own `modelId` counts:
  `modelOrAlias` (model or alias) is never read as a model ID, and a
  `modelId` that is malformed or not a canonical ID limits every Gemini text
  model even when the entry's label is a pool name. An ID
  that still ends in an effort or release suffix after one is removed
  (`-high-high`, `-high-001`) is not a model ID.
- **Summary groups the server names.** A `RetrieveUserQuotaSummary` group
  whose `name` is a model ID in the same server's `GetUserStatus` model list,
  or whose display name only one listed model ID has (for example the
  "Gemini 4 Argon" group), limits only that model. Every listed entry counts
  when checking that, including blank keys and keys that are not model IDs.
  A `name` is read only as a model ID or a pool name, and a display name only
  as a display name or a pool name (never parsed as an ID). When the group has
  both, both must give the same answer. A per-model entry's own `modelId` is trusted as given: a `claude-`
  or `gpt-` ID is a partner model and limits no Gemini model.
- **Pool names.** A group or entry whose whole supplied name is "Claude and
  GPT models" (the partner pool in real 2.34 payloads) limits no Gemini model.
  One whose whole name is "Image generation", or whose model ID is an image
  model (`imagen-*`, or an ID ending in `-image` or `-image-preview` such as
  `gemini-3-pro-image-preview`), limits image generation only, so using up
  image quota never changes the text recommendation. "Image generation" is
  provisional: Antigravity 2.34 reports no separate image quota group, so no
  payload has shown the real name yet. Names are compared whole, ignoring
  case and spacing, and only when the payload supplied them (a label made up
  from a model ID never counts).

Everything else limits every Gemini text model, by design. That includes the
shared "Gemini Models" group, a group whose fields disagree, a display name
that two listed models share, an unrecognized Gemini model ID (such as `gemini-4-argon-preview`), any other pool name (even one
that contains the partner or image words, such as "Text and image
generation"), windows saved without an identity record, and malformed
identity records. This fails closed: an unrecognized pool that runs out makes
every Gemini text model look exhausted, and on Google AI Pro Argon's separate
weekly quota is still limited by the shared Gemini windows too. On the
fallback paths an Argon-only exhaustion also blocks every Gemini model: the
Cloud Code summary has no model list, so it treats the Argon group as shared,
and the per-model `GetUserStatus` fallback lists "Orchestrator (Argon)" under
an ID (`gemini-pro-orchestrator-g1-pro`) outside the recognized model IDs. New
pool names are added only from a captured payload. Provider-level headroom
counts every window that limits all Gemini text models, plus, when there is no
5h or weekly window, every model-specific Gemini window; image and partner
windows never count, and with none of these it is unknown.

### Warp: manual entry for add-on credits

When Warp is enabled, its `AIRequestLimitInfo` plist key has no field for purchased add-on
credits (Phase 0 confirmed this — neither the plist nor the GraphQL API
expose it). Record your add-on balance manually after checking
`warp://settings/billing`:

```bash
bin/quota manual set warp addon_credits 500 "purchased 2026-07-12"
```

Manual entries show up under the provider's block in `quota` output and in
the JSON report (`providers[].manualEntries`), each stamped with when you set
it. The CLI and HTTP API reject entries for disabled providers. Anthropic's
quota windows and monthly spend remain programmatic; only its web-session-only
prepaid-credit fields use the structured import described above.

### Stale / unavailable badges

- `[OK]` — data came from a successful collector run just now (network calls)
  or a recent local read (Codex file tactic, Warp plist).
- `[STALE]` — the collector ran but the result shouldn't be trusted at face
  value: Anthropic 401 (credentials need Claude Code to be used again), or
  Warp's plist not updated in over an hour (Warp probably isn't running, so
  the pool value may be frozen at its last-known state).
- `[UNAVAILABLE]` — the collector couldn't produce a snapshot at all (e.g. no
  rollout files yet, keychain access denied, Warp preference key missing).
  The `note:` line under the provider always says why.
- `age:` is always the age of the underlying data, not of the collector call
  — for live API tactics those are the same; for Codex's file fallback and
  Warp's plist, age reflects when that data was actually produced.

### Reliability: collect-on-query, the stale-status rule, and the Jul 13 wedge

**What happened (root cause):** the launchd service stayed up (`RunAtLoad` +
`KeepAlive` kept the process alive under launchd's eyes) but its SQLite WAL
stopped advancing after the Mac slept overnight. The old poll loop was
`while (true) { await collectAll(db); await Bun.sleep(pollMs) }`, and none of
the three collectors' `fetch()` calls (Anthropic `oauth/usage`, Codex
`wham/usage`, Codex `rate-limit-reset-credits`) had a request timeout. Bun's
`fetch()` can stall indefinitely on a socket left half-open across a sleep/
wake cycle instead of erroring, so the `await collectAll(db)` in that loop
never returned, `Bun.sleep` never ran, and no further snapshots were ever
written — while the process itself looked perfectly healthy to launchd. Every
subsequent `GET /usage` kept serving the last-known row with status `"ok"`,
because nothing checked the row's age against how it was collected.

**The fix has three parts, all independent of nailing down 100% certainty on
the root cause above:**

1. **Fetch timeouts.** Every collector network call now passes
   `signal: AbortSignal.timeout(10_000)`, so a stalled socket fails fast
   instead of hanging forever.
2. **Self-rescheduling poll loop with a watchdog.** `src/server.ts`'s poll
   loop is a `setTimeout`-based cycle that only schedules its *next* run once
   the current one has settled (success or failure), wrapped in
   `Promise.race` against a 30s watchdog timeout and a catch-all that logs
   and moves on. Even an unexpected hang somewhere outside the fetch layer
   can no longer stop the schedule.
3. **Collect-on-query.** `GET /usage`, `GET /resets`, and `GET /recommend`
   now call `collectAll(db)` before responding — which is cheap on the
   common path (each provider's `collectXAndSave` only actually re-hits the
   network once its data has aged past that provider's poll floor;
   otherwise it's a cached-row read) and self-heals staleness caused by a
   slow/wedged background loop. MCP's `get_usage`/`get_resets`/
   `recommend_model` already did this from Phase 3; the CLI gets it for free
   by talking to the server (its direct-collection fallback path already did
   this too). Collection attempts are additionally capped at 12s
   (`COLLECT_ATTEMPT_TIMEOUT_MS` in `src/collect.ts`) so a request can never
   hang waiting on a re-collect — on failure/timeout it serves the
   last-known snapshot with an honest `"re-collect failed (...); serving
   last-known data"` note rather than clobbering good history with a bare
   failure row.

**The stale-status rule.** Independent of what the last collector run
reported, a provider whose collector hasn't actually *run* in over 3x its
poll floor (`POLL_FLOORS_MS` in `src/collect.ts`: Codex 60s, Anthropic 180s,
Warp 60s, Antigravity 60s) is presented as `"stale"` in `src/present.ts`, with an explanatory
note. This is keyed off **when the collector last ran** (`capturedAt`), not
the age of the underlying data (`dataAsOf`) — those two diverge for a tactic
like Warp's plist read, where `dataAsOf` tracks Warp's own last-usage
timestamp and can be legitimately old just because Warp hasn't been used
recently, even though the collector itself is running fine on every
poll/collect-on-query. Using `capturedAt` means the rule fires exactly when
it should (the poll loop stopped advancing) and doesn't false-positive on
normal inactivity. The CLI, dashboard, and MCP surfaces already render
`stale`/`unavailable` badges identically to `ok` — this rule is what makes
sure they actually get triggered by a wedge instead of a badge staying `ok`
next to a 22-hour-old timestamp, like it did on Jul 13.

## Web dashboard (Phase 5)

```bash
bun run serve                                    # dashboard at http://127.0.0.1:8787/
bun run serve --host <tailnet-ip-or-hostname>     # same flag as always, now also serves the dashboard there
```

Bun serves the dashboard directly from `public/` without a build step. The
page refreshes every 30 seconds. The pause button stops automatic page updates
while the service continues collecting readings.

- **Provider cards** show all enabled providers in one desktop row. When a
  provider reports both windows, the left half of its dial shows the 5-hour
  allowance remaining and the right half shows the weekly allowance remaining.
  Either window can block use. The card names the blocked window and the
  summary shows when it resets. A single reported window or a monthly request
  pool gets a full dial. Model limits appear below the dial.
- Each card shows the plan tier beside the product name. A specific provider
  tier takes precedence over the configured tier at the time of the reading.
  A generic subscription name is the last fallback. **Plan unknown** means
  none is available. Warp's request count alone does not identify a plan.
- **Countdown** and **Reset time** switch between time left and local reset
  times. Stale values are marked as last known. Missing readings have no dial.
- **Recent runs** combines up to 50 local entries per provider from
  `GET /runs`. Choose All, Anthropic, Codex, Antigravity, or Warp, then
  expand a row for details. For a run with several models, the row shows
  the model with the most tokens and the first known effort for that model.
  A gap longer than 30 minutes after the last active step ends starts a new
  run. Overlapping steps stay together. Warp reports whole conversations.
  Current 5-hour totals include listed runs ending in that window.
  `GET /runs?refresh=1` bypasses the 20-second response cache.
  - Codex reads `~/.codex/sessions` and `~/.codex/archived_sessions`.
    Saved names from `~/.codex/session_index.jsonl` label all runs in a
    thread. If a name is missing, the reader falls back to user text.
    Setting `CODEX_HOME` changes the root for both the index and logs.
    Anthropic reads `~/.claude/projects`, including subagent logs.
    Dollar amounts estimate API costs using local rate tables. Subscription
    quota consumption can differ.
  - Antigravity reads local conversation databases from IDE, CLI, and T3
    installations. It groups recorded token counts by message, with model
    and effort labels when available. Set `ANTIGRAVITY_DATA_DIRS` to a
    path-delimited list of data roots containing `conversations/` to override
    discovery.
  - Warp reads the macOS Warp Stable database for conversation totals and
    credits. Timestamps without an offset use local time. Set `WARP_DB_PATH` to an accessible Warp SQLite file to override
    the default. If access fails the Warp filter displays a notice.
  - Both SQLite readers open databases read-only. Antigravity and Warp return
    `apiEquivalentUsd: null`. Warp exposes `warpCredits` when known, and only
    `totalTokens` is meaningful for its token counts.

  Pricing is model-aware and date-aware where list pricing has a published
  cutoff (currently Claude Sonnet 5's introductory $2/$10 per MTok through
  2026-08-31, after which new runs use its standard $3/$15 rate). Pricing
  constants live together in `src/run-history.ts` for straightforward updates.
- **Estimate & recommend panel**: click a task-profile chip
  (`small_fix`/`feature`/`large_refactor`/`research`) to get a live
  `recommend_model`-equivalent call against `GET /recommend` — shows the
  picked provider/model, the one-line reason, the token-range estimate, and
  alternates. The selection refreshes when quota readings change or updates resume.
- **Sources & provider details** contains each provider’s data sources and
  account details. Expand Warp to record add-on credits via `POST /manual`.
  For Claude Web credits, expand Anthropic and then **Sources / Provenance**.
- **Purchase/manage links**: static outbound links per provider (Codex →
  ChatGPT subscription settings, Anthropic → claude.ai billing, Warp →
  `warp://settings/billing`). Links only — nothing here ever calls a
  purchase/consume endpoint. Verify these still resolve if a provider
  reshuffles their settings UI; they were not exhaustively checked against
  every account state.
- No status feed panel is present in the markup — see "Status feed (Phase 6,
  not built)" below for the designed-but-not-built shape, to be added fresh
  whenever Phase 6 gets picked up.
- No auth beyond network-level (tailnet), matching Plan B's default. Dark mode
  is the only mode (no light theme built).

## Status feed (Phase 6, not built)

Explicitly stretch scope; time-boxed out after Phases 4–5 to avoid blocking
their sign-off. Designed-but-not-built shape, for whoever picks this up:

- MCP tools `post_status(harness, task, message)` / `get_status_feed(limit?)`,
  mirrored as REST `POST /status-feed` / `GET /status-feed`, and a `quota
  status post` / `quota status feed` CLI form — following the same pattern as
  `get_usage`/`get_resets`.
- New SQLite table `status_feed (id, harness, task, message, posted_at)`,
  append-only like `snapshots`.
- Dashboard: no panel exists yet in `public/index.html` (an earlier
  placeholder panel was removed as dead weight in the 2026-07-17 UI revamp,
  since it wasn't built) — add a new panel with a newest-first list, each row
  showing a harness chip, the message, and a relative timestamp; poll
  `GET /status-feed` on the same 30s interval as `/usage`.
- Purpose (from the plan doc): the dashboard doubles as cross-harness mission
  control — agents in Codex/Claude Code/T3C/Warp `post_status` a short
  progress string, so the feed becomes the "what's running where" view.

## MCP server (Phase 3, extended in Phase 4)

`src/mcp.ts` is a stdio MCP server exposing:

- `get_usage` — same data as `quota json`, refreshed on call (best-effort,
  respecting poll floors).
- `get_resets` — natural 5h/weekly/pool reset times (including Antigravity
  `model:<name>` windows) plus Codex's banked reset credits
  (`available_count`, `total_earned_count`, each credit's status and expiry).
  Report-only, as above.
- `estimate_cost({ taskProfile? })` — v1.5 heuristic token-range estimate
  (see `src/estimation.ts` for the full calibration-provenance comment).
  Returns real structured data, no longer a stub.
- `recommend_model({ taskProfile? })` — combines that estimate with live
  `get_usage` headroom across enabled providers and returns a ranked
  provider+model suggestion with a one-line reason, alternates, and explicit
  warnings for any stale/unavailable provider (never silently dropped).
  Returns real structured data, no longer a stub. This is the tool the
  `plan-review-execute` skill's pre-flight gate was waiting on — once this
  shipped, the gate's `{ implemented: false }` fallback path stops
  triggering automatically (no changes needed on that skill's side).

### Registration

Registered in both harness configs with minimal, surgical edits (both use the
same invocation: `bun run /Users/luis/htdocs/quota-service/src/mcp.ts`).

**`~/.claude.json`** (top-level `mcpServers`, applies to Claude Code
everywhere — added the `quota-service` entry, left `figma-dev-mode-mcp-server`
untouched):

```diff
   "mcpServers": {
     "figma-dev-mode-mcp-server": {
       "type": "sse",
       "url": "http://127.0.0.1:3845/sse"
-    }
+    },
+    "quota-service": {
+      "command": "bun",
+      "args": ["run", "/Users/luis/htdocs/quota-service/src/mcp.ts"]
+    }
   },
```

**`~/.codex/config.toml`** (added a new `[mcp_servers.quota-service]` table
right after the existing `playwright` entry, nothing else touched):

```diff
 [mcp_servers.playwright]
 command = "npx"
 args = ["@playwright/mcp@latest"]

+[mcp_servers.quota-service]
+command = "bun"
+args = ["run", "/Users/luis/htdocs/quota-service/src/mcp.ts"]
+
 [mcp_servers.figma-console]
 command = "/Users/luis/.codex/bin/figma-console-mcp.sh"
 enabled = false
```

### How an agent in each harness queries it

- **Codex** (CLI or app): once you start a new Codex session, `quota-service`
  is available like any other MCP server — call the `get_usage` / `get_resets`
  tools directly.
- **Claude Code**: same, via the top-level `~/.claude.json` registration —
  available in any project's session, no per-project `.mcp.json` needed.
- **T3 Code**: T3C runs the real `codex`/`claude` binaries against these same
  home directories (`~/.codex`, `~/.claude.json`), so it **inherits both
  registrations automatically** — a T3C thread running either backend gets
  `quota-service` for free, no separate T3C-specific config.
- **Warp**: Warp isn't an MCP host for this service (it's a *tracked provider*,
  not a client here) — query quota data from Warp's own agent via the CLI
  (`bin/quota`) if you want it in a Warp session, since Warp doesn't consume
  this MCP server directly today.

### Verifying it yourself

Claude Code/Codex/T3C sessions can't be observed from outside, so the gate for
this phase was a scripted JSON-RPC test driving the MCP server directly over
stdio. Full transcript (abbreviated where responses are large) is in the
build report; the short version: `initialize` → `tools/list` (returns all 4
tools) → `tools/call get_usage` (returned real current Codex/Anthropic/Warp
data) → `tools/call get_resets` (returned real reset countdowns + the real
banked Codex reset credit) → both stubs called cleanly. If you want to
re-verify by hand from a shell:

```bash
cd /Users/luis/htdocs/quota-service
bun run src/mcp.ts
# then paste newline-delimited JSON-RPC requests to stdin, e.g.:
# {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"manual","version":"0"}}}
# {"jsonrpc":"2.0","method":"notifications/initialized"}
# {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_usage","arguments":{}}}
```

**Manual verification still needed from Luis:** confirm `get_usage` actually
surfaces inside a live Codex session, a live Claude Code session, and a T3
Code thread of each — this cannot be exercised from inside this build
session.

## Launchd (loaded and running as of Phase 4–6)

`launchd/com.luis.quota-service.plist` runs `bun run src/server.ts` at load
and keeps it alive, polling every 5 minutes on port 8787. **It is loaded** —
found running (uptime ~10.7h) at the start of this Phase 4–6 session, so it
was installed sometime after the Phase 1–3 handoff was written (that handoff
still says "not loaded"; this note supersedes it). It picked up the new
Phase 4/5 code automatically on restart during this session's testing (kill +
launchd's `KeepAlive` respawns it; no reinstall needed for code changes).
Reference, if it's ever uninstalled and needs reinstalling — the Anthropic
collector's first Keychain read from a new binary triggers a one-time
interactive "always allow" prompt, which launchd can't answer headless, so
install it only after a foreground run has confirmed that prompt was granted:

```bash
# 1. Run foreground first, confirm Anthropic isn't stuck on a keychain denial:
cd /Users/luis/htdocs/quota-service
bun run serve
# Ctrl-C once you've seen a clean /usage response for anthropic.

# 2. Install:
cp launchd/com.luis.quota-service.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.luis.quota-service.plist

# Check it's up (the response includes enabledProviders):
curl http://127.0.0.1:8787/status

# Stop / uninstall:
launchctl unload ~/Library/LaunchAgents/com.luis.quota-service.plist
rm ~/Library/LaunchAgents/com.luis.quota-service.plist
```

Logs land at `~/.quota-service/quota-service.{out,err}.log`.

## Known-unverified / left degraded

- **Codex 5h window can show "not currently tracked" right after a reset** —
  observed live, not a bug: the live endpoint only returns a window object
  once the window has activity. Documented above; self-heals on next Codex
  use.
- **Warp plist semantics** — Phase 0 flagged the requests-vs-credits
  accounting as unverified; this build didn't cross-check against
  `warp://settings/billing` (out of scope for a build session — genuinely
  needs Luis's eyes on the billing UI once). If it ever looks wrong, that's
  the first place to check.
- **MCP tool inheritance in T3 Code** is asserted from the plan's own
  architecture notes (T3C runs the real binaries against the real home dirs)
  but not observed directly in this session — see manual verification note
  above.
- Nothing was left in a stale/unavailable state due to being blocked when
  this section was written; current output depends on the enabled provider list.
- **Estimation calibration is v1.5, not full v2** — `src/estimation.ts`'s
  token ranges are percentiles of real per-session token totals from 297 Claude
  Code sessions (`~/.claude/projects/**/*.jsonl`, 60 days to 2026-12-24:
  p10=103,090 p25=126,291 p50=158,247 p75=217,621 p90=362,465 p95=574,527),
  but the task-profile *labels*
  (`small_fix`/`feature`/`large_refactor`/`research`) are still hand-assigned
  — the transcripts carry no ground-truth task-type field. Codex equivalents
  (`~/.codex/sessions/**/*.jsonl`) were not cross-referenced (different token-
  accounting shape; the Codex collector at `src/collectors/codex.ts` already
  knows how to tail these and would be the natural place to reuse that
  parsing). Full methodology and the real-v2 TODO are in a comment block at
  the top of `src/estimation.ts`.
- **Purchase/manage links on the dashboard are best-effort**, not
  exhaustively verified against every account state — see the "Web dashboard"
  section above.
- **Dashboard visual approval is still pending** — built to the "pretty is a
  requirement" bar using the `frontend-design` and `dataviz` skills, verified
  functionally (real data renders correctly, live-tested in a browser
  preview), but only Luis can sign off on "pretty."
