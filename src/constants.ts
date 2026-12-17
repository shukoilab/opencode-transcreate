/**
 * @purpose Single source of truth for plugin defaults, validation bounds, byte caps, and internal markers.
 * @rationale Centralizes every tunable constant and safety cap so no module embeds magic numbers or drifts from PRD limits.
 * @invariants All exported objects and arrays are frozen; bounds satisfy min <= default <= max.
 */

export const PLUGIN_ID = "opencode-transcreate";
export const CONFIG_FILENAME = "opencode-transcreate.json";
export const STATE_SUBDIR = "transcreate";
export const SESSIONS_SUBDIR = "sessions";
export const OPENCODE_DIRNAME = "opencode";

export const CONFIG_FILE_ENV = "OPENCODE_TRANSCREATE_CONFIG";
export const STATE_DIR_ENV = "OPENCODE_TRANSCREATE_STATE_DIR";

export const MAX_CONFIG_BYTES = 65_536;
export const MAX_SESSION_FILE_BYTES = 524_288;
export const MAX_RESPONSE_BYTES = 262_144;

export const TEMP_FILE_TTL_MS = 3_600_000;
export const MS_PER_DAY = 86_400_000;

export const AGENT_MODE_CACHE_MAX = 128;
export const AGENT_MODE_CACHE_TTL_MS = 600_000;
export const HOST_CALL_TIMEOUT_MS = 2_000;
export const MIN_ANOMALY_OUTPUT_CHARS = 200;

export const FILE_MODE_PRIVATE = 0o600;
export const DIR_MODE_PRIVATE = 0o700;

export const PLACEHOLDER_PREFIX = "__OCTC_";
export const PLACEHOLDER_SUFFIX = "__";
export const NONCE_BYTES = 4;

export const CONTRACT_MARKER = "[opencode-transcreate:language-contract]";
export const SESSION_DELETED_EVENT = "session.deleted";
export const STATUS_COMMAND_NAME = "tc-status";

export const HISTORY_SIZE_BOUNDS = Object.freeze({ min: 5, max: 20 });
export const TIMEOUT_MS_BOUNDS = Object.freeze({ min: 1_000, max: 30_000 });
export const MAX_CHARS_BOUNDS = Object.freeze({ min: 500, max: 100_000 });
export const MAX_OUTPUT_RATIO_BOUNDS = Object.freeze({ min: 1.5, max: 10 });
export const TEMPERATURE_BOUNDS = Object.freeze({ min: 0, max: 1 });
export const MAX_TOKENS_BOUNDS = Object.freeze({ min: 128, max: 16_384 });
export const MAX_SESSIONS_BOUNDS = Object.freeze({ min: 10, max: 5_000 });
export const SESSION_TTL_DAYS_BOUNDS = Object.freeze({ min: 1, max: 365 });

export const LANG_MAX_LEN = 64;
export const MODEL_MAX_LEN = 128;
export const MAX_SKIP_PREFIXES = 16;
export const MAX_SKIP_PREFIX_LEN = 16;
export const MAX_EXCLUDE_AGENTS = 64;
export const MAX_AGENT_NAME_LEN = 64;

export const ALLOWED_LOG_LEVELS = Object.freeze([
  "silent",
  "error",
  "warn",
  "info",
  "debug",
] as const);

export const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;
export const SESSION_FILE_RE = /^[0-9a-f]{64}\.json$/;
export const LOOPBACK_IPV4_RE = /^127(?:\.\d{1,3}){3}$/;
export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export const DEFAULT_CONFIG_TEMPLATE = Object.freeze({
  enabled: false,
  dryRun: false,
  defaultLang: "Indonesian",
  targetLang: "English",
  endpoint: "",
  model: "",
  apiKeyEnv: "TRANSCREATE_API_KEY",
  historySize: 5,
  timeoutMs: 5_000,
  maxChars: 12_000,
  maxOutputRatio: 4,
  temperature: 0.1,
  maxTokens: 2_048,
  skipPrefixes: Object.freeze(["/"]),
  injectLanguageContract: true,
  excludeAgents: Object.freeze(["commiter"]),
  redactSecrets: true,
  allowInsecureHttp: false,
  maxSessions: 200,
  sessionTtlDays: 30,
  logLevel: "warn" as const,
});

export const ALLOWLISTED_CONFIG_KEYS = new Set(Object.keys(DEFAULT_CONFIG_TEMPLATE));
