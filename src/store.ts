/**
 * @purpose Multi-daemon-safe per-session hashed JSON history store with bounded LRU caching and atomic persistence.
 * @rationale Stores raw `defaultLang` user-only prompts externally (`<sessionsDir>/<sha256(sessionID)>.json`) so transcreated prompts never contaminate conversational context, concurrent `opencode serve` daemons do not clobber unrelated sessions, and disk/memory usage stay strictly bounded.
 * @invariants Directory mode `0o700`, file mode `0o600`, symlink rejection via `O_NOFOLLOW` + `fstat`, atomic `O_CREAT|O_EXCL` temp + `fsync` + `rename` writes, `fileSig` (`ino:size:mtimeMs`) reload-merge on write, strict 64-hex SHA-256 session pruning, LRU cap `maxSessions`.
 */

import { createHash, randomUUID } from "node:crypto";
import { type Dirent, constants as fsConstants } from "node:fs";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  DIR_MODE_PRIVATE,
  FILE_MODE_PRIVATE,
  MAX_SESSION_FILE_BYTES,
  MS_PER_DAY,
  SESSION_FILE_RE,
  TEMP_FILE_TTL_MS,
} from "./constants.js";
import { inspectPath, isErrnoException, readRegularFileBounded } from "./paths.js";
import type { Logger, UserTurnEntry } from "./types.js";

interface PersistedSessionFile {
  readonly version: 1;
  readonly entries: readonly UserTurnEntry[];
}

interface CacheEntry {
  entries: UserTurnEntry[];
  fileSig: string | null;
  refused: boolean;
}

function buildFileSig(stat: {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

/**
 * @purpose Compute a collision-resistant, traversal-proof filename hash for a `sessionID`.
 * @param sessionID Raw session identifier.
 * @returns Lowercase SHA-256 hex digest.
 */
export function hashSessionId(sessionID: string): string {
  return createHash("sha256").update(sessionID, "utf8").digest("hex");
}

function isValidEntry(raw: unknown): raw is UserTurnEntry {
  if (typeof raw !== "object" || raw === null) return false;
  const candidate = raw as Record<string, unknown>;
  return (
    typeof candidate.messageID === "string" &&
    candidate.messageID.length > 0 &&
    typeof candidate.rawText === "string" &&
    candidate.rawText.trim().length > 0 &&
    typeof candidate.ts === "number" &&
    Number.isFinite(candidate.ts)
  );
}

function mergeEntries(
  base: readonly UserTurnEntry[],
  incoming: readonly UserTurnEntry[],
  maxPerSession: number
): UserTurnEntry[] {
  const byId = new Map<string, UserTurnEntry>();
  for (const entry of base) {
    if (!byId.has(entry.messageID)) {
      byId.set(entry.messageID, entry);
    }
  }
  for (const entry of incoming) {
    if (!byId.has(entry.messageID)) {
      byId.set(entry.messageID, entry);
    }
  }
  const merged = [...byId.values()].sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    return a.messageID.localeCompare(b.messageID);
  });
  return merged.length > maxPerSession ? merged.slice(-maxPerSession) : merged;
}

export interface SessionHistoryStoreOptions {
  readonly sessionsDir: string;
  readonly maxPerSession: number;
  readonly maxSessions: number;
  readonly sessionTtlDays: number;
  readonly logger: Logger;
  readonly now?: () => number;
}

/**
 * @purpose Bounded LRU + on-disk hashed JSON ring buffer storing raw user turns per `sessionID`.
 */
export class SessionHistoryStore {
  private readonly sessionsDir: string;
  private readonly maxPerSession: number;
  private readonly maxSessions: number;
  private readonly ttlMs: number;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(opts: SessionHistoryStoreOptions) {
    this.sessionsDir = opts.sessionsDir;
    this.maxPerSession = opts.maxPerSession;
    this.maxSessions = opts.maxSessions;
    this.ttlMs = opts.sessionTtlDays * MS_PER_DAY;
    this.logger = opts.logger;
    this.now = opts.now ?? Date.now;
  }

  /**
   * @purpose Current number of session entries held in the in-memory LRU cache.
   */
  get cachedSessionCount(): number {
    return this.cache.size;
  }

  private sessionFilePath(sessionID: string): string {
    return join(this.sessionsDir, `${hashSessionId(sessionID)}.json`);
  }

  private touchLru(sessionID: string, entry: CacheEntry): void {
    this.cache.delete(sessionID);
    this.cache.set(sessionID, entry);
    while (this.cache.size > this.maxSessions) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  private async readFromDisk(
    sessionID: string
  ): Promise<{ readonly entries: UserTurnEntry[]; readonly fileSig: string } | "refused" | null> {
    const filePath = this.sessionFilePath(sessionID);
    let readResult: Awaited<ReturnType<typeof readRegularFileBounded>>;
    try {
      readResult = await readRegularFileBounded(filePath, MAX_SESSION_FILE_BYTES);
    } catch (err) {
      this.logger.warn("store.inspect_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return "refused";
    }

    if (readResult.kind === "missing") return null;
    if (readResult.kind === "refused") {
      this.logger.warn("store.refused_non_regular_file", {
        hash: hashSessionId(sessionID).slice(0, 12),
      });
      return "refused";
    }
    if (readResult.kind === "oversized") {
      this.logger.warn("store.oversized_session_file", {
        hash: hashSessionId(sessionID).slice(0, 12),
      });
      return null;
    }

    try {
      const parsed: unknown = JSON.parse(readResult.text);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !Array.isArray((parsed as { entries?: unknown }).entries)
      ) {
        return null;
      }
      const valid = (parsed as { entries: unknown[] }).entries.filter(isValidEntry);
      return {
        entries: valid.slice(-this.maxPerSession),
        fileSig: buildFileSig(readResult.stat),
      };
    } catch {
      this.logger.warn("store.corrupt_session_file", {
        hash: hashSessionId(sessionID).slice(0, 12),
      });
      return null;
    }
  }

  private async ensureSynced(sessionID: string): Promise<CacheEntry> {
    const cached = this.cache.get(sessionID);
    const filePath = this.sessionFilePath(sessionID);

    let inspection: Awaited<ReturnType<typeof inspectPath>>;
    try {
      inspection = await inspectPath(filePath);
    } catch {
      const fallback: CacheEntry = cached ?? { entries: [], fileSig: null, refused: false };
      this.touchLru(sessionID, fallback);
      return fallback;
    }

    if (inspection.kind === "missing") {
      // If previously persisted on disk and now missing, another daemon likely deleted the session.
      const entry: CacheEntry =
        cached && cached.fileSig === null ? cached : { entries: [], fileSig: null, refused: false };
      this.touchLru(sessionID, entry);
      return entry;
    }
    if (inspection.kind !== "file") {
      const refused: CacheEntry = {
        entries: cached?.entries ?? [],
        fileSig: null,
        refused: true,
      };
      this.touchLru(sessionID, refused);
      return refused;
    }

    const diskSig = buildFileSig(inspection.stat);
    if (cached && cached.fileSig === diskSig && !cached.refused) {
      this.touchLru(sessionID, cached);
      return cached;
    }

    const disk = await this.readFromDisk(sessionID);
    if (disk === "refused") {
      const refused: CacheEntry = {
        entries: cached?.entries ?? [],
        fileSig: null,
        refused: true,
      };
      this.touchLru(sessionID, refused);
      return refused;
    }
    if (disk === null) {
      const fresh: CacheEntry = { entries: [], fileSig: null, refused: false };
      this.touchLru(sessionID, fresh);
      return fresh;
    }

    const merged = cached
      ? mergeEntries(disk.entries, cached.entries, this.maxPerSession)
      : disk.entries;
    const updated: CacheEntry = { entries: merged, fileSig: disk.fileSig, refused: false };
    this.touchLru(sessionID, updated);
    return updated;
  }

  /**
   * @purpose Read up to `maxPerSession` stored raw user turns for `sessionID`, syncing newer disk writes.
   * @param sessionID Session identifier.
   * @returns Copy of stored entries ordered oldest-to-newest.
   */
  async getEntries(sessionID: string): Promise<UserTurnEntry[]> {
    const synced = await this.ensureSynced(sessionID);
    return [...synced.entries];
  }

  /**
   * @purpose Check whether `messageID` is already stored for `sessionID` (deduplication check).
   */
  async hasMessage(sessionID: string, messageID: string): Promise<boolean> {
    const synced = await this.ensureSynced(sessionID);
    return synced.entries.some((e) => e.messageID === messageID);
  }

  /**
   * @purpose Append a batch of raw user turns in a single atomic disk write, deduplicating by `messageID`.
   * @param sessionID Session identifier.
   * @param entries Ordered raw user message entries.
   * @returns Count of newly added entries.
   */
  async appendBatch(sessionID: string, entries: readonly UserTurnEntry[]): Promise<number> {
    if (entries.length === 0) return 0;
    const synced = await this.ensureSynced(sessionID);
    const existingIds = new Set(synced.entries.map((e) => e.messageID));
    const novel = entries.filter((entry) => !existingIds.has(entry.messageID));
    if (novel.length === 0) {
      return 0;
    }

    const nextEntries = mergeEntries(synced.entries, novel, this.maxPerSession);
    const updatedCache: CacheEntry = {
      entries: nextEntries,
      fileSig: synced.fileSig,
      refused: synced.refused,
    };
    this.touchLru(sessionID, updatedCache);

    if (synced.refused) {
      // Symlink/non-regular file refused: keep in-memory only without touching disk.
      return novel.length;
    }

    await this.writeAtomic(sessionID, nextEntries, updatedCache);
    return novel.length;
  }

  /**
   * @purpose Append a raw user turn, reload-merging concurrent daemon writes, and persist atomically.
   * @param sessionID Session identifier.
   * @param entry New raw user message entry.
   * @returns True if appended, false if deduplicated (already existed).
   */
  async append(sessionID: string, entry: UserTurnEntry): Promise<boolean> {
    return (await this.appendBatch(sessionID, [entry])) > 0;
  }

  private async writeAtomic(
    sessionID: string,
    entries: readonly UserTurnEntry[],
    cacheEntry: CacheEntry
  ): Promise<void> {
    const filePath = this.sessionFilePath(sessionID);
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: PersistedSessionFile = { version: 1, entries };
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const dirInfo = await inspectPath(this.sessionsDir);
      if (dirInfo.kind === "symlink") {
        this.logger.warn("store.refused_symlink_dir");
        return;
      }
      if (dirInfo.kind === "missing") {
        await mkdir(this.sessionsDir, { recursive: true, mode: DIR_MODE_PRIVATE });
      }
      const targetInfo = await inspectPath(filePath);
      if (
        targetInfo.kind === "symlink" ||
        targetInfo.kind === "dir" ||
        targetInfo.kind === "other"
      ) {
        this.logger.warn("store.refused_non_regular_target");
        return;
      }

      const noFollow = fsConstants.O_NOFOLLOW ?? 0;
      handle = await open(
        tmpPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
        FILE_MODE_PRIVATE
      );
      await handle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;

      await rename(tmpPath, filePath);
      const after = await inspectPath(filePath);
      if (after.kind === "file") {
        cacheEntry.fileSig = buildFileSig(after.stat);
      }
    } catch (err) {
      await handle?.close().catch(() => {});
      await unlink(tmpPath).catch(() => {});
      this.logger.warn("store.write_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * @purpose Remove a session from memory and unlink its persisted file when deleted upstream.
   * @param sessionID Session identifier.
   */
  async deleteSession(sessionID: string): Promise<void> {
    this.cache.delete(sessionID);
    const filePath = this.sessionFilePath(sessionID);
    try {
      const info = await inspectPath(filePath);
      if (info.kind === "file") {
        await unlink(filePath);
      }
    } catch (err) {
      if (!isErrnoException(err) || err.code !== "ENOENT") {
        this.logger.warn("store.delete_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * @purpose Prune orphan `.tmp` files, expired session files, and sessions exceeding `maxSessions`.
   * @param signal Abort signal stopping work cleanly during plugin unload.
   * @returns Number of removed files.
   */
  async prune(signal?: AbortSignal): Promise<number> {
    if (signal?.aborted) return 0;
    let dirInfo: Awaited<ReturnType<typeof inspectPath>>;
    try {
      dirInfo = await inspectPath(this.sessionsDir);
    } catch {
      return 0;
    }
    if (dirInfo.kind !== "dir") return 0;

    let dirents: Dirent[];
    try {
      dirents = await readdir(this.sessionsDir, { withFileTypes: true });
    } catch {
      return 0;
    }

    const nowMs = this.now();
    const jsonFiles: Array<{ readonly path: string; readonly mtimeMs: number }> = [];
    let removed = 0;

    for (const dirent of dirents) {
      if (signal?.aborted) break;
      if (!dirent.isFile() || dirent.isSymbolicLink()) continue;
      const isTmp = dirent.name.endsWith(".tmp");
      const isSessionJson = !isTmp && SESSION_FILE_RE.test(dirent.name);
      if (!isTmp && !isSessionJson) continue;

      const fullPath = join(this.sessionsDir, dirent.name);
      let info: Awaited<ReturnType<typeof inspectPath>>;
      try {
        info = await inspectPath(fullPath);
      } catch {
        continue;
      }
      if (info.kind !== "file") continue;

      const ageMs = nowMs - info.stat.mtimeMs;
      if (isTmp) {
        if (ageMs >= TEMP_FILE_TTL_MS) {
          if (await safeUnlink(fullPath)) removed++;
        }
        continue;
      }

      if (ageMs >= this.ttlMs) {
        if (await safeUnlink(fullPath)) removed++;
        continue;
      }
      jsonFiles.push({ path: fullPath, mtimeMs: info.stat.mtimeMs });
    }

    if (!signal?.aborted && jsonFiles.length > this.maxSessions) {
      jsonFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = jsonFiles.length - this.maxSessions;
      for (let i = 0; i < excess; i++) {
        if (signal?.aborted) break;
        const victim = jsonFiles[i];
        if (victim && (await safeUnlink(victim.path))) {
          removed++;
        }
      }
    }

    return removed;
  }
}

async function safeUnlink(filePath: string): Promise<boolean> {
  try {
    await unlink(filePath);
    return true;
  } catch {
    return false;
  }
}
