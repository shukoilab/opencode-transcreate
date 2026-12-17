/**
 * @purpose Deterministic dual-language contract builders and append-only system prompt injection helper.
 * @rationale Keeps all internal reasoning, tool calls, code, comments, tests, specs, handoffs, commits, and subagent messages in `targetLang` while keeping root user-facing replies in `defaultLang`. Byte-identical strings preserve provider prompt caching across turns and compactions.
 * @invariants Parameterized strictly by `defaultLang` and `targetLang` (zero hardcoded languages); append-only deduplication never modifies or removes other plugins' entries.
 */

import { CONTRACT_MARKER } from "./constants.js";
import type { ContextHookEvent, SystemPart } from "./types.js";

/**
 * @purpose Build the Language & Communication Contract for interactive root sessions.
 * @param defaultLang User's native prompt and final-reply language.
 * @param targetLang Technical working and project artifact language.
 * @returns Deterministic contract string tagged with `CONTRACT_MARKER`.
 */
export function buildRootContract(defaultLang: string, targetLang: string): string {
  return [
    `${CONTRACT_MARKER} (root)`,
    `## Language & Communication Contract`,
    `1. Perform all reasoning, planning, tool calls, diagnostics, and inter-agent delegation prompts strictly in ${targetLang}.`,
    `2. Write all code, identifiers, comments, docstrings, tests, documentation, specs, \`.agent/handoff/\` state files, and commit messages strictly in ${targetLang}.`,
    `3. Preserve explicit user-requested UI copy, localization strings, validation messages, sample data, and quoted literals in their original language verbatim.`,
    `4. Write the final user-facing conversational reply in clear, concise ${defaultLang}, keeping technical terms, symbol names, file paths, CLI commands, flags, and verbatim error strings in ${targetLang}.`,
  ].join("\n");
}

/**
 * @purpose Build the strict `targetLang`-only contract for subagents and excluded artifact agents (e.g., `commiter`).
 * @param targetLang Technical working and output language.
 * @returns Deterministic contract string tagged with `CONTRACT_MARKER`.
 */
export function buildTargetOnlyContract(targetLang: string): string {
  return [
    `${CONTRACT_MARKER} (subagent)`,
    `## Language Contract`,
    `1. Perform all reasoning, tool calls, artifacts, code, comments, docstrings, tests, docs, commits, and structured outputs strictly in ${targetLang}.`,
    `2. Preserve explicit user-requested UI copy, localization strings, validation messages, sample data, and quoted literals verbatim.`,
  ].join("\n");
}

/**
 * @purpose Append a contract entry to `event.system` without reordering or duplicating existing items.
 * @param event Host `context` or `compaction` hook event.
 * @param contractText Exact contract text to append.
 * @returns True if appended, false if skipped (already present or `event.system` missing/non-array).
 */
export function appendContractIfMissing(event: ContextHookEvent, contractText: string): boolean {
  if (!Array.isArray(event.system)) {
    return false;
  }
  const alreadyPresent = event.system.some(
    (part: SystemPart) =>
      part !== null &&
      typeof part === "object" &&
      typeof part.text === "string" &&
      part.text === contractText
  );
  if (alreadyPresent) {
    return false;
  }
  event.system.push({ type: "text", text: contractText });
  return true;
}
