/**
 * @purpose Dependency-injectable OpenCode v2 plugin activation wiring prompt transcreation, contract injection, event cleanup, and `/tc-status`.
 * @rationale Encapsulates all mutable state, locks, caches, and `AbortController` instances inside `activate()` so multiple instances never share globals and teardown leaves zero leaks.
 * @invariants Hook callbacks never throw into OpenCode's admission path; `dispose()` is idempotent and disposes every registration via `Promise.allSettled`.
 */

import { randomUUID } from "node:crypto";
import { loadOrBootstrapConfig } from "./config.js";
import {
  HOST_CALL_TIMEOUT_MS,
  PLUGIN_ID,
  SESSION_DELETED_EVENT,
  STATUS_COMMAND_NAME,
} from "./constants.js";
import { appendContractIfMissing, buildRootContract, buildTargetOnlyContract } from "./contract.js";
import {
  AgentModeResolver,
  getFastSkipReason,
  inspectHostSession,
  isExcludedAgent,
  isSameLanguage,
} from "./guards.js";
import { SessionLockManager, withTimeout } from "./locks.js";
import { createLogger, redactUrl } from "./logger.js";
import { hasNonceCollision, maskProtectedContent } from "./masker.js";
import { defaultEnvContext, resolveSessionsDir } from "./paths.js";
import { SessionHistoryStore } from "./store.js";
import { executeTranscreation } from "./transcreator.js";
import type {
  CleanupFn,
  ContextHookEvent,
  EnvContext,
  HookRegistration,
  HostContext,
  HostContextEntry,
  HostEvent,
  LoadedConfigResult,
  Logger,
  PluginDeps,
  PromptHookEvent,
  TranscreateConfig,
  UserTurnEntry,
} from "./types.js";

function extractDeletedSessionId(rawEvent: unknown): string | null {
  if (typeof rawEvent !== "object" || rawEvent === null) return null;
  const ev = rawEvent as HostEvent;
  if (ev.type !== undefined && ev.type !== SESSION_DELETED_EVENT) return null;
  const sid = ev.data?.sessionID ?? ev.sessionID ?? ev.payload?.sessionID;
  return typeof sid === "string" && sid.length > 0 ? sid : null;
}

function formatStatusReport(
  loaded: LoadedConfigResult,
  cachedSessions: number,
  apiKeyPresent: boolean
): string {
  const { config } = loaded;
  const mode = !loaded.active
    ? "inactive"
    : config.dryRun
      ? "dry-run"
      : isSameLanguage(config.defaultLang, config.targetLang)
        ? "contract-only (same language)"
        : "active";
  return [
    PLUGIN_ID,
    `status: ${mode}`,
    `config: ${loaded.path ?? "(none)"} (source=${loaded.source}, enabled=${String(config.enabled)})`,
    `languages: ${config.defaultLang} -> ${config.targetLang}`,
    `endpoint: ${config.endpoint ? redactUrl(config.endpoint) : "(unset)"}`,
    `model: ${config.model || "(unset)"}`,
    `apiKeyEnv: ${config.apiKeyEnv || "(none)"} (set=${String(apiKeyPresent)})`,
    `historySize: ${config.historySize} (cachedSessions=${cachedSessions})`,
    `languageContract: ${String(config.injectLanguageContract)}`,
  ].join("\n");
}

async function loadFallbackHistory(
  ctx: HostContext,
  sessionID: string,
  currentMessageID: string | undefined,
  config: TranscreateConfig,
  nowMs: number,
  signal?: AbortSignal
): Promise<UserTurnEntry[]> {
  if (!ctx.session.context || signal?.aborted) return [];
  try {
    const rawEntries = await withTimeout(
      ctx.session.context({ sessionID }),
      HOST_CALL_TIMEOUT_MS,
      "session.context",
      signal
    );
    if (!Array.isArray(rawEntries)) return [];

    const filtered: Array<{ readonly id: string | undefined; readonly text: string }> = [];
    for (const item of rawEntries) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as HostContextEntry;
      if (entry.type !== "user") continue;
      if (typeof entry.text !== "string") continue;
      if (currentMessageID && entry.id === currentMessageID) continue;

      const trimmed = entry.text.trim();
      if (!trimmed) continue;
      if (config.skipPrefixes.some((prefix) => trimmed.startsWith(prefix))) continue;
      filtered.push({
        id: typeof entry.id === "string" && entry.id.length > 0 ? entry.id : undefined,
        text: trimmed,
      });
    }
    const recent = filtered.slice(-config.historySize);
    return recent.map((entry, idx) => ({
      messageID: entry.id ?? `fallback-${randomUUID()}`,
      rawText: entry.text,
      ts: nowMs - (recent.length - idx),
    }));
  } catch {
    return [];
  }
}

async function registerStatusCommand(
  ctx: HostContext,
  loaded: LoadedConfigResult,
  getCachedCount: () => number,
  apiKeyPresent: boolean,
  logger: Logger
): Promise<HookRegistration | null> {
  const synthetic = ctx.session.synthetic;
  if (!ctx.command?.transform || !synthetic) return null;

  try {
    return await ctx.command.transform((editor) => {
      editor.add({
        name: STATUS_COMMAND_NAME,
        description: "Show opencode-transcreate status and redacted configuration",
        execute: async ({ sessionID }) => {
          await synthetic({
            sessionID,
            text: formatStatusReport(loaded, getCachedCount(), apiKeyPresent),
          });
        },
      });
    });
  } catch (err) {
    logger.warn("command.register_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * @purpose Wire all hooks, stores, caches, and lifecycle cleanup for a single loaded configuration.
 * @param ctx OpenCode v2 host plugin context.
 * @param loaded Validated configuration load outcome.
 * @param deps Injectable runtime dependencies for deterministic tests.
 * @returns Idempotent async cleanup function.
 */
export async function activate(
  ctx: HostContext,
  loaded: LoadedConfigResult,
  deps: PluginDeps = {}
): Promise<CleanupFn> {
  const envCtx: EnvContext = deps.envCtx ?? defaultEnvContext();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? createLogger(loaded.config.logLevel, deps.writeStderr);
  const { config } = loaded;
  const directory = ctx.location?.directory ?? "";
  const apiKey = config.apiKeyEnv ? (envCtx.env[config.apiKeyEnv] ?? "") : "";

  for (const warning of loaded.warnings) {
    logger.warn("config.warning", { detail: warning });
  }
  if (loaded.created && loaded.path) {
    logger.info("config.bootstrapped", { path: loaded.path });
  }

  const registrations: HookRegistration[] = [];

  if (!loaded.active) {
    const statusReg = await registerStatusCommand(ctx, loaded, () => 0, Boolean(apiKey), logger);
    if (statusReg) registrations.push(statusReg);
    let disposed = false;
    return async () => {
      if (disposed) return;
      disposed = true;
      await Promise.allSettled(registrations.map((reg) => Promise.resolve(reg.dispose())));
    };
  }

  const unloadAbort = new AbortController();
  const locks = new SessionLockManager();
  const agentResolver = new AgentModeResolver(now);
  const sessionsDir = resolveSessionsDir(envCtx, deps.stateDir);
  const store = new SessionHistoryStore({
    sessionsDir,
    maxPerSession: config.historySize,
    maxSessions: config.maxSessions,
    sessionTtlDays: config.sessionTtlDays,
    logger,
    now,
  });

  const sameLanguage = isSameLanguage(config.defaultLang, config.targetLang);

  // Non-blocking startup eviction of orphan `.tmp` files, expired sessions, and excess files.
  const pruneTask = sameLanguage
    ? Promise.resolve()
    : store.prune(unloadAbort.signal).then(
        (removed) => {
          if (removed > 0) {
            logger.debug("store.pruned", { removed });
          }
        },
        (err: unknown) => {
          logger.warn("store.prune_failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      );

  const rootContract = buildRootContract(config.defaultLang, config.targetLang);
  const targetOnlyContract = buildTargetOnlyContract(config.targetLang);

  const statusReg = await registerStatusCommand(
    ctx,
    loaded,
    () => store.cachedSessionCount,
    Boolean(apiKey),
    logger
  );
  if (statusReg) registrations.push(statusReg);

  try {
    if (!sameLanguage) {
      const promptReg = await ctx.session.hook("prompt", async (event: PromptHookEvent) => {
        try {
          if (unloadAbort.signal.aborted) return;
          const rawText = event?.prompt?.text;
          const skipReason = getFastSkipReason(rawText, event?.metadata, config);
          if (skipReason !== null || typeof rawText !== "string") {
            return;
          }

          const sessionID = event.sessionID;
          if (typeof sessionID !== "string" || !sessionID) return;
          const messageID =
            typeof event.messageID === "string" && event.messageID.length > 0
              ? event.messageID
              : undefined;

          await locks.runExclusive(sessionID, async () => {
            if (unloadAbort.signal.aborted) return;
            if (messageID && (await store.hasMessage(sessionID, messageID))) {
              return;
            }

            if (isExcludedAgent(event.agent, config)) {
              logger.debug("prompt.skipped", { reason: "excluded_agent" });
              return;
            }

            const sessionInfo = await inspectHostSession(ctx, sessionID, unloadAbort.signal);
            if (unloadAbort.signal.aborted) return;
            if (sessionInfo.isChild) {
              logger.debug("prompt.skipped", { reason: "child_session" });
              return;
            }

            const activeAgent = event.agent ?? sessionInfo.agent;
            if (isExcludedAgent(activeAgent, config)) {
              logger.debug("prompt.skipped", { reason: "excluded_agent" });
              return;
            }
            if (await agentResolver.isSubagent(ctx, activeAgent, directory, unloadAbort.signal)) {
              logger.debug("prompt.skipped", { reason: "subagent_mode" });
              return;
            }
            if (unloadAbort.signal.aborted) return;

            // Mask before saving so pure code-only / secret-only dumps neither hit the API nor consume a history slot.
            let maskedPayload = maskProtectedContent(rawText, config.redactSecrets);
            if (!maskedPayload.hasTranslatableText) {
              logger.debug("prompt.skipped", { reason: "no_translatable_text" });
              return;
            }

            const cachedEntries = await store.getEntries(sessionID);
            let historyUserTexts = cachedEntries
              .filter((entry) => (messageID ? entry.messageID !== messageID : true))
              .slice(-config.historySize)
              .map((entry) => entry.rawText);

            const turnTs = now();
            const currentEntry: UserTurnEntry = {
              messageID: messageID ?? `anon-${randomUUID()}`,
              rawText: rawText.trim(),
              ts: turnTs,
            };

            if (cachedEntries.length === 0) {
              const fallbackEntries = await loadFallbackHistory(
                ctx,
                sessionID,
                messageID,
                config,
                turnTs,
                unloadAbort.signal
              );
              historyUserTexts = fallbackEntries.map((fb) => fb.rawText);
              // Single atomic write persists both fallback context and current raw defaultLang turn.
              await store.appendBatch(sessionID, [...fallbackEntries, currentEntry]);
            } else {
              // Persist raw defaultLang turn before mutation so context stays clean even if transcreation fails open.
              await store.append(sessionID, currentEntry);
            }

            if (unloadAbort.signal.aborted) return;

            // Cross-check the generated nonce against loaded history to prevent rare XML/placeholder collisions.
            if (
              historyUserTexts.length > 0 &&
              hasNonceCollision(maskedPayload.nonce, historyUserTexts)
            ) {
              maskedPayload = maskProtectedContent(
                rawText,
                config.redactSecrets,
                undefined,
                historyUserTexts
              );
            }

            const outcome = await executeTranscreation({
              config,
              apiKey,
              historyUserTexts,
              maskedPayload,
              signal: unloadAbort.signal,
              fetchImpl,
            });

            if (!outcome.ok) {
              if (outcome.reason !== "aborted_by_unload") {
                logger.warn("prompt.fail_open", {
                  reason: outcome.reason,
                  latencyMs: outcome.latencyMs,
                  historyCount: historyUserTexts.length,
                });
              }
              return;
            }

            if (config.dryRun) {
              logger.info("prompt.dry_run", {
                latencyMs: outcome.latencyMs,
                historyCount: historyUserTexts.length,
                inputChars: rawText.length,
                outputChars: outcome.text.length,
                strippedThink: outcome.strippedThink,
              });
              return;
            }

            if (event.prompt && !unloadAbort.signal.aborted) {
              event.prompt.text = outcome.text;
            }
            logger.info("prompt.transcreated", {
              latencyMs: outcome.latencyMs,
              historyCount: historyUserTexts.length,
              inputChars: rawText.length,
              outputChars: outcome.text.length,
              strippedThink: outcome.strippedThink,
            });
          });
        } catch (err) {
          // Hard fail-open boundary: never let exceptions break OpenCode's prompt admission path.
          logger.warn("prompt.hook_error", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
      registrations.push(promptReg);
    }

    if (config.injectLanguageContract) {
      const injectContract = async (event: ContextHookEvent): Promise<void> => {
        try {
          if (unloadAbort.signal.aborted) return;
          let useTargetOnly = isExcludedAgent(event.agent, config);

          if (!useTargetOnly && event.sessionID) {
            const sessionInfo = await inspectHostSession(ctx, event.sessionID, unloadAbort.signal);
            if (unloadAbort.signal.aborted) return;
            if (sessionInfo.isChild) {
              useTargetOnly = true;
            } else {
              const activeAgent = event.agent ?? sessionInfo.agent;
              if (isExcludedAgent(activeAgent, config)) {
                useTargetOnly = true;
              } else if (
                await agentResolver.isSubagent(ctx, activeAgent, directory, unloadAbort.signal)
              ) {
                useTargetOnly = true;
              }
            }
          } else if (!useTargetOnly && event.agent) {
            useTargetOnly = await agentResolver.isSubagent(
              ctx,
              event.agent,
              directory,
              unloadAbort.signal
            );
          }
          if (unloadAbort.signal.aborted) return;

          appendContractIfMissing(event, useTargetOnly ? targetOnlyContract : rootContract);
        } catch (err) {
          logger.warn("contract.hook_error", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };

      registrations.push(await ctx.session.hook("context", injectContract));
      registrations.push(await ctx.session.hook("compaction", injectContract));
    }
  } catch (err) {
    // Roll back any already-registered hooks so partial startup failures never leak handlers.
    unloadAbort.abort();
    agentResolver.clear();
    await Promise.allSettled([
      pruneTask,
      ...registrations.map((reg) => Promise.resolve(reg.dispose())),
    ]);
    throw err;
  }

  let eventLoopTask: Promise<void> = Promise.resolve();
  const subscribeEvents = ctx.event?.subscribe;
  if (!sameLanguage && subscribeEvents) {
    eventLoopTask = (async () => {
      try {
        for await (const rawEvent of subscribeEvents({
          types: [SESSION_DELETED_EVENT],
          signal: unloadAbort.signal,
        })) {
          if (unloadAbort.signal.aborted) break;
          const sid = extractDeletedSessionId(rawEvent);
          if (sid) {
            await store.deleteSession(sid);
          }
        }
      } catch (err) {
        if (!unloadAbort.signal.aborted) {
          logger.debug("event.subscription_ended", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();
  }

  let disposePromise: Promise<void> | null = null;
  return async () => {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      unloadAbort.abort();
      agentResolver.clear();
      const backgroundGrace = withTimeout(
        Promise.allSettled([pruneTask, eventLoopTask]),
        HOST_CALL_TIMEOUT_MS,
        "shutdown"
      ).catch(() => {});
      await Promise.allSettled([
        backgroundGrace,
        ...registrations.map((reg) => Promise.resolve(reg.dispose())),
      ]);
    })();
    return disposePromise;
  };
}

/**
 * @purpose Build the OpenCode v2 plugin export with optional DI overrides.
 * @param deps Optional test overrides.
 * @returns Plugin object `{ id, setup }`.
 */
export function createPlugin(deps: PluginDeps = {}) {
  return {
    id: PLUGIN_ID,
    async setup(ctx: HostContext): Promise<CleanupFn> {
      const envCtx = deps.envCtx ?? defaultEnvContext();
      try {
        const loaded = await loadOrBootstrapConfig(envCtx, ctx.location?.directory);
        return await activate(ctx, loaded, { ...deps, envCtx });
      } catch (err) {
        const logger = deps.logger ?? createLogger("warn", deps.writeStderr);
        logger.error("setup.failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        return async () => {};
      }
    },
  };
}
