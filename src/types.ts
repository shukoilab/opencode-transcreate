/**
 * @purpose Shared domain interfaces, configuration contracts, and minimal OpenCode v2 structural host types.
 * @rationale `@opencode-ai/plugin` v2 promise typings omit `session`, `event`, and `location`; defining a strict local structural interface avoids unsafe `any` and keeps zero runtime imports from host SDKs.
 * @invariants All external payloads enter as `unknown` or optional fields and are validated before use.
 */

import type { ALLOWED_LOG_LEVELS } from "./constants.js";

export type LogLevel = (typeof ALLOWED_LOG_LEVELS)[number];

export interface EnvContext {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
}

export interface TranscreateConfig {
  readonly enabled: boolean;
  readonly dryRun: boolean;
  readonly defaultLang: string;
  readonly targetLang: string;
  readonly endpoint: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly historySize: number;
  readonly timeoutMs: number;
  readonly maxChars: number;
  readonly maxOutputRatio: number;
  readonly temperature: number;
  readonly maxTokens: number;
  readonly skipPrefixes: readonly string[];
  readonly injectLanguageContract: boolean;
  readonly excludeAgents: readonly string[];
  readonly redactSecrets: boolean;
  readonly allowInsecureHttp: boolean;
  readonly maxSessions: number;
  readonly sessionTtlDays: number;
  readonly logLevel: LogLevel;
}

export type ConfigSource = "env" | "project" | "global" | "bootstrap" | "none";

export interface LoadedConfigResult {
  readonly config: TranscreateConfig;
  readonly source: ConfigSource;
  readonly path: string | null;
  readonly created: boolean;
  readonly active: boolean;
  readonly warnings: readonly string[];
}

export interface UserTurnEntry {
  readonly messageID: string;
  readonly rawText: string;
  readonly ts: number;
}

export interface MaskedToken {
  readonly placeholder: string;
  readonly raw: string;
  readonly kind: "code" | "secret";
}

export interface MaskedPayload {
  readonly masked: string;
  readonly nonce: string;
  readonly tokens: readonly MaskedToken[];
  readonly nonCodeInputLen: number;
  readonly hasTranslatableText: boolean;
}

export type RestoreResult =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string };

export interface BuiltPrompt {
  readonly system: string;
  readonly user: string;
}

export interface TranscreateRequest {
  readonly config: TranscreateConfig;
  readonly apiKey: string;
  readonly historyUserTexts: readonly string[];
  readonly maskedPayload: MaskedPayload;
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
}

export type TranscreateOutcome =
  | {
      readonly ok: true;
      readonly text: string;
      readonly latencyMs: number;
      readonly strippedThink: boolean;
    }
  | { readonly ok: false; readonly reason: string; readonly latencyMs: number };

export interface Logger {
  readonly error: (event: string, fields?: Record<string, string | number | boolean>) => void;
  readonly warn: (event: string, fields?: Record<string, string | number | boolean>) => void;
  readonly info: (event: string, fields?: Record<string, string | number | boolean>) => void;
  readonly debug: (event: string, fields?: Record<string, string | number | boolean>) => void;
}

export interface HookRegistration {
  readonly dispose: () => Promise<void> | void;
}

export interface PromptHookEvent {
  readonly sessionID: string;
  readonly messageID?: string | undefined;
  readonly agent?: string | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly prompt?:
    | {
        text?: string | undefined;
      }
    | undefined;
}

export interface SystemPart {
  readonly type: string;
  readonly text?: string | undefined;
}

export interface ContextHookEvent {
  readonly sessionID?: string | undefined;
  readonly agent?: string | undefined;
  system?: SystemPart[] | undefined;
}

export interface HostSessionRecord {
  readonly parentID?: string | null | undefined;
  readonly agent?: string | undefined;
  readonly data?:
    | {
        readonly parentID?: string | null | undefined;
        readonly agent?: string | undefined;
      }
    | undefined;
}

export interface HostContextEntry {
  readonly id?: string | undefined;
  readonly type?: string | undefined;
  readonly text?: string | undefined;
}

export interface HostAgentRecord {
  readonly mode?: string | undefined;
  readonly data?:
    | {
        readonly mode?: string | undefined;
      }
    | undefined;
}

export interface HostEvent {
  readonly type?: string | undefined;
  readonly sessionID?: string | undefined;
  readonly data?: { readonly sessionID?: string | undefined } | undefined;
  readonly payload?: { readonly sessionID?: string | undefined } | undefined;
}

export interface PluginCommandDefinition {
  readonly name: string;
  readonly description?: string | undefined;
  readonly execute: (input: { readonly sessionID: string }) => Promise<void>;
}

export interface HostContext {
  readonly location?: { readonly directory?: string | undefined } | undefined;
  readonly session: {
    readonly hook: {
      (
        name: "prompt",
        cb: (event: PromptHookEvent) => Promise<void> | void
      ): Promise<HookRegistration>;
      (
        name: "context" | "compaction",
        cb: (event: ContextHookEvent) => Promise<void> | void
      ): Promise<HookRegistration>;
    };
    readonly get?: ((input: { readonly sessionID: string }) => Promise<unknown>) | undefined;
    readonly context?: ((input: { readonly sessionID: string }) => Promise<unknown>) | undefined;
    readonly synthetic?:
      | ((input: { readonly sessionID: string; readonly text: string }) => Promise<unknown>)
      | undefined;
  };
  readonly agent?:
    | {
        readonly get?:
          | ((input: {
              readonly agentID: string;
              readonly location: { readonly directory: string };
            }) => Promise<unknown>)
          | undefined;
      }
    | undefined;
  readonly event?:
    | {
        readonly subscribe: (input: {
          readonly types: readonly string[];
          readonly signal: AbortSignal;
        }) => AsyncIterable<unknown>;
      }
    | undefined;
  readonly command?:
    | {
        readonly transform: (
          cb: (editor: { readonly add: (def: PluginCommandDefinition) => void }) => void
        ) => Promise<HookRegistration>;
      }
    | undefined;
}

export interface PluginDeps {
  readonly envCtx?: EnvContext | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly logger?: Logger | undefined;
  readonly stateDir?: string | undefined;
  readonly writeStderr?: ((line: string) => void) | undefined;
}

export type CleanupFn = () => Promise<void>;

export interface OpenCodePlugin {
  readonly id: string;
  readonly setup: (ctx: HostContext) => Promise<CleanupFn>;
}
