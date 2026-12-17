# Security Policy

## Data Flow Disclosure

When `enabled` is set to `true` in `opencode-transcreate.json`, every eligible interactive root user prompt (along with up to `historySize` previous raw user prompts from the same session) is transmitted over HTTP(S) to the `endpoint` configured by the user.

- Use only endpoints you trust and control or have reviewed for privacy compliance.
- HTTPS is enforced for non-loopback hosts by default (`allowInsecureHttp: false`).
- HTTP redirects are rejected (`redirect: "error"`) to prevent credential or prompt forwarding to unintended origins.
- The API key is stored directly in `opencode-transcreate.json` under `apiKeyEnv`; keep this file private (created with mode `0o600`) and never commit a real key.
- When `redactSecrets` is `true` (default), high-confidence credential patterns outside code blocks are masked with collision-proof placeholders before outbound transmission and restored locally.
- Logs never emit API keys, `Authorization` headers, URL credentials/query tokens, or raw prompt contents.
- Config templates and per-session history files are created with mode `0o600` (state directory `0o700`), and symlinks are rejected via `lstat`.

## Supported Versions

| Version | Supported |
| :------ | :-------- |
| `1.x`   | Yes       |

## Reporting a Vulnerability

Please report security issues privately via email to `shukoilab@proton.me` rather than opening a public issue. Include reproduction steps, affected version, and environment details. Do not include real API keys or private prompts in reports.
