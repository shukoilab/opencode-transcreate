/**
 * @purpose Pure JSON parsing and schema validation rules for `opencode-transcreate.json`.
 * @rationale Separated from filesystem bootstrap/IO so validation logic stays side-effect-free, focused, and easy to evolve independently.
 * @invariants Zero filesystem I/O; prototype-pollution keys rejected; API keys never echoed in warnings or logs; bounds enforced from `constants.ts`.
 */

import {
  ALLOWED_LOG_LEVELS,
  ALLOWLISTED_CONFIG_KEYS,
  API_KEY_MAX_LEN,
  DEFAULT_CONFIG_TEMPLATE,
  FORBIDDEN_JSON_KEYS,
  HISTORY_SIZE_BOUNDS,
  LANG_MAX_LEN,
  LOOPBACK_HOSTS,
  LOOPBACK_IPV4_RE,
  MAX_AGENT_NAME_LEN,
  MAX_CHARS_BOUNDS,
  MAX_EXCLUDE_AGENTS,
  MAX_OUTPUT_RATIO_BOUNDS,
  MAX_SESSIONS_BOUNDS,
  MAX_SKIP_PREFIX_LEN,
  MAX_SKIP_PREFIXES,
  MAX_TOKENS_BOUNDS,
  MODEL_MAX_LEN,
  SESSION_TTL_DAYS_BOUNDS,
  TEMPERATURE_BOUNDS,
  TIMEOUT_MS_BOUNDS,
} from "./constants.js";
import { redactUrl } from "./logger.js";
import type { LogLevel, TranscreateConfig } from "./types.js";

/**
 * @purpose Return a mutable-free copy of the default configuration template.
 */
export function cloneDefaultConfig(): TranscreateConfig {
  return {
    ...DEFAULT_CONFIG_TEMPLATE,
    skipPrefixes: [...DEFAULT_CONFIG_TEMPLATE.skipPrefixes],
    excludeAgents: [...DEFAULT_CONFIG_TEMPLATE.excludeAgents],
  };
}

function clampInt(
  raw: unknown,
  fallback: number,
  bounds: { readonly min: number; readonly max: number },
  field: string,
  warnings: string[]
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    warnings.push(`Invalid number for "${field}"; using default ${fallback}`);
    return fallback;
  }
  const truncated = Math.trunc(raw);
  if (truncated < bounds.min) {
    warnings.push(`"${field}" clamped up from ${truncated} to minimum ${bounds.min}`);
    return bounds.min;
  }
  if (truncated > bounds.max) {
    warnings.push(`"${field}" clamped down from ${truncated} to maximum ${bounds.max}`);
    return bounds.max;
  }
  return truncated;
}

function clampFloat(
  raw: unknown,
  fallback: number,
  bounds: { readonly min: number; readonly max: number },
  field: string,
  warnings: string[]
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    warnings.push(`Invalid number for "${field}"; using default ${fallback}`);
    return fallback;
  }
  if (raw < bounds.min) {
    warnings.push(`"${field}" clamped up from ${raw} to minimum ${bounds.min}`);
    return bounds.min;
  }
  if (raw > bounds.max) {
    warnings.push(`"${field}" clamped down from ${raw} to maximum ${bounds.max}`);
    return bounds.max;
  }
  return raw;
}

function readStrictBoolean(
  raw: unknown,
  fallback: boolean,
  field: string,
  warnings: string[]
): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw === "boolean") return raw;
  warnings.push(`Invalid boolean for "${field}"; using default ${String(fallback)}`);
  return fallback;
}

function hasControlOrAngleChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x3c || code === 0x3e) {
      return true;
    }
  }
  return false;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function readLanguage(
  raw: unknown,
  fallback: string,
  field: string,
  warnings: string[]
): { readonly value: string; readonly valid: boolean } {
  if (raw === undefined) return { value: fallback, valid: true };
  if (typeof raw !== "string") {
    warnings.push(`Invalid string for "${field}"`);
    return { value: fallback, valid: false };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > LANG_MAX_LEN || hasControlOrAngleChars(trimmed)) {
    warnings.push(`"${field}" must be 1..${LANG_MAX_LEN} chars with no control or angle chars`);
    return { value: fallback, valid: false };
  }
  return { value: trimmed, valid: true };
}

function readStringArray(
  raw: unknown,
  fallback: readonly string[],
  field: string,
  maxItems: number,
  maxItemLen: number,
  warnings: string[]
): readonly string[] {
  if (raw === undefined) return [...fallback];
  if (!Array.isArray(raw)) {
    warnings.push(`Invalid array for "${field}"; using default`);
    return [...fallback];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      warnings.push(`Ignoring non-string item in "${field}"`);
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxItemLen) {
      warnings.push(`Ignoring invalid item length in "${field}"`);
      continue;
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) {
      if (raw.length > maxItems) {
        warnings.push(`"${field}" truncated to ${maxItems} items`);
      }
      break;
    }
  }
  return out;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(lower) || LOOPBACK_IPV4_RE.test(lower);
}

/**
 * @purpose Validate the configured OpenAI-compatible chat completions URL against protocol and safety invariants.
 * @param raw Raw endpoint string.
 * @param allowInsecureHttp Whether plain `http://` is permitted for non-loopback hosts.
 * @returns Validation outcome containing normalized URL or error message (never echoing embedded credentials).
 */
export function validateEndpoint(
  raw: string,
  allowInsecureHttp: boolean
):
  | { readonly ok: true; readonly url: string; readonly warning: string | null }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '"endpoint" is required when enabled is true' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '"endpoint" is not a valid URL' };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      ok: false,
      error: `"endpoint" must use https:// or http:// (found ${parsed.protocol})`,
    };
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowInsecureHttp) {
    return {
      ok: false,
      error: `Plain http:// endpoint (${redactUrl(trimmed)}) requires allowInsecureHttp: true for non-loopback hosts`,
    };
  }
  const warning =
    parsed.username || parsed.password
      ? `"endpoint" (${redactUrl(trimmed)}) contains embedded credentials; prefer apiKeyEnv instead`
      : null;
  return { ok: true, url: trimmed, warning };
}

/**
 * @purpose Parse JSON safely while stripping optional UTF-8 BOM and rejecting prototype-pollution keys.
 * @param rawText UTF-8 file contents.
 * @returns Plain record with only safe own keys copied, or error message.
 */
export function parseSafeJsonObject(rawText: string):
  | {
      readonly ok: true;
      readonly data: Record<string, unknown>;
      readonly unknownKeys: readonly string[];
    }
  | { readonly ok: false; readonly error: string } {
  const cleaned = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned, (key, value: unknown) => {
      if (FORBIDDEN_JSON_KEYS.has(key)) {
        throw new Error(`Forbidden JSON key "${key}"`);
      }
      return value;
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "Config root must be a JSON object" };
  }

  const data: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const unknownKeys: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (!ALLOWLISTED_CONFIG_KEYS.has(key)) {
      unknownKeys.push(key);
      continue;
    }
    data[key] = value;
  }
  return { ok: true, data, unknownKeys };
}

/**
 * @purpose Validate a raw config JSON text into a strict `TranscreateConfig` plus active/inactive status.
 * @param rawText Raw JSON content from `opencode-transcreate.json`.
 * @returns Validated config, whether transcreation or contract-only mode may activate, and non-secret warnings.
 */
export function validateConfigText(rawText: string): {
  readonly config: TranscreateConfig;
  readonly active: boolean;
  readonly warnings: readonly string[];
} {
  const warnings: string[] = [];
  const parsed = parseSafeJsonObject(rawText);
  if (!parsed.ok) {
    warnings.push(`Malformed config: ${parsed.error}`);
    return { config: cloneDefaultConfig(), active: false, warnings };
  }
  if (parsed.unknownKeys.length > 0) {
    warnings.push(`Ignoring unknown config keys: ${parsed.unknownKeys.join(", ")}`);
  }

  const d = parsed.data;
  const enabled = readStrictBoolean(
    d.enabled,
    DEFAULT_CONFIG_TEMPLATE.enabled,
    "enabled",
    warnings
  );
  const dryRun = readStrictBoolean(d.dryRun, DEFAULT_CONFIG_TEMPLATE.dryRun, "dryRun", warnings);
  const allowInsecureHttp = readStrictBoolean(
    d.allowInsecureHttp,
    DEFAULT_CONFIG_TEMPLATE.allowInsecureHttp,
    "allowInsecureHttp",
    warnings
  );
  const defaultLangRes = readLanguage(
    d.defaultLang,
    DEFAULT_CONFIG_TEMPLATE.defaultLang,
    "defaultLang",
    warnings
  );
  const targetLangRes = readLanguage(
    d.targetLang,
    DEFAULT_CONFIG_TEMPLATE.targetLang,
    "targetLang",
    warnings
  );

  let model: string = DEFAULT_CONFIG_TEMPLATE.model;
  let modelValid = true;
  if (d.model !== undefined) {
    if (typeof d.model !== "string") {
      warnings.push('Invalid string for "model"');
      modelValid = false;
    } else {
      const trimmedModel = d.model.trim();
      if (trimmedModel.length > MODEL_MAX_LEN) {
        warnings.push(`"model" exceeds ${MODEL_MAX_LEN} chars`);
        modelValid = false;
      } else {
        model = trimmedModel;
      }
    }
  }

  let apiKeyEnv: string = DEFAULT_CONFIG_TEMPLATE.apiKeyEnv;
  let apiKeyEnvValid = true;
  if (d.apiKeyEnv !== undefined) {
    if (typeof d.apiKeyEnv !== "string") {
      warnings.push('Invalid string for "apiKeyEnv"');
      apiKeyEnvValid = false;
    } else {
      const trimmedKey = d.apiKeyEnv.trim();
      if (trimmedKey.length > API_KEY_MAX_LEN || hasControlChars(trimmedKey)) {
        warnings.push(`"apiKeyEnv" must be 0..${API_KEY_MAX_LEN} chars with no control chars`);
        apiKeyEnvValid = false;
      } else {
        apiKeyEnv = trimmedKey;
      }
    }
  }

  let logLevel: LogLevel = DEFAULT_CONFIG_TEMPLATE.logLevel;
  if (d.logLevel !== undefined) {
    if (
      typeof d.logLevel === "string" &&
      (ALLOWED_LOG_LEVELS as readonly string[]).includes(d.logLevel)
    ) {
      logLevel = d.logLevel as LogLevel;
    } else {
      warnings.push(`Invalid "logLevel"; using default "${DEFAULT_CONFIG_TEMPLATE.logLevel}"`);
    }
  }

  const sameLanguage = defaultLangRes.value.toLowerCase() === targetLangRes.value.toLowerCase();
  const rawEndpoint =
    d.endpoint === undefined ? "" : typeof d.endpoint === "string" ? d.endpoint : null;
  let endpoint = "";
  let endpointValid = true;
  if (rawEndpoint === null) {
    warnings.push('Invalid string for "endpoint"');
    endpointValid = false;
  } else if (enabled && !sameLanguage) {
    const check = validateEndpoint(rawEndpoint, allowInsecureHttp);
    if (!check.ok) {
      warnings.push(check.error);
      endpointValid = false;
    } else {
      endpoint = check.url;
      if (check.warning) warnings.push(check.warning);
    }
  } else if (rawEndpoint.trim()) {
    endpoint = rawEndpoint.trim();
  }

  if (enabled && !sameLanguage && !model) {
    warnings.push('"model" is required when enabled is true');
    modelValid = false;
  }

  const config: TranscreateConfig = {
    enabled,
    dryRun,
    defaultLang: defaultLangRes.value,
    targetLang: targetLangRes.value,
    endpoint,
    model,
    apiKeyEnv,
    historySize: clampInt(
      d.historySize,
      DEFAULT_CONFIG_TEMPLATE.historySize,
      HISTORY_SIZE_BOUNDS,
      "historySize",
      warnings
    ),
    timeoutMs: clampInt(
      d.timeoutMs,
      DEFAULT_CONFIG_TEMPLATE.timeoutMs,
      TIMEOUT_MS_BOUNDS,
      "timeoutMs",
      warnings
    ),
    maxChars: clampInt(
      d.maxChars,
      DEFAULT_CONFIG_TEMPLATE.maxChars,
      MAX_CHARS_BOUNDS,
      "maxChars",
      warnings
    ),
    maxOutputRatio: clampFloat(
      d.maxOutputRatio,
      DEFAULT_CONFIG_TEMPLATE.maxOutputRatio,
      MAX_OUTPUT_RATIO_BOUNDS,
      "maxOutputRatio",
      warnings
    ),
    temperature: clampFloat(
      d.temperature,
      DEFAULT_CONFIG_TEMPLATE.temperature,
      TEMPERATURE_BOUNDS,
      "temperature",
      warnings
    ),
    maxTokens: clampInt(
      d.maxTokens,
      DEFAULT_CONFIG_TEMPLATE.maxTokens,
      MAX_TOKENS_BOUNDS,
      "maxTokens",
      warnings
    ),
    skipPrefixes: readStringArray(
      d.skipPrefixes,
      DEFAULT_CONFIG_TEMPLATE.skipPrefixes,
      "skipPrefixes",
      MAX_SKIP_PREFIXES,
      MAX_SKIP_PREFIX_LEN,
      warnings
    ),
    injectLanguageContract: readStrictBoolean(
      d.injectLanguageContract,
      DEFAULT_CONFIG_TEMPLATE.injectLanguageContract,
      "injectLanguageContract",
      warnings
    ),
    excludeAgents: readStringArray(
      d.excludeAgents,
      DEFAULT_CONFIG_TEMPLATE.excludeAgents,
      "excludeAgents",
      MAX_EXCLUDE_AGENTS,
      MAX_AGENT_NAME_LEN,
      warnings
    ),
    redactSecrets: readStrictBoolean(
      d.redactSecrets,
      DEFAULT_CONFIG_TEMPLATE.redactSecrets,
      "redactSecrets",
      warnings
    ),
    allowInsecureHttp,
    maxSessions: clampInt(
      d.maxSessions,
      DEFAULT_CONFIG_TEMPLATE.maxSessions,
      MAX_SESSIONS_BOUNDS,
      "maxSessions",
      warnings
    ),
    sessionTtlDays: clampInt(
      d.sessionTtlDays,
      DEFAULT_CONFIG_TEMPLATE.sessionTtlDays,
      SESSION_TTL_DAYS_BOUNDS,
      "sessionTtlDays",
      warnings
    ),
    logLevel,
  };

  const active =
    enabled &&
    defaultLangRes.valid &&
    targetLangRes.valid &&
    endpointValid &&
    modelValid &&
    apiKeyEnvValid;

  return { config, active, warnings };
}
