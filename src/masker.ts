/**
 * @purpose Linear-time O(n) masker for fenced code blocks, inline code spans, and high-confidence secrets outside code blocks.
 * @rationale Pre-indexed exact-run inline backtick matching and flat non-backtracking secret regexes eliminate ReDoS risk even on 100KB adversarial inputs. Collision-proof nonce placeholders and single-pass exact-multiplicity restoration prevent corruption and placeholder injection.
 * @invariants Worst-case O(n) scanning time; every issued placeholder index must appear exactly once during restore; restoration is single-pass non-recursive.
 */

import { randomBytes } from "node:crypto";
import { NONCE_BYTES, PLACEHOLDER_PREFIX, PLACEHOLDER_SUFFIX } from "./constants.js";
import type { MaskedPayload, MaskedToken, RestoreResult } from "./types.js";

const LETTER_RE = /\p{L}/u;

// Flat, non-backtracking patterns for high-confidence credentials outside code blocks.
const SECRET_TOKEN_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[A-Za-z0-9-]{10,})/gi;

const KV_SECRET_RE =
  /\b(api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|private[_-]?key|secret|token|password|passwd)(\s*[:=]\s*)("([^"\r\n]{8,})"|'([^'\r\n]{8,})'|([^\s,;'"`)]{8,}))/gi;

interface TextSegment {
  readonly isCode: boolean;
  readonly text: string;
}

/**
 * @purpose Check whether a candidate nonce collides with placeholder prefixes or raw text across any corpus entries.
 * @param nonce Candidate hex nonce.
 * @param texts Current input and optional history texts to guard against tag or placeholder collisions.
 */
export function hasNonceCollision(nonce: string, texts: readonly string[]): boolean {
  const marker = `${PLACEHOLDER_PREFIX}${nonce}_`;
  return texts.some((text) => text.includes(marker) || text.includes(nonce));
}

function generateSafeNonce(texts: readonly string[], overrideNonce?: string): string {
  if (overrideNonce !== undefined && !hasNonceCollision(overrideNonce, texts)) {
    return overrideNonce;
  }
  for (let attempt = 0; attempt < 16; attempt++) {
    const candidate = randomBytes(NONCE_BYTES).toString("hex");
    if (!hasNonceCollision(candidate, texts)) {
      return candidate;
    }
  }
  return randomBytes(8).toString("hex");
}

function parseOpeningFence(line: string): { readonly char: string; readonly len: number } | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;

  let j = i;
  while (j < line.length && line[j] === ch) j++;
  const len = j - i;
  if (len < 3) return null;

  // CommonMark rule: backtick fence info string cannot contain backticks.
  if (ch === "`" && line.indexOf("`", j) !== -1) return null;
  return { char: ch, len };
}

function isClosingFence(line: string, char: string, minLen: number): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  let j = i;
  while (j < line.length && line[j] === char) j++;
  if (j - i < minLen) return false;
  for (let k = j; k < line.length; k++) {
    const c = line[k];
    if (c !== " " && c !== "\t" && c !== "\r" && c !== "\n") {
      return false;
    }
  }
  return true;
}

function splitFencedCodeBlocks(input: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let proseStart = 0;
  let fenceStart = 0;
  let activeFence: { readonly char: string; readonly len: number } | null = null;
  let pos = 0;

  while (pos < input.length) {
    const nlIdx = input.indexOf("\n", pos);
    const lineEnd = nlIdx === -1 ? input.length : nlIdx + 1;
    const line = input.slice(pos, lineEnd);

    if (activeFence === null) {
      const opened = parseOpeningFence(line);
      if (opened !== null) {
        if (pos > proseStart) {
          segments.push({ isCode: false, text: input.slice(proseStart, pos) });
        }
        activeFence = opened;
        fenceStart = pos;
      }
    } else if (isClosingFence(line, activeFence.char, activeFence.len)) {
      segments.push({ isCode: true, text: input.slice(fenceStart, lineEnd) });
      activeFence = null;
      proseStart = lineEnd;
    }

    pos = lineEnd;
  }

  if (activeFence !== null) {
    segments.push({ isCode: true, text: input.slice(fenceStart) });
  } else if (proseStart < input.length) {
    segments.push({ isCode: false, text: input.slice(proseStart) });
  }

  return segments;
}

function splitInlineCodeSpans(text: string): TextSegment[] {
  // Pass 1: index every maximal backtick run by exact length for O(n) worst-case matching.
  const runsByLen = new Map<number, number[]>();
  const runEndByStart = new Map<number, number>();
  let idx = 0;
  while (idx < text.length) {
    const bt = text.indexOf("`", idx);
    if (bt === -1) break;
    let end = bt;
    while (end < text.length && text[end] === "`") end++;
    const len = end - bt;
    let list = runsByLen.get(len);
    if (!list) {
      list = [];
      runsByLen.set(len, list);
    }
    list.push(bt);
    runEndByStart.set(bt, end);
    idx = end;
  }

  if (runsByLen.size === 0) {
    return [{ isCode: false, text }];
  }

  // Pass 2: match opening run to next exact-length closing run using monotonic per-length cursors.
  const cursors = new Map<number, number>();
  const segments: TextSegment[] = [];
  let proseStart = 0;
  let pos = 0;

  while (pos < text.length) {
    const bt = text.indexOf("`", pos);
    if (bt === -1) break;
    const runEnd = runEndByStart.get(bt);
    if (runEnd === undefined) {
      pos = bt + 1;
      continue;
    }
    const len = runEnd - bt;
    const positions = runsByLen.get(len);
    if (!positions) {
      pos = runEnd;
      continue;
    }

    let cursor = cursors.get(len) ?? 0;
    while (cursor < positions.length) {
      const candidate = positions[cursor];
      if (candidate !== undefined && candidate > bt) break;
      cursor++;
    }
    cursors.set(len, cursor);

    const closeStart = positions[cursor];
    if (closeStart !== undefined) {
      if (bt > proseStart) {
        segments.push({ isCode: false, text: text.slice(proseStart, bt) });
      }
      const closeEnd = closeStart + len;
      segments.push({ isCode: true, text: text.slice(bt, closeEnd) });
      proseStart = closeEnd;
      pos = closeEnd;
      cursors.set(len, cursor + 1);
    } else {
      pos = runEnd;
    }
  }

  if (proseStart < text.length) {
    segments.push({ isCode: false, text: text.slice(proseStart) });
  }
  return segments;
}

function maskSecretsInProse(text: string, issue: (raw: string, kind: "secret") => string): string {
  // Step 1: linear indexOf scan for PEM private key blocks.
  let out = "";
  let pos = 0;
  const beginMarker = "-----BEGIN ";
  const beginKeySuffix = "PRIVATE KEY-----";
  const endMarker = "-----END ";

  while (pos < text.length) {
    const start = text.indexOf(beginMarker, pos);
    if (start === -1) {
      out += text.slice(pos);
      break;
    }
    const headerEnd = text.indexOf(beginKeySuffix, start + beginMarker.length);
    const lineBreakBeforeEnd = text.indexOf("\n", start);
    if (headerEnd === -1 || (lineBreakBeforeEnd !== -1 && headerEnd > lineBreakBeforeEnd)) {
      const nextPos = start + beginMarker.length;
      out += text.slice(pos, nextPos);
      pos = nextPos;
      continue;
    }
    out += text.slice(pos, start);
    const endStart = text.indexOf(endMarker, headerEnd + beginKeySuffix.length);
    let blockEnd = text.length;
    if (endStart !== -1) {
      const endSuffix = text.indexOf(beginKeySuffix, endStart + endMarker.length);
      if (endSuffix !== -1) {
        blockEnd = endSuffix + beginKeySuffix.length;
      }
    }
    out += issue(text.slice(start, blockEnd), "secret");
    pos = blockEnd;
  }

  // Step 2: key=value secret assignments (preserve key name and surrounding quotes).
  out = out.replace(
    KV_SECRET_RE,
    (
      _full,
      key: string,
      sep: string,
      _valExpr: string,
      dqVal: string | undefined,
      sqVal: string | undefined,
      bareVal: string | undefined
    ) => {
      if (dqVal !== undefined) {
        return `${key}${sep}"${issue(dqVal, "secret")}"`;
      }
      if (sqVal !== undefined) {
        return `${key}${sep}'${issue(sqVal, "secret")}'`;
      }
      if (bareVal !== undefined && !bareVal.startsWith(PLACEHOLDER_PREFIX)) {
        return `${key}${sep}${issue(bareVal, "secret")}`;
      }
      return _full;
    }
  );

  // Step 3: standalone high-confidence credential tokens.
  out = out.replace(SECRET_TOKEN_RE, (match) => issue(match, "secret"));
  return out;
}

/**
 * @purpose Replace fenced code blocks, inline code spans, and optional secret tokens with nonce placeholders.
 * @param input Raw prompt text.
 * @param redactSecrets When true, masks credential patterns outside code blocks.
 * @param overrideNonce Optional deterministic nonce for unit tests.
 * @param extraCollisionTexts Optional prior user messages checked so the nonce cannot collide with XML tags or placeholders in history.
 * @returns Masked payload with tokens, stripped input length, and translatability flag.
 */
export function maskProtectedContent(
  input: string,
  redactSecrets: boolean,
  overrideNonce?: string,
  extraCollisionTexts?: readonly string[]
): MaskedPayload {
  const collisionPool =
    extraCollisionTexts && extraCollisionTexts.length > 0
      ? [input, ...extraCollisionTexts]
      : [input];
  const nonce = generateSafeNonce(collisionPool, overrideNonce);
  const tokens: MaskedToken[] = [];

  const issue = (raw: string, kind: "code" | "secret"): string => {
    const placeholder = `${PLACEHOLDER_PREFIX}${nonce}_${tokens.length}${PLACEHOLDER_SUFFIX}`;
    tokens.push({ placeholder, raw, kind });
    return placeholder;
  };

  let masked = "";
  const fencedSegments = splitFencedCodeBlocks(input);
  for (const fenced of fencedSegments) {
    if (fenced.isCode) {
      masked += issue(fenced.text, "code");
      continue;
    }
    const inlineSegments = splitInlineCodeSpans(fenced.text);
    for (const seg of inlineSegments) {
      if (seg.isCode) {
        masked += issue(seg.text, "code");
      } else {
        masked += redactSecrets ? maskSecretsInProse(seg.text, issue) : seg.text;
      }
    }
  }

  const markerRe = new RegExp(`${PLACEHOLDER_PREFIX}${nonce}_\\d+${PLACEHOLDER_SUFFIX}`, "g");
  const stripped = masked.replace(markerRe, " ").trim();
  const hasTranslatableText = stripped.length > 0 && LETTER_RE.test(stripped);

  return {
    masked,
    nonce,
    tokens,
    nonCodeInputLen: stripped.length,
    hasTranslatableText,
  };
}

/**
 * @purpose Count non-placeholder prose characters in a translated output for runaway anomaly detection.
 * @param text Translated output before placeholder restoration.
 * @param nonce Nonce issued during masking.
 */
export function measureNonCodeLength(text: string, nonce: string): number {
  const markerRe = new RegExp(`${PLACEHOLDER_PREFIX}${nonce}_\\d+${PLACEHOLDER_SUFFIX}`, "g");
  return text.replace(markerRe, " ").trim().length;
}

/**
 * @purpose Verify exact placeholder multiplicity and restore all masked segments in one non-recursive pass.
 * @param translated Model output containing placeholders.
 * @param payload Original masked payload.
 * @returns Restored text on exact integrity match, or failure reason.
 */
export function restoreMaskedContent(translated: string, payload: MaskedPayload): RestoreResult {
  const { nonce, tokens } = payload;
  const rawMarker = `${PLACEHOLDER_PREFIX}${nonce}_`;

  // Count every raw marker prefix occurrence to detect truncated, forged, or malformed placeholders.
  let prefixCount = 0;
  let searchPos = 0;
  while (searchPos < translated.length) {
    const found = translated.indexOf(rawMarker, searchPos);
    if (found === -1) break;
    prefixCount++;
    searchPos = found + rawMarker.length;
  }

  if (prefixCount !== tokens.length) {
    return {
      ok: false,
      reason: `placeholder_count_mismatch(expected=${tokens.length},found=${prefixCount})`,
    };
  }

  if (tokens.length === 0) {
    return { ok: true, text: translated };
  }

  const seen = new Uint8Array(tokens.length);
  const tokenRe = new RegExp(`${PLACEHOLDER_PREFIX}${nonce}_(\\d+)${PLACEHOLDER_SUFFIX}`, "g");
  let invalidReason: string | null = null;

  const restored = translated.replace(tokenRe, (full, idxStr: string) => {
    const idx = Number(idxStr);
    const token =
      Number.isInteger(idx) && idx >= 0 && idx < tokens.length ? tokens[idx] : undefined;
    if (!token) {
      invalidReason = "placeholder_unknown_index";
      return full;
    }
    if (seen[idx] === 1) {
      invalidReason = `placeholder_duplicate(${idx})`;
      return full;
    }
    seen[idx] = 1;
    return token.raw;
  });

  if (invalidReason !== null) {
    return { ok: false, reason: invalidReason };
  }

  for (let i = 0; i < seen.length; i++) {
    if (seen[i] !== 1) {
      return { ok: false, reason: `placeholder_missing(${i})` };
    }
  }

  return { ok: true, text: restored };
}
