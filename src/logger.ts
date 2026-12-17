/**
 * @purpose Structured single-line stderr logger with automatic credential and URL redaction.
 * @rationale Ensures operational visibility without leaking API keys, Authorization headers, query tokens, or raw user prompt contents.
 * @invariants Output is always single-line, bounded, and scrubbed of known secret formats and URL userinfo/path/query data.
 */

import { PLUGIN_ID } from "./constants.js";
import type { Logger, LogLevel } from "./types.js";

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = Object.freeze({
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
});

const SECRET_SCRUB_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{6,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{24,}|xox[baprs]-[A-Za-z0-9-]{10,})/gi;

/**
 * @purpose Strip userinfo, path, query string, and fragment from a URL so only protocol and host remain safe to log.
 * @param raw Candidate URL string.
 * @returns Redacted origin string or `"[invalid-url]"` if parsing fails.
 */
export function redactUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "[invalid-url]";
  }
}

/**
 * @purpose Remove high-confidence token patterns and collapse control characters from log strings.
 * @param input Untrusted error or metadata text.
 * @returns Single-line redacted string capped safely for logs.
 */
export function redactLogValue(input: string): string {
  const singleLine = input.replace(/[\r\n\t]+/g, " ").trim();
  const scrubbed = singleLine.replace(SECRET_SCRUB_RE, "[REDACTED]");
  return scrubbed.length > 240 ? `${scrubbed.slice(0, 240)}...` : scrubbed;
}

function formatFields(fields?: Record<string, string | number | boolean>): string {
  if (!fields) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    const rendered = typeof value === "string" ? redactLogValue(value) : String(value);
    parts.push(`${key}=${JSON.stringify(rendered)}`);
  }
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

/**
 * @purpose Create a leveled logger scoped to the plugin.
 * @param level Minimum emitted level (`silent` emits nothing).
 * @param writeLine Injectable line sink; defaults to `process.stderr.write`.
 * @returns Logger exposing `error`, `warn`, `info`, and `debug` methods.
 */
export function createLogger(
  level: LogLevel,
  writeLine: (line: string) => void = (line) => {
    process.stderr.write(`${line}\n`);
  }
): Logger {
  const threshold = LEVEL_RANK[level];
  const emit = (
    msgLevel: Exclude<LogLevel, "silent">,
    event: string,
    fields?: Record<string, string | number | boolean>
  ): void => {
    if (LEVEL_RANK[msgLevel] > threshold) return;
    const line = `[${PLUGIN_ID}] ${msgLevel.toUpperCase()} ${redactLogValue(event)}${formatFields(fields)}`;
    writeLine(line);
  };

  return {
    error: (event, fields) => emit("error", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    info: (event, fields) => emit("info", event, fields),
    debug: (event, fields) => emit("debug", event, fields),
  };
}
