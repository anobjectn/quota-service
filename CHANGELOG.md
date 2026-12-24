# Changelog

Notable changes to quota-service are documented here. Release notes are prepared from the matching changelog entry and commit range.

## Unreleased

## [1.9.0] - 2026-12-24

### Added

- `GET /history?include=modelWindows` returns the per-model windows of every provider and the models each one limits.
- Added `scripts/compact-history.ts`, which reports repeated rows stored by earlier versions and removes them, after a backup, with `--apply`.
- Added `QUOTA_ALLOWED_HOSTS` and `QUOTA_OFFLINE_PRICING`.

### Changed

- Run costs now use the LiteLLM public price table, downloaded at most once a day, with bundled prices as a fallback. A model without a price has a `null` cost.
- `/usage` and `/resets` answer within about 1.5 seconds. A slow provider finishes in the background.
- An unchanged reading extends the newest stored row instead of adding another one, and `/history` returns repeats as one observation.
- `/history` and `/runs` are faster: history uses an index, and transcripts are read again only when they change.
- Task estimates use 60 days of recent sessions. All ranges are higher than before.
- Antigravity plans show the provider's own plan name.

### Fixed

- Run costs no longer use wrong prices for newer models.
- Repeated Codex token counts are no longer added twice, and Codex subagent runs are labeled.
- Anthropic percentages use the precise value instead of the rounded-up one.
- Antigravity keeps its last reported plan, marked with the time of that report, when a reading has none.
- The Warp run-history notice now says when macOS blocked access.

### Security

- Requests addressed to an unknown host name are rejected, and other web pages can no longer change stored data through `/manual`, `/markers`, or `/anthropic-web-import`.

## [1.8.0] - 2026-12-12

### Added

- Added local recent-run history for Antigravity and Warp, extending existing Codex and Claude Code run history.
- Completed an overall dashboard UI refresh with split quota dials, clearer reset windows, plan tiers, task recommendations, and provider-specific recent-run filters.
- Added local run details with titles, model and effort, token totals, and available provider costs or credits.
- Added plan-tier labels to quota cards.

### Changed

- Recommendations now follow task-specific model preferences and current quota headroom. GPT-5.x models are excluded.
- Added optional `ANTIGRAVITY_DATA_DIRS` and `WARP_DB_PATH` settings for local run-history sources.
- `/usage` now includes plan metadata. `/runs` includes Antigravity and Warp providers and may return `null` for costs when pricing is unavailable.

### Fixed

- Quota updates no longer wait for recent-run history requests, and selected recommendations refresh with quota readings.
- Expired and model-specific quota windows are handled correctly during recommendations.
- Overlapping activity remains grouped as one run, and saved Codex titles do not change run boundaries.
- Pause, resume, stale readings, and dashboard detail updates preserve current user-visible state.
