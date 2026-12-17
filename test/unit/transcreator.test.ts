import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG_TEMPLATE, MAX_RESPONSE_BYTES } from "../../src/constants.js";
import { maskProtectedContent } from "../../src/masker.js";
import {
  executeTranscreation,
  readBoundedResponseText,
  sanitizeThinkingTags,
} from "../../src/transcreator.js";
import type { TranscreateConfig } from "../../src/types.js";

const config: TranscreateConfig = {
  ...DEFAULT_CONFIG_TEMPLATE,
  enabled: true,
  endpoint: "https://api.example.com/v1/chat/completions",
  model: "fast",
  timeoutMs: 2_000,
  maxOutputRatio: 4,
};

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("transcreator (S9, S10, S15)", () => {
  it("strips only closed leading <think> blocks and rejects unclosed <think>", () => {
    expect(sanitizeThinkingTags("<think>hmm</think>\nTranslate this.")).toEqual({
      ok: true,
      text: "Translate this.",
      stripped: true,
    });
    expect(sanitizeThinkingTags("<think>never closed").ok).toBe(false);
    expect(sanitizeThinkingTags("hello <think>mid").ok).toBe(false);
  });

  it("caps response bodies by content-length and streamed bytes", async () => {
    const bigHeader = new Response("ok", {
      headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) },
    });
    await expect(readBoundedResponseText(bigHeader, MAX_RESPONSE_BYTES)).rejects.toThrow(
      "content-length"
    );

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 10));
        controller.close();
      },
    });
    const bigStream = new Response(stream);
    await expect(readBoundedResponseText(bigStream, MAX_RESPONSE_BYTES)).rejects.toThrow("stream");
  });

  it("succeeds on valid response, preserves placeholders, and sets Authorization header", async () => {
    const maskedPayload = maskProtectedContent("Ubah fungsi `foo()`", true, "aaaa1111");
    let seenAuth = "";
    const fetchMock: typeof fetch = async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      seenAuth = headers.Authorization ?? "";
      return makeJsonResponse({
        choices: [
          {
            finish_reason: "stop",
            message: { content: "<think>plan</think>Refactor __OCTC_aaaa1111_0__" },
          },
        ],
      });
    };

    const outcome = await executeTranscreation({
      config,
      apiKey: "secret-env-key",
      historyUserTexts: ["sebelumnya"],
      maskedPayload,
      signal: new AbortController().signal,
      fetchImpl: fetchMock,
    });
    expect(seenAuth).toBe("Bearer secret-env-key");
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.text).toBe("Refactor `foo()`");
      expect(outcome.strippedThink).toBe(true);
    }
  });

  it("fails open on HTTP error, bad content-type, length truncation, runaway output, and corrupted placeholder", async () => {
    const maskedPayload = maskProtectedContent("Halo `x`", true, "bbbb2222");
    const run = (fetchImpl: typeof fetch) =>
      executeTranscreation({
        config,
        apiKey: "",
        historyUserTexts: [],
        maskedPayload,
        signal: new AbortController().signal,
        fetchImpl,
      });

    expect((await run(async () => new Response("err", { status: 429 }))).ok).toBe(false);
    expect(
      (
        await run(
          async () => new Response("<html></html>", { headers: { "content-type": "text/html" } })
        )
      ).ok
    ).toBe(false);
    expect(
      (
        await run(async () =>
          makeJsonResponse({ choices: [{ finish_reason: "length", message: { content: "cut" } }] })
        )
      ).ok
    ).toBe(false);
    expect(
      (await run(async () => makeJsonResponse({ choices: [{ message: { content: "   " } }] }))).ok
    ).toBe(false);
    expect(
      (
        await run(async () =>
          makeJsonResponse({ choices: [{ message: { content: "essay ".repeat(100) } }] })
        )
      ).ok
    ).toBe(false);
    expect(
      (
        await run(async () =>
          makeJsonResponse({ choices: [{ message: { content: "Missing placeholder" } }] })
        )
      ).ok
    ).toBe(false);
    expect(
      (
        await run(async () => {
          throw new TypeError("redirect error");
        })
      ).ok
    ).toBe(false);
    expect(
      (
        await run(
          async () => new Response("not-json", { headers: { "content-type": "application/json" } })
        )
      ).ok
    ).toBe(false);
    // Invalid OpenAI envelope shapes and null body
    expect((await run(async () => makeJsonResponse(null))).ok).toBe(false);
    expect((await run(async () => makeJsonResponse({ choices: [] }))).ok).toBe(false);
    expect((await run(async () => makeJsonResponse({ choices: [null] }))).ok).toBe(false);
    expect((await run(async () => makeJsonResponse({ choices: [{}] }))).ok).toBe(false);
    expect(
      (await run(async () => makeJsonResponse({ choices: [{ message: { content: 123 } }] }))).ok
    ).toBe(false);
    expect(await readBoundedResponseText(new Response(null), MAX_RESPONSE_BYTES)).toBe("");

    // Request timeout (distinct from unload abort)
    const timeoutOutcome = await executeTranscreation({
      config: { ...config, timeoutMs: 25 },
      apiKey: "",
      historyUserTexts: [],
      maskedPayload,
      signal: new AbortController().signal,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("timeout", "TimeoutError"));
          });
        }),
    });
    expect(timeoutOutcome.ok).toBe(false);
    if (!timeoutOutcome.ok) {
      expect(timeoutOutcome.reason).toBe("timeout(25ms)");
    }
  });

  it("reports unload abort cleanly", async () => {
    const controller = new AbortController();
    const maskedPayload = maskProtectedContent("Halo dunia", true, "cccc3333");
    const fetchMock: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });

    const pending = executeTranscreation({
      config,
      apiKey: "",
      historyUserTexts: [],
      maskedPayload,
      signal: controller.signal,
      fetchImpl: fetchMock,
    });
    controller.abort();
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe("aborted_by_unload");
    }
  });
});
