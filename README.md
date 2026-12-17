# opencode-transcreate

OpenCode v2 plugin for **one-way prompt transcreation** grounded in the last `historySize` (`>= 5`) raw user-only messages, paired with a **dual-language contract** that keeps reasoning, tool calls, code, comments, tests, docs, specs, commits, and subagent messages in `targetLang` while keeping interactive root replies in `defaultLang`.

## Features

- **Zero runtime dependencies** — pure compiled ESM (`node >= 22.0.0`), standard Web `fetch` & `AbortSignal`, zero `Bun.*` globals, zero child processes.
- **Lazy atomic config bootstrap** — creates `opencode-transcreate.json` (`enabled: false`, mode `0o600`) safely on first plugin load across concurrent OpenCode daemons (no `postinstall` script).
- **Raw user-only rolling context** — stores raw `defaultLang` user prompts externally in per-session SHA-256 JSON files (`<stateDir>/sessions/<hash>.json`) with atomic write+`fsync`+`rename`, `mtimeMs` reload-merge, bounded LRU caching, TTL/`maxSessions`/orphan-`.tmp` pruning, and `session.deleted` cleanup.
- **Linear-time `O(n)` masking** — protects fenced code blocks (` ``` ` / `~~~`), exact-run inline code spans, and optional secret patterns with collision-proof nonce placeholders and single-pass exact-multiplicity restoration.
- **Dual-layer subagent & agent protection** — skips transcreation for child sessions (`parentID`), `mode === "subagent"`, and `excludeAgents` (default: `["commiter"]`), switching them to the `targetLang`-only contract.
- **Fail-open resilience** — single attempt, hard timeout, `redirect: "error"`, `256 KiB` response cap, closed-only leading `<think>` stripping, `finish_reason: "length"` rejection, and `maxOutputRatio` anomaly guard.
- **Zero-token `/tc-status` command** — reports active status, paths, and redacted endpoint origin without spending model tokens.

## Installation

Add the plugin to OpenCode v2 (`opencode.json`):

```json
{
  "plugins": ["opencode-transcreate"]
}
```

Or install via the OpenCode CLI:

```bash
opencode plugin add opencode-transcreate
```

To generate the config file before starting OpenCode:

```bash
npx opencode-transcreate init
# Optional project-local override:
npx opencode-transcreate init --local
```

## Configuration (`opencode-transcreate.json`)

Resolution order (first match wins):

1. `OPENCODE_TRANSCREATE_CONFIG` (must be an absolute path)
2. `<projectRoot>/opencode-transcreate.json` (optional project override)
3. Global config path:
   - Linux: `$XDG_CONFIG_HOME/opencode/opencode-transcreate.json` (fallback: `~/.config/opencode/...`)
   - macOS: `~/Library/Application Support/opencode/opencode-transcreate.json`
   - Windows: `%APPDATA%\opencode\opencode-transcreate.json`

Default template created on first load (`enabled: false`):

```json
{
  "enabled": false,
  "dryRun": false,
  "defaultLang": "Indonesian",
  "targetLang": "English",
  "endpoint": "",
  "model": "",
  "apiKeyEnv": "",
  "historySize": 5,
  "timeoutMs": 5000,
  "maxChars": 12000,
  "maxOutputRatio": 4,
  "temperature": 0.1,
  "maxTokens": 2048,
  "skipPrefixes": ["/"],
  "injectLanguageContract": true,
  "excludeAgents": ["commiter"],
  "redactSecrets": true,
  "allowInsecureHttp": false,
  "maxSessions": 200,
  "sessionTtlDays": 30,
  "logLevel": "warn"
}
```

### API Key

Set `"apiKeyEnv"` in `opencode-transcreate.json` directly to the API key value. The plugin sends that value as `Authorization: Bearer <value>`; leave it empty when your endpoint needs no authentication. Despite the field name, the value is read directly from the config JSON and is not looked up in the process environment.

The config file is created with mode `0o600`; keep it out of version control when it contains a real key, and restart OpenCode after editing it.

## Privacy & Security

When `enabled` is `true`, eligible interactive root user prompts (and up to `historySize` prior raw user prompts from the same session) are sent to your configured `endpoint`.

- Non-loopback endpoints must use `https://` unless `allowInsecureHttp` is explicitly set to `true`.
- Loopback hosts (`localhost`, `127.0.0.1`, `::1`) may use `http://`.
- HTTP redirects are refused (`redirect: "error"`).
- Config and session files are restricted to mode `0o600` (state directory `0o700`), and symlinks are rejected via `lstat`.
- Logs and `/tc-status` never include raw prompts, API keys, `Authorization` headers, or URL credentials/queries.

## Development

```bash
npm run ci
```

## Release

Pushing conventional commits to `master` runs CI and then `semantic-release`: it bumps the version, updates `CHANGELOG.md` and `package-lock.json`, creates the Git tag and GitHub Release, and publishes to npm. The repository requires an `NPM_TOKEN` Actions secret (automation token with publish access).

## License

MIT
