/**
 * @purpose Public OpenCode v2 server entry point for `opencode-transcreate`.
 * @rationale Exposes only the v2 `{ id, setup }` contract (zero legacy v1 shims) plus typed exports for programmatic testing.
 */

import { PLUGIN_ID } from "./constants.js";
import { createPlugin } from "./plugin.js";
import type { OpenCodePlugin } from "./types.js";

const plugin: OpenCodePlugin = {
  ...createPlugin(),
  id: PLUGIN_ID,
};

export default plugin;
export { loadOrBootstrapConfig, validateConfigText, validateEndpoint } from "./config.js";
export { buildRootContract, buildTargetOnlyContract } from "./contract.js";
export { maskProtectedContent, restoreMaskedContent } from "./masker.js";
export { activate, createPlugin } from "./plugin.js";
export { hashSessionId, SessionHistoryStore } from "./store.js";
export type {
  CleanupFn,
  EnvContext,
  HostContext,
  LoadedConfigResult,
  LogLevel,
  OpenCodePlugin,
  PluginDeps,
  TranscreateConfig,
  UserTurnEntry,
} from "./types.js";
