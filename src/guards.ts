/**
 * @purpose Fast-path skip checks, excluded-agent matching, and dual-layer subagent detection with bounded TTL+LRU caching.
 * @rationale Prevents translating slash commands, oversized pastes, automations, subagent prompts, and artifact-only agents (`commiter`) without risking unbounded caches or hung host calls.
 * @invariants `AgentModeResolver` never exceeds `AGENT_MODE_CACHE_MAX` entries and never caches transient errors permanently.
 */

import {
  AGENT_MODE_CACHE_MAX,
  AGENT_MODE_CACHE_TTL_MS,
  HOST_CALL_TIMEOUT_MS,
} from "./constants.js";
import { withTimeout } from "./locks.js";
import type {
  HostAgentRecord,
  HostContext,
  HostSessionRecord,
  TranscreateConfig,
} from "./types.js";

/**
 * @purpose Check whether two configured language labels refer to the same language (case-insensitive).
 */
export function isSameLanguage(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * @purpose Determine in O(1) whether a prompt bypasses transcreation and history recording.
 * @param rawText Incoming prompt text.
 * @param metadata Optional prompt metadata payload from OpenCode.
 * @param config Validated plugin configuration.
 * @returns Skip reason string when skipped, or `null` when eligible for pipeline processing.
 */
export function getFastSkipReason(
  rawText: unknown,
  metadata: Readonly<Record<string, unknown>> | undefined,
  config: TranscreateConfig
): string | null {
  if (isSameLanguage(config.defaultLang, config.targetLang)) return "same_language";
  if (typeof rawText !== "string") return "non_string_prompt";

  const trimmed = rawText.trim();
  if (!trimmed) return "empty_prompt";
  if (rawText.length > config.maxChars) return "exceeds_max_chars";

  for (const prefix of config.skipPrefixes) {
    if (trimmed.startsWith(prefix)) return "skip_prefix";
  }

  if (metadata) {
    if (metadata.automation !== undefined) return "automation_metadata";
    if (metadata.skipTranscreate === true) return "explicit_skip_metadata";
  }

  return null;
}

/**
 * @purpose Check whether `agentID` belongs to the configured `excludeAgents` list (case-insensitive).
 */
export function isExcludedAgent(agentID: string | undefined, config: TranscreateConfig): boolean {
  if (!agentID) return false;
  const normalized = agentID.trim().toLowerCase();
  return config.excludeAgents.some((excluded) => excluded.toLowerCase() === normalized);
}

/**
 * @purpose Unwrap host session record fields across flat and `{ data }` envelope shapes.
 * @param ctx Host plugin context.
 * @param sessionID Session identifier.
 * @returns Child flag (`parentID != null`) and optional agent ID; fails soft to `{ isChild: false }`.
 */
export async function inspectHostSession(
  ctx: HostContext,
  sessionID: string,
  signal?: AbortSignal
): Promise<{ readonly isChild: boolean; readonly agent: string | undefined }> {
  if (!ctx.session.get || signal?.aborted) {
    return { isChild: false, agent: undefined };
  }
  try {
    const raw = (await withTimeout(
      ctx.session.get({ sessionID }),
      HOST_CALL_TIMEOUT_MS,
      "session.get",
      signal
    )) as HostSessionRecord | null | undefined;
    if (typeof raw !== "object" || raw === null) {
      return { isChild: false, agent: undefined };
    }
    const parentID = raw.parentID !== undefined ? raw.parentID : raw.data?.parentID;
    const agent = typeof raw.agent === "string" ? raw.agent : raw.data?.agent;
    return {
      isChild: typeof parentID === "string" && parentID.length > 0,
      agent: typeof agent === "string" && agent.length > 0 ? agent : undefined,
    };
  } catch {
    return { isChild: false, agent: undefined };
  }
}

interface AgentCacheItem {
  readonly isSubagent: boolean;
  readonly expiresAt: number;
}

/**
 * @purpose Bounded TTL + LRU cache over `ctx.agent.get` for secondary subagent detection (`mode === "subagent"`).
 */
export class AgentModeResolver {
  private readonly cache = new Map<string, AgentCacheItem>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /**
   * @purpose Resolve whether `agentID` is declared as a subagent.
   * @param ctx Host plugin context.
   * @param agentID Agent identifier.
   * @param directory Active location directory.
   * @returns True when `mode === "subagent"`, false otherwise (never caches errors).
   */
  async isSubagent(
    ctx: HostContext,
    agentID: string | undefined,
    directory: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (!agentID || !ctx.agent?.get || !directory || signal?.aborted) {
      return false;
    }

    const nowMs = this.now();
    const cached = this.cache.get(agentID);
    if (cached && cached.expiresAt > nowMs) {
      this.cache.delete(agentID);
      this.cache.set(agentID, cached);
      return cached.isSubagent;
    }
    if (cached) {
      this.cache.delete(agentID);
    }

    try {
      const raw = (await withTimeout(
        ctx.agent.get({ agentID, location: { directory } }),
        HOST_CALL_TIMEOUT_MS,
        "agent.get",
        signal
      )) as HostAgentRecord | null | undefined;
      if (typeof raw !== "object" || raw === null) {
        return false;
      }
      const mode = raw.mode !== undefined ? raw.mode : raw.data?.mode;
      const isSubagent = mode === "subagent";

      this.cache.delete(agentID);
      this.cache.set(agentID, { isSubagent, expiresAt: nowMs + AGENT_MODE_CACHE_TTL_MS });
      while (this.cache.size > AGENT_MODE_CACHE_MAX) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
      return isSubagent;
    } catch {
      return false;
    }
  }

  /**
   * @purpose Clear cached entries during plugin teardown.
   */
  clear(): void {
    this.cache.clear();
  }
}
