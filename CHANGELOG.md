# Changelog

Notable changes to quota-service are documented here. Release notes are prepared from the matching changelog entry and commit range.

## Unreleased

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
