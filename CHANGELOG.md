# Changelog

Notable changes per release, following semantic versioning.

## [1.1.3] - 2026-11-29

### Fixed

- `core/sideeffects.ts`: `composer` was absent from both the binary and the pair guard lists, so `composer update` / `composer install` / `composer require` could be re-served from a stale blob instead of re-executed. Any Composer ecosystem repo was affected.
- `core/sideeffects.ts`: absolute and dot-relative binary paths were not normalized before the guard lookup. `/usr/local/bin/php artisan test` or `/opt/homebrew/bin/bun install` bypassed detection while `php artisan test` was caught. The classifier now compares on the basename.
- `core/config.ts`: `neverElidePrefixes` had no `composer`, `vendor/bin` or `php artisan` entry.

### Changed

- `runtime/recall.ts`: stale blob verdicts are cached for five seconds and per-call stat memoization dedupes repeat candidates of the same file, removing the re-stat/re-drop sweep on every recall (240k stale drops against 32k served). Only stale verdicts are cached: a file that turned fresh keeps being skipped, so the freshness proof never serves stale content.

### Added

- `test/sideeffects.test.mjs`: regression cases for Composer coverage, basename normalization, and the `neverElidePrefixes` contract.
- Recall events carry `candidates`, `matched`, `narrowed` and `elapsedMs`; `metrics.json` payloads carry a schema version and `savedAt`.

See [FINDINGS-2026-11-19.md](./FINDINGS-2026-11-19.md) for the audit that surfaced these gaps, the deliberate
conservative choice on `composer audit`, and the one pre-existing gap left open (`vite`).

## [1.1.2] - 2026-10-14

### Changed

- Freshness proof strengthened: `read_file` blobs are re-verified by `mtime + size + ctime` at serve time. The kernel `ctime` cannot be set from userland, so a restored `mtime` no longer passes as fresh.
- Blobs ingested before 1.1.2 are re-verified against the file on first access (served as a delta when small), then upgraded with the full proof.

### Added

- `tools/freshness-replay.mjs` - replays the on-disk store through a given build and reports intact / modified / deleted file classes.
- `tools/freshness-audit.mjs` - audits a store snapshot: file-eligible blobs, filesystem state, agreement under the previous proof, divergent content.
- `STATS.md` - public measurement log: protocol, data snapshot, per-version before/after tables, reproduce commands.
- `adapters/antigravity/` - self-contained Antigravity plugin (manifest, agent skill, MCP server) sharing the same store and freshness proof.
