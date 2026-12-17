/**
 * @purpose OpenAI-compatible HTTP client for single-attempt bounded transcreation with response validation.
 * @rationale Rejects redirects, enforces streaming byte caps, drains/cancels sockets on every error path, strips only closed leading `<think>` blocks, blocks truncated or runaway outputs, and verifies exact placeholder integrity.
 * @invariants Never retries; never leaks response bodies or credentials; always returns a discriminated `TranscreateOutcome` without throwing.
 */

import { MAX_RESPONSE_BYTES, MIN_ANOMALY_OUTPUT_CHARS } from "./constants.js";
import { measureNonCodeLength, restoreMaskedContent } from "./masker.js";
import { buildTranscreatePrompt } from "./prompt-builder.js";
import type { TranscreateOutcome, TranscreateRequest } from "./types.js";

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

/**
 * @purpose Strip only well-formed leading `<think>...</think>` blocks and reject any unclosed `<think>`.
 * @param text Raw model message content.
 * @returns Sanitized text and whether a closed `<think>` block was removed, or failure when unclosed.
 */
export function sanitizeThinkingTags(
  text: string
):
  | { readonly ok: true; readonly text: string; readonly stripped: boolean }
  | { readonly ok: false; readonly reason: string } {
  let current = text.trimStart();
  let stripped = false;

  while (current.toLowerCase().startsWith(THINK_OPEN)) {
    const closeIdx = current.toLowerCase().indexOf(THINK_CLOSE, THINK_OPEN.length);
    if (closeIdx === -1) {
      return { ok: false, reason: "unclosed_think_tag" };
    }
    current = current.slice(closeIdx + THINK_CLOSE.length).trimStart();
    stripped = true;
  }

  if (current.toLowerCase().includes(THINK_OPEN)) {
    const openIdx = current.toLowerCase().indexOf(THINK_OPEN);
    if (current.toLowerCase().indexOf(THINK_CLOSE, openIdx + THINK_OPEN.length) === -1) {
      return { ok: false, reason: "unclosed_think_tag" };
    }
  }

  return { ok: true, text: current.trim(), stripped };
}

/**
 * @purpose Read a Fetch response body with a strict UTF-8 byte ceiling, cancelling the stream on overflow.
 * @param response Fetch response object.
 * @param maxBytes Maximum permitted response size in bytes.
 * @returns Decoded response text.
 * @throws Error if `content-length` or cumulative streamed bytes exceed `maxBytes`.
 */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number
): Promise<string> {
  const declaredLen = response.headers.get("content-length");
  if (declaredLen !== null) {
    const numeric = Number(declaredLen);
    if (Number.isFinite(numeric) && numeric > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`response_too_large(content-length>${maxBytes})`);
    }
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`response_too_large(stream>${maxBytes})`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return "";
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

function extractChatCompletion(
  bodyText: string
):
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, reason: "invalid_json_response" };
  }

  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, reason: "invalid_response_shape" };
  }

  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return { ok: false, reason: "missing_choices" };
  }

  const first = choices[0];
  if (typeof first !== "object" || first === null) {
    return { ok: false, reason: "invalid_choice_entry" };
  }

  const finishReason = (first as { finish_reason?: unknown }).finish_reason;
  if (finishReason === "length") {
    return { ok: false, reason: "truncated_finish_length" };
  }

  const message = (first as { message?: unknown }).message;
  if (typeof message !== "object" || message === null) {
    return { ok: false, reason: "missing_message" };
  }

  const content = (message as { content?: unknown }).content;
  if (typeof content !== "string") {
    return { ok: false, reason: "non_string_content" };
  }

  return { ok: true, content };
}

/**
 * @purpose Execute a single transcreation request against the configured OpenAI-compatible endpoint.
 * @param req Fully validated request inputs including pre-masked payload and caller abort signal.
 * @returns Discriminated success/failure outcome with measured latency; never throws.
 */
export async function executeTranscreation(req: TranscreateRequest): Promise<TranscreateOutcome> {
  const start = performance.now();
  const { config, apiKey, historyUserTexts, maskedPayload, signal, fetchImpl } = req;
  const elapsed = (): number => Math.round(performance.now() - start);

  const built = buildTranscreatePrompt({
    defaultLang: config.defaultLang,
    targetLang: config.targetLang,
    nonce: maskedPayload.nonce,
    historyUserTexts,
    maskedCurrentText: maskedPayload.masked,
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
  const combinedSignal = AbortSignal.any([signal, timeoutSignal]);

  let response: Response;
  try {
    response = await fetchImpl(config.endpoint, {
      method: "POST",
      headers,
      redirect: "error",
      signal: combinedSignal,
      body: JSON.stringify({
        model: config.model,
        temperature: config.temperature,
        max_tokens: config.maxTokens,
        messages: [
          { role: "system", content: built.system },
          { role: "user", content: built.user },
        ],
      }),
    });
  } catch (err) {
    if (signal.aborted) {
      return { ok: false, reason: "aborted_by_unload", latencyMs: elapsed() };
    }
    if (timeoutSignal.aborted) {
      return { ok: false, reason: `timeout(${config.timeoutMs}ms)`, latencyMs: elapsed() };
    }
    const detail = err instanceof Error ? err.name : "network_error";
    return { ok: false, reason: `fetch_failed(${detail})`, latencyMs: elapsed() };
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, reason: `http_status(${response.status})`, latencyMs: elapsed() };
  }

  const contentType = response.headers.get("content-type");
  if (contentType !== null && !contentType.toLowerCase().includes("json")) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, reason: "unexpected_content_type", latencyMs: elapsed() };
  }

  let bodyText: string;
  try {
    bodyText = await readBoundedResponseText(response, MAX_RESPONSE_BYTES);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : "body_read_failed",
      latencyMs: elapsed(),
    };
  }

  const extracted = extractChatCompletion(bodyText);
  if (!extracted.ok) {
    return { ok: false, reason: extracted.reason, latencyMs: elapsed() };
  }

  const sanitized = sanitizeThinkingTags(extracted.content);
  if (!sanitized.ok) {
    return { ok: false, reason: sanitized.reason, latencyMs: elapsed() };
  }

  if (!sanitized.text) {
    return { ok: false, reason: "empty_output", latencyMs: elapsed() };
  }

  const maxAllowedLen = Math.max(
    MIN_ANOMALY_OUTPUT_CHARS,
    Math.ceil(maskedPayload.nonCodeInputLen * config.maxOutputRatio)
  );
  const actualOutputLen = measureNonCodeLength(sanitized.text, maskedPayload.nonce);
  if (actualOutputLen > maxAllowedLen) {
    return {
      ok: false,
      reason: `output_ratio_exceeded(out=${actualOutputLen},max=${maxAllowedLen})`,
      latencyMs: elapsed(),
    };
  }

  const restored = restoreMaskedContent(sanitized.text, maskedPayload);
  if (!restored.ok) {
    return { ok: false, reason: restored.reason, latencyMs: elapsed() };
  }

  return {
    ok: true,
    text: restored.text,
    latencyMs: elapsed(),
    strippedThink: sanitized.stripped,
  };
}
