# Changelog

All notable changes to `opencode-transcreate` will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-17

### Added

- Initial OpenCode v2 plugin (`opencode-transcreate`) with zero runtime dependencies and pure ESM compiled output (`dist/`).
- Lazy atomic `O_CREAT | O_EXCL` (`0o600`) bootstrap and strict validation of `opencode-transcreate.json`.
- One-way prompt transcreation grounded in the last `historySize` (`>= 5`) raw user-only messages per session.
- Dual-layer subagent and excluded-agent protection plus deterministic root and target-only Language Contract injection across `context` and `compaction` hooks.
- Linear-time `O(n)` code-fence, inline-code, and secret masking with collision-proof nonce placeholders and single-pass exact-multiplicity restoration.
- Multi-daemon safe per-session hashed JSON store with atomic temp+`fsync`+`rename`, `mtimeMs` reload-merge, bounded LRU caching, TTL/`maxSessions`/orphan-`.tmp` pruning, and `session.deleted` cleanup.
- Lightweight `opencode-transcreate init` CLI and zero-token `/tc-status` command.
