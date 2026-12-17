# 1.0.0 (2026-12-17)


### Bug Fixes

* read API key directly from config JSON ([00d0a77](https://github.com/shukoilab/opencode-transcreate/commit/00d0a7744d86e80f308c2c479ad373933025b4fa))


### Features

* add OpenCode v2 prompt transcreate plugin ([cc06876](https://github.com/shukoilab/opencode-transcreate/commit/cc06876b972ce5b660da31db1d37e95daaa7bd5e))

# 1.0.0 (2026-12-17)

### Features

* Initial OpenCode v2 plugin (`opencode-transcreate`) with zero runtime dependencies and pure ESM compiled output (`dist/`).
* Lazy atomic `O_CREAT | O_EXCL` (`0o600`) bootstrap and strict validation of `opencode-transcreate.json`.
* One-way prompt transcreation grounded in the last `historySize` (`>= 5`) raw user-only messages per session.
* Dual-layer subagent and excluded-agent protection plus deterministic root and target-only Language Contract injection across `context` and `compaction` hooks.
* Linear-time `O(n)` code-fence, inline-code, and secret masking with collision-proof nonce placeholders and single-pass exact-multiplicity restoration.
* Multi-daemon safe per-session hashed JSON store with atomic temp+`fsync`+`rename`, `mtimeMs` reload-merge, bounded LRU caching, TTL/`maxSessions`/orphan-`.tmp` pruning, and `session.deleted` cleanup.
* Lightweight `opencode-transcreate init` CLI and zero-token `/tc-status` command.
